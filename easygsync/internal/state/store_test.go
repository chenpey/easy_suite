package state

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func openTemp(t *testing.T) *Store {
	t.Helper()
	dir := t.TempDir()
	store, err := Open(filepath.Join(dir, "state.db"))
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

func TestBuildSQLiteDSNWindowsDrivePath(t *testing.T) {
	const pragmas = "_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=foreign_keys(ON)"

	tests := []struct {
		name      string
		slashPath string
		want      string
	}{
		{
			name:      "windows drive path gets a leading slash",
			slashPath: "C:/Users/me/AppData/Local/gsync/state.db",
			want:      "file:///C:/Users/me/AppData/Local/gsync/state.db?" + pragmas,
		},
		{
			name:      "lower case drive letter is preserved",
			slashPath: "c:/users/me/state.db",
			want:      "file:///c:/users/me/state.db?" + pragmas,
		},
		{
			name:      "posix path is not given a second leading slash",
			slashPath: "/var/lib/gsync/state.db",
			want:      "file:///var/lib/gsync/state.db?" + pragmas,
		},
		{
			name:      "unc path keeps its double slash",
			slashPath: "//server/share/gsync/state.db",
			want:      "file:////server/share/gsync/state.db?" + pragmas,
		},
		{
			name:      "special characters are escaped",
			slashPath: "C:/Users/me/My Data/state 100%?#.db",
			want:      "file:///C:/Users/me/My%20Data/state%20100%25%3F%23.db?" + pragmas,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := BuildSQLiteDSN(test.slashPath)
			if got != test.want {
				t.Errorf("BuildSQLiteDSN(%q)\n got = %q\nwant = %q", test.slashPath, got, test.want)
			}
			if !strings.HasPrefix(got, "file:///") && !strings.HasPrefix(got, "file:////") {
				t.Errorf("DSN %q must start with file:/// (empty authority)", got)
			}
			if strings.Contains(got, "file://C:") {
				t.Errorf("DSN %q must never put a drive letter into the authority", got)
			}
		})
	}
}

func TestOpenAppliesPragmasAndSingleConnection(t *testing.T) {
	store := openTemp(t)
	ctx := context.Background()

	var busyTimeout int
	if err := store.db.QueryRowContext(ctx, "PRAGMA busy_timeout").Scan(&busyTimeout); err != nil {
		t.Fatalf("read busy_timeout: %v", err)
	}
	if busyTimeout != 5000 {
		t.Errorf("busy_timeout = %d, want 5000", busyTimeout)
	}

	var journalMode string
	if err := store.db.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&journalMode); err != nil {
		t.Fatalf("read journal_mode: %v", err)
	}
	if !strings.EqualFold(journalMode, "wal") {
		t.Errorf("journal_mode = %q, want wal", journalMode)
	}

	var syncMode int
	if err := store.db.QueryRowContext(ctx, "PRAGMA synchronous").Scan(&syncMode); err != nil {
		t.Fatalf("read synchronous: %v", err)
	}
	if syncMode != 2 {
		t.Errorf("synchronous = %d, want 2 (FULL)", syncMode)
	}

	var foreignKeys int
	if err := store.db.QueryRowContext(ctx, "PRAGMA foreign_keys").Scan(&foreignKeys); err != nil {
		t.Fatalf("read foreign_keys: %v", err)
	}
	if foreignKeys != 1 {
		t.Errorf("foreign_keys = %d, want 1", foreignKeys)
	}

	if stats := store.db.Stats(); stats.MaxOpenConnections != 1 {
		t.Errorf("MaxOpenConnections = %d, want 1", stats.MaxOpenConnections)
	}
}

