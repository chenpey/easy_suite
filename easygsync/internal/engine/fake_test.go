package engine

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"

	"github.com/chenpey/easy_suite/easygsync/internal/archiver"
	"github.com/chenpey/easy_suite/easygsync/internal/config"
	"github.com/chenpey/easy_suite/easygsync/internal/drive"
	"github.com/chenpey/easy_suite/easygsync/internal/state"
)

// fakeDrive is an in-memory DriveAPI. It owns the remote tree (with the "root"
// alias mapped to the canonical "drive-root-id") and counts every write, so a
// test can assert that a dry run or a tripped circuit breaker never writes.
type fakeDrive struct {
	mu sync.Mutex

	rootID string
	files  map[string]*drive.RemoteFile
	blobs  map[string][]byte // uploaded file contents, for archive round-trip checks
	seq    int

	createFolderCalls int
	uploadCalls       int
	trashCalls        int
	abortCalls        int
	patchCalls        int // uploads that updated an existing file_id
	createFileCalls   int // uploads that created a new cloud file
	resumedUploads    int
	bytesUploaded     int64

	trashedIDs      []string
	trashedFolders  []string
	abortedSessions []string

	// interruptNextUpload makes the next upload stop at a chunk boundary after
	// recording the session, and cancels the run through cancelStop.
	interruptNextUpload bool
	cancelStop          context.CancelFunc

	// onListChildren runs once during the next ListChildren call. Archive tests
	// use it to modify a source file after the read-only scan and before packing.
	onListChildren func()

	// beforeUpload runs at the very start of UploadResumable, before the fake
	// lock is taken, so concurrency tests can observe overlapping uploads.
	beforeUpload func(relPath string)
	// findErr is consulted on every FindChildByName call; a test returns
	// drive.ErrUnauthorized for one name to fail exactly one file.
	findErr func(name string) error
	// onFindChild runs at the start of every FindChildByName call for the given
	// name. Adoption tests use it to change a local file in the window between
	// the read-only scan and the adoption hash.
	onFindChild func(name string)
}

func newFakeDrive() *fakeDrive {
	return &fakeDrive{
		rootID: "drive-root-id",
		files:  make(map[string]*drive.RemoteFile),
		blobs:  make(map[string][]byte),
	}
}

// writes counts every cloud mutation: folder creation, upload session start and
// data transfer, soft delete and session abort.
func (f *fakeDrive) writes() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.createFolderCalls + f.uploadCalls + f.trashCalls + f.abortCalls
}

func (f *fakeDrive) counters() (creates, uploads, patches, trashes, aborts int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.createFileCalls, f.uploadCalls, f.patchCalls, f.trashCalls, f.abortCalls
}

// addFolder creates a cloud folder below parentID.
func (f *fakeDrive) addFolder(parentID, name string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.seq++
	id := fmt.Sprintf("folder-%d", f.seq)
	f.files[id] = &drive.RemoteFile{
		ID:          id,
		Name:        name,
		MimeType:    drive.FolderMimeType,
		Parents:     []string{parentID},
		CreatedTime: time.Unix(0, int64(f.seq)).UTC(),
	}
	return id
}

// ensureFolder returns the folder id of name below parentID, creating it once.
func (f *fakeDrive) ensureFolder(t *testing.T, parentID, name string) string {
	t.Helper()
	f.mu.Lock()
	for _, file := range f.files {
		if file.MimeType != drive.FolderMimeType || file.Trashed || file.Name != name {
			continue
		}
		if len(file.Parents) == 1 && file.Parents[0] == parentID {
			id := file.ID
			f.mu.Unlock()
			return id
		}
	}
	f.mu.Unlock()
	return f.addFolder(parentID, name)
}

// ensurePath creates every folder of a "/a/b" remote path and returns its ID.
func (f *fakeDrive) ensurePath(t *testing.T, remoteDir string) string {
	t.Helper()
	parent := f.rootID
	if remoteDir == "/" {
		return parent
	}
	for _, segment := range splitRemoteDir(remoteDir) {
		parent = f.ensureFolder(t, parent, segment)
	}
	return parent
}

