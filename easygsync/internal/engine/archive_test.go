package engine

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/chenpey/easy_suite/easygsync/internal/archiver"
)

// TestArchiveLifecycleAndRetention covers AC-15: empty-source protection,
// pack/extract fidelity, interruption and resume, and keep_versions retention
// that never touches unrelated cloud files.
func TestArchiveLifecycleAndRetention(t *testing.T) {
	t.Run("empty source keeps existing snapshots", func(t *testing.T) {
		localDir := t.TempDir() // no files at all
		harness := newHarness(t, archiveJob("snapshots", localDir, "/backups", intPtr(1)))
		remoteDirID := harness.drive.ensurePath(t, "/backups")
		names := []string{
			"snapshots-20260101-000000Z.tar.zst",
			"snapshots-20260102-000000Z.tar.zst",
			"snapshots-20260103-000000Z.tar.zst",
		}
		for _, name := range names {
			harness.drive.addFile(t, remoteDirID, name, name)
		}

		_, err := harness.run(RunOptions{})
		if !errors.Is(err, ErrEmptySourceDir) {
			t.Fatalf("Run error = %v, want ErrEmptySourceDir", err)
		}
		if writes := harness.drive.writes(); writes != 0 {
			t.Fatalf("cloud writes = %d, want 0", writes)
		}
		for _, name := range names {
			if harness.drive.childByName(remoteDirID, name) == nil {
				t.Fatalf("snapshot %s disappeared: an empty source must never roll the history away", name)
			}
		}
		if run := harness.lastRun("snapshots"); run.Status != statusFailed {
			t.Fatalf("job_runs.status = %q, want %q", run.Status, statusFailed)
		}
		if rows := harness.sessionRows("snapshots"); len(rows) != 0 {
			t.Fatalf("upload_sessions rows = %d, want 0", len(rows))
		}
	})

	t.Run("missing source is an empty source", func(t *testing.T) {
		missing := filepath.Join(t.TempDir(), "not-mounted")
		harness := newHarness(t, archiveJob("snapshots", missing, "/backups", intPtr(1)))

		_, err := harness.run(RunOptions{})
		if !errors.Is(err, ErrEmptySourceDir) {
			t.Fatalf("Run error = %v, want ErrEmptySourceDir", err)
		}
		if writes := harness.drive.writes(); writes != 0 {
			t.Fatalf("cloud writes = %d, want 0", writes)
		}
	})

	t.Run("pack, upload and retention", func(t *testing.T) {
		localDir := t.TempDir()
		writeTestFile(t, localDir, "a.csv", "a-content")
		writeTestFile(t, localDir, "nested/b.txt", "b-content")

		harness := newHarness(t, archiveJob("snapshots", localDir, "/backups", intPtr(1)))
		remoteDirID := harness.drive.ensurePath(t, "/backups")
		harness.drive.addFile(t, remoteDirID, "snapshots-20260101-000000Z.tar.zst", "old-1")
		harness.drive.addFile(t, remoteDirID, "snapshots-20260102-000000Z.tar.zst", "old-2")
		unrelatedID := harness.drive.addFile(t, remoteDirID, "user-notes.txt", "keep me")

		if _, err := harness.run(RunOptions{}); err != nil {
			t.Fatalf("archive run: %v", err)
		}

		run := harness.lastRun("snapshots")
		if run.Status != statusSuccess {
			t.Fatalf("job_runs.status = %q, want %q", run.Status, statusSuccess)
		}
		wantArtifact := "snapshots-20261215-023000Z.tar.zst"
		if run.ArtifactName != wantArtifact {
			t.Fatalf("artifact_name = %q, want %q", run.ArtifactName, wantArtifact)
		}
		if run.BytesUploaded <= 0 {
			t.Fatalf("bytes_uploaded = %d, want > 0", run.BytesUploaded)
		}
		if rows := harness.syncRows("snapshots"); rows != 0 {
			t.Fatalf("sync_state rows = %d, want 0 (archive never writes it)", rows)
		}
		if rows := harness.sessionRows("snapshots"); len(rows) != 0 {
			t.Fatalf("upload_sessions rows = %d, want 0 after success", len(rows))
		}
		entries, err := os.ReadDir(harness.stagingDir)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("read staging dir: %v", err)
		}
		if len(entries) != 0 {
			t.Fatalf("staging files = %d, want 0 after success", len(entries))
		}

		// The snapshot must unpack to exactly the source tree.
		snapshot := harness.drive.childByName(remoteDirID, wantArtifact)
		if snapshot == nil {
			t.Fatalf("cloud snapshot %s missing", wantArtifact)
		}
		extracted := readArchiveBytes(t, bytes.NewReader(harness.drive.blob(t, snapshot.ID)))
		if len(extracted) != 2 {
			t.Fatalf("archive entries = %d, want 2 (%v)", len(extracted), extracted)
		}
		if extracted["a.csv"] != "a-content" || extracted["nested/b.txt"] != "b-content" {
			t.Fatalf("archive content = %v, want the original files", extracted)
		}

		// Retention keeps exactly one snapshot and never touches other files.
		snapshots := harness.drive.jobSnapshots(remoteDirID, "snapshots")
		if len(snapshots) != 1 {
			t.Fatalf("remaining snapshots = %d, want 1 (%v)", len(snapshots), snapshots)
		}
		if snapshots[0].Name != wantArtifact {
			t.Fatalf("kept snapshot = %q, want %q", snapshots[0].Name, wantArtifact)
		}
		if run.FilesTrashed != 2 {
			t.Fatalf("files_trashed = %d, want 2", run.FilesTrashed)
		}
		if harness.drive.childByName(remoteDirID, "user-notes.txt") == nil {
			t.Fatal("retention trashed an unrelated cloud file")
		}
		if len(harness.drive.trashedIDs) != 2 {
			t.Fatalf("trashed ids = %v, want 2 old snapshots", harness.drive.trashedIDs)
		}
		for _, trashedID := range harness.drive.trashedIDs {
			if trashedID == unrelatedID {
				t.Fatal("retention trashed user-notes.txt")
			}
		}
		if len(harness.drive.trashedFolders) != 0 {
			t.Fatalf("trashed folders = %v, want none", harness.drive.trashedFolders)
		}
	})

	t.Run("interrupted upload resumes", func(t *testing.T) {
		localDir := t.TempDir()
		writeTestFile(t, localDir, "big.dat", strings.Repeat("gsync-", 2048))

		harness := newHarness(t, archiveJob("snapshots", localDir, "/backups", intPtr(14)))
		remoteDirID := harness.drive.ensurePath(t, "/backups")
		harness.drive.interruptNextUpload = true

		summary, err := harness.run(RunOptions{})
		if err == nil {
			t.Fatal("interrupted archive run returned no error")
		}
		if summary.Jobs[0].Status != statusInterrupted {
			t.Fatalf("summary status = %q, want %q", summary.Jobs[0].Status, statusInterrupted)
		}
		if run := harness.lastRun("snapshots"); run.Status != statusInterrupted {
			t.Fatalf("job_runs.status = %q, want %q", run.Status, statusInterrupted)
		}
		sessions := harness.sessionRows("snapshots")
		if len(sessions) != 1 {
			t.Fatalf("upload_sessions rows = %d, want 1 (the checkpoint must survive)", len(sessions))
		}
		stagingPath := filepath.Join(harness.stagingDir, sessions[0].RelPath)
		if _, statErr := os.Stat(stagingPath); statErr != nil {
			t.Fatalf("staged archive %s missing after the interruption: %v", stagingPath, statErr)
		}
		if snapshots := harness.drive.jobSnapshots(remoteDirID, "snapshots"); len(snapshots) != 0 {
			t.Fatalf("cloud snapshots = %d, want 0 before the resume", len(snapshots))
		}

		// The rerun resumes the staged upload instead of packing again.
		if _, err := harness.run(RunOptions{}); err != nil {
			t.Fatalf("resumed archive run: %v", err)
		}
		harness.drive.mu.Lock()
		resumed := harness.drive.resumedUploads
		harness.drive.mu.Unlock()
		if resumed == 0 {
			t.Fatal("the rerun did not resume the staged upload")
		}
		if rows := harness.sessionRows("snapshots"); len(rows) != 0 {
			t.Fatalf("upload_sessions rows = %d, want 0 after the resume", len(rows))
		}
		if _, statErr := os.Stat(stagingPath); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("staged archive still present after success: %v", statErr)
		}
		snapshots := harness.drive.jobSnapshots(remoteDirID, "snapshots")
		if len(snapshots) != 1 {
			t.Fatalf("cloud snapshots = %d, want exactly 1 (no duplicate)", len(snapshots))
		}
		if run := harness.lastRun("snapshots"); run.Status != statusSuccess {
			t.Fatalf("job_runs.status = %q, want %q", run.Status, statusSuccess)
		}
	})
}

