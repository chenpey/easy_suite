package engine

import (
	"context"
	"crypto/md5"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/config"
	"github.com/chenpey/easy_suite/easygsync/internal/drive"
	"github.com/chenpey/easy_suite/easygsync/internal/state"
)

// acceptRootID is the canonical My Drive root the acceptance fake exposes for
// the "root" alias; Google never returns the literal "root".
const acceptRootID = "drive-root-id"

// acceptFile is one Drive object held by the acceptance fake.
type acceptFile struct {
	id       string
	name     string
	mimeType string
	md5      string
	size     int64
	parents  []string
	trashed  bool
	content  []byte
}

// resource renders the file as Drive v3 JSON: size is a JSON string and folders
// omit size and md5Checksum.
func (f *acceptFile) resource() map[string]any {
	resource := map[string]any{
		"id":          f.id,
		"name":        f.name,
		"mimeType":    f.mimeType,
		"createdTime": time.Unix(0, 0).UTC().Format(time.RFC3339Nano),
		"parents":     f.parents,
		"trashed":     f.trashed,
	}
	if f.mimeType != drive.FolderMimeType {
		resource["size"] = strconv.FormatInt(f.size, 10)
		resource["md5Checksum"] = f.md5
	}
	return resource
}

// acceptSession is one resumable upload session.
type acceptSession struct {
	id          string
	name        string
	parents     []string
	fileID      string // set once the session completed
	update      bool
	total       int64
	content     []byte
	completed   bool
	replyStatus int // non-zero answers the offset probe with that HTTP error
}

// acceptRequest is one recorded HTTP request of the acceptance fake.
type acceptRequest struct {
	Method   string
	Path     string
	RawQuery string
	Body     []byte
	Header   http.Header
}

// acceptDrive is a minimal Google Drive v3 state machine: it covers the
// endpoints *drive.Client uses for a file-level sync, maps the "root" alias to
// its canonical ID and records every request so a test can count upload starts.
type acceptDrive struct {
	server *httptest.Server

	mu         sync.Mutex
	files      map[string]*acceptFile
	order      []string
	sessions   map[string]*acceptSession
	requests   []acceptRequest
	fileSeq    int
	sessionSeq int

	// onChunk runs once, before the first data chunk is answered, so a test can
	// cancel stopCtx while the final PUT is in flight.
	onChunk func()
	// completeStatus is the HTTP status of a completed session answer (200 or
	// 201).
	completeStatus int
}

// newAcceptDrive starts the fake Drive server.
func newAcceptDrive(t *testing.T) *acceptDrive {
	t.Helper()
	f := &acceptDrive{
		files:          make(map[string]*acceptFile),
		sessions:       make(map[string]*acceptSession),
		completeStatus: http.StatusOK,
	}
	f.server = httptest.NewServer(http.HandlerFunc(f.serveHTTP))
	t.Cleanup(f.server.Close)
	return f
}

// addFile seeds a root-level cloud file and returns its ID.
func (f *acceptDrive) addFile(t *testing.T, parentID, name, content string) string {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.addFileLocked(parentID, name, []byte(content))
}

func (f *acceptDrive) addFileLocked(parentID, name string, content []byte) string {
	f.fileSeq++
	id := fmt.Sprintf("file-%d", f.fileSeq)
	f.files[id] = &acceptFile{
		id:       id,
		name:     name,
		mimeType: "application/octet-stream",
		md5:      fmt.Sprintf("%x", md5.Sum(content)),
		size:     int64(len(content)),
		parents:  []string{parentID},
		content:  content,
	}
	f.order = append(f.order, id)
	return id
}

// addCompletedSession registers a session whose upload already finished, as a
// crash after 200 OK but before the local commit leaves it.
func (f *acceptDrive) addCompletedSession(t *testing.T, id, fileID string) {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	file, ok := f.files[fileID]
	if !ok {
		t.Fatalf("acceptance fake: unknown file %q", fileID)
	}
	f.sessions[id] = &acceptSession{
		id:        id,
		name:      file.name,
		parents:   file.parents,
		fileID:    file.id,
		update:    true,
		total:     file.size,
		content:   file.content,
		completed: true,
	}
}

