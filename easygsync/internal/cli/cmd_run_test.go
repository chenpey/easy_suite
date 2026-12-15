package cli

import (
	"context"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/lock"
	"github.com/chenpey/easy_suite/easygsync/internal/state"
)

// assertCommandFailureLogged covers AC-L8 item 1: a failed non-status command
// records cli: command failed with command, exit_code and error.
func assertCommandFailureLogged(t *testing.T, h *cliHarness, command string, exitCode int, errorFragment string) {
	t.Helper()
	logs := h.logs.String()
	for _, want := range []string{
		`msg="cli: command failed"`,
		"level=ERROR",
		`command="` + command + `"`,
		"exit_code=" + strconv.Itoa(exitCode),
		"error=",
	} {
		if !strings.Contains(logs, want) {
			t.Fatalf("logs are missing %q:\n%s", want, logs)
		}
	}
	if !strings.Contains(logs, errorFragment) {
		t.Fatalf("logs do not carry the failure reason %q:\n%s", errorFragment, logs)
	}
}

// prepareRunFixture writes credentials, a keyring token, one local file and the
// config.toml described by opts.
func (h *cliHarness) prepareRunFixture(opts syncConfigOptions) {
	h.t.Helper()
	h.writeCredentials("test-client-id", "test-client-secret")
	h.seedToken("access-token-run", "refresh-token-run")
	h.writeLocalFile(opts.localDir, "keep.txt", "payload")
	h.writeConfig(opts.render())
}

// seedBackupsFolder creates remote_dir /Backups with the given cloud-only files.
func seedBackupsFolder(h *cliHarness, cloudFiles map[string]string) {
	h.t.Helper()
	folder := h.drive.addFolder("Backups", fakeRootID)
	for name, content := range cloudFiles {
		h.drive.addFile(name, folder, content)
	}
}

// jobStats opens state.db after a command finished and returns the counters.
func jobStats(t *testing.T, dbPath, jobName string) *state.JobStats {
	t.Helper()
	store, err := state.Open(dbPath)
	if err != nil {
		t.Fatalf("open state.db: %v", err)
	}
	defer store.Close()
	stats, err := store.GetJobStats(context.Background(), jobName)
	if err != nil {
		t.Fatalf("read job stats: %v", err)
	}
	return stats
}

// TestDryRunZeroCloudWrites covers AC-07 at the CLI boundary for both the flag
// and the config switch: a dry run enumerates the cloud but writes nothing.
func TestDryRunZeroCloudWrites(t *testing.T) {
	cases := []struct {
		name string
		args []string
		opts syncConfigOptions
	}{
		{
			name: "flag",
			args: []string{"run", "--dry-run"},
		},
		{
			name: "config",
			args: []string{"run"},
			opts: syncConfigOptions{dryRun: true},
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			h := newHarness(t)
			opts := syncConfigOptions{
				jobName:     "docs",
				localDir:    h.localDir(),
				remoteDir:   "/Backups",
				exclude:     []string{"*.tmp"},
				deleteExtra: true,
				dryRun:      testCase.opts.dryRun,
				maxDeletes:  100,
				deleteRatio: 1.0,
			}
			h.prepareRunFixture(opts)
			seedBackupsFolder(h, map[string]string{"extra.bin": "cloud-only", "old.tmp": "excluded-cloud"})

			if code := h.execute(testCase.args...); code != exitSuccess {
				t.Fatalf("dry run exit code = %d, want 0 (stderr: %s)", code, h.stderr)
			}
			if got := h.drive.writeAttempts(); got != 0 {
				t.Fatalf("dry run issued %d cloud write request(s), want 0", got)
			}
			if h.drive.requestCount() == 0 {
				t.Fatalf("dry run issued no read request, so the plan was never computed")
			}
			out := h.stdout.String()
			if !strings.Contains(out, "DRY-RUN sync job \"docs\"") {
				t.Fatalf("dry run stdout %q does not print the plan", out)
			}
			if !strings.Contains(out, "[DELETE (excluded)] old.tmp") {
				t.Fatalf("dry run stdout %q does not mark the excluded cloud file", out)
			}
			if !strings.Contains(out, "[DELETE] extra.bin") {
				t.Fatalf("dry run stdout %q does not list the missing file", out)
			}
			if !strings.Contains(out, "job docs (sync): dry_run") {
				t.Fatalf("dry run stdout %q does not report the job outcome", out)
			}

			stats := jobStats(t, h.app.Dirs.StateDBFile(), "docs")
			if stats.TrackedFiles != 0 || stats.PendingResumes != 0 {
				t.Fatalf("dry run changed state.db: tracked=%d pending=%d", stats.TrackedFiles, stats.PendingResumes)
			}
			if stats.LastRun == nil || stats.LastRun.Status != "dry_run" {
				t.Fatalf("last job run = %+v, want status dry_run", stats.LastRun)
			}
		})
	}
}

