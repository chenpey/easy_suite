package logging

import (
	"bytes"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func readFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(data)
}

func mustNotExist(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s exists or could not be checked (err = %v), want missing", path, err)
	}
}

// TestRotatingFileWriterBoundaries pins the rotation arithmetic: rotate only
// once a write takes the file over maxBytes, keep at most maxBackups files, and
// never create an empty backup from an oversized first record.
func TestRotatingFileWriterBoundaries(t *testing.T) {
	t.Run("size plus record equal to maxBytes does not rotate", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "logs", "gsync.log")
		w := NewRotatingFileWriter(path, 10, 3)
		for _, chunk := range []string{"01234", "56789"} {
			if n, err := w.Write([]byte(chunk)); err != nil || n != len(chunk) {
				t.Fatalf("Write(%q) = %d, %v; want %d, nil", chunk, n, err, len(chunk))
			}
		}
		if got := readFile(t, path); got != "0123456789" {
			t.Fatalf("active file = %q, want %q", got, "0123456789")
		}
		mustNotExist(t, path+".1")
	})

	t.Run("one byte over maxBytes rotates", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "logs", "gsync.log")
		w := NewRotatingFileWriter(path, 10, 3)
		for _, chunk := range []string{"01234", "567890"} {
			if _, err := w.Write([]byte(chunk)); err != nil {
				t.Fatalf("Write(%q): %v", chunk, err)
			}
		}
		if got := readFile(t, path+".1"); got != "01234" {
			t.Fatalf("%s = %q, want %q", path+".1", got, "01234")
		}
		if got := readFile(t, path); got != "567890" {
			t.Fatalf("active file = %q, want %q", got, "567890")
		}
	})

	t.Run("continuous rotation keeps only maxBackups", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "logs", "gsync.log")
		w := NewRotatingFileWriter(path, 10, 3)
		chunks := []string{
			"0000000000",
			"1111111111",
			"2222222222",
			"3333333333",
			"4444444444",
		}
		for _, chunk := range chunks {
			if _, err := w.Write([]byte(chunk)); err != nil {
				t.Fatalf("Write(%q): %v", chunk, err)
			}
		}
		want := map[string]string{
			path:        chunks[4],
			path + ".1": chunks[3],
			path + ".2": chunks[2],
			path + ".3": chunks[1],
		}
		for file, content := range want {
			if got := readFile(t, file); got != content {
				t.Fatalf("%s = %q, want %q", file, got, content)
			}
		}
		mustNotExist(t, path+".4")
		if got := readFile(t, path+".3"); strings.Contains(got, chunks[0]) {
			t.Fatalf("oldest chunk survived past maxBackups: %q", got)
		}
	})

	t.Run("maxBackups zero replaces without keeping a backup", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "logs", "gsync.log")
		w := NewRotatingFileWriter(path, 10, 0)
		for _, chunk := range []string{"0000000000", "1111111111"} {
			if _, err := w.Write([]byte(chunk)); err != nil {
				t.Fatalf("Write(%q): %v", chunk, err)
			}
		}
		if got := readFile(t, path); got != "1111111111" {
			t.Fatalf("active file = %q, want %q", got, "1111111111")
		}
		mustNotExist(t, path+".1")
	})

	t.Run("negative maxBackups clamps to zero", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "logs", "gsync.log")
		w := NewRotatingFileWriter(path, 10, -2)
		if w.maxBackups != 0 {
			t.Fatalf("maxBackups = %d, want 0", w.maxBackups)
		}
		for _, chunk := range []string{"0000000000", "1111111111"} {
			if _, err := w.Write([]byte(chunk)); err != nil {
				t.Fatalf("Write(%q): %v", chunk, err)
			}
		}
		if got := readFile(t, path); got != "1111111111" {
			t.Fatalf("active file = %q, want %q", got, "1111111111")
		}
		mustNotExist(t, path+".1")
	})

	t.Run("oversized first record does not produce an empty backup", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "logs", "gsync.log")
		big := "0123456789ab"
		w := NewRotatingFileWriter(path, 5, 2)
		if _, err := w.Write([]byte(big)); err != nil {
			t.Fatalf("Write(oversized first record): %v", err)
		}
		if got := readFile(t, path); got != big {
			t.Fatalf("active file = %q, want %q", got, big)
		}
		mustNotExist(t, path+".1")

		if _, err := w.Write([]byte("z")); err != nil {
			t.Fatalf("Write after oversized record: %v", err)
		}
		if got := readFile(t, path+".1"); got != big {
			t.Fatalf("%s = %q, want %q (no empty backup)", path+".1", got, big)
		}
		if got := readFile(t, path); got != "z" {
			t.Fatalf("active file = %q, want %q", got, "z")
		}
		mustNotExist(t, path+".2")
	})

	t.Run("non-positive maxBytes falls back to the default", func(t *testing.T) {
		for _, maxBytes := range []int64{0, -1} {
			w := NewRotatingFileWriter(filepath.Join(t.TempDir(), "gsync.log"), maxBytes, 3)
			if w.maxBytes != DefaultMaxBytes {
				t.Fatalf("NewRotatingFileWriter(maxBytes=%d).maxBytes = %d, want %d",
					maxBytes, w.maxBytes, DefaultMaxBytes)
			}
		}
	})
}

