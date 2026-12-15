// Package engine runs backup jobs against Google Drive.
//
// Every job runs in the three phases fixed by the design: a strictly read-only
// Plan over local_dir, a Guard that refuses destructive plans above the
// configured thresholds, and an Apply that only ever creates, updates or
// trashes Drive objects through DriveAPI.
//
// local_dir is never written to: all gsync bookkeeping lives in state.db and in
// the staging directory (<DataDir>/tmp).
package engine

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"sync"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/config"
	"github.com/chenpey/easy_suite/easygsync/internal/drive"
	"github.com/chenpey/easy_suite/easygsync/internal/scanner"
	"github.com/chenpey/easy_suite/easygsync/internal/state"
)

var (
	// ErrCircuitBreakerTripped reports a planned deletion set above
	// security.max_delete_count or security.max_delete_ratio. The job aborted
	// before any cloud write.
	ErrCircuitBreakerTripped = errors.New("circuit breaker tripped: planned deletions exceed threshold")
	// ErrEmptySourceDir reports an archive source that is missing, unreadable or
	// empty after filtering. Existing snapshots are kept untouched.
	ErrEmptySourceDir = errors.New("archive source directory contains no eligible files")
	// ErrIncompleteSourceTree reports an archive source with entries this run could
	// not read. Packing it would upload a snapshot that silently misses them, and
	// applyArchiveRetention would then trash a complete snapshot in its favour.
	ErrIncompleteSourceTree = errors.New("archive source tree contains unreadable entries")
	// ErrJobNotFound reports an unknown or disabled job selected with --job.
	ErrJobNotFound = errors.New("configured job not found")
)

// authExpired is the behaviour shared by the credential-expiry errors of the
// drive and auth packages; engine classifies them without importing internal/auth.
type authExpired interface {
	error
	IsAuthExpired() bool
}

// IsAuthExpired reports whether err means the stored credential is unusable and the
// operator must run 'gsync login' again. It matches both a 401 that survived the
// forced token refresh and a revoked or expired OAuth grant.
func IsAuthExpired(err error) bool {
	var expired authExpired
	return errors.As(err, &expired) && expired.IsAuthExpired()
}

// Job strategy values from config.toml.
const (
	strategyArchive = "archive"
	strategySync    = "sync"
)

// job_runs status values; these strings are part of the state.db contract.
const (
	statusSuccess               = "success"
	statusFailed                = "failed"
	statusDryRun                = "dry_run"
	statusAbortedCircuitBreaker = "aborted_circuit_breaker"
	statusInterrupted           = "interrupted"
)

// DriveAPI is the Google Drive surface the engine needs. *drive.Client
// implements it, which also makes PathResolver construction possible without a
// signature change.
type DriveAPI interface {
	GetFile(stopCtx, forceCtx context.Context, fileID string) (*drive.RemoteFile, error)
	ListChildren(stopCtx, forceCtx context.Context, parentID string) ([]drive.RemoteFile, error)
	FindChildByName(stopCtx, forceCtx context.Context, parentID, name string, wantFolder bool) (*drive.RemoteFile, error)
	CreateFolder(stopCtx, forceCtx context.Context, parentID, name string) (string, error)
	TrashFile(forceCtx context.Context, fileID string) error
	AbortUploadSession(forceCtx context.Context, sessionURI string) error
	UploadResumable(stopCtx, forceCtx context.Context, req drive.UploadRequest, sessions drive.SessionStore) (*drive.UploadResult, error)
}

// Compile-time contract: the production client satisfies DriveAPI, and DriveAPI
// satisfies drive.FolderClient so the engine can build drive.NewPathResolver from
// the injected API without any signature change.
var (
	_ DriveAPI           = (*drive.Client)(nil)
	_ drive.FolderClient = DriveAPI(nil)
)

// RunOptions selects what a single Engine.Run invocation does.
type RunOptions struct {
	JobFilter string // empty runs every enabled job, otherwise only that job
	DryRun    bool   // OR-ed with config.security.dry_run
}

// JobSummary is the outcome of one job inside a run.
type JobSummary struct {
	JobName       string
	Strategy      string
	Status        string
	FilesUploaded int
	FilesSkipped  int
	FilesTrashed  int
	BytesUploaded int64
	ArtifactName  string
	Err           error
}

