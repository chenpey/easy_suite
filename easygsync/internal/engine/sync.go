package engine

import (
	"context"
	"fmt"
	"os"
	"path"
	"sort"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/chenpey/easy_suite/easygsync/internal/drive"
	"github.com/chenpey/easy_suite/easygsync/internal/scanner"
	"github.com/chenpey/easy_suite/easygsync/internal/state"
)

// Delete markers shared by the dry-run output and the plan log, so a deletion
// that only exists because an exclude rule hides its local twin is never silent.
const (
	deleteMarkerMissing  = "[DELETE]"
	deleteMarkerExcluded = "[DELETE (excluded)]"
)

// syncUpload is one planned file upload.
type syncUpload struct {
	file       scanner.LocalFile
	existingID string // file_id recorded in sync_state, empty for a new cloud file
}

// mtimeUpdate is a tracked file whose content is unchanged but whose mtime
// moved; only sync_state.local_mtime needs refreshing.
type mtimeUpdate struct {
	relPath string
	mtimeNS int64
}

// remoteEntry is a cloud file that delete_extra plans to trash.
type remoteEntry struct {
	relPath  string
	file     drive.RemoteFile
	excluded bool // matched an exclude rule but still exists in the cloud
}

// syncPlan is the read-only outcome of the Plan phase.
type syncPlan struct {
	uploads      []syncUpload
	mtimeUpdates []mtimeUpdate
	skipped      int

	toDelete       []remoteEntry
	remoteTotal    int // every non-trashed cloud file under remote_dir
	excludedDelete int // how many of toDelete matched an exclude rule

	localPaths  map[string]struct{} // every scanned local rel path
	remotePaths map[string]struct{} // every cloud file seen before the deletions

	// unreadable lists the local paths this run could not read. A cloud file
	// matching one of them (the entry itself or a path below an unreadable
	// directory) is never planned for deletion: its local twin may still exist.
	unreadable []scanner.UnreadableEntry
	// protectedDeletes counts the cloud files held back for that reason.
	protectedDeletes int
}

// runSync executes the Plan -> Guard -> Apply cycle of a sync job.
func (ex *jobExecutor) runSync(stopCtx, forceCtx context.Context) (string, error) {
	if err := ex.requireLocalDir(); err != nil {
		return statusFailed, err
	}
	stateMap, err := ex.loadSyncState(forceCtx)
	if err != nil {
		return statusFor(stopCtx, err), err
	}

	plan, err := ex.planSync(stopCtx, forceCtx, stateMap)
	if err != nil {
		return statusFor(stopCtx, err), err
	}
	ex.filesSkipped = plan.skipped

	// The guard runs before any cloud write and in every mode: a dry run also
	// has to prove that the real run would be safe.
	if err := CheckCircuitBreaker(len(plan.toDelete), plan.remoteTotal,
		ex.engine.cfg.Security.MaxDeleteCount, ex.engine.cfg.Security.MaxDeleteRatio); err != nil {
		ex.engine.logger.Error("engine: circuit breaker tripped, aborting job before any cloud write",
			"job", ex.job.Name,
			"planned_deletes", len(plan.toDelete),
			"excluded_deletes", plan.excludedDelete,
			"remote_total", plan.remoteTotal,
			"max_delete_count", ex.engine.cfg.Security.MaxDeleteCount,
			"max_delete_ratio", ex.engine.cfg.Security.MaxDeleteRatio)
		return statusAbortedCircuitBreaker, err
	}
	if plan.excludedDelete > 0 {
		ex.engine.logger.Warn("engine: exclude rules match cloud files that delete_extra will trash",
			"job", ex.job.Name, "excluded_deletes", plan.excludedDelete)
	}
	ex.logSyncPlan(plan)

	if ex.dryRun {
		ex.printSyncPlan(plan)
		return statusDryRun, nil
	}

	if err := ex.applySyncMtimeUpdates(forceCtx, plan); err != nil {
		return statusFor(stopCtx, err), err
	}

	status, err := ex.applySyncUploads(stopCtx, forceCtx, plan)
	if err != nil {
		return status, err
	}

	if ex.job.SyncOptions.DeleteExtra {
		if err := ex.applySyncDeletions(stopCtx, forceCtx, plan, stateMap); err != nil {
			return statusFor(stopCtx, err), err
		}
	}

	if fileErr := ex.firstFileError(); fileErr != nil {
		return statusFailed, fileErr
	}
	return statusSuccess, nil
}