// TestRotatingFileWriterPermissions covers AC-L4 on Unix: the log directory is
// 0700 and the active, rotated and lock files are 0600.
func TestRotatingFileWriterPermissions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no POSIX permission bits")
	}
	root := t.TempDir()
	path := filepath.Join(root, "logs", "gsync.log")
	w := NewRotatingFileWriter(path, 4, 2)
	if _, err := w.Write([]byte("aaaa")); err != nil {
		t.Fatalf("first write: %v", err)
	}
	if _, err := w.Write([]byte("bbbb")); err != nil {
		t.Fatalf("rotating write: %v", err)
	}

	checkPerm := func(target string, want os.FileMode) {
		t.Helper()
		info, err := os.Lstat(target)
		if err != nil {
			t.Fatalf("lstat %s: %v", target, err)
		}
		if got := info.Mode().Perm(); got != want {
			t.Fatalf("%s permissions = %#o, want %#o", target, got, want)
		}
	}
	checkPerm(filepath.Join(root, "logs"), 0o700)
	checkPerm(path, 0o600)
	checkPerm(path+".1", 0o600)
	checkPerm(path+".lock", 0o600)

	// An existing active file with looser permissions is tightened on write
	// without rotating it away (the record still fits below maxBytes).
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatalf("chmod active log: %v", err)
	}
	wide := NewRotatingFileWriter(path, 1024, 2)
	if _, err := wide.Write([]byte("c")); err != nil {
		t.Fatalf("write after loosening permissions: %v", err)
	}
	checkPerm(path, 0o600)
}