// TestReentrantLockSkip covers AC-12 item 1: a held sync.lock makes `run` exit 6
// without issuing a single cloud request.
func TestReentrantLockSkip(t *testing.T) {
	h := newHarness(t)
	h.prepareRunFixture(syncConfigOptions{
		jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
	})
	if err := os.MkdirAll(h.app.Dirs.DataDir, 0o700); err != nil {
		t.Fatalf("create data dir: %v", err)
	}
	holder := lock.NewFileLock(h.app.Dirs.LockFile())
	held, err := holder.TryLock()
	if err != nil || !held {
		t.Fatalf("hold sync.lock: held=%t err=%v", held, err)
	}
	defer holder.Unlock()

	if code := h.execute("run"); code != exitLockBusy {
		t.Fatalf("run exit code = %d, want 6 (stderr: %s)", code, h.stderr)
	}
	if got := h.drive.requestCount(); got != 0 {
		t.Fatalf("a lock conflict issued %d cloud request(s), want 0", got)
	}
	if !strings.Contains(h.stderr.String(), "another gsync process holds") {
		t.Fatalf("run stderr %q does not explain the lock conflict", h.stderr)
	}
	assertCommandFailureLogged(t, h, "gsync run", exitLockBusy, "another gsync process holds")
}

// TestLockConflictPrecedesConfigValidation covers the documented run order: the
// non-blocking lock is taken before config.toml is validated, so a held lock
// reports exit code 6 even while the configuration is being edited or broken.
func TestLockConflictPrecedesConfigValidation(t *testing.T) {
	h := newHarness(t)
	h.writeConfig("version = 1\n\n[security]\nchunk_size_mb = 0.3\n\n[[jobs]]\nname = \"docs\"\n" +
		"local_dir = \"/tmp/gsync-cli-test\"\nremote_dir = \"/Backups\"\nstrategy = \"sync\"\n")
	if err := os.MkdirAll(h.app.Dirs.DataDir, 0o700); err != nil {
		t.Fatalf("create data dir: %v", err)
	}
	holder := lock.NewFileLock(h.app.Dirs.LockFile())
	held, err := holder.TryLock()
	if err != nil || !held {
		t.Fatalf("hold sync.lock: held=%t err=%v", held, err)
	}
	defer holder.Unlock()

	if code := h.execute("run"); code != exitLockBusy {
		t.Fatalf("run exit code = %d, want 6 (stderr: %s)", code, h.stderr)
	}
	if got := h.drive.requestCount(); got != 0 {
		t.Fatalf("a lock conflict issued %d cloud request(s), want 0", got)
	}
}

