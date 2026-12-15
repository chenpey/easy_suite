package engine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/state"
)

// TestMultiJobIsolation covers the multi-job isolation rule of the design: one
// tripped circuit breaker must not block the following independent jobs, and
// every job still gets its own job_runs row.
func TestMultiJobIsolation(t *testing.T) {
	root := t.TempDir()
	docsDir := filepath.Join(root, "docs")
	mirrorDir := filepath.Join(root, "mirror")
	snapshotDir := filepath.Join(root, "snapshots")
	writeTestFile(t, docsDir, "report.txt", "report")
	writeTestFile(t, mirrorDir, "keep.txt", "keep")
	writeTestFile(t, snapshotDir, "data.csv", "1,2,3")

	harness := newHarness(t,
		syncJob("docs", docsDir, "/docs", false),
		syncJob("mirror", mirrorDir, "/mirror", true),
		archiveJob("snapshots", snapshotDir, "/snapshots", intPtr(14)),
	)
	harness.cfg.Security.MaxDeleteCount = 1
	harness.cfg.Security.MaxDeleteRatio = 1.0

	mirrorID := harness.drive.ensurePath(t, "/mirror")
	harness.drive.addFile(t, mirrorID, "keep.txt", "keep")
	harness.drive.addFile(t, mirrorID, "extra-1.txt", "x")
	harness.drive.addFile(t, mirrorID, "extra-2.txt", "x")

	summary, err := harness.run(RunOptions{})
	if !errors.Is(err, ErrCircuitBreakerTripped) {
		t.Fatalf("Run error = %v, want ErrCircuitBreakerTripped", err)
	}
	if len(summary.Jobs) != 3 {
		t.Fatalf("job summaries = %d, want 3", len(summary.Jobs))
	}
	wantStatuses := map[string]string{
		"docs":      statusSuccess,
		"mirror":    statusAbortedCircuitBreaker,
		"snapshots": statusSuccess,
	}
	for _, job := range summary.Jobs {
		want := wantStatuses[job.JobName]
		if job.Status != want {
			t.Fatalf("job %s status = %q, want %q", job.JobName, job.Status, want)
		}
		if run := harness.lastRun(job.JobName); run.Status != want {
			t.Fatalf("job_runs.status of %s = %q, want %q", job.JobName, run.Status, want)
		}
	}

	docsFolder, found := harness.drive.findPath("/docs")
	if !found {
		t.Fatal("the job after the tripped breaker never ran: /docs is missing")
	}
	if harness.drive.childByName(docsFolder, "report.txt") == nil {
		t.Fatal("job docs did not upload report.txt")
	}
	snapshotsFolder, found := harness.drive.findPath("/snapshots")
	if !found {
		t.Fatal("the job after the tripped breaker never ran: /snapshots is missing")
	}
	if snapshots := harness.drive.jobSnapshots(snapshotsFolder, "snapshots"); len(snapshots) != 1 {
		t.Fatalf("cloud snapshots = %d, want 1", len(snapshots))
	}
	if harness.drive.childByName(mirrorID, "extra-1.txt") == nil {
		t.Fatal("the breaker must leave the extra cloud files untouched")
	}
}

