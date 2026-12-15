package lock

import (
	"path/filepath"
	"testing"
)

func TestFileLockTryLockAndUnlock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sync.lock")

	first := NewFileLock(path)
	acquired, err := first.TryLock()
	if err != nil {
		t.Fatalf("first TryLock() error = %v", err)
	}
	if !acquired {
		t.Fatal("first TryLock() = false, want true on a free lock file")
	}
	t.Cleanup(func() { _ = first.Unlock() })

	second := NewFileLock(path)
	acquired, err = second.TryLock()
	if err != nil {
		t.Fatalf("second TryLock() error = %v", err)
	}
	if acquired {
		t.Fatal("second TryLock() = true, want false while the first lock is held")
	}

	if err := first.Unlock(); err != nil {
		t.Fatalf("Unlock() error = %v", err)
	}

	acquired, err = second.TryLock()
	if err != nil {
		t.Fatalf("second TryLock() after release error = %v", err)
	}
	if !acquired {
		t.Fatal("second TryLock() after release = false, want true")
	}
	if err := second.Unlock(); err != nil {
		t.Fatalf("second Unlock() error = %v", err)
	}

	// Re-locking after a full release cycle must work again.
	acquired, err = first.TryLock()
	if err != nil {
		t.Fatalf("re-TryLock() error = %v", err)
	}
	if !acquired {
		t.Fatal("re-TryLock() = false, want true after both locks were released")
	}
	if err := first.Unlock(); err != nil {
		t.Fatalf("final Unlock() error = %v", err)
	}
}

func TestFileLockDifferentPathsDoNotConflict(t *testing.T) {
	dir := t.TempDir()
	a := NewFileLock(filepath.Join(dir, "a.lock"))
	b := NewFileLock(filepath.Join(dir, "b.lock"))

	for name, locker := range map[string]*FileLock{"a": a, "b": b} {
		acquired, err := locker.TryLock()
		if err != nil {
			t.Fatalf("%s.TryLock() error = %v", name, err)
		}
		if !acquired {
			t.Fatalf("%s.TryLock() = false, want true", name)
		}
		t.Cleanup(func() { _ = locker.Unlock() })
	}
}

func TestFileLockTryLockUnwritableDirectory(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "absent", "sync.lock")
	if _, err := NewFileLock(missing).TryLock(); err == nil {
		t.Fatal("TryLock() on an unwritable path must return an error")
	}
}

// TestReentrantLockSkip is the lock-level half of AC-12: a second gsync process
// (another FileLock on the same path) skips instead of blocking, and the lock is
// available again once the holder releases it.
func TestReentrantLockSkip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sync.lock")
	holder := NewFileLock(path)
	if acquired, err := holder.TryLock(); err != nil || !acquired {
		t.Fatalf("holder.TryLock() = (%v, %v), want (true, nil)", acquired, err)
	}

	second := NewFileLock(path)
	acquired, err := second.TryLock()
	if err != nil {
		t.Fatalf("second.TryLock() error = %v, want nil (a busy lock is not an error)", err)
	}
	if acquired {
		t.Fatal("second.TryLock() = true, want false while the lock is held")
	}

	if err := holder.Unlock(); err != nil {
		t.Fatalf("holder.Unlock() error = %v", err)
	}
	if acquired, err = second.TryLock(); err != nil || !acquired {
		t.Fatalf("second.TryLock() after release = (%v, %v), want (true, nil)", acquired, err)
	}
	if err := second.Unlock(); err != nil {
		t.Fatalf("second.Unlock() error = %v", err)
	}
}
