package engine

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/chenpey/easy_suite/easygsync/internal/archiver"
	"github.com/chenpey/easy_suite/easygsync/internal/drive"
	"github.com/chenpey/easy_suite/easygsync/internal/scanner"
)

// archiveStampLen is the length of the "<YYYYMMDD-HHMMSSZ>" part of a snapshot
// name produced by archiver.FormatArchiveName.
const archiveStampLen = len("20060102-150405Z")

// runArchive packs local_dir into a .tar.zst snapshot, uploads it and applies the
// keep_versions retention afterwards. It never writes sync_state.
func (ex *jobExecutor) runArchive(stopCtx, forceCtx context.Context) (string, error) {
	if _, err := ex.remoteDirBinding(forceCtx); err != nil {
		return statusFor(stopCtx, err), err
	}
	files, err := ex.scanArchiveSource(stopCtx)
	if err != nil {
		return statusFor(stopCtx, err), err
	}

	rootFolderID, found, err := ex.resolveRoot(stopCtx, forceCtx, !ex.dryRun)
	if err != nil {
		return statusFor(stopCtx, err), err
	}
	var snapshots []drive.RemoteFile
	if found {
		snapshots, err = ex.listSnapshots(stopCtx, forceCtx, rootFolderID)
		if err != nil {
			return statusFor(stopCtx, err), err
		}
	}

	if ex.dryRun {
		if err := ex.printArchivePlan(files, snapshots); err != nil {
			return statusFor(stopCtx, err), err
		}
		return statusDryRun, nil
	}

	staged, err := ex.resumableArchive(forceCtx)
	if err != nil {
		return statusFor(stopCtx, err), err
	}
	if staged == nil {
		if err := ex.clearStaleArchiveArtifacts(stopCtx, forceCtx); err != nil {
			return statusFor(stopCtx, err), err
		}
		archiveName, err := ex.nextArchiveName(snapshots)
		if err != nil {
			return statusFor(stopCtx, err), err
		}
		packed, packErr := archiver.PackTarZst(stopCtx, ex.job.LocalDir, files, ex.engine.stagingDir, archiveName)
		if packErr != nil {
			return statusFor(stopCtx, packErr), packErr
		}
		staged = packed
		ex.engine.logger.Info("engine: packed archive snapshot",
			"job", ex.job.Name, "artifact", packed.ArchiveName,
			"files", packed.FileCount, "bytes", packed.Size)
	} else {
		ex.engine.logger.Info("engine: resuming the staged archive snapshot",
			"job", ex.job.Name, "artifact", staged.ArchiveName, "bytes", staged.Size)
	}

	result, err := ex.engine.drive.UploadResumable(stopCtx, forceCtx, drive.UploadRequest{
		JobName:        ex.job.Name,
		RelPath:        staged.ArchiveName,
		LocalAbsPath:   staged.ArchivePath,
		ParentFolderID: rootFolderID,
		RemoteName:     staged.ArchiveName,
		ChunkSizeBytes: ex.engine.cfg.ChunkSizeBytes(),
	}, ex.engine.sessions)
	if err != nil {
		// The upload_sessions row and the staging file stay behind so the next
		// run resumes instead of re-compressing gigabytes.
		return statusFor(stopCtx, err), err
	}

	if err := ex.engine.store.DeleteUploadSession(forceCtx, ex.job.Name, staged.ArchiveName); err != nil {
		return statusFailed, err
	}
	if err := os.Remove(staged.ArchivePath); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return statusFailed, fmt.Errorf("engine: remove staged archive %s: %w", staged.ArchivePath, err)
	}
	ex.filesUploaded = 1
	ex.bytesUploaded = result.Size
	ex.artifactName = staged.ArchiveName
	ex.engine.logger.Info("engine: uploaded archive snapshot",
		"job", ex.job.Name, "artifact", staged.ArchiveName, "bytes", result.Size)

	if err := ex.applyArchiveRetention(stopCtx, forceCtx, rootFolderID); err != nil {
		return statusFor(stopCtx, err), err
	}
	return statusSuccess, nil
}

