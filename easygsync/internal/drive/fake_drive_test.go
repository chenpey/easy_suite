package drive

import (
	"context"
	"crypto/md5"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeRootID is the canonical My Drive root ID the fake exposes for the "root"
// alias. Google never returns the literal "root", and neither does the fake.
const fakeRootID = "drive-root-id"

// fakeFile is one Drive object held by the fake.
type fakeFile struct {
	ID       string
	Name     string
	MimeType string
	MD5      string
	Size     int64
	Parents  []string
	Trashed  bool
	Created  time.Time
	Content  []byte
}

// resource renders the file as Drive v3 JSON: size is always a JSON string and
// folders omit both size and md5Checksum.
func (f *fakeFile) resource() map[string]any {
	resource := map[string]any{
		"id":          f.ID,
		"name":        f.Name,
		"mimeType":    f.MimeType,
		"createdTime": f.Created.UTC().Format(time.RFC3339Nano),
		"parents":     f.Parents,
		"trashed":     f.Trashed,
	}
	if f.MimeType != FolderMimeType {
		resource["size"] = strconv.FormatInt(f.Size, 10)
		resource["md5Checksum"] = f.MD5
	}
	return resource
}

// fakeSession is one resumable upload session.
type fakeSession struct {
	id        string
	name      string
	parents   []string
	fileID    string
	update    bool
	total     int64
	content   []byte
	completed bool
}

// fakeChunkReply lets a test override how one chunk PUT is answered.
type fakeChunkReply struct {
	// Consume is how many bytes of the chunk the fake keeps.
	Consume int
	// Status, when non-zero, answers with that HTTP error instead of the normal
	// 308/200. The bytes named by Consume stay durable, so a test can script a
	// response that was lost in transit for data the server already stored.
	Status int
	// RangeHeader replaces the Range header of a 308 reply; nil derives it from
	// the accepted bytes, an empty value omits it.
	RangeHeader *string
	// FinalMD5 and FinalSize override the metadata of the completed 200 reply.
	FinalMD5  string
	FinalSize *int64
}

// fakeRequest is one recorded HTTP request.
type fakeRequest struct {
	Method        string
	Path          string
	RawQuery      string
	Header        http.Header
	Body          []byte
	ContentLength int64
}

// fakeFault is a scripted response that replaces normal handling once.
type fakeFault struct {
	method       string
	pathContains string
	status       int
	header       http.Header
	body         string
}

// fakeDrive is an in-memory Google Drive v3 state machine covering only the
// endpoints internal/drive uses. It records every request for protocol
// assertions and supports scripted failures.
type fakeDrive struct {
	t      *testing.T
	server *httptest.Server
	rootID string

	mu         sync.Mutex
	files      map[string]*fakeFile
	order      []string
	sessions   map[string]*fakeSession
	requests   []fakeRequest
	faults     []*fakeFault
	pageLimit  int
	fileSeq    int
	sessionSeq int
	// dropCreateFolderResponses makes the next N folder-creation POSTs store the
	// folder and then abort the connection, the shape of a write whose response
	// was lost.
	dropCreateFolderResponses int
	onChunk                   func(sess *fakeSession, start int64, body []byte) fakeChunkReply
	// onSessionStart runs after a resumable session was created and before its
	// response is written, so a test can change the local file in the window
	// between session startup and the first chunk.
	onSessionStart func()
}

func newFakeDrive(t *testing.T) *fakeDrive {
	t.Helper()
	fake := &fakeDrive{
		t:        t,
		rootID:   fakeRootID,
		files:    make(map[string]*fakeFile),
		sessions: make(map[string]*fakeSession),
	}
	fake.server = httptest.NewServer(http.HandlerFunc(fake.serveHTTP))
	t.Cleanup(fake.server.Close)
	return fake
}

// addFolder creates a folder and returns its ID.
func (f *fakeDrive) addFolder(name, parentID string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.fileSeq++
	id := fmt.Sprintf("folder-%d", f.fileSeq)
	f.files[id] = &fakeFile{
		ID:       id,
		Name:     name,
		MimeType: FolderMimeType,
		Parents:  []string{parentID},
		Created:  time.Now().UTC(),
	}
	f.order = append(f.order, id)
	return id
}

// addFile creates a file with the given content and returns its ID.
func (f *fakeDrive) addFile(name, parentID string, content []byte) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.fileSeq++
	id := fmt.Sprintf("file-%d", f.fileSeq)
	f.files[id] = &fakeFile{
		ID:       id,
		Name:     name,
		MimeType: "application/octet-stream",
		MD5:      fmt.Sprintf("%x", md5.Sum(content)),
		Size:     int64(len(content)),
		Parents:  []string{parentID},
		Created:  time.Now().UTC(),
		Content:  content,
	}
	f.order = append(f.order, id)
	return id
}

