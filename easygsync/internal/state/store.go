// Package state persists gsync's own bookkeeping in a local SQLite database.
//
// The connection is opened through a standard file: URI whose _pragma query
// string applies busy_timeout/journal_mode/synchronous/foreign_keys on every
// new connection, so a daemon writer and a read-only status command can safely
// share state.db across processes.
package state

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite" // registers the pure Go "sqlite" driver
)

// ErrNotFound reports that a requested record does not exist.
var ErrNotFound = errors.New("state record not found")

const (
	driverName = "sqlite"

	// pragmaQuery is applied by the driver to every new connection.
	pragmaQuery = "_pragma=busy_timeout(5000)" +
		"&_pragma=journal_mode(WAL)" +
		"&_pragma=synchronous(FULL)" +
		"&_pragma=foreign_keys(ON)"

	// readOnlyPragmaQuery applies to a read-only connection. journal_mode and
	// synchronous are deliberately absent: switching them writes to the database
	// file. mode=ro is what guarantees that: opening it can neither create the
	// database nor rewrite it.
	readOnlyPragmaQuery = "mode=ro&_pragma=busy_timeout(5000)"

	// immutablePragmaQuery is the fallback for a directory (or a database copy)
	// where the lock-taking open next to a -wal file fails: immutable=1 tells
	// SQLite the file cannot change, so it takes no locks and touches no side
	// file. It cannot see uncheckpointed WAL frames, so it is never the default.
	immutablePragmaQuery = "mode=ro&immutable=1&_pragma=busy_timeout(5000)"

	expectedBusyTimeout = 5000
	expectedSyncMode    = 2 // FULL
)

// SyncRecord is one row of sync_state: the last successfully uploaded revision
// of a local file.
type SyncRecord struct {
	JobName    string
	RelPath    string
	FileID     string
	SyncedMD5  string
	LocalMtime int64 // Unix nanoseconds
	LocalSize  int64
	UpdatedAt  time.Time
}

// UploadSession is one row of upload_sessions: an unfinished resumable upload.
type UploadSession struct {
	JobName    string
	RelPath    string
	SessionURI string
	LocalMtime int64
	LocalSize  int64
	CreatedAt  time.Time
}

// JobRun is one row of job_runs: the outcome of one job execution.
type JobRun struct {
	ID            int64
	JobName       string
	Strategy      string
	StartedAt     time.Time
	FinishedAt    time.Time
	Status        string // success|failed|dry_run|aborted_circuit_breaker|interrupted|skipped
	FilesUploaded int
	FilesSkipped  int
	FilesTrashed  int
	BytesUploaded int64
	ArtifactName  string
	ErrorMessage  string
}

// JobStats is the aggregate reported by "gsync status".
type JobStats struct {
	TrackedFiles   int
	TrackedBytes   int64
	PendingResumes int
	LastRun        *JobRun
}

// Store is a handle to state.db.
type Store struct {
	db   *sql.DB
	path string
}

// BuildSQLiteDSN turns an absolute slash-separated database path into a
// SQLite file: URI with connection-level PRAGMAs.
//
// A path that does not start with '/' (a Windows drive path such as "C:/...")
// gets exactly one leading '/' so url.URL renders the legal three-slash
// "file:///C:/..." form instead of the illegal "file://C:/..." whose "C:" would
// be parsed as a URI authority. Paths that already start with '/' (POSIX
// absolute paths and UNC "//server/share" paths) are left untouched, and
// net/url escapes spaces, '?', '#' and '%' in the path.
func BuildSQLiteDSN(slashPath string) string {
	return buildDSN(slashPath, pragmaQuery)
}

// buildDSN renders a SQLite file: URI for slashPath with rawQuery as its query
// string.
func buildDSN(slashPath, rawQuery string) string {
	uriPath := slashPath
	if !strings.HasPrefix(uriPath, "/") {
		uriPath = "/" + uriPath
	}
	u := url.URL{Scheme: "file", Path: uriPath, RawQuery: rawQuery}
	return u.String()
}