// scanArchiveSource scans the source tree read-only and refuses to pack anything
// when it is missing, unreadable, incomplete or empty after filtering. Existing
// snapshots are then left untouched: an unmounted disk or a directory this run
// could not read must never roll the history away.
func (ex *jobExecutor) scanArchiveSource(stopCtx context.Context) ([]scanner.LocalFile, error) {
	info, err := os.Stat(ex.job.LocalDir)
	if err != nil {
		return nil, fmt.Errorf("engine: job %q local_dir %s: %w: %w", ex.job.Name, ex.job.LocalDir, ErrEmptySourceDir, err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("engine: job %q local_dir %s is not a directory: %w", ex.job.Name, ex.job.LocalDir, ErrEmptySourceDir)
	}
	files, unreadable, err := scanner.ScanDir(stopCtx, ex.job.LocalDir, ex.filter, ex.engine.logger)
	if err != nil {
		if stopCtx.Err() != nil {
			return nil, drive.ErrOperationInterrupted
		}
		return nil, fmt.Errorf("engine: scan %s: %w: %w", ex.job.LocalDir, ErrEmptySourceDir, err)
	}
	if len(unreadable) > 0 {
		paths := make([]string, 0, len(unreadable))
		for _, entry := range unreadable {
			paths = append(paths, entry.RelPath)
		}
		return nil, fmt.Errorf("engine: job %q local_dir %s has %d unreadable path(s) (%s); keeping the existing snapshots: %w",
			ex.job.Name, ex.job.LocalDir, len(unreadable), strings.Join(paths, ", "), ErrIncompleteSourceTree)
	}
	if len(files) == 0 {
		return nil, fmt.Errorf("engine: job %q local_dir %s has no eligible file; keeping the existing snapshots: %w",
			ex.job.Name, ex.job.LocalDir, ErrEmptySourceDir)
	}
	return files, nil
}

// listSnapshots returns the snapshots of this job in remote_dir root, newest
// first. Other files and folders are never touched.
func (ex *jobExecutor) listSnapshots(stopCtx, forceCtx context.Context, rootFolderID string) ([]drive.RemoteFile, error) {
	children, err := ex.engine.drive.ListChildren(stopCtx, forceCtx, rootFolderID)
	if err != nil {
		return nil, err
	}
	snapshots := make([]drive.RemoteFile, 0, len(children))
	for _, child := range children {
		if stopCtx.Err() != nil {
			return nil, drive.ErrOperationInterrupted
		}
		if child.Trashed || child.MimeType == drive.FolderMimeType {
			continue
		}
		if !archiver.IsJobArchiveName(ex.job.Name, child.Name) {
			continue
		}
		snapshots = append(snapshots, child)
	}
	sortSnapshotsNewestFirst(ex.job.Name, snapshots)
	return snapshots, nil
}

// sortSnapshotsNewestFirst orders snapshots by the UTC stamp inside the name,
// then by the same-second sequence, then by creation time and ID — the order the
// design fixes for keep_versions.
func sortSnapshotsNewestFirst(jobName string, snapshots []drive.RemoteFile) {
	sort.Slice(snapshots, func(i, j int) bool {
		leftStamp, leftSeq := snapshotStampAndSeq(jobName, snapshots[i].Name)
		rightStamp, rightSeq := snapshotStampAndSeq(jobName, snapshots[j].Name)
		if leftStamp != rightStamp {
			return leftStamp > rightStamp
		}
		if leftSeq != rightSeq {
			return leftSeq > rightSeq
		}
		if !snapshots[i].CreatedTime.Equal(snapshots[j].CreatedTime) {
			return snapshots[i].CreatedTime.After(snapshots[j].CreatedTime)
		}
		return snapshots[i].ID > snapshots[j].ID
	})
}

// snapshotStampAndSeq extracts "<YYYYMMDD-HHMMSSZ>" and the optional "-001".."-999"
// sequence from a snapshot name.
func snapshotStampAndSeq(jobName, fileName string) (stamp string, seq int) {
	if !archiver.IsJobArchiveName(jobName, fileName) {
		return "", 0
	}
	rest := strings.TrimPrefix(fileName, jobName+"-")
	if len(rest) < archiveStampLen {
		return "", 0
	}
	stamp = rest[:archiveStampLen]
	seqStart := archiveStampLen + 1
	seqEnd := len(rest) - len(".tar.zst")
	if seqEnd > seqStart {
		if parsed, err := strconv.Atoi(rest[seqStart:seqEnd]); err == nil {
			seq = parsed
		}
	}
	return stamp, seq
}

// nextArchiveName picks the snapshot name of this run, retreating to the
// "-001".."-999" suffix when the same second already holds a snapshot. Running
// out of suffixes is an error: reusing a name would overwrite a snapshot, so the
// run waits for the next second instead.
func (ex *jobExecutor) nextArchiveName(existing []drive.RemoteFile) (string, error) {
	taken := make(map[string]struct{}, len(existing))
	for _, snapshot := range existing {
		taken[snapshot.Name] = struct{}{}
	}
	now := ex.engine.clock()
	for seq := 0; seq <= 999; seq++ {
		name := archiver.FormatArchiveName(ex.job.Name, now, seq)
		if _, clash := taken[name]; !clash {
			return name, nil
		}
	}
	return "", fmt.Errorf("engine: job %q already has %d snapshots stamped %s; every name suffix up to -999 is taken",
		ex.job.Name, len(existing), now.UTC().Format("20060102-150405Z"))
}

// resumableArchive returns the staged snapshot of an interrupted run when both
// the upload_sessions row and <stagingDir>/<name> with the recorded (mtime, size)
// still exist.
func (ex *jobExecutor) resumableArchive(forceCtx context.Context) (*archiver.PackResult, error) {
	sessions, err := ex.engine.store.ListUploadSessions(forceCtx, ex.job.Name)
	if err != nil {
		return nil, err
	}
	for _, session := range sessions {
		if !archiver.IsJobArchiveName(ex.job.Name, session.RelPath) {
			continue
		}
		archivePath := filepath.Join(ex.engine.stagingDir, session.RelPath)
		info, statErr := os.Stat(archivePath)
		if statErr != nil || !info.Mode().IsRegular() {
			continue
		}
		if info.ModTime().UnixNano() != session.LocalMtime || info.Size() != session.LocalSize {
			continue
		}
		return &archiver.PackResult{
			ArchivePath: archivePath,
			ArchiveName: session.RelPath,
			Size:        info.Size(),
			MtimeNS:     info.ModTime().UnixNano(),
		}, nil
	}
	return nil, nil
}

// clearStaleArchiveArtifacts drops the pending sessions and the staging files of
// this job that a new pack is about to replace. Only files whose name matches
// this job's snapshot pattern are removed.
func (ex *jobExecutor) clearStaleArchiveArtifacts(stopCtx, forceCtx context.Context) error {
	sessions, err := ex.engine.store.ListUploadSessions(forceCtx, ex.job.Name)
	if err != nil {
		return err
	}
	for _, session := range sessions {
		if stopCtx.Err() != nil {
			return drive.ErrOperationInterrupted
		}
		if err := ex.engine.drive.AbortUploadSession(forceCtx, session.SessionURI); err != nil {
			ex.engine.logger.Warn("engine: abort stale archive session failed",
				"job", ex.job.Name, "artifact", session.RelPath, "error", err)
		}
		if err := ex.engine.store.DeleteUploadSession(forceCtx, ex.job.Name, session.RelPath); err != nil {
			return err
		}
		if archiver.IsJobArchiveName(ex.job.Name, session.RelPath) {
			ex.removeStagingFile(filepath.Join(ex.engine.stagingDir, session.RelPath))
		}
	}

	entries, err := os.ReadDir(ex.engine.stagingDir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("engine: list staging dir %s: %w", ex.engine.stagingDir, err)
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := strings.TrimSuffix(entry.Name(), ".part")
		if !archiver.IsJobArchiveName(ex.job.Name, name) {
			continue
		}
		if stopCtx.Err() != nil {
			return drive.ErrOperationInterrupted
		}
		ex.removeStagingFile(filepath.Join(ex.engine.stagingDir, entry.Name()))
	}
	return nil
}

// removeStagingFile deletes one stale staging file, treating a missing file as
// already cleaned.
func (ex *jobExecutor) removeStagingFile(path string) {
	if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		ex.engine.logger.Warn("engine: remove stale staging file failed", "path", path, "error", err)
		return
	}
	ex.engine.logger.Debug("engine: removed stale staging file", "path", path)
}