// addFileCreated creates a file with an explicit creation time and returns its
// ID, so a test can control the order a same-name listing is sorted into.
func (f *fakeDrive) addFileCreated(name, parentID string, created time.Time) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.fileSeq++
	id := fmt.Sprintf("file-%d", f.fileSeq)
	f.files[id] = &fakeFile{
		ID:       id,
		Name:     name,
		MimeType: "application/octet-stream",
		MD5:      fmt.Sprintf("%x", md5.Sum(nil)),
		Parents:  []string{parentID},
		Created:  created.UTC(),
	}
	f.order = append(f.order, id)
	return id
}

// fileByID returns a copy of the stored file.
func (f *fakeDrive) fileByID(id string) (fakeFile, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	file, ok := f.files[id]
	if !ok {
		return fakeFile{}, false
	}
	return *file, true
}

// rename moves or renames a stored file to simulate cloud-side drift.
func (f *fakeDrive) rename(id, name, parentID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if file, ok := f.files[id]; ok {
		file.Name = name
		file.Parents = []string{parentID}
	}
}

// setFolderType turns a stored file into a folder, simulating a name collision
// with a directory.
func (f *fakeDrive) setFolderType(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if file, ok := f.files[id]; ok {
		file.MimeType = FolderMimeType
		file.Size = 0
		file.MD5 = ""
		file.Content = nil
	}
}

// filesIn returns the non-trashed children of parentID, oldest first.
func (f *fakeDrive) filesIn(parentID string) []fakeFile {
	f.mu.Lock()
	defer f.mu.Unlock()
	var children []fakeFile
	for _, id := range f.order {
		file := f.files[id]
		if file == nil || file.Trashed {
			continue
		}
		for _, parent := range file.Parents {
			if parent == parentID {
				children = append(children, *file)
				break
			}
		}
	}
	return children
}

// pushFault scripts the next response for matching requests.
func (f *fakeDrive) pushFault(fault fakeFault) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.faults = append(f.faults, &fault)
}

// addSession seeds a resumable session state as if an earlier run had created it.
func (f *fakeDrive) addSession(id string, total int64, received []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sessions[id] = &fakeSession{id: id, total: total, content: append([]byte(nil), received...)}
}

// requestsSnapshot copies the recorded requests.
func (f *fakeDrive) requestsSnapshot() []fakeRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	copied := make([]fakeRequest, len(f.requests))
	copy(copied, f.requests)
	return copied
}

// countRequests counts recorded requests that match method and a path fragment.
func (f *fakeDrive) countRequests(method, pathContains string) int {
	count := 0
	for _, request := range f.requestsSnapshot() {
		if request.Method == method && strings.Contains(request.Path, pathContains) {
			count++
		}
	}
	return count
}

// serveHTTP records the request, applies any scripted fault and dispatches to
// the state machine.
func (f *fakeDrive) serveHTTP(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()

	f.requests = append(f.requests, fakeRequest{
		Method:        r.Method,
		Path:          r.URL.Path,
		RawQuery:      r.URL.RawQuery,
		Header:        r.Header.Clone(),
		Body:          body,
		ContentLength: r.ContentLength,
	})

	if fault := f.takeFaultLocked(r, body); fault != nil {
		for key, values := range fault.header {
			for _, value := range values {
				w.Header().Set(key, value)
			}
		}
		w.WriteHeader(fault.status)
		if fault.body != "" {
			_, _ = w.Write([]byte(fault.body))
		}
		return
	}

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
		f.handleCreateFolder(w, r, body)
	case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/drive/v3/files/"):
		f.handleGetFile(w, r)
	case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/drive/v3/files/"):
		f.handleTrash(w, r, body)
	default:
		http.Error(w, "fake drive: unexpected request "+r.Method+" "+r.URL.Path, http.StatusNotImplemented)
	}
}