// TestRemoteDirChangeResetsLocalState covers §8.3: a changed remote_dir resets
// the local binding and aborts the pending sessions, while the old cloud
// directory is left untouched.
func TestRemoteDirChangeResetsLocalState(t *testing.T) {
	t.Run("sync", func(t *testing.T) {
		localDir := t.TempDir()
		writeTestFile(t, localDir, "a.txt", "alpha")

		harness := newHarness(t, syncJob("docs", localDir, "/old", false))
		if _, err := harness.run(RunOptions{}); err != nil {
			t.Fatalf("first run: %v", err)
		}
		oldFolder, found := harness.drive.findPath("/old")
		if !found {
			t.Fatal("/old was not created")
		}
		if harness.syncRows("docs") != 1 {
			t.Fatalf("sync_state rows = %d, want 1", harness.syncRows("docs"))
		}
		seedPendingSession(t, harness, "docs", "a.txt")

		harness.cfg.Jobs[0].RemoteDir = "/new"
		if _, err := harness.run(RunOptions{}); err != nil {
			t.Fatalf("run after remote_dir change: %v", err)
		}

		if harness.drive.childByName(oldFolder, "a.txt") == nil {
			t.Fatal("the old cloud directory lost its file; a remote_dir change must never delete cloud data")
		}
		if len(harness.drive.trashedIDs) != 0 {
			t.Fatalf("trashed %v, want nothing", harness.drive.trashedIDs)
		}
		if rows := harness.sessionRows("docs"); len(rows) != 0 {
			t.Fatalf("upload_sessions rows = %d, want 0 after the reset", len(rows))
		}
		if len(harness.drive.abortedSessions) == 0 {
			t.Fatal("the pending session of the old remote_dir was not aborted")
		}
		newFolder, found := harness.drive.findPath("/new")
		if !found {
			t.Fatal("/new was not created")
		}
		if harness.drive.childByName(newFolder, "a.txt") == nil {
			t.Fatal("the file was not uploaded to the new remote_dir")
		}
		if rows := harness.syncRows("docs"); rows != 1 {
			t.Fatalf("sync_state rows = %d, want 1 (rebuilt baseline)", rows)
		}
		bound, recorded, err := harness.store.GetJobRemoteDir(context.Background(), "docs")
		if err != nil || !recorded || bound != "/new" {
			t.Fatalf("job_meta remote_dir = %q recorded=%t err=%v, want /new", bound, recorded, err)
		}
	})

	t.Run("archive", func(t *testing.T) {
		localDir := t.TempDir()
		writeTestFile(t, localDir, "data.csv", "1,2,3")

		harness := newHarness(t, archiveJob("snapshots", localDir, "/old", intPtr(14)))
		if _, err := harness.run(RunOptions{}); err != nil {
			t.Fatalf("first run: %v", err)
		}
		oldFolder, found := harness.drive.findPath("/old")
		if !found {
			t.Fatal("/old was not created")
		}
		oldSnapshots := harness.drive.jobSnapshots(oldFolder, "snapshots")
		if len(oldSnapshots) != 1 {
			t.Fatalf("old snapshots = %d, want 1", len(oldSnapshots))
		}
		seedPendingSession(t, harness, "snapshots", oldSnapshots[0].Name)

		harness.cfg.Jobs[0].RemoteDir = "/new"
		if _, err := harness.run(RunOptions{}); err != nil {
			t.Fatalf("run after remote_dir change: %v", err)
		}

		if harness.drive.childByName(oldFolder, oldSnapshots[0].Name) == nil {
			t.Fatal("the old cloud snapshot was removed by a remote_dir change")
		}
		if len(harness.drive.trashedIDs) != 0 {
			t.Fatalf("trashed %v, want nothing", harness.drive.trashedIDs)
		}
		if rows := harness.sessionRows("snapshots"); len(rows) != 0 {
			t.Fatalf("upload_sessions rows = %d, want 0 after the reset", len(rows))
		}
		if len(harness.drive.abortedSessions) == 0 {
			t.Fatal("the pending archive session of the old remote_dir was not aborted")
		}
		newFolder, found := harness.drive.findPath("/new")
		if !found {
			t.Fatal("/new was not created")
		}
		if snapshots := harness.drive.jobSnapshots(newFolder, "snapshots"); len(snapshots) != 1 {
			t.Fatalf("new snapshots = %d, want 1", len(snapshots))
		}
	})
}

// TestLocalDirStrictlyReadOnly covers AC-14: sync and archive both leave a 0555
// source tree byte-for-byte and timestamp-identical.
func TestLocalDirStrictlyReadOnly(t *testing.T) {
	t.Run("sync", func(t *testing.T) {
		localDir := t.TempDir()
		writeTestFile(t, localDir, "a.txt", "alpha")
		writeTestFile(t, localDir, "nested/b.txt", "beta")
		makeTreeReadOnly(t, localDir)
		before := snapshotTree(t, localDir)

		harness := newHarness(t, syncJob("docs", localDir, "/docs", true))
		if _, err := harness.run(RunOptions{}); err != nil {
			t.Fatalf("sync run on a read-only tree: %v", err)
		}
		assertTreeUnchanged(t, localDir, before)
	})

	t.Run("archive", func(t *testing.T) {
		localDir := t.TempDir()
		writeTestFile(t, localDir, "a.txt", "alpha")
		writeTestFile(t, localDir, "nested/b.txt", "beta")
		makeTreeReadOnly(t, localDir)
		before := snapshotTree(t, localDir)

		harness := newHarness(t, archiveJob("snapshots", localDir, "/snapshots", intPtr(14)))
		if _, err := harness.run(RunOptions{}); err != nil {
			t.Fatalf("archive run on a read-only tree: %v", err)
		}
		assertTreeUnchanged(t, localDir, before)
	})
}

