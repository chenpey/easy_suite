package logging

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gofrs/flock"
)

const (
	// DefaultMaxBytes is the per-file rotation threshold (5 MiB).
	DefaultMaxBytes int64 = 5 * 1024 * 1024
	// DefaultMaxBackups is the number of historical files kept (gsync.log.1..3).
	DefaultMaxBackups = 3

	// lockTimeout bounds the wait for the cross-process rotation lock before a
	// write degrades to a lock-free append instead of blocking the backup.
	lockTimeout = 200 * time.Millisecond
	// lockRetryInterval is the poll interval used inside lockTimeout.
	lockRetryInterval = 5 * time.Millisecond
)

// RotatingFileWriter is a concurrency-safe and multi-process-safe size-rotating
// log file writer. It opens no files until the first Write, so read-only
// commands never touch <DataDir>/logs.
//
// maxBytes <= 0 falls back to DefaultMaxBytes; maxBackups < 0 is clamped to 0
// (rotate replaces the active file without keeping backups).
//
// shortcut: one open/lock/close per Write, sufficient for default INFO volume;
// upgrade to an idle-close or buffered handle if a single second produces
// thousands of log records.
//
// shortcut: Lstat checks on the log directory, active file and lock file leave
// a same-user TOCTOU window before OpenFile; pre-existing symlinks are refused.
// Upgrade to O_NOFOLLOW / unix.Flock if the log directory ever moves outside a
// user-private 0700 directory or admits cross-user writers.
type RotatingFileWriter struct {
	mu         sync.Mutex
	path       string
	maxBytes   int64
	maxBackups int
	closed     bool
}

// NewRotatingFileWriter returns a lazy writer for path.
func NewRotatingFileWriter(path string, maxBytes int64, maxBackups int) *RotatingFileWriter {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBytes
	}
	if maxBackups < 0 {
		maxBackups = 0
	}
	return &RotatingFileWriter{
		path:       path,
		maxBytes:   maxBytes,
		maxBackups: maxBackups,
	}
}

// Path returns the active log file path.
func (w *RotatingFileWriter) Path() string { return w.path }

// Write appends one complete record to the active log file, rotating it first
// when the record would push it past maxBytes.
func (w *RotatingFileWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()

	if w.closed {
		return 0, errors.New("logging: rotating file writer is closed")
	}
	if strings.TrimSpace(w.path) == "" {
		return 0, errors.New("logging: rotating file writer path is empty")
	}
	if err := w.ensureDirLocked(); err != nil {
		return 0, err
	}
	locked, unlock, err := w.tryLockLocked()
	if err != nil {
		return 0, err
	}
	if unlock != nil {
		defer unlock()
	}

	size, exists, err := w.inspectActiveLocked()
	if err != nil {
		return 0, err
	}

	var rotateErr error
	if locked && exists && size > 0 && size+int64(len(p)) > w.maxBytes {
		rotateErr = w.rotateLocked()
	}

	f, err := w.openActiveLocked()
	if err != nil {
		return 0, err
	}
	n, writeErr := f.Write(p)
	// Close before the deferred unlock so another process never renames a file
	// that is still open here (stale fd on Unix, sharing violation on Windows).
	closeErr := f.Close()

	switch {
	case writeErr != nil:
		return n, writeErr
	case closeErr != nil:
		return n, closeErr
	case rotateErr != nil:
		// The record itself reached the active file; report the rotation
		// failure so the sink can warn once, without losing the log line.
		return n, rotateErr
	default:
		return n, nil
	}
}

// Close makes later writes return an error. It is idempotent: every Write
// already closed its own handle.
func (w *RotatingFileWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.closed = true
	return nil
}

// ensureDirLocked creates <dir> with 0700 when missing and refuses a symlinked
// or non-directory parent.
func (w *RotatingFileWriter) ensureDirLocked() error {
	dir := filepath.Dir(w.path)
	info, err := os.Lstat(dir)
	switch {
	case err == nil:
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("logging: refusing symlinked log directory %s", dir)
		}
		if !info.IsDir() {
			return fmt.Errorf("logging: log directory %s is not a directory", dir)
		}
		return nil
	case errors.Is(err, fs.ErrNotExist):
		if mkErr := os.MkdirAll(dir, 0o700); mkErr != nil {
			return fmt.Errorf("logging: create log directory %s: %w", dir, mkErr)
		}
		return nil
	default:
		return fmt.Errorf("logging: inspect log directory %s: %w", dir, err)
	}
}