// loadSyncState binds the job to its remote_dir and returns the tracked files. A
// changed remote_dir clears the stale binding; a dry run only reports it and
// assumes an empty baseline in memory.
func (ex *jobExecutor) loadSyncState(forceCtx context.Context) (map[string]state.SyncRecord, error) {
	changed, err := ex.remoteDirBinding(forceCtx)
	if err != nil {
		return nil, err
	}
	if changed {
		return map[string]state.SyncRecord{}, nil
	}
	return ex.engine.store.ListSyncRecords(forceCtx, ex.job.Name)
}

// planSync scans local_dir read-only, diffs it against sync_state and, when
// delete_extra is set, enumerates the cloud tree to collect the deletion set.
func (ex *jobExecutor) planSync(stopCtx, forceCtx context.Context, stateMap map[string]state.SyncRecord) (*syncPlan, error) {
	files, unreadable, err := scanner.ScanDir(stopCtx, ex.job.LocalDir, ex.filter, ex.engine.logger)
	if err != nil {
		return nil, fmt.Errorf("engine: scan %s: %w", ex.job.LocalDir, err)
	}

	plan := &syncPlan{localPaths: make(map[string]struct{}, len(files)), unreadable: unreadable}
	if len(unreadable) > 0 {
		ex.recordUnreadable(unreadable)
	}
	for _, file := range files {
		plan.localPaths[file.RelPath] = struct{}{}
		if stopCtx.Err() != nil {
			return nil, drive.ErrOperationInterrupted
		}
		record, tracked := stateMap[file.RelPath]
		switch {
		case tracked && record.LocalMtime == file.MtimeNS && record.LocalSize == file.Size:
			plan.skipped++
		case tracked && record.LocalSize == file.Size:
			// Same size, moved mtime: only a content hash can tell a touch from
			// an edit. A file that cannot be read is skipped like a failed upload,
			// never a reason to abort the whole plan.
			localMD5, _, hashErr := scanner.ComputeFileMD5(stopCtx, file.AbsPath)
			if hashErr != nil {
				if stopCtx.Err() != nil {
					return nil, drive.ErrOperationInterrupted
				}
				ex.recordFileFailure(fmt.Errorf("engine: hash %s: %w", file.AbsPath, hashErr))
				plan.skipped++
				continue
			}
			if localMD5 == record.SyncedMD5 {
				plan.mtimeUpdates = append(plan.mtimeUpdates, mtimeUpdate{relPath: file.RelPath, mtimeNS: file.MtimeNS})
				plan.skipped++
				continue
			}
			plan.uploads = append(plan.uploads, syncUpload{file: file, existingID: record.FileID})
		default:
			existing := ""
			if tracked {
				existing = record.FileID
			}
			plan.uploads = append(plan.uploads, syncUpload{file: file, existingID: existing})
		}
	}

	if !ex.job.SyncOptions.DeleteExtra {
		return plan, nil
	}

	cloudFiles, err := ex.enumerateRemote(stopCtx, forceCtx)
	if err != nil {
		return nil, err
	}
	plan.remoteTotal = len(cloudFiles)
	plan.remotePaths = make(map[string]struct{}, len(cloudFiles))
	for _, object := range cloudFiles {
		plan.remotePaths[object.relPath] = struct{}{}
		if _, present := plan.localPaths[object.relPath]; present {
			continue
		}
		if plan.coversUnreadable(object.relPath) {
			// The local twin may sit behind an unreadable directory: trashing the
			// cloud copy would destroy a healthy backup of a file that still exists.
			plan.protectedDeletes++
			continue
		}
		entry := remoteEntry{relPath: object.relPath, file: object.file,
			excluded: ex.filter.ShouldExclude(object.relPath, false)}
		if entry.excluded {
			plan.excludedDelete++
		}
		plan.toDelete = append(plan.toDelete, entry)
	}
	// Stable: two cloud files can legitimately share one rel path and must both
	// keep their enumeration order in the plan.
	sort.SliceStable(plan.toDelete, func(i, j int) bool {
		return plan.toDelete[i].relPath < plan.toDelete[j].relPath
	})
	return plan, nil
}

// coversUnreadable reports whether relPath was invisible to this run's scan:
// either the entry itself or one of its ancestor directories could not be read.
func (plan *syncPlan) coversUnreadable(relPath string) bool {
	for _, entry := range plan.unreadable {
		if entry.RelPath == relPath {
			return true
		}
		if entry.IsDir && strings.HasPrefix(relPath, entry.RelPath+"/") {
			return true
		}
	}
	return false
}