// TestCheckCircuitBreakerThresholds pins the guard arithmetic: both limits are
// exclusive and 0 disables a limit.
func TestCheckCircuitBreakerThresholds(t *testing.T) {
	cases := []struct {
		name     string
		deletes  int
		total    int
		maxCount int
		maxRatio float64
		tripped  bool
	}{
		{name: "count at threshold", deletes: 5, total: 100, maxCount: 5, maxRatio: 0, tripped: false},
		{name: "count above threshold", deletes: 6, total: 100, maxCount: 5, maxRatio: 0, tripped: true},
		{name: "count limit disabled", deletes: 500, total: 1000, maxCount: 0, maxRatio: 0, tripped: false},
		{name: "ratio exactly at threshold", deletes: 10, total: 100, maxCount: 0, maxRatio: 0.10, tripped: false},
		{name: "ratio above threshold", deletes: 11, total: 100, maxCount: 0, maxRatio: 0.10, tripped: true},
		{name: "ratio ignored without remote files", deletes: 1, total: 0, maxCount: 0, maxRatio: 0.10, tripped: false},
		{name: "ratio limit disabled", deletes: 10, total: 10, maxCount: 0, maxRatio: 0, tripped: false},
		{name: "no deletions", deletes: 0, total: 0, maxCount: 1, maxRatio: 0.10, tripped: false},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			err := CheckCircuitBreaker(testCase.deletes, testCase.total, testCase.maxCount, testCase.maxRatio)
			if testCase.tripped && !errors.Is(err, ErrCircuitBreakerTripped) {
				t.Fatalf("CheckCircuitBreaker = %v, want ErrCircuitBreakerTripped", err)
			}
			if !testCase.tripped && err != nil {
				t.Fatalf("CheckCircuitBreaker = %v, want nil", err)
			}
		})
	}
}

// TestRunJobSelection covers the --job contract: an unknown or disabled job is
// an error, and a disabled job never runs in a full cycle.
func TestRunJobSelection(t *testing.T) {
	localDir := t.TempDir()
	writeTestFile(t, localDir, "a.txt", "alpha")
	disabled := false
	disabledJob := syncJob("disabled", localDir, "/disabled", false)
	disabledJob.Enabled = &disabled

	harness := newHarness(t, syncJob("docs", localDir, "/docs", false), disabledJob)

	if _, err := harness.run(RunOptions{}); err != nil {
		t.Fatalf("full run: %v", err)
	}
	if writes := harness.drive.writes(); writes == 0 {
		t.Fatal("the enabled job did not upload anything")
	}
	if len(harness.drive.trashedIDs) != 0 {
		t.Fatalf("trashed %v, want nothing", harness.drive.trashedIDs)
	}

	if _, err := harness.run(RunOptions{JobFilter: "missing"}); !errors.Is(err, ErrJobNotFound) {
		t.Fatalf("Run error = %v, want ErrJobNotFound", err)
	}
	if _, err := harness.run(RunOptions{JobFilter: "disabled"}); !errors.Is(err, ErrJobNotFound) {
		t.Fatalf("Run error for a disabled job = %v, want ErrJobNotFound", err)
	}
	if _, found := harness.drive.findPath("/disabled"); found {
		t.Fatal("a disabled job ran and created /disabled")
	}
}

// setSteppingClock makes the harness clock advance one second per call so the
// lifecycle log carries a non-zero duration.
func setSteppingClock(harness *testHarness) {
	base := harness.clock
	calls := 0
	harness.engine.clock = func() time.Time {
		calls++
		return base.Add(time.Duration(calls-1) * time.Second)
	}
}