// Open creates the parent directory, opens state.db with the mandated PRAGMAs,
// verifies them and migrates the schema to the current version.
func Open(dbPath string) (*Store, error) {
	absPath, err := filepath.Abs(dbPath)
	if err != nil {
		return nil, fmt.Errorf("state: resolve %s: %w", dbPath, err)
	}
	if err := os.MkdirAll(filepath.Dir(absPath), 0o700); err != nil {
		return nil, fmt.Errorf("state: create data directory for %s: %w", absPath, err)
	}

	db, err := sql.Open(driverName, BuildSQLiteDSN(filepath.ToSlash(absPath)))
	if err != nil {
		return nil, fmt.Errorf("state: open %s: %w", absPath, err)
	}
	db.SetMaxOpenConns(1)

	store := &Store{db: db, path: absPath}
	ctx := context.Background()
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, fmt.Errorf("state: connect %s: %w", absPath, err)
	}
	if err := store.verifyPragmas(ctx); err != nil {
		db.Close()
		return nil, err
	}
	if err := store.migrate(ctx); err != nil {
		db.Close()
		return nil, err
	}
	return store, nil
}

// OpenReadOnly opens an existing state.db for reading only.
//
// The connection is pinned to SQLite's mode=ro, so opening it can neither create
// nor rewrite the database, no migration is attempted (an older schema surfaces
// as a read error instead of being rewritten by a reporting command) and no
// directory is created.
//
// The connection reads the WAL view like any other connection: while the daemon
// holds state.db open, its newest rows and even its freshly created tables live
// in state.db-wal until a checkpoint, so a reader that ignored the WAL would
// report stale counters or fail with "no such table". Only when the lock-taking
// open fails (a directory that cannot hold the -shm sibling, a database copied
// without its WAL) does it fall back to immutable=1, which reads the last
// checkpointed state without taking any lock.
//
// A missing database is reported as ErrNotFound so callers can print "no history
// yet" instead of an error.
func OpenReadOnly(dbPath string) (*Store, error) {
	absPath, err := filepath.Abs(dbPath)
	if err != nil {
		return nil, fmt.Errorf("state: resolve %s: %w", dbPath, err)
	}
	info, statErr := os.Stat(absPath)
	if statErr != nil {
		if errors.Is(statErr, fs.ErrNotExist) {
			return nil, fmt.Errorf("state: %s: %w", absPath, ErrNotFound)
		}
		return nil, fmt.Errorf("state: inspect %s: %w", absPath, statErr)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("state: %s is a directory, not a database file", absPath)
	}

	slashPath := filepath.ToSlash(absPath)
	db, err := openReadOnlyConn(slashPath, readOnlyPragmaQuery)
	if err == nil {
		return &Store{db: db, path: absPath}, nil
	}
	fallback, fallbackErr := openReadOnlyConn(slashPath, immutablePragmaQuery)
	if fallbackErr != nil {
		return nil, fmt.Errorf("state: connect %s read-only: %w", absPath, errors.Join(err, fallbackErr))
	}
	return &Store{db: fallback, path: absPath}, nil
}

// openReadOnlyConn opens slashPath with rawQuery and verifies the connection.
// modernc.org/sqlite validates the database header while the connection is
// established, so a Ping is a real read (a file that is not a database fails
// here), not a no-op handle allocation.
func openReadOnlyConn(slashPath, rawQuery string) (*sql.DB, error) {
	db, err := sql.Open(driverName, buildDSN(slashPath, rawQuery))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := db.PingContext(context.Background()); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

// Close releases the database handle.
func (s *Store) Close() error {
	if err := s.db.Close(); err != nil {
		return fmt.Errorf("state: close %s: %w", s.path, err)
	}
	return nil
}

func (s *Store) verifyPragmas(ctx context.Context) error {
	var busyTimeout int
	if err := s.db.QueryRowContext(ctx, "PRAGMA busy_timeout").Scan(&busyTimeout); err != nil {
		return fmt.Errorf("state: read busy_timeout: %w", err)
	}
	if busyTimeout != expectedBusyTimeout {
		return fmt.Errorf("state: busy_timeout is %d, want %d", busyTimeout, expectedBusyTimeout)
	}

	var journalMode string
	if err := s.db.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&journalMode); err != nil {
		return fmt.Errorf("state: read journal_mode: %w", err)
	}
	if !strings.EqualFold(journalMode, "wal") {
		return fmt.Errorf("state: journal_mode is %q, want %q", journalMode, "wal")
	}

	var syncMode int
	if err := s.db.QueryRowContext(ctx, "PRAGMA synchronous").Scan(&syncMode); err != nil {
		return fmt.Errorf("state: read synchronous: %w", err)
	}
	if syncMode != expectedSyncMode {
		return fmt.Errorf("state: synchronous is %d, want %d (FULL)", syncMode, expectedSyncMode)
	}

	var foreignKeys int
	if err := s.db.QueryRowContext(ctx, "PRAGMA foreign_keys").Scan(&foreignKeys); err != nil {
		return fmt.Errorf("state: read foreign_keys: %w", err)
	}
	if foreignKeys != 1 {
		return fmt.Errorf("state: foreign_keys is %d, want 1", foreignKeys)
	}

	return s.IntegrityCheck(ctx)
}