// RunSummary is the outcome of one Engine.Run invocation.
type RunSummary struct {
	Jobs []JobSummary
}

// Engine executes configured jobs.
type Engine struct {
	cfg        *config.Config
	store      *state.Store
	drive      DriveAPI
	stagingDir string
	clock      func() time.Time
	logger     *slog.Logger
	out        io.Writer
	sessions   drive.SessionStore
}

// New returns an Engine. stagingDir is <DataDir>/tmp; clock, logger and out may
// be nil and then fall back to time.Now, a discarding logger and io.Discard.
func New(cfg *config.Config, store *state.Store, drv DriveAPI, stagingDir string, clock func() time.Time, logger *slog.Logger, out io.Writer) *Engine {
	if clock == nil {
		clock = time.Now
	}
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if out == nil {
		out = io.Discard
	}
	return &Engine{
		cfg:        cfg,
		store:      store,
		drive:      drv,
		stagingDir: stagingDir,
		clock:      clock,
		logger:     logger,
		out:        out,
		sessions:   stateSessionAdapter{store: store},
	}
}

// Run executes the selected jobs in configuration order.
//
// A job that fails, trips the circuit breaker or reads a dirty file never
// blocks the following independent jobs; only a cancelled stopCtx (signal) or a
// gone credential (see IsAuthExpired) stops the remaining jobs. The returned
// error is the join of every job error, so callers can classify it with
// errors.Is; exit-code severity aggregation belongs to the CLI.
func (e *Engine) Run(stopCtx, forceCtx context.Context, opts RunOptions) (*RunSummary, error) {
	dryRun := opts.DryRun || e.cfg.Security.DryRun
	jobs, err := e.selectJobs(opts.JobFilter)
	if err != nil {
		return nil, err
	}

	summary := &RunSummary{}
	var errs []error
	for _, job := range jobs {
		if stopCtx.Err() != nil {
			break
		}
		jobSummary := e.runJob(stopCtx, forceCtx, job, dryRun)
		summary.Jobs = append(summary.Jobs, jobSummary)
		if jobSummary.Err == nil {
			continue
		}
		errs = append(errs, jobSummary.Err)
		if IsAuthExpired(jobSummary.Err) {
			break
		}
	}
	return summary, errors.Join(errs...)
}

// selectJobs resolves RunOptions.JobFilter against the configuration. An
// explicit filter naming a disabled job is an error: a silent no-op would look
// like a successful backup.
func (e *Engine) selectJobs(jobFilter string) ([]config.JobConfig, error) {
	if jobFilter == "" {
		jobs := make([]config.JobConfig, 0, len(e.cfg.Jobs))
		for _, job := range e.cfg.Jobs {
			if job.IsEnabled() {
				jobs = append(jobs, job)
			}
		}
		return jobs, nil
	}
	for _, job := range e.cfg.Jobs {
		if job.Name != jobFilter {
			continue
		}
		if !job.IsEnabled() {
			return nil, fmt.Errorf("engine: job %q is disabled in config.toml: %w", job.Name, ErrJobNotFound)
		}
		return []config.JobConfig{job}, nil
	}
	return nil, fmt.Errorf("engine: no job named %q: %w", jobFilter, ErrJobNotFound)
}

