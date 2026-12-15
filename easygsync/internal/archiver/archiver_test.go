package archiver

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"

	"github.com/chenpey/easy_suite/easygsync/internal/scanner"
)

// readOnlyLogger keeps scanner warnings out of the test output.
func readOnlyLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

// writeSourceTree creates a small tree with nested directories and binary data.
func writeSourceTree(t *testing.T, root string) {
	t.Helper()
	files := map[string][]byte{
		"a.txt":          []byte("hello archive\n"),
		"sub/b.bin":      mustRandom(t, 4096),
		"sub/deep/c.txt": []byte("nested content\n"),
		"empty.txt":      {},
	}
	for rel, content := range files {
		path := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", filepath.Dir(path), err)
		}
		if err := os.WriteFile(path, content, 0o644); err != nil {
			t.Fatalf("write %s: %v", path, err)
		}
	}
}

func mustRandom(t *testing.T, n int) []byte {
	t.Helper()
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		t.Fatalf("rand: %v", err)
	}
	return buf
}

// scanSource returns the read-only scan of root.
func scanSource(t *testing.T, root string) []scanner.LocalFile {
	t.Helper()
	filter, err := scanner.NewFilter(nil)
	if err != nil {
		t.Fatalf("scanner.NewFilter: %v", err)
	}
	files, _, err := scanner.ScanDir(context.Background(), root, filter, readOnlyLogger())
	if err != nil {
		t.Fatalf("scanner.ScanDir: %v", err)
	}
	if len(files) == 0 {
		t.Fatal("scanner.ScanDir returned no files")
	}
	return files
}

// extractArchive reads every regular entry of a .tar.zst back into memory.
func extractArchive(t *testing.T, archivePath string) map[string][]byte {
	t.Helper()
	file, err := os.Open(archivePath)
	if err != nil {
		t.Fatalf("open archive: %v", err)
	}
	defer file.Close()
	decoder, err := zstd.NewReader(file)
	if err != nil {
		t.Fatalf("open zstd reader: %v", err)
	}
	defer decoder.Close()

	entries := make(map[string][]byte)
	reader := tar.NewReader(decoder)
	for {
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("read tar entry: %v", err)
		}
		if header.Typeflag != tar.TypeReg {
			continue
		}
		content, err := io.ReadAll(reader)
		if err != nil {
			t.Fatalf("read tar entry %s: %v", header.Name, err)
		}
		entries[header.Name] = content
	}
	return entries
}