// IntegrityCheck runs PRAGMA quick_check and reports whether the database file
// is still readable and structurally sound.
func (s *Store) IntegrityCheck(ctx context.Context) error {
	var result string
	if err := s.db.QueryRowContext(ctx, "PRAGMA quick_check").Scan(&result); err != nil {
		return fmt.Errorf("state: quick_check %s: %w", s.path, err)
	}
	if !strings.EqualFold(result, "ok") {
		return fmt.Errorf("state: quick_check on %s failed: %s", s.path, result)
	}
	return nil
}

// GetSyncRecord returns the stored revision for one file.
func (s *Store) GetSyncRecord(ctx context.Context, jobName, relPath string) (*SyncRecord, error) {
	const query = `SELECT job_name, rel_path, file_id, synced_md5, local_mtime, local_size, updated_at
		FROM sync_state WHERE job_name = ? AND rel_path = ?`
	row := s.db.QueryRowContext(ctx, query, jobName, relPath)
	rec, err := scanSyncRecord(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, fmt.Errorf("state: sync record %s/%s: %w", jobName, relPath, ErrNotFound)
	}
	if err != nil {
		return nil, fmt.Errorf("state: read sync record %s/%s: %w", jobName, relPath, err)
	}
	return rec, nil
}

// ListSyncRecords returns every stored revision for a job, keyed by relative
// path.
func (s *Store) ListSyncRecords(ctx context.Context, jobName string) (map[string]SyncRecord, error) {
	const query = `SELECT job_name, rel_path, file_id, synced_md5, local_mtime, local_size, updated_at
		FROM sync_state WHERE job_name = ?`
	rows, err := s.db.QueryContext(ctx, query, jobName)
	if err != nil {
		return nil, fmt.Errorf("state: list sync records for %s: %w", jobName, err)
	}
	defer rows.Close()

	records := make(map[string]SyncRecord)
	for rows.Next() {
		rec, err := scanSyncRecord(rows)
		if err != nil {
			return nil, fmt.Errorf("state: list sync records for %s: %w", jobName, err)
		}
		records[rec.RelPath] = *rec
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("state: list sync records for %s: %w", jobName, err)
	}
	return records, nil
}

