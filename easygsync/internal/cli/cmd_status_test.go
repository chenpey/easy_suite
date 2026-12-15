package cli

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/lock"
	"github.com/chenpey/easy_suite/easygsync/internal/state"
)

// TestStatusNotLoggedIn covers AC-19 item 2: an offline status of a fresh
// installation exits 0, says "not logged in" and never creates sync.lock.
func TestStatusNotLoggedIn(t *testing.T) {
	h := newHarness(t)

	if code := h.execute("status"); code != exitSuccess {
		t.Fatalf("status exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	out := h.stdout.String()
	for _, want := range []string{
		"credentials: not logged in",
		h.app.Dirs.ConfigFile(),
		h.app.Dirs.DataDir,
		"log file:    " + h.app.Dirs.LogFile(),
		h.app.Dirs.LockFile(),
		"no config.toml yet",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("status stdout %q is missing %q", out, want)
		}
	}
	if _, err := os.Stat(h.app.Dirs.LockFile()); !os.IsNotExist(err) {
		t.Fatalf("status created or touched sync.lock (stat err = %v)", err)
	}
	if _, err := os.Stat(h.app.Dirs.LogDir()); !os.IsNotExist(err) {
		t.Fatalf("status created the logs directory (stat err = %v)", err)
	}
}

// TestStatusShowsJobHistory covers the reporting half of AC-19: the per-job
// counters and the last run come from state.db, while sync.lock stays untouched
// even when another process holds it.
func TestStatusShowsJobHistory(t *testing.T) {
	h := newHarness(t)
	h.seedToken("access-token-status", "refresh-token-status")
	h.writeLocalFile(h.localDir(), "keep.txt", "payload")
	h.writeConfig(syncConfigOptions{
		jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
	}.render())

	if err := os.MkdirAll(h.app.Dirs.DataDir, 0o700); err != nil {
		t.Fatalf("create data dir: %v", err)
	}
	store, err := state.Open(h.app.Dirs.StateDBFile())
	if err != nil {
		t.Fatalf("open state.db: %v", err)
	}
	ctx := context.Background()
	now := time.Now()
	if err := store.CommitUploadSuccess(ctx, state.SyncRecord{
		JobName: "docs", RelPath: "keep.txt", FileID: "file-1", SyncedMD5: "d41d8cd98f00b204e9800998ecf8427e",
		LocalMtime: now.UnixNano(), LocalSize: 7, UpdatedAt: now,
	}, false); err != nil {
		t.Fatalf("seed sync record: %v", err)
	}
	if err := store.RecordJobRun(ctx, state.JobRun{
		JobName: "docs", Strategy: "sync", StartedAt: now.Add(-time.Second), FinishedAt: now,
		Status: "success", FilesUploaded: 1, BytesUploaded: 7,
	}); err != nil {
		t.Fatalf("seed job run: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close state.db: %v", err)
	}

	holder := lock.NewFileLock(h.app.Dirs.LockFile())
	held, err := holder.TryLock()
	if err != nil || !held {
		t.Fatalf("hold sync.lock: held=%t err=%v", held, err)
	}
	defer holder.Unlock()

	start := time.Now()
	if code := h.execute("status"); code != exitSuccess {
		t.Fatalf("status exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("status took %v while sync.lock was held, it must not wait for the lock", elapsed)
	}

	out := h.stdout.String()
	for _, want := range []string{
		"credentials: logged in (backend: keyring)",
		"job docs:",
		"strategy: sync (enabled: true)",
		"status success",
		"tracked files: 1 (7 bytes), pending resumes: 0",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("status stdout %q is missing %q", out, want)
		}
	}
}

// TestStatusLockedWithoutTTY covers the zero-interaction rule: a token.enc
// without GSYNC_MASTER_KEY reports "locked", exits 0 and never asks the
// passphrase provider.
func TestStatusLockedWithoutTTY(t *testing.T) {
	h := newHarness(t)
	h.writeLocalFile(h.localDir(), "keep.txt", "payload")
	h.writeConfig(syncConfigOptions{
		jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
	}.render())
	h.writeTokenFile("encrypted-bytes")

	h.app.Stdin = nil
	if code := h.execute("status"); code != exitSuccess {
		t.Fatalf("status exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	if !strings.Contains(h.stdout.String(), "credentials: locked") {
		t.Fatalf("status stdout %q does not report the locked credential", h.stdout)
	}
	if got := h.passphrase.count(); got != 0 {
		t.Fatalf("status called the passphrase provider %d time(s), want 0", got)
	}
	if _, err := os.Stat(h.app.Dirs.LockFile()); !os.IsNotExist(err) {
		t.Fatalf("status created or touched sync.lock (stat err = %v)", err)
	}
}

// TestStatusInvalidConfig checks the exit code contract for a config.toml that
// exists but does not validate.
func TestStatusInvalidConfig(t *testing.T) {
	h := newHarness(t)
	h.writeConfig("version = 2\n")

	if code := h.execute("status"); code != exitConfig {
		t.Fatalf("status exit code = %d, want 2 (stderr: %s)", code, h.stderr)
	}
	if !strings.Contains(h.stderr.String(), "version") {
		t.Fatalf("status stderr %q does not explain the version mismatch", h.stderr)
	}
	if !strings.Contains(h.stdout.String(), "credentials: not logged in") {
		t.Fatalf("status stdout %q does not report the login state before failing", h.stdout)
	}
	if !strings.Contains(h.stdout.String(), "log file:    "+h.app.Dirs.LogFile()) {
		t.Fatalf("status stdout %q does not print the log file path", h.stdout)
	}
	if _, err := os.Stat(h.app.Dirs.LogDir()); !os.IsNotExist(err) {
		t.Fatalf("a failing status created the logs directory (stat err = %v)", err)
	}
	if strings.Contains(h.logs.String(), "cli: command failed") {
		t.Fatalf("a failing status was routed to the command-failure logger: %s", h.logs)
	}
}

// TestStatusReportsInaccessibleStateDB covers the diagnostic: a state.db that
// cannot be inspected is a real problem, not "no history yet".
func TestStatusReportsInaccessibleStateDB(t *testing.T) {
	h := newHarness(t)
	h.writeConfig(syncConfigOptions{
		jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
	}.render())

	// A regular file where the data directory belongs makes the state.db lookup
	// fail with ENOTDIR while the file itself does not exist.
	if err := os.MkdirAll(h.app.Dirs.DataDir, 0o700); err != nil {
		t.Fatalf("create data dir: %v", err)
	}
	if err := os.RemoveAll(h.app.Dirs.DataDir); err != nil {
		t.Fatalf("remove data dir: %v", err)
	}
	if err := os.WriteFile(h.app.Dirs.DataDir, []byte("not a directory"), 0o600); err != nil {
		t.Fatalf("write data dir placeholder: %v", err)
	}

	if code := h.execute("status"); code == exitSuccess {
		t.Fatalf("status exit code = %d, want a failure for an uninspectable state.db (stdout: %s)",
			code, h.stdout)
	}
	if !strings.Contains(h.stderr.String(), "state.db") {
		t.Fatalf("status stderr %q does not name state.db", h.stderr)
	}
	if strings.Contains(h.stdout.String(), "no state.db yet") {
		t.Fatalf("status stdout %q reported missing history for an uninspectable state.db", h.stdout)
	}
}

// TestStatusReadOnlyDataDir covers the read-only contract of status: an existing
// state.db inside a 0555 data directory is reported without creating -wal/-shm or
// failing on the write-protected directory.
func TestStatusReadOnlyDataDir(t *testing.T) {
	if os.PathSeparator == '\\' {
		// The cli package declares its own runtime type, so this file cannot
		// import package runtime; the path separator identifies Windows just as
		// well, and Windows has no POSIX read-only directory semantics.
		t.Skip("Windows has no POSIX read-only directory semantics")
	}
	h := newHarness(t)
	h.writeConfig(syncConfigOptions{
		jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
	}.render())

	if err := os.MkdirAll(h.app.Dirs.DataDir, 0o700); err != nil {
		t.Fatalf("create data dir: %v", err)
	}
	store, err := state.Open(h.app.Dirs.StateDBFile())
	if err != nil {
		t.Fatalf("open state.db: %v", err)
	}
	ctx := context.Background()
	now := time.Now()
	if err := store.RecordJobRun(ctx, state.JobRun{
		JobName: "docs", Strategy: "sync", StartedAt: now.Add(-time.Second), FinishedAt: now,
		Status: "success", FilesUploaded: 2,
	}); err != nil {
		t.Fatalf("seed job run: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close state.db: %v", err)
	}
	if err := os.Chmod(h.app.Dirs.DataDir, 0o555); err != nil {
		t.Fatalf("chmod data dir: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(h.app.Dirs.DataDir, 0o700) })

	if code := h.execute("status"); code != exitSuccess {
		t.Fatalf("status exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	if !strings.Contains(h.stdout.String(), "status success") {
		t.Fatalf("status stdout %q does not report the recorded run", h.stdout)
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		if _, statErr := os.Stat(h.app.Dirs.StateDBFile() + suffix); !os.IsNotExist(statErr) {
			t.Fatalf("status created %s in the data dir (stat err = %v)", suffix, statErr)
		}
	}
	if _, err := os.Stat(h.app.Dirs.LockFile()); !os.IsNotExist(err) {
		t.Fatalf("status created or touched sync.lock (stat err = %v)", err)
	}
}

// TestStatusWithoutStateDBExitsZero covers "no history yet": a fresh data
// directory is reported, never created, and exits 0.
func TestStatusWithoutStateDBExitsZero(t *testing.T) {
	h := newHarness(t)
	h.writeConfig(syncConfigOptions{
		jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
	}.render())

	if code := h.execute("status"); code != exitSuccess {
		t.Fatalf("status exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	if !strings.Contains(h.stdout.String(), "no history yet") {
		t.Fatalf("status stdout %q does not report the missing history", h.stdout)
	}
	if _, err := os.Stat(h.app.Dirs.DataDir); !os.IsNotExist(err) {
		t.Fatalf("status created the data directory (stat err = %v)", err)
	}
}

// TestStatusReportsVersion covers the build stamp: `status` prints the value the
// release build injects with -ldflags, and an unstamped build says development
// instead of hiding the fact.
func TestStatusReportsVersion(t *testing.T) {
	previous := version
	t.Cleanup(func() { version = previous })

	cases := map[string]string{
		"injected":    "v9.9.9-test",
		"development": "development",
	}
	for name, stamp := range cases {
		t.Run(name, func(t *testing.T) {
			version = stamp
			h := newHarness(t)
			if code := h.execute("status"); code != exitSuccess {
				t.Fatalf("status exit code = %d, want 0 (stderr: %s)", code, h.stderr)
			}
			if want := "version:     " + stamp; !strings.Contains(h.stdout.String(), want) {
				t.Fatalf("status stdout %q is missing %q", h.stdout.String(), want)
			}
		})
	}
}
