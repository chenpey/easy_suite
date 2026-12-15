package engine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/scanner"
)

// TestSyncCircuitBreakerCount covers AC-03: a planned deletion count above
// max_delete_count aborts the job before any cloud write.
func TestSyncCircuitBreakerCount(t *testing.T) {
	localDir := t.TempDir()
	writeTestFile(t, localDir, "keep-a.txt", "alpha")
	writeTestFile(t, localDir, "keep-b.txt", "beta")

	harness := newHarness(t, syncJob("mirror", localDir, "/backups", true))
	harness.cfg.Security.MaxDeleteCount = 2
	harness.cfg.Security.MaxDeleteRatio = 1.0

	remoteDirID := harness.drive.ensurePath(t, "/backups")
	harness.drive.addFile(t, remoteDirID, "keep-a.txt", "alpha")
	harness.drive.addFile(t, remoteDirID, "keep-b.txt", "beta")
	for _, name := range []string{"extra-1.txt", "extra-2.txt", "extra-3.txt"} {
		harness.drive.addFile(t, remoteDirID, name, name)
	}

	summary, err := harness.run(RunOptions{})
	if !errors.Is(err, ErrCircuitBreakerTripped) {
		t.Fatalf("Run error = %v, want ErrCircuitBreakerTripped", err)
	}
	if writes := harness.drive.writes(); writes != 0 {
		t.Fatalf("cloud writes = %d, want 0 (guard precedes every write)", writes)
	}
	if len(summary.Jobs) != 1 {
		t.Fatalf("job summaries = %d, want 1", len(summary.Jobs))
	}
	if summary.Jobs[0].Status != statusAbortedCircuitBreaker {
		t.Fatalf("summary status = %q, want %q", summary.Jobs[0].Status, statusAbortedCircuitBreaker)
	}
	if run := harness.lastRun("mirror"); run.Status != statusAbortedCircuitBreaker {
		t.Fatalf("job_runs.status = %q, want %q", run.Status, statusAbortedCircuitBreaker)
	}
	if rows := harness.syncRows("mirror"); rows != 0 {
		t.Fatalf("sync_state rows = %d, want 0", rows)
	}
	if trashed := harness.drive.trashedIDs; len(trashed) != 0 {
		t.Fatalf("trashed %v, want nothing", trashed)
	}
}

// TestSyncCircuitBreakerRatio covers AC-04: 2 deletions out of 10 cloud files is
// 20%, above max_delete_ratio = 0.10.
func TestSyncCircuitBreakerRatio(t *testing.T) {
	localDir := t.TempDir()
	harness := newHarness(t, syncJob("mirror", localDir, "/backups", true))
	harness.cfg.Security.MaxDeleteCount = 100
	harness.cfg.Security.MaxDeleteRatio = 0.10

	remoteDirID := harness.drive.ensurePath(t, "/backups")
	names := []string{"f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10"}
	for _, name := range names {
		harness.drive.addFile(t, remoteDirID, name, name)
	}
	// Eight stay, two are planned for deletion.
	for _, name := range names[:8] {
		writeTestFile(t, localDir, name, name)
	}

	_, err := harness.run(RunOptions{})
	if !errors.Is(err, ErrCircuitBreakerTripped) {
		t.Fatalf("Run error = %v, want ErrCircuitBreakerTripped", err)
	}
	if writes := harness.drive.writes(); writes != 0 {
		t.Fatalf("cloud writes = %d, want 0", writes)
	}
	if run := harness.lastRun("mirror"); run.Status != statusAbortedCircuitBreaker {
		t.Fatalf("job_runs.status = %q, want %q", run.Status, statusAbortedCircuitBreaker)
	}
}