// TestRunCircuitBreakerExitCode covers AC-03/AC-04 at the CLI boundary: the
// guard aborts before any cloud write and maps to exit code 3.
func TestRunCircuitBreakerExitCode(t *testing.T) {
	h := newHarness(t)
	h.prepareRunFixture(syncConfigOptions{
		jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups",
		deleteExtra: true, maxDeletes: 1, deleteRatio: 1.0,
	})
	seedBackupsFolder(h, map[string]string{"gone-1.bin": "a", "gone-2.bin": "b"})

	if code := h.execute("run"); code != exitCircuitBreaker {
		t.Fatalf("run exit code = %d, want 3 (stderr: %s)", code, h.stderr)
	}
	if got := h.drive.writeAttempts(); got != 0 {
		t.Fatalf("a tripped circuit breaker issued %d cloud write request(s), want 0", got)
	}
	if !strings.Contains(h.stderr.String(), "circuit breaker") {
		t.Fatalf("run stderr %q does not report the circuit breaker", h.stderr)
	}
	assertCommandFailureLogged(t, h, "gsync run", exitCircuitBreaker, "circuit breaker")
	stats := jobStats(t, h.app.Dirs.StateDBFile(), "docs")
	if stats.LastRun == nil || stats.LastRun.Status != "aborted_circuit_breaker" {
		t.Fatalf("last job run = %+v, want status aborted_circuit_breaker", stats.LastRun)
	}
}

// TestRunConfigErrorsExitCode covers AC-01 at the CLI boundary plus the missing
// config.toml case.
func TestRunConfigErrorsExitCode(t *testing.T) {
	t.Run("invalid config", func(t *testing.T) {
		h := newHarness(t)
		h.writeConfig("version = 1\n\n[security]\nchunk_size_mb = 0.3\n\n[[jobs]]\nname = \"docs\"\n" +
			"local_dir = \"/tmp/gsync-cli-test\"\nremote_dir = \"/Backups\"\nstrategy = \"sync\"\n")
		if code := h.execute("run", "--dry-run"); code != exitConfig {
			t.Fatalf("run exit code = %d, want 2 (stderr: %s)", code, h.stderr)
		}
		if got := h.drive.requestCount(); got != 0 {
			t.Fatalf("an invalid config issued %d cloud request(s), want 0", got)
		}
		assertCommandFailureLogged(t, h, "gsync run", exitConfig, "invalid configuration")
	})

	t.Run("local_dir contains the gsync data directory", func(t *testing.T) {
		h := newHarness(t)
		// The harness keeps its data directory inside the temporary root, so a
		// local_dir at the root would back up state.db, token.enc and the staging
		// directory.
		rootDir := filepath.Dir(h.app.Dirs.DataDir)
		h.writeConfig(syncConfigOptions{
			jobName: "docs", localDir: rootDir, remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
		}.render())
		if code := h.execute("run", "--dry-run"); code != exitConfig {
			t.Fatalf("run with a local_dir containing the data dir exit code = %d, want 2 (stderr: %s)", code, h.stderr)
		}
		if !strings.Contains(h.stderr.String(), "local_dir") {
			t.Fatalf("run stderr %q does not name local_dir", h.stderr)
		}
		if got := h.drive.requestCount(); got != 0 {
			t.Fatalf("a rejected local_dir issued %d cloud request(s), want 0", got)
		}
	})

	t.Run("missing config", func(t *testing.T) {
		h := newHarness(t)
		if code := h.execute("run", "--dry-run"); code != exitConfig {
			t.Fatalf("run exit code = %d, want 2 (stderr: %s)", code, h.stderr)
		}
	})

	t.Run("cross OS local_dir", func(t *testing.T) {
		h := newHarness(t)
		localDir := `D:\data\stock_kline`
		if goruntime.GOOS == "windows" {
			localDir = `/data/stock_kline`
		}
		h.writeConfig(syncConfigOptions{
			jobName: "docs", localDir: localDir, remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
		}.render())
		if code := h.execute("run", "--dry-run"); code != exitConfig {
			t.Fatalf("run with a local_dir only absolute on another OS exit code = %d, want 2 (stderr: %s)", code, h.stderr)
		}
		if got := h.drive.requestCount(); got != 0 {
			t.Fatalf("an unusable local_dir issued %d cloud request(s), want 0", got)
		}
	})

	t.Run("unknown job", func(t *testing.T) {
		h := newHarness(t)
		h.prepareRunFixture(syncConfigOptions{
			jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
		})
		if code := h.execute("run", "--job", "nope", "--dry-run"); code != exitConfig {
			t.Fatalf("run --job nope exit code = %d, want 2 (stderr: %s)", code, h.stderr)
		}
		if got := h.drive.writeAttempts(); got != 0 {
			t.Fatalf("an unknown --job issued %d cloud write request(s), want 0", got)
		}
	})
}