// TestPackDetectsGrowingSourceFile covers the engine side of AC-27: a source file
// that grows after the read-only scan aborts the pack, leaves no upload session
// and writes nothing to the cloud.
func TestPackDetectsGrowingSourceFile(t *testing.T) {
	localDir := t.TempDir()
	sourcePath := writeTestFile(t, localDir, "grow.csv", "initial-content")

	harness := newHarness(t, archiveJob("snapshots", localDir, "/backups", intPtr(14)))
	harness.drive.ensurePath(t, "/backups")
	// The cloud listing happens after the scan and before the pack: growing the
	// source here is exactly the race the archiver has to detect.
	harness.drive.mu.Lock()
	harness.drive.onListChildren = func() {
		file, err := os.OpenFile(sourcePath, os.O_APPEND|os.O_WRONLY, 0o644)
		if err != nil {
			t.Errorf("open source for append: %v", err)
			return
		}
		defer file.Close()
		if _, err := file.WriteString("-appended-while-packing"); err != nil {
			t.Errorf("append to source: %v", err)
		}
	}
	harness.drive.mu.Unlock()

	_, err := harness.run(RunOptions{})
	if !errors.Is(err, archiver.ErrSourceModified) {
		t.Fatalf("Run error = %v, want archiver.ErrSourceModified", err)
	}
	if writes := harness.drive.writes(); writes != 0 {
		t.Fatalf("cloud writes = %d, want 0", writes)
	}
	if rows := harness.sessionRows("snapshots"); len(rows) != 0 {
		t.Fatalf("upload_sessions rows = %d, want 0", len(rows))
	}
	entries, readErr := os.ReadDir(harness.stagingDir)
	if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
		t.Fatalf("read staging dir: %v", readErr)
	}
	if len(entries) != 0 {
		t.Fatalf("staging files = %d, want 0 (the .part file must be removed)", len(entries))
	}
	if run := harness.lastRun("snapshots"); run.Status != statusFailed {
		t.Fatalf("job_runs.status = %q, want %q", run.Status, statusFailed)
	}
}