// recordUnreadable reports the local paths this run could not read. The job is
// recorded as failed even though it keeps going: a partially scanned tree is not
// a successful backup, and a permanently unreadable directory must stay visible
// instead of silently protecting nothing.
func (ex *jobExecutor) recordUnreadable(entries []scanner.UnreadableEntry) {
	paths := make([]string, 0, len(entries))
	for _, entry := range entries {
		paths = append(paths, entry.RelPath)
	}
	joined := strings.Join(paths, ", ")
	ex.engine.logger.Warn("engine: local paths could not be read; nothing below them is uploaded or deleted this run",
		"job", ex.job.Name, "unreadable", len(entries), "paths", joined)
	ex.recordFileFailure(fmt.Errorf("engine: %d local path(s) could not be read: %s", len(entries), joined))
}

// enumerateRemote returns every non-trashed cloud file under remote_dir, one
// entry per enumerated object. A remote_dir that does not exist yields an empty
// set and creates nothing.
func (ex *jobExecutor) enumerateRemote(stopCtx, forceCtx context.Context) ([]remoteObject, error) {
	tree := newRemoteTree()
	folderID, found, err := ex.resolveRoot(stopCtx, forceCtx, false)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, nil
	}
	if err := ex.walkRemote(stopCtx, forceCtx, folderID, "", tree); err != nil {
		return nil, err
	}
	return tree.objects, nil
}

// logSyncPlan records the plan of a real run, marking excluded deletions.
func (ex *jobExecutor) logSyncPlan(plan *syncPlan) {
	ex.engine.logger.Info("engine: sync plan",
		"job", ex.job.Name,
		"uploads", len(plan.uploads),
		"skipped", plan.skipped,
		"deletes", len(plan.toDelete),
		"protected_unreadable", plan.protectedDeletes,
		"remote_total", plan.remoteTotal)
	for _, entry := range plan.toDelete {
		// The marker is part of the message so an operator greps the log exactly
		// like the dry-run output.
		message := "engine: planned cloud soft delete " + deleteMarkerMissing
		reason := "missing_locally"
		if entry.excluded {
			message = "engine: planned cloud soft delete " + deleteMarkerExcluded
			reason = "excluded_by_rule"
		}
		ex.engine.logger.Info(message,
			"job", ex.job.Name, "rel_path", entry.relPath, "file_id", entry.file.ID, "reason", reason)
	}
}

// printSyncPlan writes the human-readable dry-run plan, marking cloud files that
// only exist remotely because an exclude rule hides their local twin.
func (ex *jobExecutor) printSyncPlan(plan *syncPlan) {
	out := ex.engine.out
	var uploadBytes int64
	for _, pending := range plan.uploads {
		uploadBytes += pending.file.Size
	}
	fmt.Fprintf(out, "DRY-RUN sync job %q (remote_dir %s, delete_extra=%t)\n",
		ex.job.Name, ex.job.RemoteDir, ex.job.SyncOptions.DeleteExtra)
	fmt.Fprintf(out, "  would upload %d file(s), %d byte(s)\n", len(plan.uploads), uploadBytes)
	for _, pending := range plan.uploads {
		fmt.Fprintf(out, "  [UPLOAD] %s (%d bytes)\n", pending.file.RelPath, pending.file.Size)
	}
	fmt.Fprintf(out, "  would skip %d file(s)\n", plan.skipped)
	fmt.Fprintf(out, "  would soft delete %d of %d cloud file(s)\n", len(plan.toDelete), plan.remoteTotal)
	if plan.protectedDeletes > 0 {
		fmt.Fprintf(out, "  would keep %d cloud file(s) under unreadable local paths\n", plan.protectedDeletes)
	}
	for _, entry := range plan.toDelete {
		if entry.excluded {
			fmt.Fprintf(out, "  %s %s\n", deleteMarkerExcluded, entry.relPath)
			continue
		}
		fmt.Fprintf(out, "  %s %s\n", deleteMarkerMissing, entry.relPath)
	}
}

// applySyncMtimeUpdates records the new mtime of files whose content did not
// change.
func (ex *jobExecutor) applySyncMtimeUpdates(forceCtx context.Context, plan *syncPlan) error {
	for _, update := range plan.mtimeUpdates {
		if err := ex.engine.store.UpdateSyncMtime(forceCtx, ex.job.Name, update.relPath, update.mtimeNS); err != nil {
			return err
		}
	}
	return nil
}