func TestSchemaVersionAndTables(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")

	store, err := Open(path)
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	ctx := context.Background()
	version := readUserVersion(t, store)
	if version != 1 {
		t.Errorf("PRAGMA user_version = %d, want 1", version)
	}
	for _, table := range requiredTables {
		var count int
		if err := store.db.QueryRowContext(ctx,
			"SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?", table).Scan(&count); err != nil {
			t.Fatalf("inspect %s: %v", table, err)
		}
		if count != 1 {
			t.Errorf("table %q is missing after migration", table)
		}
	}
	if err := store.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}

	// Re-opening an already migrated database must be a no-op that keeps data.
	store, err = Open(path)
	if err != nil {
		t.Fatalf("second Open() error = %v", err)
	}
	defer store.Close()
	version = readUserVersion(t, store)
	if version != 1 {
		t.Errorf("PRAGMA user_version after reopen = %d, want 1", version)
	}
}

func TestOpenRejectsNewerSchema(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	store, err := Open(path)
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	if _, err := store.db.ExecContext(context.Background(), "PRAGMA user_version = 2"); err != nil {
		t.Fatalf("bump user_version: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}

	if _, err := Open(path); err == nil {
		t.Fatal("Open() of a newer schema must fail")
	} else if !strings.Contains(err.Error(), "user_version") && !strings.Contains(err.Error(), "schema version") {
		t.Errorf("error %q must explain the schema version mismatch", err)
	}
}

func TestOpenCorruptDatabaseFails(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	if err := os.WriteFile(path, []byte("this is not a sqlite database file at all"), 0o600); err != nil {
		t.Fatalf("write corrupt db: %v", err)
	}
	if _, err := Open(path); err == nil {
		t.Fatal("Open() of a corrupt database must fail")
	}
}

func TestConcurrentOpenBusyTimeout(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")

	writer, err := Open(path)
	if err != nil {
		t.Fatalf("Open() writer error = %v", err)
	}
	defer writer.Close()
	reader, err := Open(path)
	if err != nil {
		t.Fatalf("Open() reader error = %v", err)
	}
	defer reader.Close()

	ctx := context.Background()
	const iterations = 40
	var wg sync.WaitGroup
	errCh := make(chan error, 2*iterations)

	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < iterations; i++ {
			rec := SyncRecord{
				JobName:    "docs",
				RelPath:    "file.txt",
				FileID:     "file-id",
				SyncedMD5:  "0123456789abcdef0123456789abcdef",
				LocalMtime: int64(i),
				LocalSize:  int64(i * 10),
			}
			if err := writer.CommitUploadSuccess(ctx, rec, true); err != nil {
				errCh <- err
				return
			}
		}
	}()

	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < iterations; i++ {
			if _, err := reader.GetJobStats(ctx, "docs"); err != nil {
				errCh <- err
				return
			}
		}
	}()

	wg.Wait()
	close(errCh)
	for err := range errCh {
		if err != nil {
			t.Fatalf("concurrent access failed with SQLITE_BUSY or worse: %v", err)
		}
	}

	stats, err := writer.GetJobStats(ctx, "docs")
	if err != nil {
		t.Fatalf("GetJobStats() error = %v", err)
	}
	if stats.TrackedFiles != 1 {
		t.Errorf("TrackedFiles = %d, want 1", stats.TrackedFiles)
	}
	if stats.TrackedBytes != int64((iterations-1)*10) {
		t.Errorf("TrackedBytes = %d, want %d", stats.TrackedBytes, (iterations-1)*10)
	}
}