// TestSyncIncrementalAndAdopt covers AC-16: unchanged files upload nothing, an
// mtime-only change refreshes sync_state, and a missing state.db is rebuilt by
// adopting identical cloud files or by patching differing ones in place.
func TestSyncIncrementalAndAdopt(t *testing.T) {
	localDir := t.TempDir()
	writeTestFile(t, localDir, "alpha.txt", "alpha content")
	writeTestFile(t, localDir, "nested/beta.txt", "beta content")

	harness := newHarness(t, syncJob("docs", localDir, "/backups", false))
	if _, err := harness.run(RunOptions{}); err != nil {
		t.Fatalf("first run: %v", err)
	}
	_, uploads, _, _, _ := harness.drive.counters()
	if uploads != 2 {
		t.Fatalf("first run uploads = %d, want 2", uploads)
	}
	if rows := harness.syncRows("docs"); rows != 2 {
		t.Fatalf("sync_state rows = %d, want 2", rows)
	}

	// 1. Unchanged files: zero uploads.
	if _, err := harness.run(RunOptions{}); err != nil {
		t.Fatalf("second run: %v", err)
	}
	_, uploadsAgain, _, _, _ := harness.drive.counters()
	if uploadsAgain != uploads {
		t.Fatalf("unchanged rerun uploads = %d, want %d", uploadsAgain, uploads)
	}

	// 2. mtime-only change: still zero uploads, sync_state mtime refreshed.
	alphaPath := filepath.Join(localDir, "alpha.txt")
	newMtime := time.Now().Add(-90 * time.Minute).Truncate(time.Second)
	touchTestFile(t, alphaPath, newMtime)
	if _, err := harness.run(RunOptions{}); err != nil {
		t.Fatalf("touch run: %v", err)
	}
	_, uploadsAfterTouch, _, _, _ := harness.drive.counters()
	if uploadsAfterTouch != uploads {
		t.Fatalf("mtime-only run uploads = %d, want %d", uploadsAfterTouch, uploads)
	}
	record, err := harness.store.GetSyncRecord(context.Background(), "docs", "alpha.txt")
	if err != nil {
		t.Fatalf("read sync record: %v", err)
	}
	info, err := os.Stat(alphaPath)
	if err != nil {
		t.Fatalf("stat alpha: %v", err)
	}
	if record.LocalMtime != info.ModTime().UnixNano() {
		t.Fatalf("sync_state mtime = %d, want %d", record.LocalMtime, info.ModTime().UnixNano())
	}

	// 3. Content change with a tracked file: the existing file_id is patched.
	writeTestFile(t, localDir, "alpha.txt", "alpha content v2")
	if _, err := harness.run(RunOptions{}); err != nil {
		t.Fatalf("content run: %v", err)
	}
	_, _, patches, _, _ := harness.drive.counters()
	if patches != 1 {
		t.Fatalf("PATCH uploads = %d, want 1", patches)
	}

	// 4. state.db rows removed: identical cloud files are adopted, not re-sent.
	resetJobState(t, harness, "docs", "/backups")
	_, uploadsBeforeAdopt, _, createsBeforeAdopt, _ := harness.drive.counters()
	if _, err := harness.run(RunOptions{}); err != nil {
		t.Fatalf("adopt run: %v", err)
	}
	_, uploadsAfterAdopt, _, createsAfterAdopt, _ := harness.drive.counters()
	if uploadsAfterAdopt != uploadsBeforeAdopt {
		t.Fatalf("adopt run uploads = %d, want %d (zero uploads)", uploadsAfterAdopt, uploadsBeforeAdopt)
	}
	if createsAfterAdopt != createsBeforeAdopt {
		t.Fatalf("cloud file creates = %d, want %d (no duplicates)", createsAfterAdopt, createsBeforeAdopt)
	}
	if rows := harness.syncRows("docs"); rows != 2 {
		t.Fatalf("sync_state rows after adopt = %d, want 2", rows)
	}

	// 5. Same name in the cloud but different content: patched in place, never
	// duplicated.
	resetJobState(t, harness, "docs", "/backups")
	remoteDirID := harness.drive.ensurePath(t, "/backups")
	cloudAlpha := harness.drive.childByName(remoteDirID, "alpha.txt")
	if cloudAlpha == nil {
		t.Fatal("cloud alpha.txt missing after adoption")
	}
	harness.drive.setFileContent(t, cloudAlpha.ID, "stale cloud content")
	_, _, patchesBefore, createsBeforePatch, _ := harness.drive.counters()
	if _, err := harness.run(RunOptions{}); err != nil {
		t.Fatalf("patch run: %v", err)
	}
	_, _, patchesAfter, createsAfter, _ := harness.drive.counters()
	if patchesAfter != patchesBefore+1 {
		t.Fatalf("PATCH uploads = %d, want %d", patchesAfter, patchesBefore+1)
	}
	if createsAfter != createsBeforePatch {
		t.Fatalf("cloud file creates = %d, want %d (still no duplicate)", createsAfter, createsBeforePatch)
	}
}