// addExpiredSession registers a session the server no longer knows.
func (f *acceptDrive) addExpiredSession(id string, status int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sessions[id] = &acceptSession{id: id, replyStatus: status}
}

// countRequests counts recorded requests by method and path fragment.
func (f *acceptDrive) countRequests(method, pathContains string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, request := range f.requests {
		if request.Method == method && strings.Contains(request.Path, pathContains) {
			count++
		}
	}
	return count
}

// sessionStartParents returns the "parents" arrays sent to every resumable
// session startup call.
func (f *acceptDrive) sessionStartParents(t *testing.T) [][]string {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	var parents [][]string
	for _, request := range f.requests {
		if request.Method != http.MethodPost || request.Path != "/upload/drive/v3/files" {
			continue
		}
		var payload struct {
			Parents []string `json:"parents"`
		}
		if err := json.Unmarshal(request.Body, &payload); err != nil {
			t.Fatalf("decode session start body %q: %v", request.Body, err)
		}
		parents = append(parents, payload.Parents)
	}
	return parents
}

// filesNamed returns the non-trashed files called name anywhere in the tree.
func (f *acceptDrive) filesNamed(name string) []acceptFile {
	f.mu.Lock()
	defer f.mu.Unlock()
	var matches []acceptFile
	for _, id := range f.order {
		file := f.files[id]
		if file == nil || file.trashed || file.name != name {
			continue
		}
		matches = append(matches, *file)
	}
	return matches
}

func (f *acceptDrive) serveHTTP(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requests = append(f.requests, acceptRequest{
		Method:   r.Method,
		Path:     r.URL.Path,
		RawQuery: r.URL.RawQuery,
		Body:     body,
		Header:   r.Header.Clone(),
	})

	switch {
	case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/upload/session/"):
		f.handleSessionAbort(w, r)
	case r.Method == http.MethodPost && r.URL.Path == "/upload/drive/v3/files":
		f.handleSessionStart(w, r, body, "")
	case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/upload/drive/v3/files/"):
		f.handleSessionStart(w, r, body, strings.TrimPrefix(r.URL.Path, "/upload/drive/v3/files/"))
	case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/upload/session/"):
		f.handleChunk(w, r, body)
	case r.Method == http.MethodGet && r.URL.Path == "/drive/v3/files":
		f.handleList(w, r)
	case r.Method == http.MethodPost && r.URL.Path == "/drive/v3/files":
		f.handleCreateFolder(w, body)
	case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/drive/v3/files/"):
		f.handleGetFile(w, r)
	case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/drive/v3/files/"):
		f.handleTrash(w, r, body)
	default:
		http.Error(w, "acceptance fake: unexpected request "+r.Method+" "+r.URL.Path, http.StatusNotImplemented)
	}
}

func (f *acceptDrive) handleGetFile(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/drive/v3/files/")
	if id == "root" {
		id = acceptRootID
	}
	file, ok := f.files[id]
	if !ok {
		if id == acceptRootID {
			writeAcceptJSON(w, http.StatusOK, (&acceptFile{
				id:       acceptRootID,
				name:     "My Drive",
				mimeType: drive.FolderMimeType,
			}).resource())
			return
		}
		writeAcceptError(w, http.StatusNotFound, "notFound")
		return
	}
	writeAcceptJSON(w, http.StatusOK, file.resource())
}

func (f *acceptDrive) handleList(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query().Get("q")
	parentID := acceptParseInParents(query)
	if parentID == "root" {
		parentID = acceptRootID
	}
	mimeEqual, mimeNotEqual, name := acceptParseFilters(query)

	var resources []map[string]any
	for _, id := range f.order {
		file := f.files[id]
		if file == nil || file.trashed {
			continue
		}
		if !acceptContains(file.parents, parentID) {
			continue
		}
		if mimeEqual != "" && file.mimeType != mimeEqual {
			continue
		}
		if mimeNotEqual != "" && file.mimeType == mimeNotEqual {
			continue
		}
		if name != "" && file.name != name {
			continue
		}
		resources = append(resources, file.resource())
	}
	writeAcceptJSON(w, http.StatusOK, map[string]any{"files": resources})
}