// applySyncUploads uploads every planned file with up to
// security.max_concurrent_uploads workers. Each file keeps its own resumable
// session, streaming md5 and end-to-end integrity check; concurrency only
// overlaps distinct files. A single failed file is recorded and the job keeps
// going; an interruption or a gone credential stops scheduling new files and
// lets in-flight uploads pause at their next chunk boundary.
func (ex *jobExecutor) applySyncUploads(stopCtx, forceCtx context.Context, plan *syncPlan) (string, error) {
	if len(plan.uploads) == 0 {
		return statusSuccess, nil
	}
	workers := ex.engine.cfg.ConcurrentUploads()
	if workers > len(plan.uploads) {
		workers = len(plan.uploads)
	}
	uploadCtx, cancelUploads := context.WithCancel(stopCtx)
	defer cancelUploads()

	var (
		next      atomic.Int64
		completed atomic.Int64
		wg        sync.WaitGroup
		stopMu    sync.Mutex
		stopped   bool
		stopErr   error
	)
	stopJob := func(err error) {
		stopMu.Lock()
		if !stopped {
			stopped = true
			stopErr = err
		}
		stopMu.Unlock()
		cancelUploads()
	}

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				if uploadCtx.Err() != nil {
					return
				}
				index := int(next.Add(1) - 1)
				if index >= len(plan.uploads) {
					return
				}
				err := ex.uploadSyncFile(uploadCtx, forceCtx, plan.uploads[index])
				completed.Add(1)
				if err == nil {
					continue
				}
				switch {
				case IsAuthExpired(err):
					stopJob(err)
					return
				case isInterruption(uploadCtx, err):
					stopJob(err)
					return
				default:
					ex.recordFileFailure(err)
				}
			}
		}()
	}
	wg.Wait()

	if stopped {
		if IsAuthExpired(stopErr) {
			return statusFailed, stopErr
		}
		return statusInterrupted, stopErr
	}
	// A stop signal only interrupts between files: an upload that finished its
	// final chunk after the signal still commits and counts as success when it
	// was the last pending file, matching the sequential loop semantics.
	if stopCtx.Err() != nil && completed.Load() < int64(len(plan.uploads)) {
		return statusInterrupted, drive.ErrOperationInterrupted
	}
	return statusSuccess, nil
}

// uploadSyncFile ensures the parent folders, adopts an already-correct cloud
// file when possible and otherwise resumes or starts the resumable upload.
func (ex *jobExecutor) uploadSyncFile(stopCtx, forceCtx context.Context, pending syncUpload) error {
	rootFolderID, _, err := ex.resolveRoot(stopCtx, forceCtx, true)
	if err != nil {
		return err
	}
	parentFolderID, found, err := ex.resolver.EnsureParentDirs(stopCtx, forceCtx, rootFolderID, pending.file.RelPath, true)
	if err != nil {
		return err
	}
	if !found {
		return fmt.Errorf("engine: remote parent directory of %s is unavailable", pending.file.RelPath)
	}

	remoteName := path.Base(pending.file.RelPath)
	existingID := pending.existingID
	if existingID == "" {
		adopted, cloudID, lookupErr := ex.adoptOrReuseRemoteFile(stopCtx, forceCtx, pending, parentFolderID, remoteName)
		if lookupErr != nil {
			return lookupErr
		}
		if adopted {
			return nil
		}
		existingID = cloudID
	}

	result, err := ex.engine.drive.UploadResumable(stopCtx, forceCtx, drive.UploadRequest{
		JobName:        ex.job.Name,
		RelPath:        pending.file.RelPath,
		LocalAbsPath:   pending.file.AbsPath,
		ParentFolderID: parentFolderID,
		RemoteName:     remoteName,
		ExistingFileID: existingID,
		ChunkSizeBytes: ex.engine.cfg.ChunkSizeBytes(),
	}, ex.engine.sessions)
	if err != nil {
		return err
	}
	if err := ex.engine.store.CommitUploadSuccess(forceCtx, state.SyncRecord{
		JobName:    ex.job.Name,
		RelPath:    pending.file.RelPath,
		FileID:     result.FileID,
		SyncedMD5:  result.MD5Checksum,
		LocalMtime: result.LocalMtime,
		LocalSize:  result.Size,
	}, true); err != nil {
		return err
	}
	ex.addUploaded(result.Size)
	ex.engine.logger.Info("engine: uploaded file",
		"job", ex.job.Name, "rel_path", pending.file.RelPath, "file_id", result.FileID, "bytes", result.Size)
	return nil
}