// resetJobState clears the tracked rows of a job while keeping the same
// remote_dir binding, emulating a lost state.db.
func resetJobState(t *testing.T, harness *testHarness, jobName, remoteDir string) {
	t.Helper()
	if _, err := harness.store.ResetJobForRemoteDir(context.Background(), jobName, remoteDir); err != nil {
		t.Fatalf("reset job state for %s: %v", jobName, err)
	}
	if rows := harness.syncRows(jobName); rows != 0 {
		t.Fatalf("sync_state rows after reset = %d, want 0", rows)
	}
}

// TestSyncMissingLocalDirFails proves a missing local_dir is a failure and never
// an empty tree.
func TestSyncMissingLocalDirFails(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "not-mounted")
	harness := newHarness(t, syncJob("docs", missing, "/backups", true))

	_, err := harness.run(RunOptions{})
	if err == nil {
		t.Fatal("Run returned no error for a missing local_dir")
	}
	if !strings.Contains(err.Error(), "local_dir") {
		t.Fatalf("error = %v, want a local_dir failure", err)
	}
	if writes := harness.drive.writes(); writes != 0 {
		t.Fatalf("cloud writes = %d, want 0", writes)
	}
	if run := harness.lastRun("docs"); run.Status != statusFailed {
		t.Fatalf("job_runs.status = %q, want %q", run.Status, statusFailed)
	}
}

// TestDryRunZeroCloudWrites covers AC-07 for both strategies: a dry run performs
// no cloud write, leaves sync_state and upload_sessions untouched and records
// job_runs.status = "dry_run". Excluded cloud files are marked explicitly.
func TestDryRunZeroCloudWrites(t *testing.T) {
	t.Run("sync", func(t *testing.T) {
		localDir := t.TempDir()
		writeTestFile(t, localDir, "report.txt", "report")
		writeTestFile(t, localDir, "cache/state.bin", "cached")

		job := syncJob("mirror", localDir, "/backups", true)
		job.Exclude = []string{"cache/**"}
		harness := newHarness(t, job)
		harness.cfg.Security.DryRun = true // exercise config.security.dry_run
		harness.cfg.Security.MaxDeleteCount = 100
		harness.cfg.Security.MaxDeleteRatio = 1.0

		remoteDirID := harness.drive.ensurePath(t, "/backups")
		cacheDirID := harness.drive.ensureFolder(t, remoteDirID, "cache")
		harness.drive.addFile(t, remoteDirID, "report.txt", "report")
		harness.drive.addFile(t, cacheDirID, "state.bin", "cached")
		harness.drive.addFile(t, remoteDirID, "gone.txt", "gone")

		beforeSessions := len(harness.sessionRows("mirror"))
		beforeRecords := harness.syncRows("mirror")

		summary, err := harness.run(RunOptions{})
		if err != nil {
			t.Fatalf("dry run: %v", err)
		}
		if writes := harness.drive.writes(); writes != 0 {
			t.Fatalf("cloud writes = %d, want 0", writes)
		}
		if after := harness.sessionRows("mirror"); len(after) != beforeSessions {
			t.Fatalf("upload_sessions rows = %d, want %d", len(after), beforeSessions)
		}
		if after := harness.syncRows("mirror"); after != beforeRecords {
			t.Fatalf("sync_state rows = %d, want %d", after, beforeRecords)
		}
		if summary.Jobs[0].Status != statusDryRun {
			t.Fatalf("summary status = %q, want %q", summary.Jobs[0].Status, statusDryRun)
		}
		if run := harness.lastRun("mirror"); run.Status != statusDryRun {
			t.Fatalf("job_runs.status = %q, want %q", run.Status, statusDryRun)
		}
		if !strings.Contains(harness.out.String(), "[DELETE (excluded)] cache/state.bin") {
			t.Fatalf("dry-run output does not mark the excluded deletion:\n%s", harness.out.String())
		}
		if !strings.Contains(harness.out.String(), "[DELETE] gone.txt") {
			t.Fatalf("dry-run output does not list the locally missing file:\n%s", harness.out.String())
		}
		if !strings.Contains(harness.out.String(), "[UPLOAD] report.txt") {
			t.Fatalf("dry-run output does not list the planned upload:\n%s", harness.out.String())
		}
	})

	t.Run("archive", func(t *testing.T) {
		localDir := t.TempDir()
		writeTestFile(t, localDir, "data.csv", "1,2,3")

		harness := newHarness(t, archiveJob("snapshots", localDir, "/backups", intPtr(1)))
		remoteDirID := harness.drive.ensurePath(t, "/backups")
		harness.drive.addFile(t, remoteDirID, "snapshots-20260101-000000Z.tar.zst", "old-1")
		harness.drive.addFile(t, remoteDirID, "snapshots-20260102-000000Z.tar.zst", "old-2")
		// A snapshot already holding the harness clock's second forces the
		// "-001" suffix the real run would use.
		harness.drive.addFile(t, remoteDirID, "snapshots-20261215-023000Z.tar.zst", "same-second")

		summary, err := harness.run(RunOptions{DryRun: true})
		if err != nil {
			t.Fatalf("dry run: %v", err)
		}
		if writes := harness.drive.writes(); writes != 0 {
			t.Fatalf("cloud writes = %d, want 0", writes)
		}
		if rows := harness.sessionRows("snapshots"); len(rows) != 0 {
			t.Fatalf("upload_sessions rows = %d, want 0", len(rows))
		}
		if rows := harness.syncRows("snapshots"); rows != 0 {
			t.Fatalf("sync_state rows = %d, want 0 (archive never writes it)", rows)
		}
		entries, err := os.ReadDir(harness.stagingDir)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("read staging dir: %v", err)
		}
		if len(entries) != 0 {
			t.Fatalf("staging files = %d, want 0 after a dry run", len(entries))
		}
		if summary.Jobs[0].Status != statusDryRun {
			t.Fatalf("summary status = %q, want %q", summary.Jobs[0].Status, statusDryRun)
		}
		if run := harness.lastRun("snapshots"); run.Status != statusDryRun {
			t.Fatalf("job_runs.status = %q, want %q", run.Status, statusDryRun)
		}
		if !strings.Contains(harness.out.String(), "[DELETE] snapshots-20260101-000000Z.tar.zst") {
			t.Fatalf("dry-run output does not list the retention deletion:\n%s", harness.out.String())
		}
		if !strings.Contains(harness.out.String(), "[UPLOAD] snapshots-20261215-023000Z-001.tar.zst") {
			t.Fatalf("dry-run output does not show the same name a real run would use:\n%s", harness.out.String())
		}
	})
}