// findPath resolves an existing remote directory path without creating anything.
func (f *fakeDrive) findPath(remoteDir string) (string, bool) {
	parent := f.rootID
	if remoteDir == "/" {
		return parent, true
	}
	for _, segment := range splitRemoteDir(remoteDir) {
		child := f.childByName(parent, segment)
		if child == nil || child.MimeType != drive.FolderMimeType {
			return "", false
		}
		parent = child.ID
	}
	return parent, true
}

// addFile stores a cloud file with the given content and returns its ID.
func (f *fakeDrive) addFile(t *testing.T, parentID, name, content string) string {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	f.seq++
	id := fmt.Sprintf("file-%d", f.seq)
	sum := md5.Sum([]byte(content))
	f.files[id] = &drive.RemoteFile{
		ID:          id,
		Name:        name,
		Size:        int64(len(content)),
		MD5Checksum: hex.EncodeToString(sum[:]),
		Parents:     []string{parentID},
		CreatedTime: time.Unix(0, int64(f.seq)).UTC(),
	}
	return id
}

// setFileContent rewrites a cloud file, keeping its ID and name.
func (f *fakeDrive) setFileContent(t *testing.T, fileID, content string) {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	file, ok := f.files[fileID]
	if !ok {
		t.Fatalf("fake drive: unknown file %q", fileID)
	}
	sum := md5.Sum([]byte(content))
	file.Size = int64(len(content))
	file.MD5Checksum = hex.EncodeToString(sum[:])
}

// childByName returns the first non-trashed direct child of parentID called
// name, folder or file.
func (f *fakeDrive) childByName(parentID, name string) *drive.RemoteFile {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, file := range f.files {
		if file.Trashed || file.Name != name {
			continue
		}
		if len(file.Parents) == 1 && file.Parents[0] == parentID {
			copied := *file
			return &copied
		}
	}
	return nil
}

