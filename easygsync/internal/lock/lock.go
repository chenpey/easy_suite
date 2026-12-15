// Package lock guards a gsync process against re-entry (a manual "gsync run"
// racing a daemon tick) using a cross-platform non-blocking advisory file lock.
package lock

import (
	"errors"
	"fmt"

	"github.com/gofrs/flock"
)

// ErrLocked reports that another gsync process already holds the lock file.
var ErrLocked = errors.New("sync lock already held by another process")

// Locker is the minimal mutual exclusion seam used by the CLI and the daemon.
type Locker interface {
	// TryLock attempts a non-blocking exclusive lock.
	TryLock() (bool, error)
	// Unlock releases the lock.
	Unlock() error
}

// FileLock is a Locker backed by an advisory lock on a file path.
type FileLock struct {
	path string
	file *flock.Flock
}

// NewFileLock returns a lock bound to path. No file is created until TryLock.
func NewFileLock(path string) *FileLock {
	return &FileLock{path: path, file: flock.New(path)}
}

// TryLock attempts to take the exclusive lock without blocking. It returns
// (false, nil) when another process (or another FileLock instance) holds it.
func (l *FileLock) TryLock() (bool, error) {
	ok, err := l.file.TryLock()
	if err != nil {
		return false, fmt.Errorf("lock: acquire %s: %w", l.path, err)
	}
	return ok, nil
}

// Unlock releases the lock; unlocking an already released lock is a no-op.
func (l *FileLock) Unlock() error {
	if err := l.file.Unlock(); err != nil {
		return fmt.Errorf("lock: release %s: %w", l.path, err)
	}
	return nil
}
