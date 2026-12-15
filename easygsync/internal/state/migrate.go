package state

import (
	"context"
	"fmt"
)

// schemaVersion is the PRAGMA user_version value written by this binary.
const schemaVersion = 1

// v1Schema is the idempotent v0 -> v1 migration.
const v1Schema = `
CREATE TABLE IF NOT EXISTS sync_state (
    job_name       TEXT NOT NULL,
    rel_path       TEXT NOT NULL,
    file_id        TEXT NOT NULL,
    synced_md5     TEXT NOT NULL,
    local_mtime    INTEGER NOT NULL,
    local_size     INTEGER NOT NULL,
    updated_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (job_name, rel_path)
);

CREATE TABLE IF NOT EXISTS upload_sessions (
    job_name       TEXT NOT NULL,
    rel_path       TEXT NOT NULL,
    session_uri    TEXT NOT NULL,
    local_mtime    INTEGER NOT NULL,
    local_size     INTEGER NOT NULL,
    created_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (job_name, rel_path)
);

CREATE TABLE IF NOT EXISTS job_runs (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    job_name       TEXT NOT NULL,
    strategy       TEXT NOT NULL,
    started_at     INTEGER NOT NULL,
    finished_at    INTEGER NOT NULL,
    status         TEXT NOT NULL,
    files_uploaded INTEGER NOT NULL DEFAULT 0,
    files_skipped  INTEGER NOT NULL DEFAULT 0,
    files_trashed  INTEGER NOT NULL DEFAULT 0,
    bytes_uploaded INTEGER NOT NULL DEFAULT 0,
    artifact_name  TEXT NOT NULL DEFAULT '',
    error_message  TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_job_runs_job_finished
    ON job_runs(job_name, finished_at DESC);

CREATE TABLE IF NOT EXISTS job_meta (
    job_name       TEXT PRIMARY KEY,
    remote_dir     TEXT NOT NULL,
    updated_at     DATETIME DEFAULT CURRENT_TIMESTAMP
);
`

// requiredTables are verified when the database already reports the current
// schema version.
var requiredTables = []string{"sync_state", "upload_sessions", "job_runs", "job_meta"}

// migrate brings state.db to schemaVersion. It refuses to open databases newer
// than this binary understands so an older build can never corrupt a newer
// schema.
func (s *Store) migrate(ctx context.Context) error {
	var current int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&current); err != nil {
		return fmt.Errorf("state: read user_version of %s: %w", s.path, err)
	}

	switch {
	case current == schemaVersion:
		return s.verifySchema(ctx)
	case current > schemaVersion:
		return fmt.Errorf("state: %s uses schema version %d but this gsync supports version %d; upgrade gsync",
			s.path, current, schemaVersion)
	case current == 0:
		if err := s.applyV1(ctx); err != nil {
			return err
		}
		return s.verifySchema(ctx)
	default:
		return fmt.Errorf("state: %s uses unsupported schema version %d", s.path, current)
	}
}

func (s *Store) applyV1(ctx context.Context) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("state: begin migration of %s: %w", s.path, err)
	}
	defer tx.Rollback()

	if _, err := tx.ExecContext(ctx, v1Schema); err != nil {
		return fmt.Errorf("state: migrate %s to version %d: %w", s.path, schemaVersion, err)
	}
	if _, err := tx.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", schemaVersion)); err != nil {
		return fmt.Errorf("state: set user_version of %s: %w", s.path, err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("state: commit migration of %s: %w", s.path, err)
	}
	return nil
}

func (s *Store) verifySchema(ctx context.Context) error {
	for _, table := range requiredTables {
		var count int
		if err := s.db.QueryRowContext(ctx,
			"SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?", table).Scan(&count); err != nil {
			return fmt.Errorf("state: inspect schema of %s: %w", s.path, err)
		}
		if count == 0 {
			return fmt.Errorf("state: %s is missing table %q", s.path, table)
		}
	}
	return nil
}