// TestRotatingFileWriterRejectsSymlinks covers the pre-existing symlink half of
// AC-L4: a symlinked logs directory, active file or lock file is refused and
// its target stays untouched.
func TestRotatingFileWriterRejectsSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation needs extra privileges on Windows")
	}

	t.Run("symlinked log directory", func(t *testing.T) {
		root := t.TempDir()
		target := filepath.Join(root, "elsewhere")
		if err := os.MkdirAll(target, 0o700); err != nil {
			t.Fatalf("create target dir: %v", err)
		}
		logsDir := filepath.Join(root, "logs")
		if err := os.Symlink(target, logsDir); err != nil {
			t.Fatalf("symlink logs dir: %v", err)
		}
		path := filepath.Join(logsDir, "gsync.log")
		w := NewRotatingFileWriter(path, 10, 1)
		if _, err := w.Write([]byte("hello\n")); err == nil {
			t.Fatal("Write through a symlinked log directory succeeded, want an error")
		}
		mustNotExist(t, filepath.Join(target, "gsync.log"))
	})

	t.Run("symlinked active log file", func(t *testing.T) {
		root := t.TempDir()
		logsDir := filepath.Join(root, "logs")
		if err := os.MkdirAll(logsDir, 0o700); err != nil {
			t.Fatalf("create logs dir: %v", err)
		}
		target := filepath.Join(root, "target.txt")
		if err := os.WriteFile(target, []byte("original"), 0o600); err != nil {
			t.Fatalf("write target: %v", err)
		}
		if err := os.Symlink(target, filepath.Join(logsDir, "gsync.log")); err != nil {
			t.Fatalf("symlink log file: %v", err)
		}
		w := NewRotatingFileWriter(filepath.Join(logsDir, "gsync.log"), 10, 1)
		if _, err := w.Write([]byte("hello\n")); err == nil {
			t.Fatal("Write to a symlinked active log succeeded, want an error")
		}
		if got := readFile(t, target); got != "original" {
			t.Fatalf("symlink target changed to %q, want %q", got, "original")
		}
	})

	t.Run("symlinked lock file", func(t *testing.T) {
		root := t.TempDir()
		logsDir := filepath.Join(root, "logs")
		if err := os.MkdirAll(logsDir, 0o700); err != nil {
			t.Fatalf("create logs dir: %v", err)
		}
		target := filepath.Join(root, "lock-target")
		if err := os.WriteFile(target, nil, 0o600); err != nil {
			t.Fatalf("write lock target: %v", err)
		}
		if err := os.Symlink(target, filepath.Join(logsDir, "gsync.log.lock")); err != nil {
			t.Fatalf("symlink lock file: %v", err)
		}
		w := NewRotatingFileWriter(filepath.Join(logsDir, "gsync.log"), 10, 1)
		if _, err := w.Write([]byte("hello\n")); err == nil {
			t.Fatal("Write with a symlinked lock file succeeded, want an error")
		}
		mustNotExist(t, filepath.Join(logsDir, "gsync.log"))
	})
}