// assertLifecycleLog checks that one job emitted a started line and exactly one
// terminal line, in that order, with the requested level and message.
func assertLifecycleLog(t *testing.T, logs, terminalLevel, terminalMsg string) string {
	t.Helper()
	started := `msg="engine: job started"`
	terminal := `msg="` + terminalMsg + `"`
	if !strings.Contains(logs, started) {
		t.Fatalf("logs do not contain %s:\n%s", started, logs)
	}
	if !strings.Contains(logs, terminal) {
		t.Fatalf("logs do not contain %s:\n%s", terminal, logs)
	}
	if !strings.Contains(logs, "level="+terminalLevel) {
		t.Fatalf("logs do not record level=%s:\n%s", terminalLevel, logs)
	}
	if strings.Index(logs, started) > strings.Index(logs, terminal) {
		t.Fatalf("job started was logged after %s:\n%s", terminalMsg, logs)
	}
	if got := strings.Count(logs, terminal); got != 1 {
		t.Fatalf("terminal log %s appears %d times, want 1:\n%s", terminalMsg, got, logs)
	}
	return terminal
}

// TestRunJobLifecycleLogs covers AC-L8 item 2: every job records started and
// one terminal line (finished / interrupted / finished with error) carrying the
// counters, duration and, on failure, the error.
func TestRunJobLifecycleLogs(t *testing.T) {
	t.Run("success", func(t *testing.T) {
		localDir := t.TempDir()
		writeTestFile(t, localDir, "a.txt", "alpha")
		harness := newHarness(t, syncJob("docs", localDir, "/docs", false))
		setSteppingClock(harness)

		if _, err := harness.run(RunOptions{}); err != nil {
			t.Fatalf("run: %v", err)
		}
		logs := harness.logs.String()
		assertLifecycleLog(t, logs, "INFO", "engine: job finished")
		for _, want := range []string{
			"job=docs", "strategy=sync", "remote_dir=/docs", "dry_run=false",
			"status=success", "uploaded=1", "skipped=0", "trashed=0", "bytes=5",
			"duration=1s",
		} {
			if !strings.Contains(logs, want) {
				t.Fatalf("success logs are missing %q:\n%s", want, logs)
			}
		}
		if strings.Contains(logs, "job interrupted") || strings.Contains(logs, "job finished with error") {
			t.Fatalf("success logs contain a failure terminal line:\n%s", logs)
		}
	})

	t.Run("dry run", func(t *testing.T) {
		localDir := t.TempDir()
		writeTestFile(t, localDir, "a.txt", "alpha")
		harness := newHarness(t, syncJob("docs", localDir, "/docs", false))
		setSteppingClock(harness)

		if _, err := harness.run(RunOptions{DryRun: true}); err != nil {
			t.Fatalf("dry run: %v", err)
		}
		logs := harness.logs.String()
		assertLifecycleLog(t, logs, "INFO", "engine: job finished")
		for _, want := range []string{"dry_run=true", "status=dry_run", "uploaded=0", "duration=1s"} {
			if !strings.Contains(logs, want) {
				t.Fatalf("dry-run logs are missing %q:\n%s", want, logs)
			}
		}
		if strings.Contains(logs, `remote_dir=/docs`) == false {
			t.Fatalf("dry-run logs are missing remote_dir:\n%s", logs)
		}
	})

	t.Run("interrupted", func(t *testing.T) {
		localDir := t.TempDir()
		writeTestFile(t, localDir, "big.dat", strings.Repeat("gsync-", 2048))
		harness := newHarness(t, archiveJob("snapshots", localDir, "/backups", intPtr(14)))
		setSteppingClock(harness)
		harness.drive.interruptNextUpload = true

		summary, err := harness.run(RunOptions{})
		if err == nil {
			t.Fatal("interrupted run returned no error")
		}
		if summary.Jobs[0].Status != statusInterrupted {
			t.Fatalf("summary status = %q, want %q", summary.Jobs[0].Status, statusInterrupted)
		}
		logs := harness.logs.String()
		assertLifecycleLog(t, logs, "WARN", "engine: job interrupted")
		for _, want := range []string{
			"job=snapshots", "strategy=archive", "status=interrupted",
			"duration=2s", "error=", "interrupted",
		} {
			if !strings.Contains(logs, want) {
				t.Fatalf("interrupted logs are missing %q:\n%s", want, logs)
			}
		}
		if strings.Contains(logs, `msg="engine: job finished"`) {
			t.Fatalf("interrupted run also logged a success terminal line:\n%s", logs)
		}
	})

	t.Run("missing local_dir", func(t *testing.T) {
		missing := filepath.Join(t.TempDir(), "not-mounted")
		harness := newHarness(t, syncJob("docs", missing, "/docs", false))
		setSteppingClock(harness)

		if _, err := harness.run(RunOptions{}); err == nil {
			t.Fatal("run with a missing local_dir returned no error")
		}
		logs := harness.logs.String()
		assertLifecycleLog(t, logs, "ERROR", "engine: job finished with error")
		for _, want := range []string{"status=failed", "duration=1s", "error=", "local_dir"} {
			if !strings.Contains(logs, want) {
				t.Fatalf("failure logs are missing %q:\n%s", want, logs)
			}
		}
	})

	t.Run("circuit breaker", func(t *testing.T) {
		localDir := t.TempDir()
		writeTestFile(t, localDir, "keep.txt", "keep")
		harness := newHarness(t, syncJob("docs", localDir, "/docs", true))
		harness.cfg.Security.MaxDeleteCount = 1
		harness.cfg.Security.MaxDeleteRatio = 1.0
		setSteppingClock(harness)
		docsID := harness.drive.ensurePath(t, "/docs")
		harness.drive.addFile(t, docsID, "keep.txt", "keep")
		harness.drive.addFile(t, docsID, "extra-1.txt", "x")
		harness.drive.addFile(t, docsID, "extra-2.txt", "y")

		if _, err := harness.run(RunOptions{}); !errors.Is(err, ErrCircuitBreakerTripped) {
			t.Fatalf("run error = %v, want ErrCircuitBreakerTripped", err)
		}
		logs := harness.logs.String()
		assertLifecycleLog(t, logs, "ERROR", "engine: job finished with error")
		for _, want := range []string{"status=aborted_circuit_breaker", "error=", "circuit breaker"} {
			if !strings.Contains(logs, want) {
				t.Fatalf("circuit-breaker logs are missing %q:\n%s", want, logs)
			}
		}
	})
}

