// Package archiver packs a scanned local tree into a multi-threaded Zstandard
// compressed tar stream inside the staging directory. It is strictly read-only
// towards localDir: only <stagingDir>/<name>.part is written and atomically
// renamed into <stagingDir>/<name>.
package archiver

import (
	"archive/tar"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/klauspost/compress/zstd"

	"github.com/chenpey/easy_suite/easygsync/internal/scanner"
)

// ErrSourceModified reports a source file that changed between the read-only
// scan and the packing read (shrunk, grown or mtime touched).
var ErrSourceModified = errors.New("source file changed during archive packing")

// partSuffix is appended to the archive name while packing is in progress.
const partSuffix = ".part"

// PackResult describes a published archive inside the staging directory.
type PackResult struct {
	ArchivePath string // <stagingDir>/<archiveName>
	ArchiveName string
	Size        int64
	MtimeNS     int64
	FileCount   int
}

// FormatArchiveName builds "<job>-<YYYYMMDD-HHMMSSZ>.tar.zst" in UTC. seq > 0
// appends the "-001".."-999" same-second suffix used to avoid overwriting a
// snapshot that already exists in the cloud.
func FormatArchiveName(jobName string, utcNow time.Time, seq int) string {
	if seq < 0 {
		seq = 0
	}
	if seq > 999 {
		seq = 999
	}
	stamp := utcNow.UTC().Format("20060102-150405Z")
	if seq == 0 {
		return fmt.Sprintf("%s-%s.tar.zst", jobName, stamp)
	}
	return fmt.Sprintf("%s-%s-%03d.tar.zst", jobName, stamp, seq)
}

// IsJobArchiveName reports whether fileName is exactly one of jobName's
// snapshot names, so retention never touches unrelated cloud files.
func IsJobArchiveName(jobName, fileName string) bool {
	pattern := `^` + regexp.QuoteMeta(jobName) + `-\d{8}-\d{6}Z(-\d{3})?\.tar\.zst$`
	matched, err := regexp.MatchString(pattern, fileName)
	return err == nil && matched
}

// PackTarZst streams files into <stagingDir>/<archiveName> through a temporary
// .part file. Every source file is opened read-only, its (mtime, size) is
// verified before and after the copy, and any mismatch aborts the pack and
// removes the .part file.
func PackTarZst(stopCtx context.Context, localDir string, files []scanner.LocalFile, stagingDir, archiveName string) (*PackResult, error) {
	if err := stopCtx.Err(); err != nil {
		return nil, err
	}
	if archiveName == "" || archiveName != filepath.Base(archiveName) {
		return nil, fmt.Errorf("invalid archive name %q", archiveName)
	}
	if withinDir(localDir, stagingDir) {
		return nil, fmt.Errorf("staging dir %q must be outside the read-only local dir %q", stagingDir, localDir)
	}
	if err := os.MkdirAll(stagingDir, 0o700); err != nil {
		return nil, fmt.Errorf("create staging dir: %w", err)
	}

	finalPath := filepath.Join(stagingDir, archiveName)
	partPath := finalPath + partSuffix
	out, err := os.OpenFile(partPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, fmt.Errorf("create staging archive: %w", err)
	}
	published := false
	defer func() {
		if !published {
			out.Close()
			os.Remove(partPath)
		}
	}()

	encoder, err := zstd.NewWriter(out, zstd.WithEncoderConcurrency(encoderConcurrency()))
	if err != nil {
		return nil, fmt.Errorf("start zstd encoder: %w", err)
	}
	// Deferred after the file/published cleanup above, so the reverse order on the
	// way out is encoder first, then the file: every early return (stop signal,
	// ErrSourceModified, IO error) still shuts the zstd worker goroutines down
	// instead of leaving them blocked on a closed file. The success path already
	// closed the encoder, so this second Close reports ErrEncoderClosed, which is
	// ignored on purpose: the returned values already carry the real outcome.
	defer func() {
		_ = encoder.Close()
	}()
	tarWriter := tar.NewWriter(encoder)

	for _, file := range files {
		if err := stopCtx.Err(); err != nil {
			return nil, err
		}
		if err := writeTarEntry(stopCtx, tarWriter, file); err != nil {
			return nil, err
		}
	}

	if err := tarWriter.Close(); err != nil {
		return nil, fmt.Errorf("finalize tar stream: %w", err)
	}
	if err := encoder.Close(); err != nil {
		return nil, fmt.Errorf("finalize zstd stream: %w", err)
	}
	if err := out.Sync(); err != nil {
		return nil, fmt.Errorf("sync staging archive: %w", err)
	}
	if err := out.Close(); err != nil {
		return nil, fmt.Errorf("close staging archive: %w", err)
	}
	if err := os.Rename(partPath, finalPath); err != nil {
		return nil, fmt.Errorf("publish archive: %w", err)
	}
	published = true

	info, err := os.Stat(finalPath)
	if err != nil {
		return nil, fmt.Errorf("stat published archive: %w", err)
	}
	return &PackResult{
		ArchivePath: finalPath,
		ArchiveName: archiveName,
		Size:        info.Size(),
		MtimeNS:     info.ModTime().UnixNano(),
		FileCount:   len(files),
	}, nil
}