// TestArchiveDryRunRetentionPreviewMatchesApply covers the dry-run off-by-one:
// retention runs after the new snapshot is uploaded, so the preview must delete
// all but keep-1 of the existing snapshots — exactly what the real run trashes.
func TestArchiveDryRunRetentionPreviewMatchesApply(t *testing.T) {
	localDir := t.TempDir()
	writeTestFile(t, localDir, "data.csv", "1,2,3")

	harness := newHarness(t, archiveJob("snapshots", localDir, "/backups", intPtr(2)))
	remoteDirID := harness.drive.ensurePath(t, "/backups")
	names := []string{
		"snapshots-20260101-000000Z.tar.zst",
		"snapshots-20260102-000000Z.tar.zst",
		"snapshots-20260103-000000Z.tar.zst",
	}
	ids := make(map[string]string, len(names))
	for _, name := range names {
		ids[name] = harness.drive.addFile(t, remoteDirID, name, name)
	}

	if _, err := harness.run(RunOptions{DryRun: true}); err != nil {
		t.Fatalf("dry run: %v", err)
	}
	plan := harness.out.String()
	if got := strings.Count(plan, "[DELETE]"); got != 2 {
		t.Fatalf("dry-run deletes = %d, want 2 (keep_versions=2 minus the new snapshot):\n%s", got, plan)
	}
	for _, name := range names[:2] {
		if !strings.Contains(plan, "[DELETE] "+name) {
			t.Fatalf("dry-run plan does not list %s for deletion:\n%s", name, plan)
		}
	}
	if strings.Contains(plan, "[DELETE] "+names[2]) {
		t.Fatalf("dry-run plan deletes the newest existing snapshot:\n%s", plan)
	}

	harness.out.Reset()
	if _, err := harness.run(RunOptions{}); err != nil {
		t.Fatalf("real run: %v", err)
	}
	if got := len(harness.drive.trashedIDs); got != 2 {
		t.Fatalf("trashed snapshots = %d, want 2 (%v)", got, harness.drive.trashedIDs)
	}
	trashed := map[string]bool{}
	for _, id := range harness.drive.trashedIDs {
		trashed[id] = true
	}
	for _, name := range names[:2] {
		if !trashed[ids[name]] {
			t.Fatalf("trashed ids = %v, want %s deleted", harness.drive.trashedIDs, name)
		}
	}
	if trashed[ids[names[2]]] {
		t.Fatal("the real run trashed the newest existing snapshot")
	}
	if snapshots := harness.drive.jobSnapshots(remoteDirID, "snapshots"); len(snapshots) != 2 {
		t.Fatalf("remaining snapshots = %d, want 2 (%v)", len(snapshots), snapshots)
	}
	if run := harness.lastRun("snapshots"); run.FilesTrashed != 2 {
		t.Fatalf("files_trashed = %d, want 2", run.FilesTrashed)
	}
}