// seedPendingSession records an unfinished resumable session so a test can prove
// it is aborted and cleared on a remote_dir change.
func seedPendingSession(t *testing.T, harness *testHarness, jobName, relPath string) {
	t.Helper()
	if err := harness.store.UpsertUploadSession(context.Background(), state.UploadSession{
		JobName:    jobName,
		RelPath:    relPath,
		SessionURI: "session://" + jobName + "/" + relPath,
		LocalMtime: time.Now().UnixNano(),
		LocalSize:  42,
		CreatedAt:  time.Now(),
	}); err != nil {
		t.Fatalf("seed upload session: %v", err)
	}
}

// makeTreeReadOnly removes every write permission below root and restores it
// after the test so TempDir cleanup can still delete the tree.
func makeTreeReadOnly(t *testing.T, root string) {
	t.Helper()
	err := filepath.Walk(root, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if info.IsDir() {
			return os.Chmod(path, 0o555)
		}
		return os.Chmod(path, 0o444)
	})
	if err != nil {
		t.Fatalf("make %s read-only: %v", root, err)
	}
	t.Cleanup(func() {
		_ = filepath.Walk(root, func(path string, info os.FileInfo, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if info.IsDir() {
				return os.Chmod(path, 0o755)
			}
			return os.Chmod(path, 0o644)
		})
	})
}

// assertTreeUnchanged fails when a run modified the source tree.
func assertTreeUnchanged(t *testing.T, localDir string, before map[string]string) {
	t.Helper()
	after := snapshotTree(t, localDir)
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("local_dir changed during the run:\nbefore=%v\nafter=%v", before, after)
	}
}