// takeFaultLocked removes and returns the first matching scripted fault.
func (f *fakeDrive) takeFaultLocked(r *http.Request, body []byte) *fakeFault {
	_ = body
	for index, fault := range f.faults {
		if fault.method != "" && fault.method != r.Method {
			continue
		}
		if fault.pathContains != "" && !strings.Contains(r.URL.Path, fault.pathContains) {
			continue
		}
		f.faults = append(f.faults[:index], f.faults[index+1:]...)
		return fault
	}
	return nil
}

func (f *fakeDrive) handleGetFile(w http.ResponseWriter, r *http.Request) {
	id, err := url.PathUnescape(strings.TrimPrefix(r.URL.Path, "/drive/v3/files/"))
	if err != nil {
		writeGoogleError(w, http.StatusBadRequest, "badRequest")
		return
	}
	if id == "root" {
		id = f.rootID
	}
	file, ok := f.files[id]
	if !ok {
		if id == f.rootID {
			// The My Drive root is implicit: it always reports its canonical ID
			// and never the "root" alias.
			writeJSON(w, http.StatusOK, (&fakeFile{
				ID:       f.rootID,
				Name:     "My Drive",
				MimeType: FolderMimeType,
				Created:  time.Now().UTC(),
			}).resource())
			return
		}
		writeGoogleError(w, http.StatusNotFound, "notFound")
		return
	}
	writeJSON(w, http.StatusOK, file.resource())
}

func (f *fakeDrive) handleList(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query().Get("q")
	parentID := parseInParents(query)
	if parentID == "root" {
		parentID = f.rootID
	}
	mimeEqual, mimeNotEqual := parseMimeFilters(query)

	var resources []map[string]any
	for _, id := range f.order {
		file := f.files[id]
		if file == nil || file.Trashed {
			continue
		}
		if parentID != "" && !containsString(file.Parents, parentID) {
			continue
		}
		if mimeEqual != "" && file.MimeType != mimeEqual {
			continue
		}
		if mimeNotEqual != "" && file.MimeType == mimeNotEqual {
			continue
		}
		resources = append(resources, file.resource())
	}

	start := 0
	if token := r.URL.Query().Get("pageToken"); token != "" {
		if parsed, err := strconv.Atoi(token); err == nil && parsed >= 0 {
			start = parsed
		}
	}
	pageSize := listPageSize
	if raw := r.URL.Query().Get("pageSize"); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed > 0 && parsed < pageSize {
			pageSize = parsed
		}
	}
	if f.pageLimit > 0 && pageSize > f.pageLimit {
		pageSize = f.pageLimit
	}
	if start > len(resources) {
		start = len(resources)
	}
	end := start + pageSize
	if end > len(resources) {
		end = len(resources)
	}
	page := map[string]any{"files": resources[start:end]}
	if end < len(resources) {
		page["nextPageToken"] = strconv.Itoa(end)
	}
	writeJSON(w, http.StatusOK, page)
}

func (f *fakeDrive) handleCreateFolder(w http.ResponseWriter, r *http.Request, body []byte) {
	var payload struct {
		Name     string   `json:"name"`
		MimeType string   `json:"mimeType"`
		Parents  []string `json:"parents"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		writeGoogleError(w, http.StatusBadRequest, "badRequest")
		return
	}
	f.fileSeq++
	id := fmt.Sprintf("folder-%d", f.fileSeq)
	f.files[id] = &fakeFile{
		ID:       id,
		Name:     payload.Name,
		MimeType: FolderMimeType,
		Parents:  f.normalizeParents(payload.Parents),
		Created:  time.Now().UTC(),
	}
	f.order = append(f.order, id)
	if f.dropCreateFolderResponses > 0 {
		f.dropCreateFolderResponses--
		// The folder exists remotely; only the response is lost. net/http drops
		// the connection without answering, so the client sees a transport
		// error for a write that already landed.
		panic(http.ErrAbortHandler)
	}
	writeJSON(w, http.StatusOK, map[string]any{"id": id})
}

// normalizeParents mirrors Drive: the "root" alias is accepted as a parent but
// stored and returned as the canonical root ID.
func (f *fakeDrive) normalizeParents(parents []string) []string {
	normalized := make([]string, len(parents))
	for index, parent := range parents {
		if parent == "root" {
			parent = f.rootID
		}
		normalized[index] = parent
	}
	return normalized
}

func (f *fakeDrive) handleTrash(w http.ResponseWriter, r *http.Request, body []byte) {
	id := strings.TrimPrefix(r.URL.Path, "/drive/v3/files/")
	file, ok := f.files[id]
	if !ok {
		writeGoogleError(w, http.StatusNotFound, "notFound")
		return
	}
	var payload struct {
		Trashed bool `json:"trashed"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		writeGoogleError(w, http.StatusBadRequest, "badRequest")
		return
	}
	file.Trashed = payload.Trashed
	writeJSON(w, http.StatusOK, map[string]any{"id": file.ID, "trashed": file.Trashed})
}