// TestArchiveRefusesSnapshotNameReuse covers the 999-suffix ceiling: once every
// name of a second is taken the job fails instead of overwriting a snapshot.
func TestArchiveRefusesSnapshotNameReuse(t *testing.T) {
	localDir := t.TempDir()
	writeTestFile(t, localDir, "data.csv", "1,2,3")

	harness := newHarness(t, archiveJob("snapshots", localDir, "/backups", intPtr(1)))
	remoteDirID := harness.drive.ensurePath(t, "/backups")
	const stamp = "20261215-023000Z"
	harness.drive.addFile(t, remoteDirID, "snapshots-"+stamp+".tar.zst", "x")
	for seq := 1; seq <= 999; seq++ {
		harness.drive.addFile(t, remoteDirID, fmt.Sprintf("snapshots-%s-%03d.tar.zst", stamp, seq), "x")
	}

	_, err := harness.run(RunOptions{DryRun: true})
	if err == nil {
		t.Fatal("dry run succeeded although every snapshot name of the second is taken")
	}
	if !strings.Contains(err.Error(), "999") {
		t.Fatalf("error = %v, want the exhausted -999 suffix explained", err)
	}
	if writes := harness.drive.writes(); writes != 0 {
		t.Fatalf("cloud writes = %d, want 0", writes)
	}
	if run := harness.lastRun("snapshots"); run.Status != statusFailed {
		t.Fatalf("job_runs.status = %q, want %q", run.Status, statusFailed)
	}
}

// TestArchiveRefusesIncompleteSourceTree covers the archive half of the partial
// scan: packing a tree with an unreadable directory would upload a snapshot that
// silently misses it, and the retention pass would then trash a complete one.
func TestArchiveRefusesIncompleteSourceTree(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no POSIX read-only directory semantics")
	}
	if os.Geteuid() == 0 {
		t.Skip("root ignores the 0000 permission bits")
	}

	localDir := t.TempDir()
	writeTestFile(t, localDir, "keep.txt", "keep")
	writeTestFile(t, localDir, "blocked/secret.txt", "secret")
	if err := os.Chmod(filepath.Join(localDir, "blocked"), 0o000); err != nil {
		t.Fatalf("chmod blocked dir: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(filepath.Join(localDir, "blocked"), 0o755) })

	harness := newHarness(t, archiveJob("snapshots", localDir, "/backups", intPtr(1)))
	remoteDirID := harness.drive.ensurePath(t, "/backups")
	oldSnapshot := "snapshots-20260101-000000Z.tar.zst"
	harness.drive.addFile(t, remoteDirID, oldSnapshot, oldSnapshot)

	_, err := harness.run(RunOptions{})
	if !errors.Is(err, ErrIncompleteSourceTree) {
		t.Fatalf("Run error = %v, want ErrIncompleteSourceTree", err)
	}
	if writes := harness.drive.writes(); writes != 0 {
		t.Fatalf("cloud writes = %d, want 0", writes)
	}
	if harness.drive.childByName(remoteDirID, oldSnapshot) == nil {
		t.Fatal("the existing complete snapshot was trashed in favour of an incomplete one")
	}
	if run := harness.lastRun("snapshots"); run.Status != statusFailed {
		t.Fatalf("job_runs.status = %q, want %q", run.Status, statusFailed)
	}
	if rows := harness.sessionRows("snapshots"); len(rows) != 0 {
		t.Fatalf("upload_sessions rows = %d, want 0", len(rows))
	}
}