// TestRunCredentialErrorsExitCode covers the credential half of exit code 4: no
// stored credential, a locked token.enc and a tampered token.enc.
func TestRunCredentialErrorsExitCode(t *testing.T) {
	t.Run("not logged in", func(t *testing.T) {
		h := newHarness(t)
		h.writeCredentials("test-client-id", "test-client-secret")
		h.writeLocalFile(h.localDir(), "keep.txt", "payload")
		h.writeConfig(syncConfigOptions{
			jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
		}.render())
		if code := h.execute("run"); code != exitAuth {
			t.Fatalf("run exit code = %d, want 4 (stderr: %s)", code, h.stderr)
		}
		if !strings.Contains(h.stderr.String(), "not logged in") {
			t.Fatalf("run stderr %q does not say the credential is missing", h.stderr)
		}
		if got := h.drive.requestCount(); got != 0 {
			t.Fatalf("a missing credential issued %d cloud request(s), want 0", got)
		}
		assertCommandFailureLogged(t, h, "gsync run", exitAuth, "not logged in")
	})

	t.Run("locked token.enc", func(t *testing.T) {
		h := newHarness(t)
		h.writeCredentials("test-client-id", "test-client-secret")
		h.prepareRunFixture(syncConfigOptions{
			jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
		})
		h.keyring.values = map[string]string{}
		h.writeTokenFile("not an encrypted token")
		if code := h.execute("run"); code != exitAuth {
			t.Fatalf("run exit code = %d, want 4 (stderr: %s)", code, h.stderr)
		}
		if !strings.Contains(h.stderr.String(), "master key") {
			t.Fatalf("run stderr %q does not mention the master key", h.stderr)
		}
	})

	t.Run("tampered token.enc", func(t *testing.T) {
		h := newHarness(t)
		h.writeCredentials("test-client-id", "test-client-secret")
		h.prepareRunFixture(syncConfigOptions{
			jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
		})
		h.keyring.values = map[string]string{}
		h.passphrase.value = "test-master-key"
		h.writeTokenFile("not an encrypted token")
		if code := h.execute("run"); code != exitAuth {
			t.Fatalf("run exit code = %d, want 4 (stderr: %s)", code, h.stderr)
		}
		if !strings.Contains(h.stderr.String(), "decrypt") {
			t.Fatalf("run stderr %q does not report the decrypt failure", h.stderr)
		}
	})
}

// TestRunExitCodeOnPersistedUnauthorized covers the credential half of exit code
// 4 when the token refresh succeeds but Drive keeps answering 401: the stored
// credential is dead, so `run` must stop with 4 instead of 1.
func TestRunExitCodeOnPersistedUnauthorized(t *testing.T) {
	h := newHarness(t)
	h.prepareRunFixture(syncConfigOptions{
		jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
	})
	h.drive.setUnauthorized(true)

	if code := h.execute("run"); code != exitAuth {
		t.Fatalf("run exit code = %d, want 4 (stderr: %s)", code, h.stderr)
	}
	stderr := h.stderr.String()
	if !strings.Contains(stderr, "gsync login") {
		t.Fatalf("run stderr %q does not tell the operator to log in again", stderr)
	}
	if got := h.drive.writeAttempts(); got != 0 {
		t.Fatalf("a dead credential issued %d cloud write request(s), want 0", got)
	}
}