// adoptOrReuseRemoteFile looks up a cloud file already carrying the target name
// under the target parent. When it holds exactly the local content (for example
// after state.db was removed) the upload is skipped and sync_state is committed;
// when it only owns the name, its file_id is returned so the upload updates it
// in place and delete_extra can never mistake it for an extra file.
func (ex *jobExecutor) adoptOrReuseRemoteFile(stopCtx, forceCtx context.Context, pending syncUpload, parentFolderID, remoteName string) (adopted bool, existingID string, err error) {
	remote, err := ex.engine.drive.FindChildByName(stopCtx, forceCtx, parentFolderID, remoteName, false)
	if err != nil {
		return false, "", err
	}
	if !drive.OwnsExpectedRemote(remote, remoteName, parentFolderID) {
		return false, "", nil
	}
	localMD5, _, err := scanner.ComputeFileMD5(stopCtx, pending.file.AbsPath)
	if err != nil {
		if stopCtx.Err() != nil {
			return false, "", drive.ErrOperationInterrupted
		}
		return false, "", fmt.Errorf("engine: hash %s: %w", pending.file.AbsPath, err)
	}
	// The scan's (mtime, size) is the only metadata that may reach sync_state:
	// when the file changed while it was hashed, adopting would record a content
	// digest that no longer matches the file. Skip it, never adopt it.
	info, statErr := os.Stat(pending.file.AbsPath)
	if statErr != nil {
		return false, "", fmt.Errorf("engine: stat %s after hashing: %w", pending.file.AbsPath, statErr)
	}
	if info.ModTime().UnixNano() != pending.file.MtimeNS || info.Size() != pending.file.Size {
		return false, "", fmt.Errorf("engine: %s changed while it was hashed (mtime %d, size %d); skipping adoption",
			pending.file.RelPath, info.ModTime().UnixNano(), info.Size())
	}
	if !drive.MatchesExpectedRemote(remote, remoteName, parentFolderID, pending.file.Size, localMD5) {
		return false, remote.ID, nil
	}
	if err := ex.engine.store.CommitUploadSuccess(forceCtx, state.SyncRecord{
		JobName:    ex.job.Name,
		RelPath:    pending.file.RelPath,
		FileID:     remote.ID,
		SyncedMD5:  localMD5,
		LocalMtime: pending.file.MtimeNS,
		LocalSize:  pending.file.Size,
	}, true); err != nil {
		return false, "", err
	}
	ex.addSkipped()
	ex.engine.logger.Info("engine: adopted matching cloud file without uploading",
		"job", ex.job.Name, "rel_path", pending.file.RelPath, "file_id", remote.ID)
	return true, "", nil
}

// applySyncDeletions trashes the planned cloud files one by one and only then
// drops their local rows. Folders are never trashed.
func (ex *jobExecutor) applySyncDeletions(stopCtx, forceCtx context.Context, plan *syncPlan, stateMap map[string]state.SyncRecord) error {
	for _, entry := range plan.toDelete {
		if stopCtx.Err() != nil {
			return drive.ErrOperationInterrupted
		}
		if entry.file.MimeType == drive.FolderMimeType {
			// Directory removal is never attempted; only files are trashed.
			continue
		}
		if err := ex.engine.drive.TrashFile(forceCtx, entry.file.ID); err != nil {
			return fmt.Errorf("engine: trash cloud file %s: %w", entry.relPath, err)
		}
		ex.filesTrashed++
		if err := ex.engine.store.DeleteSyncRecord(forceCtx, ex.job.Name, entry.relPath); err != nil {
			return err
		}
		if err := ex.engine.store.DeleteUploadSession(forceCtx, ex.job.Name, entry.relPath); err != nil {
			return err
		}
		ex.engine.logger.Info("engine: trashed cloud file missing locally",
			"job", ex.job.Name, "rel_path", entry.relPath, "file_id", entry.file.ID)
	}
	return ex.pruneOrphanedSyncRecords(stopCtx, forceCtx, plan, stateMap)
}

// pruneOrphanedSyncRecords drops sync_state rows whose file exists neither
// locally nor in the cloud (for example after a crash between TrashFile and the
// row deletion).
func (ex *jobExecutor) pruneOrphanedSyncRecords(stopCtx, forceCtx context.Context, plan *syncPlan, stateMap map[string]state.SyncRecord) error {
	for relPath := range stateMap {
		if stopCtx.Err() != nil {
			return drive.ErrOperationInterrupted
		}
		if _, local := plan.localPaths[relPath]; local {
			continue
		}
		if _, inCloud := plan.remotePaths[relPath]; inCloud {
			continue
		}
		if plan.coversUnreadable(relPath) {
			// The file may still exist behind an unreadable directory: keep its row
			// so the next complete scan can still diff against it.
			continue
		}
		if err := ex.engine.store.DeleteSyncRecord(forceCtx, ex.job.Name, relPath); err != nil {
			return err
		}
		ex.engine.logger.Debug("engine: pruned orphaned sync record", "job", ex.job.Name, "rel_path", relPath)
	}
	return nil
}