func (f *fakeDrive) children(parentID string) []drive.RemoteFile {
	f.mu.Lock()
	defer f.mu.Unlock()
	var result []drive.RemoteFile
	for _, file := range f.files {
		if file.Trashed || len(file.Parents) != 1 || file.Parents[0] != parentID {
			continue
		}
		result = append(result, *file)
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	return result
}

func (f *fakeDrive) GetFile(stopCtx, forceCtx context.Context, fileID string) (*drive.RemoteFile, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if stopCtx.Err() != nil {
		return nil, drive.ErrOperationInterrupted
	}
	if fileID == "root" {
		return &drive.RemoteFile{ID: f.rootID, Name: "My Drive", MimeType: drive.FolderMimeType}, nil
	}
	file, ok := f.files[fileID]
	if !ok || file.Trashed {
		return nil, nil
	}
	copied := *file
	return &copied, nil
}

func (f *fakeDrive) ListChildren(stopCtx, forceCtx context.Context, parentID string) ([]drive.RemoteFile, error) {
	f.mu.Lock()
	hook := f.onListChildren
	f.onListChildren = nil
	f.mu.Unlock()
	if hook != nil {
		hook()
	}
	if stopCtx.Err() != nil {
		return nil, drive.ErrOperationInterrupted
	}
	return f.children(parentID), nil
}

func (f *fakeDrive) FindChildByName(stopCtx, forceCtx context.Context, parentID, name string, wantFolder bool) (*drive.RemoteFile, error) {
	if stopCtx.Err() != nil {
		return nil, drive.ErrOperationInterrupted
	}
	f.mu.Lock()
	hook := f.findErr
	onFindChild := f.onFindChild
	f.mu.Unlock()
	if onFindChild != nil {
		onFindChild(name)
	}
	if hook != nil {
		if err := hook(name); err != nil {
			return nil, err
		}
	}
	file := f.childByName(parentID, name)
	if file == nil {
		return nil, nil
	}
	if wantFolder != (file.MimeType == drive.FolderMimeType) {
		return nil, nil
	}
	return file, nil
}

func (f *fakeDrive) CreateFolder(stopCtx, forceCtx context.Context, parentID, name string) (string, error) {
	if stopCtx.Err() != nil {
		return "", drive.ErrOperationInterrupted
	}
	f.mu.Lock()
	f.createFolderCalls++
	f.mu.Unlock()
	return f.addFolder(parentID, name), nil
}

func (f *fakeDrive) TrashFile(forceCtx context.Context, fileID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.trashCalls++
	f.trashedIDs = append(f.trashedIDs, fileID)
	file, ok := f.files[fileID]
	if !ok {
		return nil
	}
	if file.MimeType == drive.FolderMimeType {
		// gsync must never trash a folder; the test asserts this is empty.
		f.trashedFolders = append(f.trashedFolders, fileID)
		return nil
	}
	file.Trashed = true
	return nil
}

func (f *fakeDrive) AbortUploadSession(forceCtx context.Context, sessionURI string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.abortCalls++
	f.abortedSessions = append(f.abortedSessions, sessionURI)
	return nil
}

func (f *fakeDrive) UploadResumable(stopCtx, forceCtx context.Context, req drive.UploadRequest, sessions drive.SessionStore) (*drive.UploadResult, error) {
	f.mu.Lock()
	beforeUpload := f.beforeUpload
	f.mu.Unlock()
	if beforeUpload != nil {
		beforeUpload(req.RelPath)
	}
	size, mtimeNS, digest, err := localFileIdentity(req.LocalAbsPath)
	if err != nil {
		return nil, err
	}

	f.mu.Lock()
	f.uploadCalls++
	session, sessionErr := sessions.Get(forceCtx, req.JobName, req.RelPath)
	if sessionErr != nil {
		f.mu.Unlock()
		return nil, sessionErr
	}
	resuming := session != nil && session.LocalMtime == mtimeNS && session.LocalSize == size

	if f.interruptNextUpload {
		f.interruptNextUpload = false
		if !resuming {
			upsertErr := sessions.Upsert(forceCtx, drive.UploadSession{
				JobName:    req.JobName,
				RelPath:    req.RelPath,
				SessionURI: fmt.Sprintf("session://%s/%s", req.JobName, req.RelPath),
				LocalMtime: mtimeNS,
				LocalSize:  size,
				CreatedAt:  time.Now(),
			})
			if upsertErr != nil {
				f.mu.Unlock()
				return nil, upsertErr
			}
			f.bytesUploaded += size / 2
		}
		cancel := f.cancelStop
		f.mu.Unlock()
		if cancel != nil {
			cancel()
		}
		return nil, drive.ErrInterruptedAtChunk
	}

	if resuming {
		f.resumedUploads++
		f.bytesUploaded += size - session.LocalSize
	} else {
		f.bytesUploaded += size
		upsertErr := sessions.Upsert(forceCtx, drive.UploadSession{
			JobName:    req.JobName,
			RelPath:    req.RelPath,
			SessionURI: fmt.Sprintf("session://%s/%s", req.JobName, req.RelPath),
			LocalMtime: mtimeNS,
			LocalSize:  size,
			CreatedAt:  time.Now(),
		})
		if upsertErr != nil {
			f.mu.Unlock()
			return nil, upsertErr
		}
	}

	content, readErr := os.ReadFile(req.LocalAbsPath)
	if readErr != nil {
		f.mu.Unlock()
		return nil, fmt.Errorf("fake drive: read %s: %w", req.LocalAbsPath, readErr)
	}

	fileID := req.ExistingFileID
	if fileID != "" && f.files[fileID] != nil {
		f.patchCalls++
		file := f.files[fileID]
		file.Name = req.RemoteName
		file.Size = size
		file.MD5Checksum = digest
		file.Parents = []string{req.ParentFolderID}
		f.blobs[fileID] = content
	} else {
		f.createFileCalls++
		f.seq++
		fileID = fmt.Sprintf("file-%d", f.seq)
		f.files[fileID] = &drive.RemoteFile{
			ID:          fileID,
			Name:        req.RemoteName,
			Size:        size,
			MD5Checksum: digest,
			Parents:     []string{req.ParentFolderID},
			CreatedTime: time.Unix(0, int64(f.seq)).UTC(),
		}
		f.blobs[fileID] = content
	}
	f.mu.Unlock()

	return &drive.UploadResult{FileID: fileID, MD5Checksum: digest, Size: size, LocalMtime: mtimeNS}, nil
}

// localFileIdentity hashes a local file the same way Drive does.
func localFileIdentity(path string) (size int64, mtimeNS int64, digest string, err error) {
	info, err := os.Stat(path)
	if err != nil {
		return 0, 0, "", fmt.Errorf("fake drive: stat %s: %w", path, err)
	}
	file, err := os.Open(path)
	if err != nil {
		return 0, 0, "", fmt.Errorf("fake drive: open %s: %w", path, err)
	}
	defer file.Close()
	hasher := md5.New()
	if _, err := io.Copy(hasher, file); err != nil {
		return 0, 0, "", fmt.Errorf("fake drive: hash %s: %w", path, err)
	}
	return info.Size(), info.ModTime().UnixNano(), hex.EncodeToString(hasher.Sum(nil)), nil
}

// blob returns the uploaded content of a cloud file.
func (f *fakeDrive) blob(t *testing.T, fileID string) []byte {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	content, ok := f.blobs[fileID]
	if !ok {
		t.Fatalf("fake drive: no uploaded content for %q", fileID)
	}
	return content
}

// jobSnapshots returns the non-trashed cloud files of parentID whose name matches
// jobName's snapshot pattern.
func (f *fakeDrive) jobSnapshots(parentID, jobName string) []drive.RemoteFile {
	var snapshots []drive.RemoteFile
	for _, child := range f.children(parentID) {
		if child.MimeType == drive.FolderMimeType {
			continue
		}
		if archiver.IsJobArchiveName(jobName, child.Name) {
			snapshots = append(snapshots, child)
		}
	}
	return snapshots
}

func splitRemoteDir(remoteDir string) []string {
	var segments []string
	for _, segment := range bytes.Split([]byte(remoteDir), []byte("/")) {
		if len(segment) > 0 {
			segments = append(segments, string(segment))
		}
	}
	return segments
}

// testHarness bundles the collaborators of one engine run.
type testHarness struct {
	t          *testing.T
	store      *state.Store
	drive      *fakeDrive
	stagingDir string
	out        *bytes.Buffer
	logs       *bytes.Buffer
	cfg        *config.Config
	engine     *Engine
	clock      time.Time

	stopCtx     context.Context
	forceCtx    context.Context
	cancelStop  context.CancelFunc
	cancelForce context.CancelFunc
}

// newHarness builds an engine over a real temporary state.db and the fake drive.
func newHarness(t *testing.T, jobs ...config.JobConfig) *testHarness {
	t.Helper()
	dir := t.TempDir()
	store, err := state.Open(filepath.Join(dir, "state.db"))
	if err != nil {
		t.Fatalf("open state store: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	cfg := &config.Config{
		Schedule: config.ScheduleConfig{IntervalMinutes: 30},
		Security: config.SecurityConfig{MaxDeleteCount: 20, MaxDeleteRatio: 0.10, ChunkSizeMB: 8},
		Jobs:     jobs,
	}
	out := &bytes.Buffer{}
	logs := &bytes.Buffer{}
	h := &testHarness{
		t:          t,
		store:      store,
		drive:      newFakeDrive(),
		stagingDir: filepath.Join(dir, "tmp"),
		out:        out,
		logs:       logs,
		cfg:        cfg,
		clock:      time.Date(2026, 12, 15, 2, 30, 0, 0, time.UTC),
	}
	h.engine = New(cfg, store, h.drive, h.stagingDir,
		func() time.Time { return h.clock },
		slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
		out)
	return h
}

// run executes the engine with fresh stop/force contexts that the fake drive can
// cancel to emulate a stop signal mid-upload.
func (h *testHarness) run(opts RunOptions) (*RunSummary, error) {
	h.t.Helper()
	stopCtx, cancelStop := context.WithCancel(context.Background())
	forceCtx, cancelForce := context.WithCancel(context.Background())
	h.stopCtx, h.forceCtx = stopCtx, forceCtx
	h.cancelStop, h.cancelForce = cancelStop, cancelForce
	h.drive.mu.Lock()
	h.drive.cancelStop = cancelStop
	h.drive.mu.Unlock()
	defer cancelForce()
	defer cancelStop()
	return h.engine.Run(stopCtx, forceCtx, opts)
}

// lastRun returns the newest job_runs row of a job.
func (h *testHarness) lastRun(jobName string) *state.JobRun {
	h.t.Helper()
	stats, err := h.store.GetJobStats(context.Background(), jobName)
	if err != nil {
		h.t.Fatalf("read job stats for %s: %v", jobName, err)
	}
	if stats.LastRun == nil {
		h.t.Fatalf("job %s recorded no run", jobName)
	}
	return stats.LastRun
}

func (h *testHarness) syncRows(jobName string) int {
	h.t.Helper()
	records, err := h.store.ListSyncRecords(context.Background(), jobName)
	if err != nil {
		h.t.Fatalf("list sync records for %s: %v", jobName, err)
	}
	return len(records)
}

func (h *testHarness) sessionRows(jobName string) []state.UploadSession {
	h.t.Helper()
	sessions, err := h.store.ListUploadSessions(context.Background(), jobName)
	if err != nil {
		h.t.Fatalf("list upload sessions for %s: %v", jobName, err)
	}
	return sessions
}

// syncJob builds a sync job configuration.
func syncJob(name, localDir, remoteDir string, deleteExtra bool) config.JobConfig {
	return config.JobConfig{
		Name:        name,
		LocalDir:    localDir,
		RemoteDir:   remoteDir,
		Strategy:    strategySync,
		SyncOptions: config.SyncOptions{DeleteExtra: deleteExtra},
	}
}

// archiveJob builds an archive job configuration; keepVersions nil keeps the
// documented default of 14.
func archiveJob(name, localDir, remoteDir string, keepVersions *int) config.JobConfig {
	return config.JobConfig{
		Name:           name,
		LocalDir:       localDir,
		RemoteDir:      remoteDir,
		Strategy:       strategyArchive,
		ArchiveOptions: config.ArchiveOptions{Format: "tar.zst", KeepVersions: keepVersions},
	}
}

func intPtr(value int) *int { return &value }

// writeTestFile creates dir/rel with the given content and returns its path.
func writeTestFile(t *testing.T, dir, rel, content string) string {
	t.Helper()
	path := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("create parent of %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
	return path
}

// touchTestFile sets a new mtime without changing the content.
func touchTestFile(t *testing.T, path string, mtime time.Time) {
	t.Helper()
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatalf("touch %s: %v", path, err)
	}
}

// snapshotTree fingerprints a source tree so a test can prove local_dir was not
// written to.
func snapshotTree(t *testing.T, root string) map[string]string {
	t.Helper()
	fingerprint := make(map[string]string)
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		relPath, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		record := fmt.Sprintf("mode=%v size=%d mtime=%d", info.Mode(), info.Size(), info.ModTime().UnixNano())
		if info.Mode().IsRegular() {
			content, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			sum := sha256.Sum256(content)
			record += fmt.Sprintf(" sha256=%s", hex.EncodeToString(sum[:]))
		}
		fingerprint[filepath.ToSlash(relPath)] = record
		return nil
	})
	if err != nil {
		t.Fatalf("fingerprint %s: %v", root, err)
	}
	return fingerprint
}

// readArchiveBytes extracts a .tar.zst snapshot into a path -> content map.
func readArchiveBytes(t *testing.T, raw io.Reader) map[string]string {
	t.Helper()
	decoder, err := zstd.NewReader(raw)
	if err != nil {
		t.Fatalf("open zstd stream: %v", err)
	}
	defer decoder.Close()
	reader := tar.NewReader(decoder)
	entries := make(map[string]string)
	for {
		header, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("read tar entry: %v", err)
		}
		if header.Typeflag != tar.TypeReg {
			continue
		}
		content, err := io.ReadAll(reader)
		if err != nil {
			t.Fatalf("read tar content of %s: %v", header.Name, err)
		}
		entries[header.Name] = string(content)
	}
	return entries
}