// tryLockLocked takes the cross-process rotation lock. A pre-existing symlink
// or non-regular lock path is refused; a lock timeout or open failure degrades
// to a lock-free append so a backup is never blocked by logging.
func (w *RotatingFileWriter) tryLockLocked() (bool, func(), error) {
	lockPath := w.path + ".lock"
	if info, err := os.Lstat(lockPath); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return false, nil, fmt.Errorf("logging: refusing symlinked log lock %s", lockPath)
		}
		if !info.Mode().IsRegular() {
			return false, nil, fmt.Errorf("logging: log lock %s is not a regular file", lockPath)
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return false, nil, fmt.Errorf("logging: inspect log lock %s: %w", lockPath, err)
	}

	fl := flock.New(lockPath, flock.SetPermissions(0o600))
	ctx, cancel := context.WithTimeout(context.Background(), lockTimeout)
	defer cancel()
	locked, err := fl.TryLockContext(ctx, lockRetryInterval)
	if err != nil || !locked {
		_ = fl.Close()
		return false, nil, nil
	}
	return true, func() {
		_ = fl.Unlock()
		_ = fl.Close()
	}, nil
}

// inspectActiveLocked reports the active file size. A symlink or non-regular
// path is refused before anything is opened for writing.
func (w *RotatingFileWriter) inspectActiveLocked() (int64, bool, error) {
	info, err := os.Lstat(w.path)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return 0, false, nil
	case err != nil:
		return 0, false, fmt.Errorf("logging: inspect log file %s: %w", w.path, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return 0, false, fmt.Errorf("logging: refusing symlinked log file %s", w.path)
	}
	if !info.Mode().IsRegular() {
		return 0, false, fmt.Errorf("logging: log path %s is not a regular file", w.path)
	}
	return info.Size(), true, nil
}

// rotateLocked shifts the backups (.1 -> .2 -> ...) and moves the active file
// to .1, or removes it when no backups are kept.
func (w *RotatingFileWriter) rotateLocked() error {
	backup := func(i int) string { return w.path + "." + strconv.Itoa(i) }
	if w.maxBackups == 0 {
		if err := os.Remove(w.path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("logging: remove active log %s: %w", w.path, err)
		}
		return nil
	}
	if err := os.Remove(backup(w.maxBackups)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("logging: remove oldest backup %s: %w", backup(w.maxBackups), err)
	}
	for i := w.maxBackups - 1; i >= 1; i-- {
		if err := os.Rename(backup(i), backup(i+1)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("logging: rotate %s to %s: %w", backup(i), backup(i+1), err)
		}
	}
	if err := os.Rename(w.path, backup(1)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("logging: rotate %s to %s: %w", w.path, backup(1), err)
	}
	return nil
}

// openActiveLocked opens the active file for an O_APPEND write with 0600
// permissions and re-checks that it is still a regular file holding no group or
// world bits.
func (w *RotatingFileWriter) openActiveLocked() (*os.File, error) {
	f, err := os.OpenFile(w.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, fmt.Errorf("logging: open log file %s: %w", w.path, err)
	}
	if runtime.GOOS == "windows" {
		return f, nil
	}
	info, statErr := f.Stat()
	if statErr != nil {
		_ = f.Close()
		return nil, fmt.Errorf("logging: stat log file %s: %w", w.path, statErr)
	}
	if !info.Mode().IsRegular() {
		_ = f.Close()
		return nil, fmt.Errorf("logging: log path %s is not a regular file", w.path)
	}
	if info.Mode().Perm()&0o077 != 0 {
		if chmodErr := f.Chmod(0o600); chmodErr != nil {
			_ = f.Close()
			return nil, fmt.Errorf("logging: tighten permissions on %s: %w", w.path, chmodErr)
		}
	}
	return f, nil
}

// MultiSink writes already-redacted log bytes independently to console (e.g.
// os.Stderr) and file (e.g. *RotatingFileWriter). An error from either writer
// never prevents writing to the other and never returns an error to slog. When
// file fails, a single warning is written to console until a later file write
// succeeds.
type MultiSink struct {
	mu         sync.Mutex
	console    io.Writer
	file       io.Writer
	filePath   string
	fileWarned bool
}

// NewMultiSink returns a sink fanning out to console and file independently.
func NewMultiSink(console, file io.Writer, filePath string) *MultiSink {
	return &MultiSink{
		console:  console,
		file:     file,
		filePath: filePath,
	}
}

// Write sends p to both writers. It always reports the full length and a nil
// error so slog never treats a log sink failure as a program failure.
func (s *MultiSink) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.console != nil {
		_, _ = s.console.Write(p)
	}
	if s.file == nil {
		return len(p), nil
	}
	if _, err := s.file.Write(p); err != nil {
		if !s.fileWarned {
			s.fileWarned = true
			if s.console != nil {
				fmt.Fprintf(s.console,
					"gsync: warning: persistent log file %s is unavailable (%v); continuing with stderr logging only\n",
					s.filePath, err)
			}
		}
		return len(p), nil
	}
	s.fileWarned = false
	return len(p), nil
}