// TestRunJobSelection checks that --job restricts the pass to the named job.
func TestRunJobSelection(t *testing.T) {
	h := newHarness(t)
	h.writeCredentials("test-client-id", "test-client-secret")
	h.seedToken("access-token-run", "refresh-token-run")
	h.writeLocalFile(h.localDir(), "keep.txt", "payload")
	h.writeConfig(twoJobConfig(h.localDir()))

	if code := h.execute("run", "--job", "snapshot", "--dry-run"); code != exitSuccess {
		t.Fatalf("run --job snapshot exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	out := h.stdout.String()
	if !strings.Contains(out, "job snapshot (archive): dry_run") {
		t.Fatalf("run --job snapshot stdout %q does not report the archive job", out)
	}
	if strings.Contains(out, "job docs (sync)") {
		t.Fatalf("run --job snapshot stdout %q also ran the sync job", out)
	}
}

// TestDaemonUsesServiceManagerRun covers AC-28 item 3 and the graceful-stop exit
// code: the daemon only starts through the service manager, and a stop signal
// that arrives before the first tick ends the process immediately.
func TestDaemonUsesServiceManagerRun(t *testing.T) {
	h := newHarness(t)
	h.prepareRunFixture(syncConfigOptions{
		jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
	})
	h.service.stopImmediately = true

	start := time.Now()
	code := h.execute("daemon")
	elapsed := time.Since(start)

	if code != exitSuccess {
		t.Fatalf("daemon exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	if got := h.service.runs(); got != 1 {
		t.Fatalf("RunInteractiveOrService calls = %d, want 1", got)
	}
	if elapsed > 5*time.Second {
		t.Fatalf("daemon took %v after a stop signal, it must not sleep out the interval", elapsed)
	}
	if got := h.drive.requestCount(); got != 0 {
		t.Fatalf("daemon issued %d cloud request(s) after being stopped, want 0", got)
	}

	// The credential preflight runs inside the service manager's run function.
	if h.keyring.gets == 0 {
		t.Fatalf("daemon never read the stored credential")
	}
}

// TestDaemonCredentialPreflight checks that a missing credential stops the
// daemon with exit code 4 instead of spinning forever.
func TestDaemonCredentialPreflight(t *testing.T) {
	h := newHarness(t)
	h.writeCredentials("test-client-id", "test-client-secret")
	h.writeLocalFile(h.localDir(), "keep.txt", "payload")
	h.writeConfig(syncConfigOptions{
		jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
	}.render())

	if code := h.execute("daemon"); code != exitAuth {
		t.Fatalf("daemon exit code = %d, want 4 (stderr: %s)", code, h.stderr)
	}
	if got := h.service.runs(); got != 1 {
		t.Fatalf("RunInteractiveOrService calls = %d, want 1", got)
	}
}

// TestUsageErrorsExitCode keeps typos in the configuration-or-arguments class
// (exit code 2) instead of the generic failure class.
func TestUsageErrorsExitCode(t *testing.T) {
	t.Run("unexpected argument", func(t *testing.T) {
		h := newHarness(t)
		if code := h.execute("run", "extra"); code != exitConfig {
			t.Fatalf("run extra exit code = %d, want 2 (stderr: %s)", code, h.stderr)
		}
		if !strings.Contains(h.stderr.String(), "takes no arguments") {
			t.Fatalf("run extra stderr %q does not explain the extra argument", h.stderr)
		}
	})

	t.Run("unknown flag", func(t *testing.T) {
		h := newHarness(t)
		if code := h.execute("run", "--nope"); code != exitConfig {
			t.Fatalf("run --nope exit code = %d, want 2 (stderr: %s)", code, h.stderr)
		}
		if !strings.Contains(h.stderr.String(), "unknown flag") {
			t.Fatalf("run --nope stderr %q does not explain the unknown flag", h.stderr)
		}
	})
}