// CommitUploadSuccess records a verified upload in a single transaction: the
// sync_state row is written and, when clearSession is true, the matching
// upload_sessions row is removed. Either both changes land or neither does.
func (s *Store) CommitUploadSuccess(ctx context.Context, rec SyncRecord, clearSession bool) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("state: begin commit for %s/%s: %w", rec.JobName, rec.RelPath, err)
	}
	defer tx.Rollback()

	const upsert = `INSERT INTO sync_state (job_name, rel_path, file_id, synced_md5, local_mtime, local_size, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
		ON CONFLICT(job_name, rel_path) DO UPDATE SET
			file_id = excluded.file_id,
			synced_md5 = excluded.synced_md5,
			local_mtime = excluded.local_mtime,
			local_size = excluded.local_size,
			updated_at = CURRENT_TIMESTAMP`
	if _, err := tx.ExecContext(ctx, upsert, rec.JobName, rec.RelPath, rec.FileID, rec.SyncedMD5, rec.LocalMtime, rec.LocalSize); err != nil {
		return fmt.Errorf("state: write sync record %s/%s: %w", rec.JobName, rec.RelPath, err)
	}
	if clearSession {
		if _, err := tx.ExecContext(ctx,
			"DELETE FROM upload_sessions WHERE job_name = ? AND rel_path = ?",
			rec.JobName, rec.RelPath); err != nil {
			return fmt.Errorf("state: clear upload session %s/%s: %w", rec.JobName, rec.RelPath, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("state: commit sync record %s/%s: %w", rec.JobName, rec.RelPath, err)
	}
	return nil
}

// UpdateSyncMtime refreshes only the recorded mtime of an existing row (used
// when a file's content is unchanged but its mtime moved).
func (s *Store) UpdateSyncMtime(ctx context.Context, jobName, relPath string, mtime int64) error {
	result, err := s.db.ExecContext(ctx,
		"UPDATE sync_state SET local_mtime = ?, updated_at = CURRENT_TIMESTAMP WHERE job_name = ? AND rel_path = ?",
		mtime, jobName, relPath)
	if err != nil {
		return fmt.Errorf("state: update sync mtime %s/%s: %w", jobName, relPath, err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("state: update sync mtime %s/%s: %w", jobName, relPath, err)
	}
	if affected == 0 {
		return fmt.Errorf("state: update sync mtime %s/%s: %w", jobName, relPath, ErrNotFound)
	}
	return nil
}

// DeleteSyncRecord removes a tracked file. Deleting an absent row succeeds.
func (s *Store) DeleteSyncRecord(ctx context.Context, jobName, relPath string) error {
	if _, err := s.db.ExecContext(ctx,
		"DELETE FROM sync_state WHERE job_name = ? AND rel_path = ?",
		jobName, relPath); err != nil {
		return fmt.Errorf("state: delete sync record %s/%s: %w", jobName, relPath, err)
	}
	return nil
}

// GetUploadSession returns the pending resumable session for one file.
func (s *Store) GetUploadSession(ctx context.Context, jobName, relPath string) (*UploadSession, error) {
	const query = `SELECT job_name, rel_path, session_uri, local_mtime, local_size, created_at
		FROM upload_sessions WHERE job_name = ? AND rel_path = ?`
	sess, err := scanUploadSession(s.db.QueryRowContext(ctx, query, jobName, relPath))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, fmt.Errorf("state: upload session %s/%s: %w", jobName, relPath, ErrNotFound)
	}
	if err != nil {
		return nil, fmt.Errorf("state: read upload session %s/%s: %w", jobName, relPath, err)
	}
	return sess, nil
}

// ListUploadSessions returns every pending session of a job.
func (s *Store) ListUploadSessions(ctx context.Context, jobName string) ([]UploadSession, error) {
	const query = `SELECT job_name, rel_path, session_uri, local_mtime, local_size, created_at
		FROM upload_sessions WHERE job_name = ? ORDER BY rel_path`
	rows, err := s.db.QueryContext(ctx, query, jobName)
	if err != nil {
		return nil, fmt.Errorf("state: list upload sessions for %s: %w", jobName, err)
	}
	defer rows.Close()

	var sessions []UploadSession
	for rows.Next() {
		sess, err := scanUploadSession(rows)
		if err != nil {
			return nil, fmt.Errorf("state: list upload sessions for %s: %w", jobName, err)
		}
		sessions = append(sessions, *sess)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("state: list upload sessions for %s: %w", jobName, err)
	}
	return sessions, nil
}

// UpsertUploadSession records (or refreshes) a resumable session.
func (s *Store) UpsertUploadSession(ctx context.Context, sess UploadSession) error {
	const upsert = `INSERT INTO upload_sessions (job_name, rel_path, session_uri, local_mtime, local_size, created_at)
		VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
		ON CONFLICT(job_name, rel_path) DO UPDATE SET
			session_uri = excluded.session_uri,
			local_mtime = excluded.local_mtime,
			local_size = excluded.local_size`
	if _, err := s.db.ExecContext(ctx, upsert,
		sess.JobName, sess.RelPath, sess.SessionURI, sess.LocalMtime, sess.LocalSize); err != nil {
		return fmt.Errorf("state: upsert upload session %s/%s: %w", sess.JobName, sess.RelPath, err)
	}
	return nil
}

// DeleteUploadSession removes a pending session. Deleting an absent row
// succeeds.
func (s *Store) DeleteUploadSession(ctx context.Context, jobName, relPath string) error {
	if _, err := s.db.ExecContext(ctx,
		"DELETE FROM upload_sessions WHERE job_name = ? AND rel_path = ?",
		jobName, relPath); err != nil {
		return fmt.Errorf("state: delete upload session %s/%s: %w", jobName, relPath, err)
	}
	return nil
}

// RecordJobRun appends one execution record.
func (s *Store) RecordJobRun(ctx context.Context, run JobRun) error {
	const insert = `INSERT INTO job_runs (job_name, strategy, started_at, finished_at, status,
		files_uploaded, files_skipped, files_trashed, bytes_uploaded, artifact_name, error_message)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	if _, err := s.db.ExecContext(ctx, insert,
		run.JobName, run.Strategy, run.StartedAt.UnixNano(), run.FinishedAt.UnixNano(), run.Status,
		run.FilesUploaded, run.FilesSkipped, run.FilesTrashed, run.BytesUploaded,
		run.ArtifactName, run.ErrorMessage); err != nil {
		return fmt.Errorf("state: record job run for %s: %w", run.JobName, err)
	}
	return nil
}

// GetJobStats aggregates the tracked files, pending resumes and most recent run
// of a job. A job that never ran yields a zero-value JobStats with a nil
// LastRun.
func (s *Store) GetJobStats(ctx context.Context, jobName string) (*JobStats, error) {
	stats := &JobStats{}

	const syncAgg = `SELECT COUNT(*), COALESCE(SUM(local_size), 0) FROM sync_state WHERE job_name = ?`
	if err := s.db.QueryRowContext(ctx, syncAgg, jobName).
		Scan(&stats.TrackedFiles, &stats.TrackedBytes); err != nil {
		return nil, fmt.Errorf("state: aggregate sync records for %s: %w", jobName, err)
	}

	if err := s.db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM upload_sessions WHERE job_name = ?", jobName).
		Scan(&stats.PendingResumes); err != nil {
		return nil, fmt.Errorf("state: count upload sessions for %s: %w", jobName, err)
	}

	const lastRun = `SELECT id, job_name, strategy, started_at, finished_at, status,
		files_uploaded, files_skipped, files_trashed, bytes_uploaded, artifact_name, error_message
		FROM job_runs WHERE job_name = ? ORDER BY finished_at DESC, id DESC LIMIT 1`
	run, err := scanJobRun(s.db.QueryRowContext(ctx, lastRun, jobName))
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return stats, nil
	case err != nil:
		return nil, fmt.Errorf("state: read last run for %s: %w", jobName, err)
	}
	stats.LastRun = run
	return stats, nil
}

// GetJobRemoteDir returns the remote_dir bound to the job during its last run.
// The second result is false when the job has never recorded a remote_dir.
func (s *Store) GetJobRemoteDir(ctx context.Context, jobName string) (string, bool, error) {
	var remoteDir string
	err := s.db.QueryRowContext(ctx,
		"SELECT remote_dir FROM job_meta WHERE job_name = ?", jobName).Scan(&remoteDir)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("state: read job meta for %s: %w", jobName, err)
	}
	return remoteDir, true, nil
}

// ResetJobForRemoteDir clears the local binding of a job whose remote_dir
// changed: the old sync_state and upload_sessions rows are dropped and
// job_meta is rebound to newRemoteDir in one transaction. It returns the
// sessions that pointed at the previous remote directory so the caller can
// abort their session_uri best-effort.
func (s *Store) ResetJobForRemoteDir(ctx context.Context, jobName, newRemoteDir string) ([]UploadSession, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("state: begin reset for %s: %w", jobName, err)
	}
	defer tx.Rollback()

	const selectSessions = `SELECT job_name, rel_path, session_uri, local_mtime, local_size, created_at
		FROM upload_sessions WHERE job_name = ? ORDER BY rel_path`
	rows, err := tx.QueryContext(ctx, selectSessions, jobName)
	if err != nil {
		return nil, fmt.Errorf("state: read sessions for %s: %w", jobName, err)
	}
	var sessions []UploadSession
	for rows.Next() {
		sess, err := scanUploadSession(rows)
		if err != nil {
			rows.Close()
			return nil, fmt.Errorf("state: read sessions for %s: %w", jobName, err)
		}
		sessions = append(sessions, *sess)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, fmt.Errorf("state: read sessions for %s: %w", jobName, err)
	}
	rows.Close()

	if _, err := tx.ExecContext(ctx, "DELETE FROM sync_state WHERE job_name = ?", jobName); err != nil {
		return nil, fmt.Errorf("state: clear sync records for %s: %w", jobName, err)
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM upload_sessions WHERE job_name = ?", jobName); err != nil {
		return nil, fmt.Errorf("state: clear upload sessions for %s: %w", jobName, err)
	}
	const upsertMeta = `INSERT INTO job_meta (job_name, remote_dir, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
		ON CONFLICT(job_name) DO UPDATE SET remote_dir = excluded.remote_dir, updated_at = CURRENT_TIMESTAMP`
	if _, err := tx.ExecContext(ctx, upsertMeta, jobName, newRemoteDir); err != nil {
		return nil, fmt.Errorf("state: update job meta for %s: %w", jobName, err)
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("state: commit reset for %s: %w", jobName, err)
	}
	return sessions, nil
}

// rowScanner is the subset of database/sql row scanning used by the read
// helpers.
type rowScanner interface {
	Scan(dest ...any) error
}

func scanSyncRecord(row rowScanner) (*SyncRecord, error) {
	var (
		rec       SyncRecord
		updatedAt any
	)
	if err := row.Scan(&rec.JobName, &rec.RelPath, &rec.FileID, &rec.SyncedMD5,
		&rec.LocalMtime, &rec.LocalSize, &updatedAt); err != nil {
		return nil, err
	}
	rec.UpdatedAt = decodeSQLTime(updatedAt)
	return &rec, nil
}

func scanUploadSession(row rowScanner) (*UploadSession, error) {
	var (
		sess      UploadSession
		createdAt any
	)
	if err := row.Scan(&sess.JobName, &sess.RelPath, &sess.SessionURI,
		&sess.LocalMtime, &sess.LocalSize, &createdAt); err != nil {
		return nil, err
	}
	sess.CreatedAt = decodeSQLTime(createdAt)
	return &sess, nil
}

func scanJobRun(row rowScanner) (*JobRun, error) {
	var (
		run        JobRun
		startedAt  int64
		finishedAt int64
	)
	if err := row.Scan(&run.ID, &run.JobName, &run.Strategy, &startedAt, &finishedAt, &run.Status,
		&run.FilesUploaded, &run.FilesSkipped, &run.FilesTrashed, &run.BytesUploaded,
		&run.ArtifactName, &run.ErrorMessage); err != nil {
		return nil, err
	}
	run.StartedAt = time.Unix(0, startedAt).UTC()
	run.FinishedAt = time.Unix(0, finishedAt).UTC()
	return &run, nil
}

// decodeSQLTime converts a CURRENT_TIMESTAMP value (UTC text) into a time.Time,
// tolerating drivers that already hand back a time.Time.
func decodeSQLTime(value any) time.Time {
	switch v := value.(type) {
	case nil:
		return time.Time{}
	case time.Time:
		return v.UTC()
	case string:
		return parseSQLTimeText(v)
	case []byte:
		return parseSQLTimeText(string(v))
	default:
		return time.Time{}
	}
}

func parseSQLTimeText(s string) time.Time {
	for _, layout := range []string{"2006-01-02 15:04:05", "2006-01-02T15:04:05Z07:00", time.RFC3339Nano} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC()
		}
	}
	return time.Time{}
}