// applyArchiveRetention trashes the snapshots beyond keep_versions. Retention is
// explicit policy, so it is never gated by the sync circuit breaker.
func (ex *jobExecutor) applyArchiveRetention(stopCtx, forceCtx context.Context, rootFolderID string) error {
	keep := ex.job.EffectiveKeepVersions()
	if keep == 0 {
		// 0 disables retention entirely.
		return nil
	}
	snapshots, err := ex.listSnapshots(stopCtx, forceCtx, rootFolderID)
	if err != nil {
		return err
	}
	for index, snapshot := range snapshots {
		if index < keep {
			continue
		}
		if stopCtx.Err() != nil {
			return drive.ErrOperationInterrupted
		}
		if err := ex.engine.drive.TrashFile(forceCtx, snapshot.ID); err != nil {
			return fmt.Errorf("engine: trash old archive snapshot %s: %w", snapshot.Name, err)
		}
		ex.filesTrashed++
		ex.engine.logger.Info("engine: trashed old archive snapshot",
			"job", ex.job.Name, "artifact", snapshot.Name, "file_id", snapshot.ID)
	}
	return nil
}

// printArchivePlan writes the dry-run plan without touching the cloud. Retention
// is previewed the way applyArchiveRetention computes it: the upload of this run
// happens first, so only keep-1 of the existing snapshots survive (keep == 0
// disables retention entirely).
func (ex *jobExecutor) printArchivePlan(files []scanner.LocalFile, snapshots []drive.RemoteFile) error {
	out := ex.engine.out
	var scannedBytes int64
	for _, file := range files {
		scannedBytes += file.Size
	}
	nextName, err := ex.nextArchiveName(snapshots)
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "DRY-RUN archive job %q (remote_dir %s, keep_versions=%d)\n",
		ex.job.Name, ex.job.RemoteDir, ex.job.EffectiveKeepVersions())
	fmt.Fprintf(out, "  [UPLOAD] %s (%d file(s), %d byte(s))\n",
		nextName, len(files), scannedBytes)
	keep := ex.job.EffectiveKeepVersions()
	if keep == 0 {
		fmt.Fprintf(out, "  would keep every existing snapshot (%d present)\n", len(snapshots))
		return nil
	}
	// keepExisting is keep minus the snapshot this run is about to upload.
	keepExisting := keep - 1
	if keepExisting < 0 {
		keepExisting = 0
	}
	if keepExisting > len(snapshots) {
		keepExisting = len(snapshots)
	}
	fmt.Fprintf(out, "  would keep %d of %d existing snapshot(s) (keep_versions=%d counts the new one)\n",
		keepExisting, len(snapshots), keep)
	for index, snapshot := range snapshots {
		if index < keepExisting {
			continue
		}
		fmt.Fprintf(out, "  [DELETE] %s\n", snapshot.Name)
	}
	return nil
}