// runJob executes one job and always records its outcome in job_runs.
func (e *Engine) runJob(stopCtx, forceCtx context.Context, job config.JobConfig, dryRun bool) JobSummary {
	startedAt := e.clock()
	e.logger.Info("engine: job started",
		"job", job.Name,
		"strategy", job.Strategy,
		"remote_dir", job.RemoteDir,
		"dry_run", dryRun)
	summary := JobSummary{JobName: job.Name, Strategy: job.Strategy}

	status, err := e.execute(stopCtx, forceCtx, job, dryRun, &summary)
	if status == "" {
		status = statusFailed
	}
	summary.Status = status
	summary.Err = err

	finishedAt := e.clock()
	record := state.JobRun{
		JobName:       job.Name,
		Strategy:      job.Strategy,
		StartedAt:     startedAt,
		FinishedAt:    finishedAt,
		Status:        status,
		FilesUploaded: summary.FilesUploaded,
		FilesSkipped:  summary.FilesSkipped,
		FilesTrashed:  summary.FilesTrashed,
		BytesUploaded: summary.BytesUploaded,
		ArtifactName:  summary.ArtifactName,
	}
	if err != nil {
		record.ErrorMessage = err.Error()
	}
	if recordErr := e.store.RecordJobRun(forceCtx, record); recordErr != nil {
		e.logger.Error("engine: record job run failed", "job", job.Name, "error", recordErr)
		if summary.Err == nil {
			summary.Err = recordErr
		}
	}
	duration := finishedAt.Sub(startedAt).Round(time.Millisecond)
	attrs := []any{
		"job", job.Name,
		"strategy", job.Strategy,
		"status", summary.Status,
		"dry_run", dryRun,
		"uploaded", summary.FilesUploaded,
		"skipped", summary.FilesSkipped,
		"trashed", summary.FilesTrashed,
		"bytes", summary.BytesUploaded,
		"duration", duration,
	}
	if summary.ArtifactName != "" {
		attrs = append(attrs, "artifact", summary.ArtifactName)
	}
	switch {
	case summary.Err == nil:
		e.logger.Info("engine: job finished", attrs...)
	case summary.Status == statusInterrupted:
		e.logger.Warn("engine: job interrupted", append(attrs, "error", summary.Err)...)
	default:
		e.logger.Error("engine: job finished with error", append(attrs, "error", summary.Err)...)
	}
	return summary
}

// execute dispatches one job onto its strategy runner and copies the counters
// it accumulated into summary.
func (e *Engine) execute(stopCtx, forceCtx context.Context, job config.JobConfig, dryRun bool, summary *JobSummary) (string, error) {
	filter, err := scanner.NewFilter(job.Exclude)
	if err != nil {
		return statusFailed, fmt.Errorf("engine: job %q exclude rules: %w", job.Name, err)
	}
	executor := &jobExecutor{
		engine:   e,
		job:      job,
		dryRun:   dryRun,
		filter:   filter,
		resolver: drive.NewPathResolver(e.drive),
	}

	var status string
	switch job.Strategy {
	case strategySync:
		status, err = executor.runSync(stopCtx, forceCtx)
	case strategyArchive:
		status, err = executor.runArchive(stopCtx, forceCtx)
	default:
		status, err = statusFailed, fmt.Errorf("engine: job %q has unsupported strategy %q", job.Name, job.Strategy)
	}

	summary.FilesUploaded = executor.filesUploaded
	summary.FilesSkipped = executor.filesSkipped
	summary.FilesTrashed = executor.filesTrashed
	summary.BytesUploaded = executor.bytesUploaded
	summary.ArtifactName = executor.artifactName
	return status, err
}

// jobExecutor carries the state of one Plan/Guard/Apply cycle of one job.
type jobExecutor struct {
	engine   *Engine
	job      config.JobConfig
	dryRun   bool
	filter   *scanner.Filter
	resolver *drive.PathResolver

	// mu guards the counters, rootFolderID and fileErr, which concurrent upload
	// workers update in parallel.
	mu sync.Mutex

	// rootFolderID is the canonical folder ID of remote_dir, resolved lazily and
	// reused for the whole job.
	rootFolderID string

	filesUploaded int
	filesSkipped  int
	filesTrashed  int
	bytesUploaded int64
	artifactName  string

	// fileErr is the first per-file failure. The job still finishes its other
	// files and is then recorded as failed.
	fileErr error
}

// statusFor maps an abort error onto the job_runs status to record.
func statusFor(stopCtx context.Context, err error) string {
	switch {
	case err == nil:
		return statusSuccess
	case stopCtx.Err() != nil,
		errors.Is(err, drive.ErrOperationInterrupted),
		errors.Is(err, drive.ErrInterruptedAtChunk),
		errors.Is(err, context.Canceled):
		return statusInterrupted
	default:
		return statusFailed
	}
}

// isInterruption reports whether err is a clean stop rather than a failure.
func isInterruption(stopCtx context.Context, err error) bool {
	return stopCtx.Err() != nil ||
		errors.Is(err, drive.ErrInterruptedAtChunk) ||
		errors.Is(err, drive.ErrOperationInterrupted) ||
		errors.Is(err, context.Canceled)
}