// TestSyncDeleteExtraMarksExcludedInPlanLog covers the plan log of a real run: a
// cloud file that only exists remotely because an exclude rule hides its local
// twin is soft deleted and marked [DELETE (excluded)] with a WARN summary, and
// only the file itself is trashed, never its folder.
func TestSyncDeleteExtraMarksExcludedInPlanLog(t *testing.T) {
	localDir := t.TempDir()
	writeTestFile(t, localDir, "notes.txt", "notes")
	writeTestFile(t, localDir, "cache/tmp.bin", "tmp")

	job := syncJob("mirror", localDir, "/backups", true)
	job.Exclude = []string{"cache/**"}
	harness := newHarness(t, job)
	harness.cfg.Security.MaxDeleteCount = 10
	harness.cfg.Security.MaxDeleteRatio = 1.0

	remoteDirID := harness.drive.ensurePath(t, "/backups")
	cacheFolder := harness.drive.ensureFolder(t, remoteDirID, "cache")
	harness.drive.addFile(t, cacheFolder, "tmp.bin", "tmp")

	if _, err := harness.run(RunOptions{}); err != nil {
		t.Fatalf("run: %v", err)
	}
	if harness.drive.childByName(cacheFolder, "tmp.bin") != nil {
		t.Fatal("the excluded cloud file was not soft deleted")
	}
	if len(harness.drive.trashedFolders) != 0 {
		t.Fatalf("trashed folders = %v, want none", harness.drive.trashedFolders)
	}
	if harness.drive.childByName(remoteDirID, "notes.txt") == nil {
		t.Fatal("notes.txt was not uploaded")
	}
	logs := harness.logs.String()
	if !strings.Contains(logs, "[DELETE (excluded)]") {
		t.Fatalf("plan log does not mark the excluded deletion:\n%s", logs)
	}
	if !strings.Contains(logs, "exclude rules match cloud files") {
		t.Fatalf("plan log has no WARN summary for excluded deletions:\n%s", logs)
	}
	if run := harness.lastRun("mirror"); run.FilesTrashed != 1 {
		t.Fatalf("files_trashed = %d, want 1", run.FilesTrashed)
	}
}