// TestPackTarZstRoundTrip verifies the archive can be fully decompressed and
// that entry paths are '/'-normalised without a leading slash.
func TestPackTarZstRoundTrip(t *testing.T) {
	root := t.TempDir()
	writeSourceTree(t, root)
	staging := filepath.Join(t.TempDir(), "tmp")
	files := scanSource(t, root)

	const archiveName = "kline-archive-20261215-023000Z.tar.zst"
	result, err := PackTarZst(context.Background(), root, files, staging, archiveName)
	if err != nil {
		t.Fatalf("PackTarZst: %v", err)
	}

	wantPath := filepath.Join(staging, archiveName)
	if result.ArchivePath != wantPath {
		t.Errorf("ArchivePath = %q, want %q", result.ArchivePath, wantPath)
	}
	if result.ArchiveName != archiveName {
		t.Errorf("ArchiveName = %q, want %q", result.ArchiveName, archiveName)
	}
	if result.FileCount != len(files) {
		t.Errorf("FileCount = %d, want %d", result.FileCount, len(files))
	}
	info, err := os.Stat(result.ArchivePath)
	if err != nil {
		t.Fatalf("stat archive: %v", err)
	}
	if result.Size != info.Size() || result.Size == 0 {
		t.Errorf("Size = %d, want non-zero %d", result.Size, info.Size())
	}
	if result.MtimeNS != info.ModTime().UnixNano() {
		t.Errorf("MtimeNS = %d, want %d", result.MtimeNS, info.ModTime().UnixNano())
	}
	if parts, err := filepath.Glob(filepath.Join(staging, "*.part")); err != nil {
		t.Fatalf("glob part files: %v", err)
	} else if len(parts) != 0 {
		t.Errorf("leftover .part files: %v", parts)
	}

	entries := extractArchive(t, result.ArchivePath)
	if len(entries) != len(files) {
		t.Fatalf("archive holds %d entries, want %d", len(entries), len(files))
	}
	for _, file := range files {
		entryName := strings.TrimPrefix(filepath.ToSlash(file.RelPath), "/")
		if strings.HasPrefix(entryName, "/") {
			t.Errorf("entry %q has a leading slash", entryName)
		}
		if strings.Contains(entryName, `\`) {
			t.Errorf("entry %q is not '/'-normalised", entryName)
		}
		got, ok := entries[entryName]
		if !ok {
			t.Errorf("archive missing entry %q", entryName)
			continue
		}
		sourceContent, err := os.ReadFile(file.AbsPath)
		if err != nil {
			t.Fatalf("read source %s: %v", file.AbsPath, err)
		}
		if !bytes.Equal(got, sourceContent) {
			t.Errorf("entry %q content mismatch: got %d bytes want %d bytes", entryName, len(got), len(sourceContent))
		}
	}
}

// fingerprint captures path/size/mtime/sha256 for the read-only invariant.
type fingerprint struct {
	RelPath string
	Size    int64
	MtimeNS int64
	SHA256  string
}

func fingerprintTree(t *testing.T, root string) []fingerprint {
	t.Helper()
	var prints []fingerprint
	err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		content, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(content)
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		prints = append(prints, fingerprint{
			RelPath: filepath.ToSlash(rel),
			Size:    info.Size(),
			MtimeNS: info.ModTime().UnixNano(),
			SHA256:  hex.EncodeToString(sum[:]),
		})
		return nil
	})
	if err != nil {
		t.Fatalf("fingerprint %s: %v", root, err)
	}
	sort.Slice(prints, func(i, j int) bool { return prints[i].RelPath < prints[j].RelPath })
	return prints
}

// TestPackTarZstReadOnlySource packs a 0555 directory and asserts the source
// tree is byte-for-byte untouched (AC-14).
func TestPackTarZstReadOnlySource(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores POSIX directory permissions")
	}
	root := t.TempDir()
	writeSourceTree(t, root)
	files := scanSource(t, root)
	before := fingerprintTree(t, root)

	var dirs []string
	if err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			dirs = append(dirs, path)
		}
		return nil
	}); err != nil {
		t.Fatalf("collect source dirs: %v", err)
	}
	for _, file := range files {
		if err := os.Chmod(file.AbsPath, 0o444); err != nil {
			t.Fatalf("chmod file 0444: %v", err)
		}
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		if err := os.Chmod(dirs[i], 0o555); err != nil {
			t.Fatalf("chmod dir 0555: %v", err)
		}
	}
	t.Cleanup(func() {
		for _, dir := range dirs {
			_ = os.Chmod(dir, 0o755)
		}
		for _, file := range files {
			_ = os.Chmod(file.AbsPath, 0o644)
		}
	})

	staging := filepath.Join(t.TempDir(), "tmp")
	result, err := PackTarZst(context.Background(), root, files, staging, "docs-backup-20261215-023000Z.tar.zst")
	if err != nil {
		t.Fatalf("PackTarZst on read-only source: %v", err)
	}
	if entries := extractArchive(t, result.ArchivePath); len(entries) != len(files) {
		t.Fatalf("archive holds %d entries, want %d", len(entries), len(files))
	}

	after := fingerprintTree(t, root)
	if len(before) != len(after) {
		t.Fatalf("source tree changed: %d files before, %d after", len(before), len(after))
	}
	for i := range before {
		if before[i] != after[i] {
			t.Errorf("source file %s changed during packing: before %+v after %+v", before[i].RelPath, before[i], after[i])
		}
	}
}

// TestPackDetectsGrowingSourceFile covers AC-27: a source file that changes
// while it is being packed aborts the pack and removes the .part file.
func TestPackDetectsGrowingSourceFile(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(t *testing.T, path string)
	}{
		{
			name: "growing",
			mutate: func(t *testing.T, path string) {
				file, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0)
				if err != nil {
					t.Errorf("open source for append: %v", err)
					return
				}
				defer file.Close()
				if _, err := file.Write([]byte("appended")); err != nil {
					t.Errorf("append to source: %v", err)
				}
			},
		},
		{
			name: "shrinking",
			mutate: func(t *testing.T, path string) {
				if err := os.Truncate(path, 1024); err != nil {
					t.Errorf("truncate source: %v", err)
				}
			},
		},
		{
			name: "mtime_touched",
			mutate: func(t *testing.T, path string) {
				future := time.Now().Add(time.Hour)
				if err := os.Chtimes(path, future, future); err != nil {
					t.Errorf("touch source mtime: %v", err)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			target := filepath.Join(root, "big.bin")
			if err := os.WriteFile(target, mustRandom(t, 512*1024), 0o644); err != nil {
				t.Fatalf("write source file: %v", err)
			}
			files := scanSource(t, root)
			staging := filepath.Join(t.TempDir(), "tmp")
			const archiveName = "kline-archive-20261215-023000Z.tar.zst"

			// One synchronous modification guarantees the pack must fail, then the
			// background loop keeps mutating so a change landing mid-copy is
			// detected as well.
			tc.mutate(t, target)
			stop := make(chan struct{})
			var wg sync.WaitGroup
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					select {
					case <-stop:
						return
					default:
						tc.mutate(t, target)
						time.Sleep(time.Millisecond)
					}
				}
			}()

			result, err := PackTarZst(context.Background(), root, files, staging, archiveName)
			close(stop)
			wg.Wait()

			if !errors.Is(err, ErrSourceModified) {
				t.Fatalf("PackTarZst error = %v, want ErrSourceModified", err)
			}
			if result != nil {
				t.Errorf("PackTarZst returned a result alongside the error: %+v", result)
			}
			if parts, globErr := filepath.Glob(filepath.Join(staging, "*.part")); globErr != nil {
				t.Fatalf("glob part files: %v", globErr)
			} else if len(parts) != 0 {
				t.Errorf("leftover .part files after failure: %v", parts)
			}
			if _, statErr := os.Stat(filepath.Join(staging, archiveName)); !errors.Is(statErr, os.ErrNotExist) {
				t.Errorf("archive published despite source modification: %v", statErr)
			}
		})
	}
}

// TestPackTarZstCancelledBeforeStart verifies a cancelled stopCtx neither packs
// nor leaves a .part file behind.
func TestPackTarZstCancelledBeforeStart(t *testing.T) {
	root := t.TempDir()
	writeSourceTree(t, root)
	files := scanSource(t, root)
	staging := filepath.Join(t.TempDir(), "tmp")

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := PackTarZst(ctx, root, files, staging, "kline-archive-20261215-023000Z.tar.zst"); !errors.Is(err, context.Canceled) {
		t.Fatalf("PackTarZst error = %v, want context.Canceled", err)
	}
	if parts, err := filepath.Glob(filepath.Join(staging, "*")); err != nil {
		t.Fatalf("glob staging: %v", err)
	} else if len(parts) != 0 {
		t.Errorf("staging dir not empty after cancellation: %v", parts)
	}
}

// TestPackRejectsStagingInsideLocalDir keeps the read-only invariant intact.
func TestPackRejectsStagingInsideLocalDir(t *testing.T) {
	root := t.TempDir()
	writeSourceTree(t, root)
	files := scanSource(t, root)

	_, err := PackTarZst(context.Background(), root, files, filepath.Join(root, "tmp"), "kline-archive-20261215-023000Z.tar.zst")
	if err == nil {
		t.Fatal("PackTarZst accepted a staging dir inside localDir")
	}
	if entries, readErr := os.ReadDir(filepath.Join(root, "tmp")); readErr == nil && len(entries) != 0 {
		t.Errorf("staging dir created inside read-only localDir: %v", entries)
	}
}

// TestFormatArchiveName covers the UTC snapshot naming contract.
func TestFormatArchiveName(t *testing.T) {
	stamp := time.Date(2026, 12, 15, 2, 30, 0, 0, time.UTC)
	cases := []struct {
		name string
		now  time.Time
		seq  int
		want string
	}{
		{name: "no_suffix", now: stamp, seq: 0, want: "kline-archive-20261215-023000Z.tar.zst"},
		{name: "negative_seq", now: stamp, seq: -3, want: "kline-archive-20261215-023000Z.tar.zst"},
		{name: "first_conflict", now: stamp, seq: 1, want: "kline-archive-20261215-023000Z-001.tar.zst"},
		{name: "padded_conflict", now: stamp, seq: 42, want: "kline-archive-20261215-023000Z-042.tar.zst"},
		{name: "last_conflict", now: stamp, seq: 999, want: "kline-archive-20261215-023000Z-999.tar.zst"},
		{
			name: "converted_to_utc",
			now:  time.Date(2026, 12, 15, 10, 30, 0, 0, time.FixedZone("UTC+8", 8*3600)),
			seq:  0,
			want: "kline-archive-20261215-023000Z.tar.zst",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := FormatArchiveName("kline-archive", tc.now, tc.seq); got != tc.want {
				t.Errorf("FormatArchiveName = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestIsJobArchiveName covers the strict retention matcher.
func TestIsJobArchiveName(t *testing.T) {
	cases := []struct {
		job   string
		name  string
		match bool
	}{
		{job: "kline-archive", name: "kline-archive-20261215-023000Z.tar.zst", match: true},
		{job: "kline-archive", name: "kline-archive-20261215-023000Z-001.tar.zst", match: true},
		{job: "kline-archive", name: "kline-archive-20261215-023000Z-999.tar.zst", match: true},
		{job: "kline-archive", name: "other-job-20261215-023000Z.tar.zst", match: false},
		{job: "kline-archive", name: "kline-archive-20261215-023000.tar.zst", match: false},
		{job: "kline-archive", name: "kline-archive-20261215-023000Z-01.tar.zst", match: false},
		{job: "kline-archive", name: "kline-archive-20261215-023000Z-0001.tar.zst", match: false},
		{job: "kline-archive", name: "kline-archive-20261215-023000Z.tar.zst.bak", match: false},
		{job: "kline-archive", name: "prefix-kline-archive-20261215-023000Z.tar.zst", match: false},
		{job: "kline-archive", name: "../kline-archive-20261215-023000Z.tar.zst", match: false},
		{job: "kline-archive", name: "kline-archive-2026121-023000Z.tar.zst", match: false},
		{job: "a+b", name: "a+b-20261215-023000Z.tar.zst", match: true},
		{job: "a+b", name: "aab-20261215-023000Z.tar.zst", match: false},
	}
	for _, tc := range cases {
		if got := IsJobArchiveName(tc.job, tc.name); got != tc.match {
			t.Errorf("IsJobArchiveName(%q, %q) = %v, want %v", tc.job, tc.name, got, tc.match)
		}
	}
}

// TestPackTarZstCancellationReleasesEncoder covers the leak of an early return:
// a stop signal during packing must close the zstd encoder (which owns worker
// goroutines) before the underlying file, remove the .part file and let the
// goroutine count fall back to its baseline.
func TestPackTarZstCancellationReleasesEncoder(t *testing.T) {
	root := t.TempDir()
	// Incompressible data keeps the encoder workers busy long enough for the
	// cancellation to land mid-pack.
	bigFile := filepath.Join(root, "big.bin")
	if err := os.WriteFile(bigFile, mustRandom(t, 16<<20), 0o644); err != nil {
		t.Fatalf("write big source file: %v", err)
	}
	files := scanSource(t, root)
	staging := filepath.Join(t.TempDir(), "tmp")

	baseline := runtime.NumGoroutine()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		time.Sleep(5 * time.Millisecond)
		cancel()
	}()

	_, err := PackTarZst(ctx, root, files, staging, "kline-archive-20261215-023000Z.tar.zst")
	if err == nil {
		t.Fatal("PackTarZst succeeded although stopCtx was cancelled mid-pack")
	}
	if parts, globErr := filepath.Glob(filepath.Join(staging, "*")); globErr != nil {
		t.Fatalf("glob staging: %v", globErr)
	} else if len(parts) != 0 {
		t.Fatalf("staging files after cancellation = %v, want none (the .part file must be removed)", parts)
	}

	// The encoder is closed before the file, so its workers exit on their own;
	// allow the usual scheduling jitter of ±2 goroutines.
	deadline := time.Now().Add(5 * time.Second)
	for runtime.NumGoroutine() > baseline+2 {
		if time.Now().After(deadline) {
			t.Fatalf("goroutines after cancellation = %d, want <= %d (baseline %d): the zstd encoder leaked its workers",
				runtime.NumGoroutine(), baseline+2, baseline)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// TestPackResolvesStagingSymlinks covers both directions of the read-only guard:
// a staging path that resolves into localDir is refused, while a symlink inside
// localDir that resolves outside stays accepted.
func TestPackResolvesStagingSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symbolic links requires privileges on Windows")
	}
	root := t.TempDir()
	writeSourceTree(t, root)
	files := scanSource(t, root)
	archiveName := "kline-archive-20261215-023000Z.tar.zst"

	t.Run("symlink resolving into localDir is refused", func(t *testing.T) {
		inner := filepath.Join(root, "staging-target")
		if err := os.MkdirAll(inner, 0o755); err != nil {
			t.Fatalf("create inner staging dir: %v", err)
		}
		link := filepath.Join(t.TempDir(), "tmp")
		if err := os.Symlink(inner, link); err != nil {
			t.Fatalf("symlink %s -> %s: %v", link, inner, err)
		}

		if _, err := PackTarZst(context.Background(), root, files, link, archiveName); err == nil {
			t.Fatal("PackTarZst accepted a staging dir that resolves inside localDir")
		}
		if entries, readErr := os.ReadDir(inner); readErr == nil && len(entries) != 0 {
			t.Fatalf("staging files created inside the read-only localDir: %v", entries)
		}
	})

	t.Run("symlink resolving outside localDir is accepted", func(t *testing.T) {
		outside := filepath.Join(t.TempDir(), "real-tmp")
		if err := os.MkdirAll(outside, 0o700); err != nil {
			t.Fatalf("create outside staging dir: %v", err)
		}
		link := filepath.Join(root, "tmp-link")
		if err := os.Symlink(outside, link); err != nil {
			t.Fatalf("symlink %s -> %s: %v", link, outside, err)
		}

		result, err := PackTarZst(context.Background(), root, files, link, archiveName)
		if err != nil {
			t.Fatalf("PackTarZst with an outward staging symlink error = %v", err)
		}
		if result.ArchivePath != filepath.Join(link, archiveName) {
			t.Fatalf("ArchivePath = %q, want %q", result.ArchivePath, filepath.Join(link, archiveName))
		}
		if _, statErr := os.Stat(filepath.Join(outside, archiveName)); statErr != nil {
			t.Fatalf("archive not published through the symlink: %v", statErr)
		}
	})
}