func (f *acceptDrive) handleCreateFolder(w http.ResponseWriter, body []byte) {
	var payload struct {
		Name     string   `json:"name"`
		MimeType string   `json:"mimeType"`
		Parents  []string `json:"parents"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		writeAcceptError(w, http.StatusBadRequest, "badRequest")
		return
	}
	f.fileSeq++
	id := fmt.Sprintf("folder-%d", f.fileSeq)
	f.files[id] = &acceptFile{id: id, name: payload.Name, mimeType: drive.FolderMimeType, parents: payload.Parents}
	f.order = append(f.order, id)
	writeAcceptJSON(w, http.StatusOK, map[string]any{"id": id})
}

func (f *acceptDrive) handleTrash(w http.ResponseWriter, r *http.Request, body []byte) {
	id := strings.TrimPrefix(r.URL.Path, "/drive/v3/files/")
	file, ok := f.files[id]
	if !ok {
		writeAcceptError(w, http.StatusNotFound, "notFound")
		return
	}
	var payload struct {
		Trashed bool `json:"trashed"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		writeAcceptError(w, http.StatusBadRequest, "badRequest")
		return
	}
	file.trashed = payload.Trashed
	writeAcceptJSON(w, http.StatusOK, map[string]any{"id": file.id, "trashed": file.trashed})
}