// TestSyncDuplicateCloudNamesCountsAndTrashesBoth covers the cloud enumeration of
// two Drive objects sharing one rel path: neither may be dropped, so remoteTotal
// counts both and delete_extra trashes both.
func TestSyncDuplicateCloudNamesCountsAndTrashesBoth(t *testing.T) {
	localDir := t.TempDir()
	writeTestFile(t, localDir, "keep.txt", "keep")

	harness := newHarness(t, syncJob("mirror", localDir, "/backups", true))
	harness.cfg.Security.MaxDeleteCount = 10
	harness.cfg.Security.MaxDeleteRatio = 1.0

	remoteDirID := harness.drive.ensurePath(t, "/backups")
	firstID := harness.drive.addFile(t, remoteDirID, "dup.txt", "one")
	secondID := harness.drive.addFile(t, remoteDirID, "dup.txt", "two")

	_, err := harness.run(RunOptions{})
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	logs := harness.logs.String()
	if !strings.Contains(logs, "two cloud files share one path") {
		t.Fatalf("plan log does not warn about the duplicate rel path:\n%s", logs)
	}
	if !strings.Contains(logs, "remote_total=2") {
		t.Fatalf("plan log does not count both cloud objects (want remote_total=2):\n%s", logs)
	}
	trashed := map[string]bool{}
	for _, id := range harness.drive.trashedIDs {
		trashed[id] = true
	}
	if !trashed[firstID] || !trashed[secondID] {
		t.Fatalf("trashed ids = %v, want both duplicates %q and %q", harness.drive.trashedIDs, firstID, secondID)
	}
	if run := harness.lastRun("mirror"); run.FilesTrashed != 2 {
		t.Fatalf("files_trashed = %d, want 2", run.FilesTrashed)
	}
}

// TestSyncAdoptSkipsFileChangedWhileHashing covers the adoption TOCTOU: the
// (mtime, size) pair of the read-only scan must still hold after the content hash,
// otherwise the digest would be written to sync_state for a file it no longer
// describes. The file is skipped and the job reports a partial failure.
func TestSyncAdoptSkipsFileChangedWhileHashing(t *testing.T) {
	localDir := t.TempDir()
	sourcePath := writeTestFile(t, localDir, "adopt.txt", "stable content")

	harness := newHarness(t, syncJob("docs", localDir, "/backups", false))
	if _, err := harness.run(RunOptions{}); err != nil {
		t.Fatalf("first run: %v", err)
	}
	resetJobState(t, harness, "docs", "/backups")

	// The hook fires between the read-only scan and the adoption hash.
	harness.drive.mu.Lock()
	harness.drive.onFindChild = func(name string) {
		if name != "adopt.txt" {
			return
		}
		if err := os.WriteFile(sourcePath, []byte("changed while hashing"), 0o644); err != nil {
			t.Errorf("rewrite %s: %v", sourcePath, err)
			return
		}
		future := time.Now().Add(2 * time.Second)
		if err := os.Chtimes(sourcePath, future, future); err != nil {
			t.Errorf("chtimes %s: %v", sourcePath, err)
		}
	}
	harness.drive.mu.Unlock()

	_, err := harness.run(RunOptions{})
	if err == nil {
		t.Fatal("run returned no error for a file that changed while it was hashed")
	}
	if !strings.Contains(err.Error(), "adopt.txt") {
		t.Fatalf("run error = %v, want the skipped file named", err)
	}
	if rows := harness.syncRows("docs"); rows != 0 {
		t.Fatalf("sync_state rows = %d, want 0 (nothing may be adopted)", rows)
	}
	_, uploads, _, _, _ := harness.drive.counters()
	if uploads != 1 {
		t.Fatalf("upload calls = %d, want 1 (only the first run uploaded)", uploads)
	}
	if run := harness.lastRun("docs"); run.Status != statusFailed {
		t.Fatalf("job_runs.status = %q, want %q", run.Status, statusFailed)
	}
}