// TestRotatingFileWriterClose pins the lifecycle contract: Close is idempotent
// and later writes fail.
func TestRotatingFileWriterClose(t *testing.T) {
	path := filepath.Join(t.TempDir(), "logs", "gsync.log")
	w := NewRotatingFileWriter(path, DefaultMaxBytes, DefaultMaxBackups)
	if _, err := w.Write([]byte("before close\n")); err != nil {
		t.Fatalf("write before Close: %v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatalf("first Close: %v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
	if _, err := w.Write([]byte("after close\n")); err == nil {
		t.Fatal("Write after Close succeeded, want an error")
	}
}

// TestRotatingFileWriterConcurrentWriters covers AC-L7: several independent
// writers hammer the same file while rotating. Only race freedom, error-free
// writes, the backup bound and line integrity are asserted; ownership of a
// particular line by the active file or a backup is deliberately not asserted.
func TestRotatingFileWriterConcurrentWriters(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "logs", "gsync.log")
	const (
		writers   = 4
		perWriter = 30
	)
	var (
		wg      sync.WaitGroup
		mu      sync.Mutex
		failure error
	)
	fail := func(err error) {
		mu.Lock()
		defer mu.Unlock()
		if failure == nil {
			failure = err
		}
	}
	padding := strings.Repeat("x", 40)
	for id := 0; id < writers; id++ {
		w := NewRotatingFileWriter(path, 400, 3)
		wg.Add(1)
		go func(id int, w *RotatingFileWriter) {
			defer wg.Done()
			for seq := 0; seq < perWriter; seq++ {
				line := fmt.Sprintf("writer=%02d seq=%03d %s|END\n", id, seq, padding)
				n, err := w.Write([]byte(line))
				if err != nil {
					fail(fmt.Errorf("writer %d seq %d: %w", id, seq, err))
					return
				}
				if n != len(line) {
					fail(fmt.Errorf("writer %d seq %d wrote %d bytes, want %d", id, seq, n, len(line)))
					return
				}
			}
		}(id, w)
	}
	wg.Wait()
	if failure != nil {
		t.Fatalf("concurrent write failed: %v", failure)
	}

	files := []string{path}
	for i := 1; i <= DefaultMaxBackups; i++ {
		if _, err := os.Stat(path + "." + fmt.Sprint(i)); err == nil {
			files = append(files, path+"."+fmt.Sprint(i))
		}
	}
	mustNotExist(t, path+".4")

	linePattern := regexp.MustCompile(`^writer=\d{2} seq=\d{3} x{40}\|END$`)
	lines := 0
	for _, file := range files {
		info, err := os.Stat(file)
		if err != nil {
			t.Fatalf("stat %s: %v", file, err)
		}
		if info.Size() == 0 {
			t.Fatalf("%s is empty, want only rotated non-empty files", file)
		}
		content := readFile(t, file)
		if !strings.HasSuffix(content, "\n") {
			t.Fatalf("%s does not end on a line boundary: %q", file, content)
		}
		for _, line := range strings.Split(strings.TrimSuffix(content, "\n"), "\n") {
			if !linePattern.MatchString(line) {
				t.Fatalf("%s contains a torn or mixed line %q", file, line)
			}
			lines++
		}
	}
	if lines == 0 {
		t.Fatal("no complete log line survived concurrent rotation")
	}
}

// failingWriter always returns an error, emulating a closed or broken console
// (EBADF / closed pipe) that never accepts a byte.
type failingWriter struct {
	err error
}

func (w failingWriter) Write([]byte) (int, error) { return 0, w.err }

// TestMultiSinkDegradesOnceAndRecovers covers AC-L6(1): while the file is
// unusable the console still receives every record and exactly one warning is
// emitted; once the path is writable again logging resumes on disk.
func TestMultiSinkDegradesOnceAndRecovers(t *testing.T) {
	root := t.TempDir()
	logsPath := filepath.Join(root, "logs", "gsync.log")
	// A regular file where the logs directory belongs makes directory creation
	// fail deterministically on every platform and for any user.
	if err := os.WriteFile(filepath.Join(root, "logs"), []byte("blocker"), 0o600); err != nil {
		t.Fatalf("create blocking file: %v", err)
	}

	console := &bytes.Buffer{}
	fileWriter := NewRotatingFileWriter(logsPath, DefaultMaxBytes, DefaultMaxBackups)
	logger := NewLogger(NewMultiSink(console, fileWriter, logsPath), slog.LevelInfo)

	logger.Info("first record")
	logger.Info("second record")

	out := console.String()
	for _, want := range []string{"first record", "second record"} {
		if !strings.Contains(out, want) {
			t.Fatalf("console output %q is missing %q", out, want)
		}
	}
	const warningFragment = "continuing with stderr logging only"
	if got := strings.Count(out, warningFragment); got != 1 {
		t.Fatalf("degradation warnings = %d, want 1; console output: %s", got, out)
	}
	if !strings.Contains(out, logsPath) {
		t.Fatalf("warning does not name the unusable log file: %s", out)
	}

	// Repair the path: the next log record reaches the file and resets the
	// warning state.
	if err := os.Remove(filepath.Join(root, "logs")); err != nil {
		t.Fatalf("remove blocking file: %v", err)
	}
	logger.Info("third record")
	if got := readFile(t, logsPath); !strings.Contains(got, "third record") {
		t.Fatalf("recovered log file %q does not contain the third record", got)
	}
	if got := strings.Count(console.String(), warningFragment); got != 1 {
		t.Fatalf("warning count after recovery = %d, want still 1", got)
	}

	if runtime.GOOS == "windows" {
		// Creating symlinks needs extra privileges on Windows; the degradation
		// and recovery path above is already covered.
		return
	}

	// Break the path again through a symlinked active log to prove the warning
	// state was reset by the successful write.
	if err := os.Remove(logsPath); err != nil {
		t.Fatalf("remove log file: %v", err)
	}
	target := filepath.Join(root, "target.txt")
	if err := os.WriteFile(target, []byte("untouched"), 0o600); err != nil {
		t.Fatalf("write target: %v", err)
	}
	if err := os.Symlink(target, logsPath); err != nil {
		t.Fatalf("symlink active log: %v", err)
	}
	logger.Info("fourth record")
	if got := strings.Count(console.String(), warningFragment); got != 2 {
		t.Fatalf("warning count after a new failure = %d, want 2", got)
	}
	if got := readFile(t, target); got != "untouched" {
		t.Fatalf("symlink target changed to %q, want %q", got, "untouched")
	}
}

// TestMultiSinkConsoleErrorStillWritesFile covers AC-L6(2): an injected console
// writer that always fails must not prevent the log file from receiving every
// record.
func TestMultiSinkConsoleErrorStillWritesFile(t *testing.T) {
	root := t.TempDir()
	logsPath := filepath.Join(root, "logs", "gsync.log")
	console := failingWriter{err: errors.New("write stderr: bad file descriptor")}
	fileWriter := NewRotatingFileWriter(logsPath, DefaultMaxBytes, DefaultMaxBackups)
	sink := NewMultiSink(console, fileWriter, logsPath)
	logger := NewLogger(sink, slog.LevelInfo)

	logger.Info("persist me", "uploaded", 3)
	logger.Warn("persist me too")

	content := readFile(t, logsPath)
	for _, want := range []string{"persist me", "uploaded=3", "persist me too"} {
		if !strings.Contains(content, want) {
			t.Fatalf("log file %q is missing %q", content, want)
		}
	}
	// The sink itself never propagates a sink error to slog.
	if n, err := sink.Write([]byte("direct\n")); err != nil || n != len("direct\n") {
		t.Fatalf("MultiSink.Write = %d, %v; want %d, nil", n, err, len("direct\n"))
	}
}

// TestMultiSinkRedactsBeforePersisting covers AC-L5: credentials are redacted
// once by RedactingHandler before the bytes are split to stderr and the log
// file, so the persisted file holds no plaintext secret.
func TestMultiSinkRedactsBeforePersisting(t *testing.T) {
	const (
		accessToken  = "AT-persisted-secret-0001"
		refreshToken = "RT-persisted-secret-0002"
		clientSecret = "CS-persisted-secret-0003"
		masterKey    = "MK-persisted-secret-0004"
		passphrase   = "PP-persisted-secret-0005"
		uploadID     = "UP-persisted-secret-0006"
		authCode     = "AC-persisted-secret-0007"
	)
	root := t.TempDir()
	logsPath := filepath.Join(root, "logs", "gsync.log")
	console := &bytes.Buffer{}
	logger := NewLogger(NewMultiSink(console, NewRotatingFileWriter(logsPath, DefaultMaxBytes, DefaultMaxBackups), logsPath), slog.LevelDebug)

	logger.Info("persisting",
		"access_token", accessToken,
		"refresh_token", refreshToken,
		"client_secret", clientSecret,
		"GSYNC_MASTER_KEY", masterKey,
		"passphrase", passphrase,
		"url", "https://example.test/upload?upload_id="+uploadID+"&code="+authCode,
		"rel_path", "docs/report.txt",
	)

	for name, content := range map[string]string{
		"console":  console.String(),
		"log file": readFile(t, logsPath),
	} {
		for _, secret := range []string{accessToken, refreshToken, clientSecret, masterKey, passphrase, uploadID, authCode} {
			if strings.Contains(content, secret) {
				t.Fatalf("%s leaked secret %q: %s", name, secret, content)
			}
		}
		if !strings.Contains(content, redactedMarker) {
			t.Fatalf("%s carries no redaction marker: %s", name, content)
		}
		if !strings.Contains(content, "docs/report.txt") {
			t.Fatalf("%s lost the non-sensitive attribute: %s", name, content)
		}
	}
}