// writeTarEntry appends one regular file to the tar stream after verifying that
// the opened handle still matches the scanned (mtime, size) both before and
// after the copy.
func writeTarEntry(stopCtx context.Context, tarWriter *tar.Writer, file scanner.LocalFile) error {
	src, err := os.Open(file.AbsPath)
	if err != nil {
		return fmt.Errorf("open source file %s: %w", file.RelPath, err)
	}
	defer src.Close()

	before, err := src.Stat()
	if err != nil {
		return fmt.Errorf("stat source file %s: %w", file.RelPath, err)
	}
	if !unchangedSinceScan(before, file) {
		return fmt.Errorf("%w: %s changed before packing", ErrSourceModified, file.RelPath)
	}

	entryName, err := archiveEntryName(file.RelPath)
	if err != nil {
		return err
	}
	header := &tar.Header{
		Name:     entryName,
		Mode:     int64(before.Mode().Perm()),
		Size:     file.Size,
		ModTime:  time.Unix(0, file.MtimeNS).UTC(),
		Typeflag: tar.TypeReg,
		Format:   tar.FormatPAX,
	}
	if err := tarWriter.WriteHeader(header); err != nil {
		return fmt.Errorf("write tar header for %s: %w", file.RelPath, err)
	}

	if _, err := io.CopyN(tarWriter, &contextReader{ctx: stopCtx, r: src}, file.Size); err != nil {
		if ctxErr := stopCtx.Err(); ctxErr != nil {
			return ctxErr
		}
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return fmt.Errorf("%w: %s truncated while packing", ErrSourceModified, file.RelPath)
		}
		return fmt.Errorf("copy source file %s: %w", file.RelPath, err)
	}

	after, err := src.Stat()
	if err != nil {
		return fmt.Errorf("re-stat source file %s: %w", file.RelPath, err)
	}
	if !unchangedSinceScan(after, file) {
		return fmt.Errorf("%w: %s changed while packing", ErrSourceModified, file.RelPath)
	}
	return nil
}

// unchangedSinceScan compares a live file handle with the read-only scan
// result; it is used both before and after the copy so a file that grows, shrinks
// or is touched while being packed is always rejected.
func unchangedSinceScan(info os.FileInfo, file scanner.LocalFile) bool {
	return info.Size() == file.Size && info.ModTime().UnixNano() == file.MtimeNS
}

// archiveEntryName normalises a rel path to a leading-slash-free '/' path.
func archiveEntryName(relPath string) (string, error) {
	name := strings.TrimPrefix(filepath.ToSlash(relPath), "/")
	if name == "" || name == "." || strings.HasPrefix(name, "../") || name == ".." {
		return "", fmt.Errorf("invalid archive entry path %q", relPath)
	}
	return name, nil
}

// encoderConcurrency uses one zstd worker per available CPU.
func encoderConcurrency() int {
	if procs := runtime.GOMAXPROCS(0); procs > 1 {
		return procs
	}
	return 1
}

// withinDir reports whether target is base itself or nested inside it. Both
// paths are resolved through their symlinks first: a staging directory reached
// through a link that points back into local_dir would otherwise pass the check
// and write into the read-only tree.
func withinDir(base, target string) bool {
	absBase := resolveForComparison(base)
	absTarget := resolveForComparison(target)
	rel, err := filepath.Rel(absBase, absTarget)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator)))
}

// resolveForComparison resolves the symlinks of p and falls back to its absolute
// form when that is impossible. A path that does not exist yet (the staging
// directory is created after this check) is resolved through its closest
// existing ancestor so both sides of the comparison stay symlink-correct; any
// other resolution failure is worth a warning because it weakens the check.
func resolveForComparison(p string) string {
	resolved, err := filepath.EvalSymlinks(p)
	if err == nil {
		return resolved
	}
	abs, absErr := filepath.Abs(p)
	if absErr != nil {
		return p
	}
	if !errors.Is(err, fs.ErrNotExist) {
		slog.Warn("archiver: resolve symlinks failed, comparing absolute paths", "path", p, "error", err)
		return abs
	}
	missing := []string{}
	for current := abs; ; {
		parent := filepath.Dir(current)
		if parent == current {
			return abs
		}
		missing = append([]string{filepath.Base(current)}, missing...)
		resolvedParent, parentErr := filepath.EvalSymlinks(parent)
		if parentErr == nil {
			return filepath.Join(append([]string{resolvedParent}, missing...)...)
		}
		current = parent
	}
}

// contextReader stops a streaming copy as soon as stopCtx is cancelled.
type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (c *contextReader) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(p)
}