// TestSyncPlanContinuesAfterUnreadableFile covers the plan-phase tolerance: a
// file that cannot be hashed is recorded as a failure and skipped, while the
// other files are still planned and uploaded.
func TestSyncPlanContinuesAfterUnreadableFile(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores the 0000 permission bits")
	}
	localDir := t.TempDir()
	writeTestFile(t, localDir, "alpha.txt", "alpha v1")
	brokenPath := writeTestFile(t, localDir, "broken.txt", "broken v1")
	writeTestFile(t, localDir, "gamma.txt", "gamma v1")

	harness := newHarness(t, syncJob("docs", localDir, "/backups", false))
	if _, err := harness.run(RunOptions{}); err != nil {
		t.Fatalf("first run: %v", err)
	}
	_, uploadsBefore, _, _, _ := harness.drive.counters()

	// broken.txt keeps its size but loses its read permission; alpha.txt changes
	// content so it has to be uploaded again.
	if err := os.Chmod(brokenPath, 0o000); err != nil {
		t.Fatalf("chmod %s: %v", brokenPath, err)
	}
	t.Cleanup(func() { _ = os.Chmod(brokenPath, 0o644) })
	touchTestFile(t, brokenPath, time.Now().Add(2*time.Second))
	writeTestFile(t, localDir, "alpha.txt", "alpha v2")

	_, err := harness.run(RunOptions{})
	if err == nil {
		t.Fatal("run returned no error even though one file could not be hashed")
	}
	if !strings.Contains(err.Error(), "broken.txt") {
		t.Fatalf("run error = %v, want the unreadable file named", err)
	}
	if !strings.Contains(harness.logs.String(), "file failed, the job continues") {
		t.Fatalf("plan log does not report the failed file as a warning:\n%s", harness.logs.String())
	}
	_, uploadsAfter, _, _, _ := harness.drive.counters()
	if uploadsAfter != uploadsBefore+1 {
		t.Fatalf("upload calls = %d, want %d (only alpha.txt is uploaded)", uploadsAfter, uploadsBefore+1)
	}
	record, err := harness.store.GetSyncRecord(context.Background(), "docs", "alpha.txt")
	if err != nil {
		t.Fatalf("read sync record of alpha.txt: %v", err)
	}
	if record.SyncedMD5 == "" {
		t.Fatal("alpha.txt was not recorded after the successful upload")
	}
	if run := harness.lastRun("docs"); run.Status != statusFailed {
		t.Fatalf("job_runs.status = %q, want %q (partial failure)", run.Status, statusFailed)
	}
}