func (f *fakeDrive) handleSessionStart(w http.ResponseWriter, r *http.Request, body []byte, existingID string) {
	var payload struct {
		Name    string   `json:"name"`
		Parents []string `json:"parents"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		writeGoogleError(w, http.StatusBadRequest, "badRequest")
		return
	}
	session := &fakeSession{name: payload.Name, parents: f.normalizeParents(payload.Parents)}
	if existingID != "" {
		file, ok := f.files[existingID]
		if !ok {
			writeGoogleError(w, http.StatusNotFound, "notFound")
			return
		}
		session.fileID = file.ID
		session.update = true
	}
	session.total, _ = strconv.ParseInt(r.Header.Get("X-Upload-Content-Length"), 10, 64)
	f.sessionSeq++
	session.id = fmt.Sprintf("session-%d", f.sessionSeq)
	f.sessions[session.id] = session
	if f.onSessionStart != nil {
		f.onSessionStart()
	}
	w.Header().Set("Location", f.server.URL+"/upload/session/"+session.id)
	writeJSON(w, http.StatusOK, map[string]any{})
}

func (f *fakeDrive) handleSessionAbort(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/upload/session/")
	if _, ok := f.sessions[id]; !ok {
		writeGoogleError(w, http.StatusNotFound, "notFound")
		return
	}
	delete(f.sessions, id)
	// Google answers a cancelled resumable upload with 499.
	w.WriteHeader(statusCancelled)
}

func (f *fakeDrive) handleChunk(w http.ResponseWriter, r *http.Request, body []byte) {
	sessionID := strings.TrimPrefix(r.URL.Path, "/upload/session/")
	session, ok := f.sessions[sessionID]
	if !ok {
		writeGoogleError(w, http.StatusNotFound, "notFound")
		return
	}
	if session.completed {
		if file, found := f.files[session.fileID]; found {
			writeJSON(w, http.StatusOK, file.resource())
			return
		}
		writeGoogleError(w, http.StatusGone, "notFound")
		return
	}

	rangeHeader := strings.TrimSpace(r.Header.Get("Content-Range"))
	if strings.HasPrefix(rangeHeader, "bytes */") {
		// Offset query: report how many bytes are already durable.
		if len(session.content) == 0 {
			w.WriteHeader(http.StatusPermanentRedirect)
			return
		}
		w.Header().Set("Range", fmt.Sprintf("bytes=0-%d", len(session.content)-1))
		w.WriteHeader(http.StatusPermanentRedirect)
		return
	}
	if rangeHeader == "" {
		// Zero-byte upload: a bare PUT with no range must complete the session.
		if len(body) != 0 {
			writeGoogleError(w, http.StatusBadRequest, "badRequest")
			return
		}
		f.completeSession(w, session, fakeChunkReply{})
		return
	}
	start, _, ok := parseContentRange(rangeHeader)
	if !ok {
		writeGoogleError(w, http.StatusBadRequest, "badRequest")
		return
	}
	reply := fakeChunkReply{Consume: len(body)}
	if f.onChunk != nil {
		reply = f.onChunk(session, start, body)
	}
	if start != int64(len(session.content)) {
		// The fake only accepts contiguous appends; report the durable offset.
		if len(session.content) == 0 {
			w.WriteHeader(http.StatusPermanentRedirect)
			return
		}
		w.Header().Set("Range", fmt.Sprintf("bytes=0-%d", len(session.content)-1))
		w.WriteHeader(http.StatusPermanentRedirect)
		return
	}
	consume := reply.Consume
	if consume > len(body) {
		consume = len(body)
	}
	if consume > 0 {
		session.content = append(session.content, body[:consume]...)
	}
	complete := int64(len(session.content)) >= session.total
	var completed *fakeFile
	if complete {
		completed = f.storeSession(session, reply)
	}
	if reply.Status != 0 {
		// The bytes stay durable; only the response is lost.
		writeGoogleError(w, reply.Status, "backendError")
		return
	}
	if complete {
		writeJSON(w, http.StatusOK, completed.resource())
		return
	}
	if reply.RangeHeader != nil {
		if *reply.RangeHeader != "" {
			w.Header().Set("Range", *reply.RangeHeader)
		}
		w.WriteHeader(http.StatusPermanentRedirect)
		return
	}
	if len(session.content) == 0 {
		w.WriteHeader(http.StatusPermanentRedirect)
		return
	}
	w.Header().Set("Range", fmt.Sprintf("bytes=0-%d", len(session.content)-1))
	w.WriteHeader(http.StatusPermanentRedirect)
}

// completeSession materialises the uploaded bytes as a Drive file and answers
// with its resource.
func (f *fakeDrive) completeSession(w http.ResponseWriter, session *fakeSession, reply fakeChunkReply) {
	writeJSON(w, http.StatusOK, f.storeSession(session, reply).resource())
}

// storeSession materialises the uploaded bytes as a Drive file.
func (f *fakeDrive) storeSession(session *fakeSession, reply fakeChunkReply) *fakeFile {
	content := session.content
	name := session.name
	parents := session.parents
	if session.update {
		if existing, ok := f.files[session.fileID]; ok {
			parents = existing.Parents
			if name == "" {
				name = existing.Name
			}
		}
	}
	fileID := session.fileID
	if fileID == "" {
		f.fileSeq++
		fileID = fmt.Sprintf("file-%d", f.fileSeq)
		f.order = append(f.order, fileID)
	}
	size := int64(len(content))
	if reply.FinalSize != nil {
		size = *reply.FinalSize
	}
	checksum := fmt.Sprintf("%x", md5.Sum(content))
	if reply.FinalMD5 != "" {
		checksum = reply.FinalMD5
	}
	file, ok := f.files[fileID]
	if !ok {
		file = &fakeFile{ID: fileID, Created: time.Now().UTC()}
		f.files[fileID] = file
	}
	file.Name = name
	file.Parents = parents
	file.MimeType = "application/octet-stream"
	file.Size = size
	file.MD5 = checksum
	file.Content = append([]byte(nil), content...)
	file.Trashed = false
	session.completed = true
	session.fileID = fileID
	return file
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if payload == nil {
		return
	}
	_ = json.NewEncoder(w).Encode(payload)
}

func writeGoogleError(w http.ResponseWriter, status int, reason string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]any{
			"code":    status,
			"message": reason,
			"errors":  []map[string]any{{"reason": reason, "message": reason}},
		},
	})
}

// parseInParents extracts the parent ID from a Drive "q" expression.
func parseInParents(query string) string {
	const marker = "' in parents"
	index := strings.Index(query, marker)
	if index <= 0 {
		return ""
	}
	start := strings.LastIndex(query[:index], "'")
	if start < 0 {
		return ""
	}
	return unescapeQueryValue(query[start+1 : index])
}

// parseMimeFilters extracts the mimeType equality/inequality filters.
func parseMimeFilters(query string) (equal, notEqual string) {
	const inequality = "mimeType != '"
	if index := strings.Index(query, inequality); index >= 0 {
		rest := query[index+len(inequality):]
		if end := strings.Index(rest, "'"); end >= 0 {
			notEqual = rest[:end]
		}
		return equal, notEqual
	}
	const equality = "mimeType = '"
	if index := strings.Index(query, equality); index >= 0 {
		rest := query[index+len(equality):]
		if end := strings.Index(rest, "'"); end >= 0 {
			equal = rest[:end]
		}
	}
	return equal, notEqual
}

// unescapeQueryValue reverses the Drive "q" literal escaping.
func unescapeQueryValue(value string) string {
	var builder strings.Builder
	for index := 0; index < len(value); index++ {
		if value[index] == '\\' && index+1 < len(value) {
			index++
		}
		builder.WriteByte(value[index])
	}
	return builder.String()
}

// parseContentRange parses "bytes <start>-<end>/<total>".
func parseContentRange(header string) (start, end int64, ok bool) {
	header = strings.TrimSpace(header)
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

func containsString(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

// fakeTokens is a counting TokenSource.
type fakeTokens struct {
	mu           sync.Mutex
	access       string
	refreshed    string
	accessCalls  int
	refreshCalls int
	err          error
}

func (t *fakeTokens) AccessToken(ctx context.Context) (string, error) {
	_ = ctx
	t.mu.Lock()
	defer t.mu.Unlock()
	t.accessCalls++
	if t.err != nil {
		return "", t.err
	}
	return t.access, nil
}

func (t *fakeTokens) ForceRefresh(ctx context.Context) (string, error) {
	_ = ctx
	t.mu.Lock()
	defer t.mu.Unlock()
	t.refreshCalls++
	if t.err != nil {
		return "", t.err
	}
	if t.refreshed != "" {
		t.access = t.refreshed
	}
	return t.access, nil
}

func (t *fakeTokens) counts() (access, refresh int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.accessCalls, t.refreshCalls
}

// memSessions is an in-memory SessionStore.
type memSessions struct {
	mu      sync.Mutex
	rows    map[string]UploadSession
	upserts int
	deletes int
}

func newMemSessions() *memSessions {
	return &memSessions{rows: make(map[string]UploadSession)}
}

func sessionKey(jobName, relPath string) string {
	return jobName + "\x00" + relPath
}

func (m *memSessions) Get(forceCtx context.Context, jobName, relPath string) (*UploadSession, error) {
	_ = forceCtx
	m.mu.Lock()
	defer m.mu.Unlock()
	row, ok := m.rows[sessionKey(jobName, relPath)]
	if !ok {
		return nil, nil
	}
	copied := row
	return &copied, nil
}

func (m *memSessions) Upsert(forceCtx context.Context, sess UploadSession) error {
	_ = forceCtx
	m.mu.Lock()
	defer m.mu.Unlock()
	m.upserts++
	m.rows[sessionKey(sess.JobName, sess.RelPath)] = sess
	return nil
}

func (m *memSessions) Delete(forceCtx context.Context, jobName, relPath string) error {
	_ = forceCtx
	m.mu.Lock()
	defer m.mu.Unlock()
	m.deletes++
	delete(m.rows, sessionKey(jobName, relPath))
	return nil
}

func (m *memSessions) count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.rows)
}

func (m *memSessions) row(jobName, relPath string) (UploadSession, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	row, ok := m.rows[sessionKey(jobName, relPath)]
	return row, ok
}

// sleepLog records every backoff the client asked for.
type sleepLog struct {
	mu     sync.Mutex
	delays []time.Duration
}

func (l *sleepLog) record(d time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.delays = append(l.delays, d)
}

func (l *sleepLog) snapshot() []time.Duration {
	l.mu.Lock()
	defer l.mu.Unlock()
	copied := make([]time.Duration, len(l.delays))
	copy(copied, l.delays)
	return copied
}

// fastRetryPolicy retries with a recording, non-blocking sleep.
func fastRetryPolicy() (RetryPolicy, *sleepLog) {
	log := &sleepLog{}
	policy := DefaultRetryPolicy()
	policy.Sleep = func(waitCtx context.Context, d time.Duration) error {
		log.record(d)
		return waitCtx.Err()
	}
	policy.Jitter = func(d time.Duration) time.Duration { return d }
	return policy, log
}

// blockingRetryPolicy returns a policy whose Sleep blocks until its wait
// context is cancelled, signalling every entry so a test can cancel stopCtx in
// the middle of a backoff.
func blockingRetryPolicy() (RetryPolicy, <-chan time.Duration) {
	started := make(chan time.Duration, 8)
	policy := DefaultRetryPolicy()
	policy.Jitter = func(d time.Duration) time.Duration { return d }
	policy.Sleep = func(waitCtx context.Context, d time.Duration) error {
		select {
		case started <- d:
		default:
		}
		<-waitCtx.Done()
		return waitCtx.Err()
	}
	return policy, started
}

// addMeta creates a file whose metadata does not match its stored content; it
// exists to exercise the JSON string size contract with large sizes.
func (f *fakeDrive) addMeta(name, parentID string, size int64, checksum string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.fileSeq++
	id := fmt.Sprintf("file-%d", f.fileSeq)
	f.files[id] = &fakeFile{
		ID:       id,
		Name:     name,
		MimeType: "application/octet-stream",
		MD5:      checksum,
		Size:     size,
		Parents:  []string{parentID},
		Created:  time.Now().UTC(),
	}
	f.order = append(f.order, id)
	return id
}

// trash marks a stored file as trashed.
func (f *fakeDrive) trash(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if file, ok := f.files[id]; ok {
		file.Trashed = true
	}
}