// recordFileFailure remembers the first per-file failure and keeps going.
func (ex *jobExecutor) recordFileFailure(err error) {
	ex.mu.Lock()
	if ex.fileErr == nil {
		ex.fileErr = err
	}
	ex.mu.Unlock()
	ex.engine.logger.Warn("engine: file failed, the job continues and retries it next run",
		"job", ex.job.Name, "error", err)
}

// addUploaded records one verified upload; concurrent workers call it after
// their per-file commit succeeds.
func (ex *jobExecutor) addUploaded(size int64) {
	ex.mu.Lock()
	defer ex.mu.Unlock()
	ex.filesUploaded++
	ex.bytesUploaded += size
}

// addSkipped records one file skipped by adoption.
func (ex *jobExecutor) addSkipped() {
	ex.mu.Lock()
	defer ex.mu.Unlock()
	ex.filesSkipped++
}

// firstFileError returns the first per-file failure recorded during the job.
func (ex *jobExecutor) firstFileError() error {
	ex.mu.Lock()
	defer ex.mu.Unlock()
	return ex.fileErr
}

// requireLocalDir enforces that local_dir exists and is a directory. A missing
// local_dir is never silently treated as an empty tree.
func (ex *jobExecutor) requireLocalDir() error {
	info, err := os.Stat(ex.job.LocalDir)
	if err != nil {
		return fmt.Errorf("engine: job %q local_dir %s: %w", ex.job.Name, ex.job.LocalDir, err)
	}
	if !info.IsDir() {
		return fmt.Errorf("engine: job %q local_dir %s is not a directory", ex.job.Name, ex.job.LocalDir)
	}
	return nil
}

// resolveRoot resolves the canonical folder ID of remote_dir, caching it for the
// rest of the job.
func (ex *jobExecutor) resolveRoot(stopCtx, forceCtx context.Context, createMissing bool) (string, bool, error) {
	ex.mu.Lock()
	cached := ex.rootFolderID
	ex.mu.Unlock()
	if cached != "" {
		return cached, true, nil
	}
	folderID, found, err := ex.resolver.ResolveDir(stopCtx, forceCtx, ex.job.RemoteDir, createMissing)
	if err != nil {
		return "", false, err
	}
	if found {
		ex.mu.Lock()
		if ex.rootFolderID == "" {
			ex.rootFolderID = folderID
		}
		folderID = ex.rootFolderID
		ex.mu.Unlock()
	}
	return folderID, found, nil
}

// remoteObject is one cloud file found by walkRemote. The enumeration keeps one
// entry per enumerated object rather than a map keyed by rel path, so two cloud
// files sharing a name are never silently merged: both count towards remoteTotal
// and both enter the deletion plan.
type remoteObject struct {
	relPath string
	file    drive.RemoteFile
}

// remoteTree accumulates the cloud enumeration of one job.
type remoteTree struct {
	objects []remoteObject
	// firstFileID records the file already collected for a rel path so a
	// duplicate can name both objects in the warning.
	firstFileID map[string]string
}

func newRemoteTree() *remoteTree {
	return &remoteTree{firstFileID: make(map[string]string)}
}

// add records one cloud file and warns when its rel path is already taken by
// another file ID: Drive permits duplicates, delete_extra must see both.
func (t *remoteTree) add(jobName string, logger *slog.Logger, object remoteObject) {
	if existing, dup := t.firstFileID[object.relPath]; dup {
		logger.Warn("engine: two cloud files share one path, both are kept and both are planned for deletion",
			"job", jobName, "rel_path", object.relPath,
			"file_id", object.file.ID, "duplicate_of", existing)
	} else {
		t.firstFileID[object.relPath] = object.file.ID
	}
	t.objects = append(t.objects, object)
}