// TestSyncDeleteExtraProtectsUnreadablePaths covers the deletion guard of a
// partial scan: a cloud file whose local twin sits behind an unreadable
// directory was never seen by this run, so it must not be treated as deleted.
// The rest of the plan still runs and the job is recorded as failed.
func TestSyncDeleteExtraProtectsUnreadablePaths(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no POSIX read-only directory semantics")
	}
	if os.Geteuid() == 0 {
		t.Skip("root ignores the 0000 permission bits")
	}

	localDir := t.TempDir()
	writeTestFile(t, localDir, "keep.txt", "keep")
	writeTestFile(t, localDir, "blocked/secret.txt", "secret")
	blocked := filepath.Join(localDir, "blocked")
	if err := os.Chmod(blocked, 0o000); err != nil {
		t.Fatalf("chmod blocked dir: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(blocked, 0o755) })

	harness := newHarness(t, syncJob("mirror", localDir, "/backups", true))
	harness.cfg.Security.MaxDeleteCount = 10
	harness.cfg.Security.MaxDeleteRatio = 1.0

	remoteDirID := harness.drive.ensurePath(t, "/backups")
	blockedFolder := harness.drive.ensureFolder(t, remoteDirID, "blocked")
	protectedID := harness.drive.addFile(t, blockedFolder, "secret.txt", "secret")
	harness.drive.addFile(t, remoteDirID, "gone.txt", "gone")

	if _, err := harness.run(RunOptions{}); err == nil {
		t.Fatal("a partially scanned tree must not be recorded as a successful backup")
	}
	if harness.drive.childByName(blockedFolder, "secret.txt") == nil {
		t.Fatalf("cloud file %s below an unreadable directory was trashed", protectedID)
	}
	for _, id := range harness.drive.trashedIDs {
		if id == protectedID {
			t.Fatalf("trashed ids = %v, want %s protected", harness.drive.trashedIDs, protectedID)
		}
	}
	if harness.drive.childByName(remoteDirID, "gone.txt") != nil {
		t.Fatal("gone.txt is missing locally and was not soft deleted")
	}
	run := harness.lastRun("mirror")
	if run.Status != statusFailed {
		t.Fatalf("job_runs.status = %q, want %q", run.Status, statusFailed)
	}
	if run.FilesTrashed != 1 {
		t.Fatalf("files_trashed = %d, want 1", run.FilesTrashed)
	}
	if !strings.Contains(harness.logs.String(), "could not be read") {
		t.Fatalf("plan log does not report the unreadable path:\n%s", harness.logs.String())
	}
}

// TestSyncPlanCoversUnreadable pins the protection predicate of a partial scan:
// a skipped directory covers everything below it, a skipped file covers only
// itself, and "a" must never cover "ab/...".
func TestSyncPlanCoversUnreadable(t *testing.T) {
	plan := &syncPlan{unreadable: []scanner.UnreadableEntry{
		{RelPath: "a", IsDir: true},
		{RelPath: "b/c.txt"},
	}}
	cases := []struct {
		relPath string
		want    bool
	}{
		{relPath: "a", want: true},
		{relPath: "a/x", want: true},
		{relPath: "a/x/y", want: true},
		{relPath: "ab/x", want: false},
		{relPath: "keep.txt", want: false},
		{relPath: "b/c.txt", want: true},
		{relPath: "b/c.txt/x", want: false},
		{relPath: "b", want: false},
	}
	for _, testCase := range cases {
		if got := plan.coversUnreadable(testCase.relPath); got != testCase.want {
			t.Errorf("coversUnreadable(%q) = %v, want %v", testCase.relPath, got, testCase.want)
		}
	}
}

// TestSyncConcurrentUploads covers security.max_concurrent_uploads: parallel
// workers overlap distinct file uploads, still resolve shared folders once and
// commit every verified file to sync_state.
func TestSyncConcurrentUploads(t *testing.T) {
	localDir := t.TempDir()
	const files = 4
	for i := 0; i < files; i++ {
		writeTestFile(t, localDir, fmt.Sprintf("nested/file-%d.txt", i), fmt.Sprintf("content-%d", i))
	}

	harness := newHarness(t, syncJob("docs", localDir, "/backups", false))
	harness.cfg.Security.MaxConcurrentUploads = files

	var active, maxActive, arrived atomic.Int64
	release := make(chan struct{})
	harness.drive.mu.Lock()
	harness.drive.beforeUpload = func(string) {
		current := active.Add(1)
		for {
			peak := maxActive.Load()
			if current <= peak || maxActive.CompareAndSwap(peak, current) {
				break
			}
		}
		if arrived.Add(1) == 2 {
			close(release)
		}
		select {
		case <-release:
		case <-time.After(2 * time.Second):
		}
		active.Add(-1)
	}
	harness.drive.mu.Unlock()

	summary, err := harness.run(RunOptions{})
	if err != nil {
		t.Fatalf("concurrent run: %v", err)
	}
	if summary.Jobs[0].Status != statusSuccess {
		t.Fatalf("summary status = %q, want %q", summary.Jobs[0].Status, statusSuccess)
	}
	if got := maxActive.Load(); got < 2 {
		t.Fatalf("max active uploads = %d, want >= 2 (workers did not overlap)", got)
	}
	if got, want := summary.Jobs[0].FilesUploaded, files; got != want {
		t.Fatalf("FilesUploaded = %d, want %d", got, want)
	}
	if got := harness.syncRows("docs"); got != files {
		t.Fatalf("sync_state rows = %d, want %d", got, files)
	}
	if got := harness.drive.createFolderCalls; got != 2 {
		t.Fatalf("createFolderCalls = %d, want 2 (/backups and nested, no duplicates)", got)
	}
	folderID, found := harness.drive.findPath("/backups/nested")
	if !found {
		t.Fatal("/backups/nested was not created")
	}
	for i := 0; i < files; i++ {
		relPath := fmt.Sprintf("nested/file-%d.txt", i)
		record, err := harness.store.GetSyncRecord(context.Background(), "docs", relPath)
		if err != nil {
			t.Fatalf("read sync_state %s: %v", relPath, err)
		}
		remote := harness.drive.childByName(folderID, fmt.Sprintf("file-%d.txt", i))
		if remote == nil || remote.ID != record.FileID {
			t.Fatalf("cloud file for %s = %+v, want sync_state file %q", relPath, remote, record.FileID)
		}
		if content := string(harness.drive.blob(t, record.FileID)); content != fmt.Sprintf("content-%d", i) {
			t.Fatalf("uploaded content of %s = %q, want content-%d", relPath, content, i)
		}
	}
}