func (f *acceptDrive) handleSessionStart(w http.ResponseWriter, r *http.Request, body []byte, existingID string) {
	var payload struct {
		Name    string   `json:"name"`
		Parents []string `json:"parents"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		writeAcceptError(w, http.StatusBadRequest, "badRequest")
		return
	}
	session := &acceptSession{name: payload.Name, parents: payload.Parents}
	if existingID != "" {
		file, ok := f.files[existingID]
		if !ok {
			writeAcceptError(w, http.StatusNotFound, "notFound")
			return
		}
		session.fileID = file.id
		session.update = true
	}
	session.total, _ = strconv.ParseInt(r.Header.Get("X-Upload-Content-Length"), 10, 64)
	f.sessionSeq++
	session.id = fmt.Sprintf("session-%d", f.sessionSeq)
	f.sessions[session.id] = session
	w.Header().Set("Location", f.server.URL+"/upload/session/"+session.id)
	writeAcceptJSON(w, http.StatusOK, map[string]any{})
}

func (f *acceptDrive) handleSessionAbort(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/upload/session/")
	if _, ok := f.sessions[id]; !ok {
		writeAcceptError(w, http.StatusNotFound, "notFound")
		return
	}
	delete(f.sessions, id)
	w.WriteHeader(499)
}

func (f *acceptDrive) handleChunk(w http.ResponseWriter, r *http.Request, body []byte) {
	id := strings.TrimPrefix(r.URL.Path, "/upload/session/")
	session, ok := f.sessions[id]
	if !ok {
		writeAcceptError(w, http.StatusNotFound, "notFound")
		return
	}
	if session.replyStatus != 0 {
		writeAcceptError(w, session.replyStatus, "notFound")
		return
	}
	if session.completed {
		file := f.files[session.fileID]
		if file == nil {
			writeAcceptError(w, http.StatusGone, "notFound")
			return
		}
		writeAcceptJSON(w, f.completeStatus, file.resource())
		return
	}

	rangeHeader := strings.TrimSpace(r.Header.Get("Content-Range"))
	if strings.HasPrefix(rangeHeader, "bytes */") {
		// Offset probe: report how many bytes the server already holds.
		if len(session.content) == 0 {
			w.WriteHeader(http.StatusPermanentRedirect)
			return
		}
		w.Header().Set("Range", fmt.Sprintf("bytes=0-%d", len(session.content)-1))
		w.WriteHeader(http.StatusPermanentRedirect)
		return
	}
	start, _, ok := acceptParseContentRange(rangeHeader)
	if !ok {
		writeAcceptError(w, http.StatusBadRequest, "badRequest")
		return
	}
	if hook := f.onChunk; hook != nil {
		f.onChunk = nil
		hook()
	}
	if start != int64(len(session.content)) {
		w.Header().Set("Range", fmt.Sprintf("bytes=0-%d", len(session.content)-1))
		w.WriteHeader(http.StatusPermanentRedirect)
		return
	}
	session.content = append(session.content, body...)
	if int64(len(session.content)) < session.total {
		w.Header().Set("Range", fmt.Sprintf("bytes=0-%d", len(session.content)-1))
		w.WriteHeader(http.StatusPermanentRedirect)
		return
	}
	file := f.storeSession(session)
	writeAcceptJSON(w, f.completeStatus, file.resource())
}

// storeSession materialises the uploaded bytes as a Drive file.
func (f *acceptDrive) storeSession(session *acceptSession) *acceptFile {
	name := session.name
	parents := session.parents
	fileID := session.fileID
	if session.update {
		existing, ok := f.files[fileID]
		if !ok {
			f.fileSeq++
			fileID = fmt.Sprintf("file-%d", f.fileSeq)
		} else {
			parents = existing.parents
			if name == "" {
				name = existing.name
			}
		}
	} else {
		f.fileSeq++
		fileID = fmt.Sprintf("file-%d", f.fileSeq)
	}
	file := &acceptFile{
		id:       fileID,
		name:     name,
		mimeType: "application/octet-stream",
		md5:      fmt.Sprintf("%x", md5.Sum(session.content)),
		size:     int64(len(session.content)),
		parents:  parents,
		content:  append([]byte(nil), session.content...),
	}
	if _, exists := f.files[fileID]; !exists {
		f.order = append(f.order, fileID)
	}
	f.files[fileID] = file
	session.completed = true
	session.fileID = fileID
	return file
}

func writeAcceptJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeAcceptError(w http.ResponseWriter, status int, reason string) {
	writeAcceptJSON(w, status, map[string]any{
		"error": map[string]any{
			"code":    status,
			"message": reason,
			"errors":  []map[string]any{{"reason": reason, "message": reason}},
		},
	})
}

// acceptParseInParents extracts the parent ID from a Drive "q" expression.
func acceptParseInParents(query string) string {
	const marker = "' in parents"
	index := strings.Index(query, marker)
	if index <= 0 {
		return ""
	}
	start := strings.LastIndex(query[:index], "'")
	if start < 0 {
		return ""
	}
	return acceptUnescapeQuery(query[start+1 : index])
}

// acceptParseFilters extracts the mimeType equality/inequality and name filters
// of a Drive "q" expression.
func acceptParseFilters(query string) (mimeEqual, mimeNotEqual, name string) {
	for _, filter := range []struct {
		pattern string
		target  *string
	}{
		{pattern: "mimeType != '", target: &mimeNotEqual},
		{pattern: "mimeType = '", target: &mimeEqual},
	} {
		if index := strings.Index(query, filter.pattern); index >= 0 {
			rest := query[index+len(filter.pattern):]
			if end := strings.IndexByte(rest, '\''); end >= 0 {
				*filter.target = rest[:end]
			}
		}
	}
	if index := strings.Index(query, "name = '"); index >= 0 {
		rest := query[index+len("name = '"):]
		if end := strings.IndexByte(rest, '\''); end >= 0 {
			name = acceptUnescapeQuery(rest[:end])
		}
	}
	return mimeEqual, mimeNotEqual, name
}

// acceptUnescapeQuery reverses the Drive "q" literal escaping.
func acceptUnescapeQuery(value string) string {
	var builder strings.Builder
	for index := 0; index < len(value); index++ {
		if value[index] == '\\' && index+1 < len(value) {
			index++
		}
		builder.WriteByte(value[index])
	}
	return builder.String()
}

// acceptParseContentRange parses "bytes <start>-<end>/<total>".
func acceptParseContentRange(header string) (start, end int64, ok bool) {
	if !strings.HasPrefix(header, "bytes ") {
		return 0, 0, false
	}
	span := strings.TrimPrefix(header, "bytes ")
	slash := strings.IndexByte(span, '/')
	if slash < 0 {
		return 0, 0, false
	}
	dash := strings.IndexByte(span[:slash], '-')
	if dash <= 0 {
		return 0, 0, false
	}
	parsedStart, err := strconv.ParseInt(span[:dash], 10, 64)
	if err != nil {
		return 0, 0, false
	}
	parsedEnd, err := strconv.ParseInt(span[dash+1:slash], 10, 64)
	if err != nil {
		return 0, 0, false
	}
	return parsedStart, parsedEnd, true
}

func acceptContains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

// acceptTokens is a static drive.TokenSource.
type acceptTokens struct{}

func (acceptTokens) AccessToken(context.Context) (string, error) { return "accept-token", nil }

func (acceptTokens) ForceRefresh(context.Context) (string, error) { return "accept-token", nil }

// acceptRetryPolicy retries without sleeping so a fault cannot slow a test down.
func acceptRetryPolicy() drive.RetryPolicy {
	policy := drive.DefaultRetryPolicy()
	policy.Jitter = func(d time.Duration) time.Duration { return d }
	policy.Sleep = func(ctx context.Context, _ time.Duration) error { return ctx.Err() }
	return policy
}

// acceptHarness bundles the real *drive.Client, a real temporary state.db and
// the acceptance fake server behind one engine.
type acceptHarness struct {
	store  *state.Store
	drive  *acceptDrive
	cfg    *config.Config
	engine *Engine
	out    *strings.Builder
}

// newAcceptHarness builds an engine whose DriveAPI is the production client
// pointed at the fake server.
func newAcceptHarness(t *testing.T, jobs ...config.JobConfig) *acceptHarness {
	t.Helper()
	dir := t.TempDir()
	store, err := state.Open(filepath.Join(dir, "state.db"))
	if err != nil {
		t.Fatalf("open state store: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	fake := newAcceptDrive(t)
	client := drive.NewClient(drive.ClientConfig{
		APIBaseURL:    fake.server.URL,
		UploadBaseURL: fake.server.URL,
		HTTPClient:    fake.server.Client(),
		Tokens:        acceptTokens{},
		Retry:         acceptRetryPolicy(),
	})
	cfg := &config.Config{
		Version:  1,
		Schedule: config.ScheduleConfig{IntervalMinutes: 30},
		Security: config.SecurityConfig{MaxDeleteCount: 20, MaxDeleteRatio: 0.10, ChunkSizeMB: 8},
		Jobs:     jobs,
	}
	out := &strings.Builder{}
	h := &acceptHarness{store: store, drive: fake, cfg: cfg, out: out}
	h.engine = New(cfg, store, client, filepath.Join(dir, "tmp"),
		func() time.Time { return time.Date(2026, 12, 15, 2, 30, 0, 0, time.UTC) },
		slog.New(slog.NewTextHandler(io.Discard, nil)), out)
	return h
}

// syncRecord returns the tracked row of relPath.
func (h *acceptHarness) syncRecord(t *testing.T, jobName, relPath string) *state.SyncRecord {
	t.Helper()
	record, err := h.store.GetSyncRecord(context.Background(), jobName, relPath)
	if err != nil {
		t.Fatalf("read sync_state %s/%s: %v", jobName, relPath, err)
	}
	return record
}

// lastRun returns the newest job_runs row of a job.
func (h *acceptHarness) lastRun(t *testing.T, jobName string) *state.JobRun {
	t.Helper()
	stats, err := h.store.GetJobStats(context.Background(), jobName)
	if err != nil {
		t.Fatalf("read job stats for %s: %v", jobName, err)
	}
	if stats.LastRun == nil {
		t.Fatalf("job %s recorded no run", jobName)
	}
	return stats.LastRun
}

// localFileMtime returns the mtime the uploader records for path.
func localFileMtime(t *testing.T, path string) int64 {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat %s: %v", path, err)
	}
	return info.ModTime().UnixNano()
}

// TestStopCtxFinalChunk200CommitsState covers AC-24 item 3 through the real
// client: stopCtx is cancelled while the final chunk PUT is in flight, the
// server still answers 200 OK, and the commit + job_runs row land with forceCtx.
func TestStopCtxFinalChunk200CommitsState(t *testing.T) {
	localDir := t.TempDir()
	writeTestFile(t, localDir, "note.txt", "hello final chunk")

	harness := newAcceptHarness(t, syncJob("docs", localDir, "/", false))

	stopCtx, cancelStop := context.WithCancel(context.Background())
	defer cancelStop()
	forceCtx, cancelForce := context.WithCancel(context.Background())
	defer cancelForce()
	harness.drive.onChunk = func() {
		// The first stop signal arrives while the final PUT is in flight.
		cancelStop()
	}

	summary, err := harness.engine.Run(stopCtx, forceCtx, RunOptions{})
	if err != nil {
		t.Fatalf("Run error = %v, want nil: the 200 OK must complete with forceCtx", err)
	}
	if stopCtx.Err() == nil {
		t.Fatal("stopCtx was not cancelled mid-upload, the assertion would be vacuous")
	}
	if len(summary.Jobs) != 1 {
		t.Fatalf("job summaries = %d, want 1", len(summary.Jobs))
	}

	files := harness.drive.filesNamed("note.txt")
	if len(files) != 1 {
		t.Fatalf("cloud files named note.txt = %d, want 1", len(files))
	}
	if len(files[0].parents) != 1 || files[0].parents[0] != acceptRootID {
		t.Fatalf("created cloud file parents = %v, want [%s]", files[0].parents, acceptRootID)
	}
	if parents := harness.drive.sessionStartParents(t); len(parents) != 1 || len(parents[0]) != 1 || parents[0][0] != acceptRootID {
		t.Fatalf("session start parents = %v, want one session under [%s]", parents, acceptRootID)
	}
	record := harness.syncRecord(t, "docs", "note.txt")
	if record.FileID != files[0].id {
		t.Fatalf("sync_state.file_id = %q, want the created cloud file %q", record.FileID, files[0].id)
	}
	if record.LocalSize != int64(len("hello final chunk")) {
		t.Fatalf("sync_state.local_size = %d, want %d", record.LocalSize, len("hello final chunk"))
	}
	run := harness.lastRun(t, "docs")
	if run.Status != statusSuccess {
		t.Fatalf("job_runs.status = %q, want %q after a committed 200 OK", run.Status, statusSuccess)
	}
	if run.FilesUploaded != 1 {
		t.Fatalf("job_runs.files_uploaded = %d, want 1", run.FilesUploaded)
	}
}

// TestRootDirAdoptNoDuplicate covers AC-29 item 3 for sync with remote_dir "/":
// a stateless adoption, a 200/201 recovery of an already-completed session and a
// 404/410 adoption of an expired session all reuse the canonical root ID, never
// open a second upload and never create a duplicate cloud file.
func TestRootDirAdoptNoDuplicate(t *testing.T) {
	const (
		content  = "canonical root"
		fileName = "a.txt"
	)

	// seedSession writes the sync_state row and the upload_sessions row a crash
	// between 200 OK and the local commit leaves behind.
	seedSession := func(t *testing.T, harness *acceptHarness, fileID, sessionURI string) {
		t.Helper()
		localPath := filepath.Join(harness.cfg.Jobs[0].LocalDir, fileName)
		ctx := context.Background()
		if err := harness.store.CommitUploadSuccess(ctx, state.SyncRecord{
			JobName:    "docs",
			RelPath:    fileName,
			FileID:     fileID,
			SyncedMD5:  "stale",
			LocalMtime: 1,
			LocalSize:  3, // a stale size forces the upload of the changed file
		}, false); err != nil {
			t.Fatalf("seed sync_state: %v", err)
		}
		if err := harness.store.UpsertUploadSession(ctx, state.UploadSession{
			JobName:    "docs",
			RelPath:    fileName,
			SessionURI: sessionURI,
			LocalMtime: localFileMtime(t, localPath),
			LocalSize:  int64(len(content)),
			CreatedAt:  time.Unix(0, 0).UTC(),
		}); err != nil {
			t.Fatalf("seed upload_sessions: %v", err)
		}
	}

	// assertAdopted checks the shared post-conditions of every scenario.
	assertAdopted := func(t *testing.T, harness *acceptHarness, wantFileID string) {
		t.Helper()
		if got := harness.drive.countRequests(http.MethodPost, "/upload/drive/v3/files"); got != 0 {
			t.Fatalf("POST /upload/drive/v3/files = %d, want 0 (no new upload session)", got)
		}
		if got := harness.drive.countRequests(http.MethodPatch, "/upload/drive/v3/files/"); got != 0 {
			t.Fatalf("PATCH /upload/drive/v3/files = %d, want 0 (no update session)", got)
		}
		files := harness.drive.filesNamed(fileName)
		if len(files) != 1 {
			t.Fatalf("cloud files named %s = %d, want exactly 1 (no duplicate)", fileName, len(files))
		}
		if files[0].id != wantFileID {
			t.Fatalf("adopted cloud file = %q, want the seeded %q", files[0].id, wantFileID)
		}
		if len(files[0].parents) != 1 || files[0].parents[0] != acceptRootID {
			t.Fatalf("cloud file parents = %v, want [%s]", files[0].parents, acceptRootID)
		}
		for _, parents := range harness.drive.sessionStartParents(t) {
			if len(parents) != 1 || parents[0] != acceptRootID {
				t.Fatalf("session start parents = %v, want [%s]", parents, acceptRootID)
			}
		}
		record := harness.syncRecord(t, "docs", fileName)
		if record.FileID != wantFileID {
			t.Fatalf("sync_state.file_id = %q, want %q", record.FileID, wantFileID)
		}
		if record.LocalSize != int64(len(content)) {
			t.Fatalf("sync_state.local_size = %d, want %d", record.LocalSize, len(content))
		}
		if sessions, err := harness.store.ListUploadSessions(context.Background(), "docs"); err != nil {
			t.Fatalf("list upload sessions: %v", err)
		} else if len(sessions) != 0 {
			t.Fatalf("upload_sessions rows = %d, want 0 after a completed adoption", len(sessions))
		}
		if run := harness.lastRun(t, "docs"); run.Status != statusSuccess {
			t.Fatalf("job_runs.status = %q, want %q", run.Status, statusSuccess)
		}
	}

	newHarness := func(t *testing.T) *acceptHarness {
		t.Helper()
		localDir := t.TempDir()
		writeTestFile(t, localDir, fileName, content)
		return newAcceptHarness(t, syncJob("docs", localDir, "/", false))
	}

	t.Run("stateless adoption", func(t *testing.T) {
		harness := newHarness(t)
		seeded := harness.drive.addFile(t, acceptRootID, fileName, content)

		if _, err := harness.engine.Run(context.Background(), context.Background(), RunOptions{}); err != nil {
			t.Fatalf("Run error = %v", err)
		}
		assertAdopted(t, harness, seeded)
		if harness.lastRun(t, "docs").FilesSkipped != 1 {
			t.Fatalf("job_runs.files_skipped = %d, want 1 for an adopted file", harness.lastRun(t, "docs").FilesSkipped)
		}
	})

	for _, status := range []int{http.StatusOK, http.StatusCreated} {
		t.Run(fmt.Sprintf("completed session answers %d", status), func(t *testing.T) {
			harness := newHarness(t)
			harness.drive.completeStatus = status
			seeded := harness.drive.addFile(t, acceptRootID, fileName, content)
			harness.drive.addCompletedSession(t, "completed", seeded)
			seedSession(t, harness, seeded, harness.drive.server.URL+"/upload/session/completed")

			if _, err := harness.engine.Run(context.Background(), context.Background(), RunOptions{}); err != nil {
				t.Fatalf("Run error = %v", err)
			}
			assertAdopted(t, harness, seeded)
		})
	}

	for _, status := range []int{http.StatusNotFound, http.StatusGone} {
		t.Run(fmt.Sprintf("expired session answers %d", status), func(t *testing.T) {
			harness := newHarness(t)
			seeded := harness.drive.addFile(t, acceptRootID, fileName, content)
			harness.drive.addExpiredSession("expired", status)
			seedSession(t, harness, seeded, harness.drive.server.URL+"/upload/session/expired")

			if _, err := harness.engine.Run(context.Background(), context.Background(), RunOptions{}); err != nil {
				t.Fatalf("Run error = %v", err)
			}
			assertAdopted(t, harness, seeded)
		})
	}
}