// walkRemote collects every non-trashed file below folderID into tree, each with
// its '/'-joined path relative to remote_dir. Folders are recursed into but
// never collected: gsync only ever trashes files, never folders.
func (ex *jobExecutor) walkRemote(stopCtx, forceCtx context.Context, folderID, prefix string, tree *remoteTree) error {
	if stopCtx.Err() != nil {
		return drive.ErrOperationInterrupted
	}
	children, err := ex.engine.drive.ListChildren(stopCtx, forceCtx, folderID)
	if err != nil {
		return err
	}
	for _, child := range children {
		if stopCtx.Err() != nil {
			return drive.ErrOperationInterrupted
		}
		if child.Trashed {
			continue
		}
		relPath := child.Name
		if prefix != "" {
			relPath = prefix + "/" + child.Name
		}
		if child.MimeType == drive.FolderMimeType {
			if err := ex.walkRemote(stopCtx, forceCtx, child.ID, relPath, tree); err != nil {
				return err
			}
			continue
		}
		tree.add(ex.job.Name, ex.engine.logger, remoteObject{relPath: relPath, file: child})
	}
	return nil
}

// abortSessions best-effort cancels the remote resumable sessions of a job whose
// local binding was reset. A failure is a warning, never fatal: the cloud side
// is cleanup only.
func (ex *jobExecutor) abortSessions(forceCtx context.Context, sessions []state.UploadSession) {
	for _, session := range sessions {
		if err := ex.engine.drive.AbortUploadSession(forceCtx, session.SessionURI); err != nil {
			ex.engine.logger.Warn("engine: abort stale upload session failed",
				"job", ex.job.Name, "rel_path", session.RelPath, "error", err)
		}
	}
}

// remoteDirBinding records (or resets) the job_meta binding of remote_dir and
// reports whether the binding changed. A changed remote_dir clears the local
// sync_state and upload_sessions of the job and aborts the lingering remote
// sessions; cloud files in the previous directory are never deleted or moved.
func (ex *jobExecutor) remoteDirBinding(forceCtx context.Context) (changed bool, err error) {
	previous, recorded, err := ex.engine.store.GetJobRemoteDir(forceCtx, ex.job.Name)
	if err != nil {
		return false, err
	}
	changed = recorded && previous != ex.job.RemoteDir
	if changed {
		ex.engine.logger.Warn("engine: remote_dir changed; resetting local sync state and leaving the old cloud directory untouched",
			"job", ex.job.Name, "previous_remote_dir", previous, "remote_dir", ex.job.RemoteDir)
	}
	if !changed && recorded {
		return false, nil
	}
	if ex.dryRun {
		// A dry run never writes state.db; the changed binding is only reported.
		return changed, nil
	}
	sessions, err := ex.engine.store.ResetJobForRemoteDir(forceCtx, ex.job.Name, ex.job.RemoteDir)
	if err != nil {
		return changed, err
	}
	ex.abortSessions(forceCtx, sessions)
	return changed, nil
}

// stateSessionAdapter bridges *state.Store onto drive.SessionStore so
// internal/drive stays free of any state dependency.
type stateSessionAdapter struct {
	store *state.Store
}

// Get returns nil, nil when the job has no pending session for relPath.
func (a stateSessionAdapter) Get(forceCtx context.Context, jobName, relPath string) (*drive.UploadSession, error) {
	session, err := a.store.GetUploadSession(forceCtx, jobName, relPath)
	if errors.Is(err, state.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &drive.UploadSession{
		JobName:    session.JobName,
		RelPath:    session.RelPath,
		SessionURI: session.SessionURI,
		LocalMtime: session.LocalMtime,
		LocalSize:  session.LocalSize,
		CreatedAt:  session.CreatedAt,
	}, nil
}

// Upsert records a resumable session checkpoint.
func (a stateSessionAdapter) Upsert(forceCtx context.Context, session drive.UploadSession) error {
	return a.store.UpsertUploadSession(forceCtx, state.UploadSession{
		JobName:    session.JobName,
		RelPath:    session.RelPath,
		SessionURI: session.SessionURI,
		LocalMtime: session.LocalMtime,
		LocalSize:  session.LocalSize,
		CreatedAt:  session.CreatedAt,
	})
}

// Delete drops a resumable session checkpoint.
func (a stateSessionAdapter) Delete(forceCtx context.Context, jobName, relPath string) error {
	return a.store.DeleteUploadSession(forceCtx, jobName, relPath)
}