func TestCommitUploadSuccessAtomic(t *testing.T) {
	store := openTemp(t)
	ctx := context.Background()

	session := UploadSession{
		JobName:    "docs",
		RelPath:    "report.txt",
		SessionURI: "https://upload.example.test/session/1",
		LocalMtime: 111,
		LocalSize:  2048,
	}
	if err := store.UpsertUploadSession(ctx, session); err != nil {
		t.Fatalf("UpsertUploadSession() error = %v", err)
	}

	record := SyncRecord{
		JobName:    "docs",
		RelPath:    "report.txt",
		FileID:     "file-1",
		SyncedMD5:  "deadbeefdeadbeefdeadbeefdeadbeef",
		LocalMtime: 111,
		LocalSize:  2048,
	}
	if err := store.CommitUploadSuccess(ctx, record, true); err != nil {
		t.Fatalf("CommitUploadSuccess() error = %v", err)
	}

	stored, err := store.GetSyncRecord(ctx, "docs", "report.txt")
	if err != nil {
		t.Fatalf("GetSyncRecord() error = %v", err)
	}
	if stored.FileID != "file-1" || stored.SyncedMD5 != record.SyncedMD5 || stored.LocalSize != 2048 {
		t.Errorf("stored record = %+v, want the committed values", stored)
	}
	if _, err := store.GetUploadSession(ctx, "docs", "report.txt"); !errors.Is(err, ErrNotFound) {
		t.Errorf("GetUploadSession() error = %v, want ErrNotFound after the session was cleared", err)
	}

	// A cancelled context must roll back both writes: the old session survives
	// and no sync_state row is replaced.
	second := UploadSession{
		JobName:    "docs",
		RelPath:    "second.txt",
		SessionURI: "https://upload.example.test/session/2",
		LocalMtime: 222,
		LocalSize:  4096,
	}
	if err := store.UpsertUploadSession(ctx, second); err != nil {
		t.Fatalf("UpsertUploadSession() error = %v", err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	err = store.CommitUploadSuccess(cancelled, SyncRecord{
		JobName:    "docs",
		RelPath:    "second.txt",
		FileID:     "file-2",
		SyncedMD5:  "cafebabecafebabecafebabecafebabe",
		LocalMtime: 222,
		LocalSize:  4096,
	}, true)
	if err == nil {
		t.Fatal("CommitUploadSuccess() with a cancelled context must fail")
	}
	if _, err := store.GetSyncRecord(ctx, "docs", "second.txt"); !errors.Is(err, ErrNotFound) {
		t.Errorf("sync_state must not be written on rollback, got error %v", err)
	}
	if _, err := store.GetUploadSession(ctx, "docs", "second.txt"); err != nil {
		t.Errorf("upload_sessions row must survive a rolled back commit, got error %v", err)
	}

	// clearSession=false keeps the session row untouched.
	if err := store.CommitUploadSuccess(ctx, record, false); err != nil {
		t.Fatalf("CommitUploadSuccess(clearSession=false) error = %v", err)
	}
	if _, err := store.GetUploadSession(ctx, "docs", "second.txt"); err != nil {
		t.Errorf("unrelated session must be untouched, got error %v", err)
	}
}

func TestSyncRecordLifecycle(t *testing.T) {
	store := openTemp(t)
	ctx := context.Background()

	if _, err := store.GetSyncRecord(ctx, "docs", "absent.txt"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("GetSyncRecord() error = %v, want ErrNotFound", err)
	}

	records := map[string]SyncRecord{
		"a.txt": {JobName: "docs", RelPath: "a.txt", FileID: "id-a", SyncedMD5: "aaa", LocalMtime: 1, LocalSize: 10},
		"b.txt": {JobName: "docs", RelPath: "b.txt", FileID: "id-b", SyncedMD5: "bbb", LocalMtime: 2, LocalSize: 20},
	}
	for _, rec := range records {
		if err := store.CommitUploadSuccess(ctx, rec, true); err != nil {
			t.Fatalf("CommitUploadSuccess(%s) error = %v", rec.RelPath, err)
		}
	}
	other := SyncRecord{JobName: "other", RelPath: "c.txt", FileID: "id-c", SyncedMD5: "ccc", LocalMtime: 3, LocalSize: 30}
	if err := store.CommitUploadSuccess(ctx, other, true); err != nil {
		t.Fatalf("CommitUploadSuccess(other) error = %v", err)
	}

	listed, err := store.ListSyncRecords(ctx, "docs")
	if err != nil {
		t.Fatalf("ListSyncRecords() error = %v", err)
	}
	if len(listed) != 2 {
		t.Fatalf("ListSyncRecords() returned %d records, want 2", len(listed))
	}
	if listed["a.txt"].FileID != "id-a" || listed["b.txt"].LocalSize != 20 {
		t.Errorf("ListSyncRecords() = %+v, want the committed rows", listed)
	}

	if err := store.UpdateSyncMtime(ctx, "docs", "a.txt", 99); err != nil {
		t.Fatalf("UpdateSyncMtime() error = %v", err)
	}
	updated, err := store.GetSyncRecord(ctx, "docs", "a.txt")
	if err != nil {
		t.Fatalf("GetSyncRecord() error = %v", err)
	}
	if updated.LocalMtime != 99 {
		t.Errorf("LocalMtime = %d, want 99", updated.LocalMtime)
	}
	if updated.SyncedMD5 != "aaa" {
		t.Errorf("UpdateSyncMtime must not change the MD5, got %q", updated.SyncedMD5)
	}
	if err := store.UpdateSyncMtime(ctx, "docs", "absent.txt", 1); !errors.Is(err, ErrNotFound) {
		t.Errorf("UpdateSyncMtime() on a missing row = %v, want ErrNotFound", err)
	}

	if err := store.DeleteSyncRecord(ctx, "docs", "a.txt"); err != nil {
		t.Fatalf("DeleteSyncRecord() error = %v", err)
	}
	if err := store.DeleteSyncRecord(ctx, "docs", "a.txt"); err != nil {
		t.Errorf("DeleteSyncRecord() must be idempotent, got %v", err)
	}
	if _, err := store.GetSyncRecord(ctx, "docs", "a.txt"); !errors.Is(err, ErrNotFound) {
		t.Errorf("GetSyncRecord() after delete = %v, want ErrNotFound", err)
	}
}

func TestUploadSessionLifecycle(t *testing.T) {
	store := openTemp(t)
	ctx := context.Background()

	if _, err := store.GetUploadSession(ctx, "docs", "absent.txt"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("GetUploadSession() error = %v, want ErrNotFound", err)
	}

	session := UploadSession{JobName: "docs", RelPath: "big.bin", SessionURI: "https://upload/1", LocalMtime: 7, LocalSize: 1024}
	if err := store.UpsertUploadSession(ctx, session); err != nil {
		t.Fatalf("UpsertUploadSession() error = %v", err)
	}

	session.SessionURI = "https://upload/2"
	session.LocalSize = 2048
	if err := store.UpsertUploadSession(ctx, session); err != nil {
		t.Fatalf("UpsertUploadSession() update error = %v", err)
	}
	stored, err := store.GetUploadSession(ctx, "docs", "big.bin")
	if err != nil {
		t.Fatalf("GetUploadSession() error = %v", err)
	}
	if stored.SessionURI != "https://upload/2" || stored.LocalSize != 2048 {
		t.Errorf("stored session = %+v, want the updated values", stored)
	}
	if stored.CreatedAt.IsZero() {
		t.Error("CreatedAt must be populated from the database default")
	}

	sessions, err := store.ListUploadSessions(ctx, "docs")
	if err != nil {
		t.Fatalf("ListUploadSessions() error = %v", err)
	}
	if len(sessions) != 1 || sessions[0].RelPath != "big.bin" {
		t.Fatalf("ListUploadSessions() = %+v, want one big.bin row", sessions)
	}

	if err := store.DeleteUploadSession(ctx, "docs", "big.bin"); err != nil {
		t.Fatalf("DeleteUploadSession() error = %v", err)
	}
	if err := store.DeleteUploadSession(ctx, "docs", "big.bin"); err != nil {
		t.Errorf("DeleteUploadSession() must be idempotent, got %v", err)
	}
	if _, err := store.GetUploadSession(ctx, "docs", "big.bin"); !errors.Is(err, ErrNotFound) {
		t.Errorf("GetUploadSession() after delete = %v, want ErrNotFound", err)
	}
}

func TestRecordJobRunAndGetJobStats(t *testing.T) {
	store := openTemp(t)
	ctx := context.Background()

	stats, err := store.GetJobStats(ctx, "docs")
	if err != nil {
		t.Fatalf("GetJobStats() for an unseen job error = %v", err)
	}
	if stats.TrackedFiles != 0 || stats.PendingResumes != 0 || stats.LastRun != nil {
		t.Errorf("GetJobStats() = %+v, want a zero value with nil LastRun", stats)
	}

	if err := store.CommitUploadSuccess(ctx, SyncRecord{JobName: "docs", RelPath: "a.txt", FileID: "id-a", SyncedMD5: "aaa", LocalMtime: 1, LocalSize: 100}, true); err != nil {
		t.Fatalf("CommitUploadSuccess() error = %v", err)
	}
	if err := store.CommitUploadSuccess(ctx, SyncRecord{JobName: "docs", RelPath: "b.txt", FileID: "id-b", SyncedMD5: "bbb", LocalMtime: 2, LocalSize: 250}, true); err != nil {
		t.Fatalf("CommitUploadSuccess() error = %v", err)
	}
	if err := store.UpsertUploadSession(ctx, UploadSession{JobName: "docs", RelPath: "c.bin", SessionURI: "u", LocalMtime: 3, LocalSize: 10}); err != nil {
		t.Fatalf("UpsertUploadSession() error = %v", err)
	}

	base := time.Date(2026, 12, 15, 2, 0, 0, 0, time.UTC)
	runs := []JobRun{
		{JobName: "docs", Strategy: "sync", StartedAt: base, FinishedAt: base.Add(time.Minute), Status: "failed", ErrorMessage: "boom"},
		{JobName: "docs", Strategy: "sync", StartedAt: base.Add(time.Hour), FinishedAt: base.Add(time.Hour + time.Minute), Status: "success", FilesUploaded: 2, FilesSkipped: 3, FilesTrashed: 1, BytesUploaded: 4096, ArtifactName: ""},
		{JobName: "other", Strategy: "archive", StartedAt: base.Add(2 * time.Hour), FinishedAt: base.Add(2*time.Hour + time.Minute), Status: "success"},
	}
	for _, run := range runs {
		if err := store.RecordJobRun(ctx, run); err != nil {
			t.Fatalf("RecordJobRun() error = %v", err)
		}
	}

	stats, err = store.GetJobStats(ctx, "docs")
	if err != nil {
		t.Fatalf("GetJobStats() error = %v", err)
	}
	if stats.TrackedFiles != 2 {
		t.Errorf("TrackedFiles = %d, want 2", stats.TrackedFiles)
	}
	if stats.TrackedBytes != 350 {
		t.Errorf("TrackedBytes = %d, want 350", stats.TrackedBytes)
	}
	if stats.PendingResumes != 1 {
		t.Errorf("PendingResumes = %d, want 1", stats.PendingResumes)
	}
	if stats.LastRun == nil {
		t.Fatal("LastRun = nil, want the most recent run")
	}
	if stats.LastRun.Status != "success" || stats.LastRun.FilesUploaded != 2 || stats.LastRun.FilesTrashed != 1 {
		t.Errorf("LastRun = %+v, want the newest successful run", stats.LastRun)
	}
	if !stats.LastRun.FinishedAt.Equal(base.Add(time.Hour + time.Minute)) {
		t.Errorf("LastRun.FinishedAt = %v, want %v", stats.LastRun.FinishedAt, base.Add(time.Hour+time.Minute))
	}
	if stats.LastRun.ID == 0 {
		t.Error("LastRun.ID must be populated from the autoincrement key")
	}
}

func TestGetJobRemoteDirAndReset(t *testing.T) {
	store := openTemp(t)
	ctx := context.Background()

	if remoteDir, found, err := store.GetJobRemoteDir(ctx, "docs"); err != nil || found {
		t.Fatalf("GetJobRemoteDir() = (%q, %v, %v), want (\"\", false, nil)", remoteDir, found, err)
	}

	if err := store.CommitUploadSuccess(ctx, SyncRecord{JobName: "docs", RelPath: "a.txt", FileID: "id-a", SyncedMD5: "aaa", LocalMtime: 1, LocalSize: 10}, true); err != nil {
		t.Fatalf("CommitUploadSuccess() error = %v", err)
	}
	if err := store.UpsertUploadSession(ctx, UploadSession{JobName: "docs", RelPath: "a.txt", SessionURI: "https://upload/old", LocalMtime: 1, LocalSize: 10}); err != nil {
		t.Fatalf("UpsertUploadSession() error = %v", err)
	}
	if err := store.UpsertUploadSession(ctx, UploadSession{JobName: "keep", RelPath: "b.txt", SessionURI: "https://upload/keep", LocalMtime: 1, LocalSize: 10}); err != nil {
		t.Fatalf("UpsertUploadSession() error = %v", err)
	}

	sessions, err := store.ResetJobForRemoteDir(ctx, "docs", "/Backups/New")
	if err != nil {
		t.Fatalf("ResetJobForRemoteDir() error = %v", err)
	}
	if len(sessions) != 1 || sessions[0].SessionURI != "https://upload/old" {
		t.Errorf("ResetJobForRemoteDir() returned sessions %+v, want the aborted old session", sessions)
	}

	remoteDir, found, err := store.GetJobRemoteDir(ctx, "docs")
	if err != nil {
		t.Fatalf("GetJobRemoteDir() error = %v", err)
	}
	if !found || remoteDir != "/Backups/New" {
		t.Errorf("GetJobRemoteDir() = (%q, %v), want (/Backups/New, true)", remoteDir, found)
	}
	if _, err := store.GetSyncRecord(ctx, "docs", "a.txt"); !errors.Is(err, ErrNotFound) {
		t.Errorf("sync_state must be cleared for the reset job, got error %v", err)
	}
	if _, err := store.GetUploadSession(ctx, "docs", "a.txt"); !errors.Is(err, ErrNotFound) {
		t.Errorf("upload_sessions must be cleared for the reset job, got error %v", err)
	}
	if _, err := store.GetUploadSession(ctx, "keep", "b.txt"); err != nil {
		t.Errorf("other jobs must be untouched, got error %v", err)
	}

	// Re-binding the same job to another directory updates instead of failing.
	if _, err := store.ResetJobForRemoteDir(ctx, "docs", "/Backups/Third"); err != nil {
		t.Fatalf("second ResetJobForRemoteDir() error = %v", err)
	}
	if remoteDir, _, err := store.GetJobRemoteDir(ctx, "docs"); err != nil || remoteDir != "/Backups/Third" {
		t.Errorf("GetJobRemoteDir() = (%q, %v), want (/Backups/Third, nil)", remoteDir, err)
	}
}

func TestIntegrityCheck(t *testing.T) {
	store := openTemp(t)
	if err := store.IntegrityCheck(context.Background()); err != nil {
		t.Fatalf("IntegrityCheck() error = %v", err)
	}
}

// readUserVersion reads PRAGMA user_version straight from the connection.
func readUserVersion(t *testing.T, store *Store) int {
	t.Helper()
	var version int
	if err := store.db.QueryRowContext(context.Background(), "PRAGMA user_version").Scan(&version); err != nil {
		t.Fatalf("read user_version: %v", err)
	}
	return version
}

func TestOpenCreatesMissingDirectories(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "data", "state.db")
	store, err := Open(path)
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	defer store.Close()

	if _, err := os.Stat(path); err != nil {
		t.Errorf("state.db was not created: %v", err)
	}
}

// TestOpenReadOnlySeesUncheckpointedWALRows covers the daemon + status contract:
// the daemon holds one connection open for its whole lifetime, so the schema and
// the newest rows stay in state.db-wal until a checkpoint. A reader that ignored
// the WAL would report "no such table: sync_state" on a fresh install or stale
// counters on a long-running one.
func TestOpenReadOnlySeesUncheckpointedWALRows(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.db")
	writer, err := Open(path)
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	defer func() { _ = writer.Close() }()
	ctx := context.Background()
	if err := writer.CommitUploadSuccess(ctx, SyncRecord{
		JobName: "docs", RelPath: "a.txt", FileID: "file-1", SyncedMD5: "d41d8cd98f00b204e9800998ecf8427e",
		LocalMtime: 1, LocalSize: 1, UpdatedAt: time.Now(),
	}, false); err != nil {
		t.Fatalf("seed sync record: %v", err)
	}
	walInfo, statErr := os.Stat(path + "-wal")
	if statErr != nil || walInfo.Size() == 0 {
		t.Fatalf("state.db-wal must hold the open writer's rows (info %v, err %v)", walInfo, statErr)
	}

	reader, err := OpenReadOnly(path)
	if err != nil {
		t.Fatalf("OpenReadOnly() while the daemon is running error = %v", err)
	}
	defer func() { _ = reader.Close() }()

	stats, err := reader.GetJobStats(ctx, "docs")
	if err != nil {
		t.Fatalf("GetJobStats() while state.db-wal holds the schema and the row: %v", err)
	}
	if stats.TrackedFiles != 1 {
		t.Fatalf("tracked files = %d, want 1", stats.TrackedFiles)
	}
}

// TestOpenReadOnlyDoesNotWrite covers the read-only half of the contract: a
// status read never creates a missing database, never migrates and never
// rewrites the main file, and a directory that cannot hold a -shm sibling still
// yields the last checkpointed state.
func TestOpenReadOnlyDoesNotWrite(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.db")
	writer, err := Open(path)
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	ctx := context.Background()
	if err := writer.CommitUploadSuccess(ctx, SyncRecord{
		JobName: "docs", RelPath: "a.txt", FileID: "file-1", SyncedMD5: "d41d8cd98f00b204e9800998ecf8427e",
		LocalMtime: 1, LocalSize: 1, UpdatedAt: time.Now(),
	}, false); err != nil {
		t.Fatalf("seed sync record: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("close writer: %v", err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read state.db: %v", err)
	}

	reader, err := OpenReadOnly(path)
	if err != nil {
		t.Fatalf("OpenReadOnly() error = %v", err)
	}
	stats, err := reader.GetJobStats(ctx, "docs")
	if err != nil {
		t.Fatalf("GetJobStats() error = %v", err)
	}
	if stats.TrackedFiles != 1 {
		t.Fatalf("tracked files = %d, want 1", stats.TrackedFiles)
	}
	if err := reader.Close(); err != nil {
		t.Fatalf("close reader: %v", err)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("re-read state.db: %v", err)
	}
	if string(before) != string(after) {
		t.Fatal("the read-only connection rewrote state.db")
	}

	missing := filepath.Join(dir, "absent.db")
	if _, err := OpenReadOnly(missing); !errors.Is(err, ErrNotFound) {
		t.Fatalf("OpenReadOnly(missing) error = %v, want ErrNotFound", err)
	}
	if _, statErr := os.Stat(missing); !errors.Is(statErr, os.ErrNotExist) {
		t.Errorf("OpenReadOnly created the missing database (stat err = %v)", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(dir, "absent.db-wal")); !errors.Is(statErr, os.ErrNotExist) {
		t.Errorf("OpenReadOnly created a side file for the missing database")
	}
}

// TestOpenReadOnlyInUnwritableDirectory covers the immutable fallback: a status
// read of a checkpointed database in a directory that cannot hold the -shm
// sibling reports the last checkpointed state instead of failing.
func TestOpenReadOnlyInUnwritableDirectory(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no POSIX read-only directory semantics")
	}
	if os.Geteuid() == 0 {
		t.Skip("root ignores the 0000 permission bits")
	}

	dir := t.TempDir()
	path := filepath.Join(dir, "state.db")
	writer, err := Open(path)
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	ctx := context.Background()
	if err := writer.CommitUploadSuccess(ctx, SyncRecord{
		JobName: "docs", RelPath: "a.txt", FileID: "file-1", SyncedMD5: "d41d8cd98f00b204e9800998ecf8427e",
		LocalMtime: 1, LocalSize: 1, UpdatedAt: time.Now(),
	}, false); err != nil {
		t.Fatalf("seed sync record: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("close writer: %v", err)
	}
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatalf("chmod data dir: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })

	reader, err := OpenReadOnly(path)
	if err != nil {
		t.Fatalf("OpenReadOnly() in a read-only directory error = %v", err)
	}
	defer func() { _ = reader.Close() }()
	stats, err := reader.GetJobStats(ctx, "docs")
	if err != nil {
		t.Fatalf("GetJobStats() error = %v", err)
	}
	if stats.TrackedFiles != 1 {
		t.Fatalf("tracked files = %d, want 1", stats.TrackedFiles)
	}
}
