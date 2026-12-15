package drive

import (
	"bytes"
	"context"
	"crypto/md5"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/logging"
	"log/slog"
)

// testClient wires a Client against a fake Drive and counting tokens.
func testClient(fake *fakeDrive, tokens TokenSource, policy RetryPolicy) *Client {
	return NewClient(ClientConfig{
		APIBaseURL:    fake.server.URL,
		UploadBaseURL: fake.server.URL,
		Tokens:        tokens,
		Retry:         policy,
		Logger:        logging.NewLogger(io.Discard, slog.LevelError),
	})
}

func testTokens() *fakeTokens {
	return &fakeTokens{access: "access-token", refreshed: "refreshed-token"}
}

func TestRemoteFileJSONStringSize(t *testing.T) {
	fake := newFakeDrive(t)
	bigID := fake.addMeta("big.bin", fake.rootID, 8388608, "0123456789abcdef0123456789abcdef")
	emptyID := fake.addFile("empty.txt", fake.rootID, nil)
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
	ctx := context.Background()

	big, err := client.GetFile(ctx, ctx, bigID)
	if err != nil {
		t.Fatalf("GetFile(big) error = %v", err)
	}
	if big == nil || big.Size != 8388608 {
		t.Fatalf("GetFile(big) = %+v, want size 8388608", big)
	}

	empty, err := client.GetFile(ctx, ctx, emptyID)
	if err != nil {
		t.Fatalf("GetFile(empty) error = %v", err)
	}
	if empty == nil || empty.Size != 0 {
		t.Fatalf("GetFile(empty) = %+v, want size 0", empty)
	}

	root, err := client.GetFile(ctx, ctx, "root")
	if err != nil {
		t.Fatalf("GetFile(root) error = %v", err)
	}
	if root == nil || root.ID != fakeRootID {
		t.Fatalf("GetFile(root) = %+v, want canonical ID %q", root, fakeRootID)
	}
	if root.MimeType != FolderMimeType {
		t.Fatalf("GetFile(root).MimeType = %q, want folder", root.MimeType)
	}
	if root.Size != 0 {
		t.Fatalf("folder size = %d, want 0 (field omitted by Drive)", root.Size)
	}

	children, err := client.ListChildren(ctx, ctx, fakeRootID)
	if err != nil {
		t.Fatalf("ListChildren error = %v", err)
	}
	if len(children) != 2 {
		t.Fatalf("ListChildren returned %d children, want 2", len(children))
	}

	// A numeric (non-string) size is a protocol violation and must surface.
	fake.pushFault(fakeFault{
		method:       http.MethodGet,
		pathContains: "/drive/v3/files/" + bigID,
		status:       http.StatusOK,
		body:         `{"id":"` + bigID + `","name":"big.bin","mimeType":"text/plain","size":8388608}`,
	})
	if _, err := client.GetFile(ctx, ctx, bigID); err == nil {
		t.Fatal("GetFile with numeric size returned nil error, want decode failure")
	}
}

func fastRetryPolicyMust(t *testing.T) RetryPolicy {
	t.Helper()
	policy, _ := fastRetryPolicy()
	return policy
}

func TestListChildrenPagination(t *testing.T) {
	fake := newFakeDrive(t)
	fake.pageLimit = 2
	want := map[string]bool{}
	for index := 0; index < 5; index++ {
		name := fmt.Sprintf("file-%02d.txt", index)
		fake.addFile(name, fake.rootID, []byte(name))
		want[name] = true
	}
	// A trashed file and a child of another folder must never be listed.
	trashedID := fake.addFile("trashed.txt", fake.rootID, []byte("x"))
	fake.trash(trashedID)
	otherFolder := fake.addFolder("other", fake.rootID)
	fake.addFile("nested.txt", otherFolder, []byte("nested"))

	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
	ctx := context.Background()

	children, err := client.ListChildren(ctx, ctx, fakeRootID)
	if err != nil {
		t.Fatalf("ListChildren error = %v", err)
	}
	// The five files plus the "other" folder; the trashed file and the nested
	// child of another folder are excluded.
	if len(children) != len(want)+1 {
		t.Fatalf("ListChildren returned %d children, want %d: %+v", len(children), len(want)+1, children)
	}
	for _, child := range children {
		if child.MimeType == FolderMimeType {
			if child.Name != "other" {
				t.Fatalf("ListChildren returned unexpected folder %q", child.Name)
			}
			continue
		}
		if !want[child.Name] {
			t.Fatalf("ListChildren returned unexpected child %q", child.Name)
		}
	}

	listRequests := 0
	var tokens []string
	for _, request := range fake.requestsSnapshot() {
		if request.Method != http.MethodGet || request.Path != "/drive/v3/files" {
			continue
		}
		listRequests++
		query, err := url.ParseQuery(request.RawQuery)
		if err != nil {
			t.Fatalf("parse list query: %v", err)
		}
		if got := query.Get("q"); got != "'"+fakeRootID+"' in parents and trashed = false" {
			t.Fatalf("list q = %q", got)
		}
		if got := query.Get("pageSize"); got != "1000" {
			t.Fatalf("list pageSize = %q, want 1000", got)
		}
		if got := query.Get("fields"); got != "nextPageToken,files(id,name,mimeType,size,md5Checksum,createdTime,parents,trashed)" {
			t.Fatalf("list fields = %q", got)
		}
		tokens = append(tokens, query.Get("pageToken"))
	}
	if listRequests != 3 {
		t.Fatalf("files.list requests = %d, want 3 (full pagination)", listRequests)
	}
	wantTokens := []string{"", "2", "4"}
	for index, wantToken := range wantTokens {
		if tokens[index] != wantToken {
			t.Fatalf("page %d token = %q, want %q", index, tokens[index], wantToken)
		}
	}
}

func TestFindChildByNameEscapesQueryLiteral(t *testing.T) {
	fake := newFakeDrive(t)
	const name = `it's a \ name.txt`
	id := fake.addFile(name, fake.rootID, []byte("data"))
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
	ctx := context.Background()

	found, err := client.FindChildByName(ctx, ctx, fakeRootID, name, false)
	if err != nil {
		t.Fatalf("FindChildByName error = %v", err)
	}
	if found == nil || found.ID != id {
		t.Fatalf("FindChildByName = %+v, want file %q", found, id)
	}

	var query string
	for _, request := range fake.requestsSnapshot() {
		if request.Path != "/drive/v3/files" {
			continue
		}
		parsed, err := url.ParseQuery(request.RawQuery)
		if err != nil {
			t.Fatalf("parse list query: %v", err)
		}
		query = parsed.Get("q")
	}
	if !strings.Contains(query, `name = 'it\'s a \\ name.txt'`) {
		t.Fatalf("list q = %q, want escaped name literal", query)
	}
	if !strings.Contains(query, "mimeType != '"+FolderMimeType+"'") {
		t.Fatalf("list q = %q, want folder exclusion for wantFolder=false", query)
	}
}

func TestSoftDelete(t *testing.T) {
	fake := newFakeDrive(t)
	fileID := fake.addFile("keep.txt", fake.rootID, []byte("payload"))
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
	ctx := context.Background()

	if err := client.TrashFile(ctx, fileID); err != nil {
		t.Fatalf("TrashFile error = %v", err)
	}
	stored, ok := fake.fileByID(fileID)
	if !ok || !stored.Trashed {
		t.Fatalf("file %q trashed = %v, want true", fileID, stored.Trashed)
	}

	var patches []fakeRequest
	for _, request := range fake.requestsSnapshot() {
		if request.Method == http.MethodPatch {
			patches = append(patches, request)
		}
	}
	if len(patches) != 1 {
		t.Fatalf("PATCH requests = %d, want 1", len(patches))
	}
	if patches[0].Path != "/drive/v3/files/"+fileID {
		t.Fatalf("trash path = %q", patches[0].Path)
	}
	query, err := url.ParseQuery(patches[0].RawQuery)
	if err != nil {
		t.Fatalf("parse trash query: %v", err)
	}
	if got := query.Get("fields"); got != "id,trashed" {
		t.Fatalf("trash fields = %q, want id,trashed", got)
	}
	if got := strings.TrimSpace(string(patches[0].Body)); got != `{"trashed":true}` {
		t.Fatalf("trash body = %q", got)
	}

	// Aborting a resumable session must target the session URI, never a file.
	fake.addSession("abort-me", 10, nil)
	sessionURI := fake.server.URL + "/upload/session/abort-me"
	if err := client.AbortUploadSession(ctx, sessionURI); err != nil {
		t.Fatalf("AbortUploadSession error = %v", err)
	}
	if fake.countRequests(http.MethodDelete, "/upload/session/") != 1 {
		t.Fatalf("session DELETE requests = %d, want 1", fake.countRequests(http.MethodDelete, "/upload/session/"))
	}
	if got := fake.countRequests(http.MethodDelete, "/drive/v3/files/"); got != 0 {
		t.Fatalf("DELETE /drive/v3/files requests = %d, want 0", got)
	}
}

func TestRetryBackoffAndSessionRebuild(t *testing.T) {
	t.Run("429 honours Retry-After seconds", func(t *testing.T) {
		fake := newFakeDrive(t)
		fileID := fake.addFile("a.txt", fake.rootID, []byte("a"))
		policy, sleeps := fastRetryPolicy()
		client := testClient(fake, testTokens(), policy)
		fake.pushFault(fakeFault{
			method:       http.MethodGet,
			pathContains: "/drive/v3/files/" + fileID,
			status:       http.StatusTooManyRequests,
			header:       http.Header{"Retry-After": []string{"2"}},
			body:         `{"error":{"errors":[{"reason":"rateLimitExceeded"}]}}`,
		})
		ctx := context.Background()
		if _, err := client.GetFile(ctx, ctx, fileID); err != nil {
			t.Fatalf("GetFile error = %v", err)
		}
		delays := sleeps.snapshot()
		if len(delays) != 1 {
			t.Fatalf("backoff sleeps = %d, want 1", len(delays))
		}
		if delays[0] != 2*time.Second {
			t.Fatalf("sleep = %v, want Retry-After 2s", delays[0])
		}
	})

	t.Run("429 honours Retry-After HTTP date", func(t *testing.T) {
		fake := newFakeDrive(t)
		fileID := fake.addFile("a.txt", fake.rootID, []byte("a"))
		policy, sleeps := fastRetryPolicy()
		client := testClient(fake, testTokens(), policy)
		fake.pushFault(fakeFault{
			method:       http.MethodGet,
			pathContains: "/drive/v3/files/" + fileID,
			status:       http.StatusTooManyRequests,
			header:       http.Header{"Retry-After": []string{time.Now().Add(3 * time.Second).UTC().Format(http.TimeFormat)}},
			body:         `{"error":{"errors":[{"reason":"rateLimitExceeded"}]}}`,
		})
		ctx := context.Background()
		if _, err := client.GetFile(ctx, ctx, fileID); err != nil {
			t.Fatalf("GetFile error = %v", err)
		}
		delays := sleeps.snapshot()
		if len(delays) != 1 {
			t.Fatalf("backoff sleeps = %d, want 1", len(delays))
		}
		if delays[0] < 2*time.Second || delays[0] > 3*time.Second {
			t.Fatalf("sleep = %v, want the HTTP-date Retry-After value", delays[0])
		}
	})

	t.Run("503 retries then succeeds", func(t *testing.T) {
		fake := newFakeDrive(t)
		fileID := fake.addFile("a.txt", fake.rootID, []byte("a"))
		policy, sleeps := fastRetryPolicy()
		client := testClient(fake, testTokens(), policy)
		fake.pushFault(fakeFault{method: http.MethodGet, pathContains: "/drive/v3/files/" + fileID, status: http.StatusServiceUnavailable})
		fake.pushFault(fakeFault{method: http.MethodGet, pathContains: "/drive/v3/files/" + fileID, status: http.StatusBadGateway})
		ctx := context.Background()
		if _, err := client.GetFile(ctx, ctx, fileID); err != nil {
			t.Fatalf("GetFile error = %v", err)
		}
		if got := fake.countRequests(http.MethodGet, "/drive/v3/files/"+fileID); got != 3 {
			t.Fatalf("GET requests = %d, want 3", got)
		}
		delays := sleeps.snapshot()
		if len(delays) != 2 || delays[0] != time.Second || delays[1] != 2*time.Second {
			t.Fatalf("sleeps = %v, want [1s 2s]", delays)
		}
	})

	t.Run("408 retries then succeeds", func(t *testing.T) {
		fake := newFakeDrive(t)
		fileID := fake.addFile("a.txt", fake.rootID, []byte("a"))
		client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
		fake.pushFault(fakeFault{method: http.MethodGet, pathContains: "/drive/v3/files/" + fileID, status: http.StatusRequestTimeout})
		ctx := context.Background()
		if _, err := client.GetFile(ctx, ctx, fileID); err != nil {
			t.Fatalf("GetFile error = %v", err)
		}
		if got := fake.countRequests(http.MethodGet, "/drive/v3/files/"+fileID); got != 2 {
			t.Fatalf("GET requests = %d, want 2", got)
		}
	})

	t.Run("rate limit 403 retries", func(t *testing.T) {
		fake := newFakeDrive(t)
		fileID := fake.addFile("a.txt", fake.rootID, []byte("a"))
		client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
		fake.pushFault(fakeFault{
			method:       http.MethodGet,
			pathContains: "/drive/v3/files/" + fileID,
			status:       http.StatusForbidden,
			body:         `{"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}`,
		})
		ctx := context.Background()
		if _, err := client.GetFile(ctx, ctx, fileID); err != nil {
			t.Fatalf("GetFile error = %v", err)
		}
		if got := fake.countRequests(http.MethodGet, "/drive/v3/files/"+fileID); got != 2 {
			t.Fatalf("GET requests = %d, want 2", got)
		}
	})

	t.Run("quota 403 fails without retry", func(t *testing.T) {
		fake := newFakeDrive(t)
		fileID := fake.addFile("a.txt", fake.rootID, []byte("a"))
		policy, sleeps := fastRetryPolicy()
		client := testClient(fake, testTokens(), policy)
		fake.pushFault(fakeFault{
			method:       http.MethodGet,
			pathContains: "/drive/v3/files/" + fileID,
			status:       http.StatusForbidden,
			body:         `{"error":{"errors":[{"reason":"storageQuotaExceeded"}]}}`,
		})
		ctx := context.Background()
		_, err := client.GetFile(ctx, ctx, fileID)
		if err == nil {
			t.Fatal("GetFile returned nil error, want permanent 403 failure")
		}
		if !strings.Contains(err.Error(), "storageQuotaExceeded") {
			t.Fatalf("error = %v, want Google reason in message", err)
		}
		if got := fake.countRequests(http.MethodGet, "/drive/v3/files/"+fileID); got != 1 {
			t.Fatalf("GET requests = %d, want 1 (zero retries)", got)
		}
		if got := len(sleeps.snapshot()); got != 0 {
			t.Fatalf("backoff sleeps = %d, want 0", got)
		}
	})

	t.Run("accessNotConfigured surfaces Google message without retry", func(t *testing.T) {
		fake := newFakeDrive(t)
		fileID := fake.addFile("a.txt", fake.rootID, []byte("a"))
		policy, sleeps := fastRetryPolicy()
		client := testClient(fake, testTokens(), policy)
		fake.pushFault(fakeFault{
			method:       http.MethodGet,
			pathContains: "/drive/v3/files/" + fileID,
			status:       http.StatusForbidden,
			body:         `{"error":{"code":403,"message":"Google Drive API has not been used in project 660478271350 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/drive.googleapis.com/overview?project=660478271350 then retry.","errors":[{"reason":"accessNotConfigured"}]}}`,
		})
		ctx := context.Background()
		_, err := client.GetFile(ctx, ctx, fileID)
		if err == nil {
			t.Fatal("GetFile returned nil error, want permanent 403 failure")
		}
		if !errors.Is(err, ErrAccessNotConfigured) {
			t.Fatalf("error = %v, want ErrAccessNotConfigured", err)
		}
		for _, want := range []string{"accessNotConfigured", "has not been used in project 660478271350", "drive.googleapis.com/overview?project=660478271350"} {
			if !strings.Contains(err.Error(), want) {
				t.Fatalf("error = %v, want %q in message", err, want)
			}
		}
		if got := fake.countRequests(http.MethodGet, "/drive/v3/files/"+fileID); got != 1 {
			t.Fatalf("GET requests = %d, want 1 (zero retries)", got)
		}
		if got := len(sleeps.snapshot()); got != 0 {
			t.Fatalf("backoff sleeps = %d, want 0", got)
		}
	})

	t.Run("401 forces exactly one refresh", func(t *testing.T) {
		fake := newFakeDrive(t)
		fileID := fake.addFile("a.txt", fake.rootID, []byte("a"))
		tokens := testTokens()
		client := testClient(fake, tokens, fastRetryPolicyMust(t))
		fake.pushFault(fakeFault{method: http.MethodGet, pathContains: "/drive/v3/files/" + fileID, status: http.StatusUnauthorized})
		ctx := context.Background()
		if _, err := client.GetFile(ctx, ctx, fileID); err != nil {
			t.Fatalf("GetFile error = %v", err)
		}
		_, refreshes := tokens.counts()
		if refreshes != 1 {
			t.Fatalf("ForceRefresh calls = %d, want 1", refreshes)
		}
		if got := fake.countRequests(http.MethodGet, "/drive/v3/files/"+fileID); got != 2 {
			t.Fatalf("GET requests = %d, want 2", got)
		}
	})

	t.Run("401 after refresh is terminal", func(t *testing.T) {
		fake := newFakeDrive(t)
		fileID := fake.addFile("a.txt", fake.rootID, []byte("a"))
		tokens := testTokens()
		client := testClient(fake, tokens, fastRetryPolicyMust(t))
		for i := 0; i < 3; i++ {
			fake.pushFault(fakeFault{method: http.MethodGet, pathContains: "/drive/v3/files/" + fileID, status: http.StatusUnauthorized})
		}
		ctx := context.Background()
		_, err := client.GetFile(ctx, ctx, fileID)
		if !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("GetFile error = %v, want ErrUnauthorized", err)
		}
		_, refreshes := tokens.counts()
		if refreshes != 1 {
			t.Fatalf("ForceRefresh calls = %d, want 1", refreshes)
		}
		if got := fake.countRequests(http.MethodGet, "/drive/v3/files/"+fileID); got != 2 {
			t.Fatalf("GET requests = %d, want 2", got)
		}
	})

	t.Run("410 expires and rebuilds from zero", func(t *testing.T) {
		fake := newFakeDrive(t)
		sessions := newMemSessions()
		content := makeUploadContent(512*1024 + 7)
		path, mtime := writeLocalFile(t, "drift.bin", content)
		deadURI := fake.server.URL + "/upload/session/expired-session"
		if err := sessions.Upsert(context.Background(), UploadSession{
			JobName:    "job",
			RelPath:    "drift.bin",
			SessionURI: deadURI,
			LocalMtime: mtime,
			LocalSize:  int64(len(content)),
		}); err != nil {
			t.Fatalf("seed session: %v", err)
		}
		fake.pushFault(fakeFault{
			method:       http.MethodPut,
			pathContains: "/upload/session/expired-session",
			status:       http.StatusGone,
		})
		client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
		ctx := context.Background()
		result, err := client.UploadResumable(ctx, ctx, UploadRequest{
			JobName:        "job",
			RelPath:        "drift.bin",
			LocalAbsPath:   path,
			ParentFolderID: fakeRootID,
			RemoteName:     "drift.bin",
			ChunkSizeBytes: 256 * 1024,
		}, sessions)
		if err != nil {
			t.Fatalf("UploadResumable error = %v", err)
		}
		if result.Size != int64(len(content)) {
			t.Fatalf("result size = %d, want %d", result.Size, len(content))
		}
		if got := fmt.Sprintf("%x", md5.Sum(content)); result.MD5Checksum != got {
			t.Fatalf("result md5 = %s, want %s", result.MD5Checksum, got)
		}
		stored, ok := fake.fileByID(result.FileID)
		if !ok || string(stored.Content) != string(content) {
			t.Fatalf("remote content mismatch (found=%v, len=%d, want %d)", ok, len(stored.Content), len(content))
		}
		if got := fake.countRequests(http.MethodPost, "/upload/drive/v3/files"); got != 1 {
			t.Fatalf("session POST requests = %d, want 1 rebuild", got)
		}
		// The checkpoint row is removed by the caller inside the sync_state
		// transaction, so exactly one row must survive the upload here.
		if got := sessions.count(); got != 1 {
			t.Fatalf("upload_sessions rows = %d, want 1 (caller commits the delete)", got)
		}
	})
}

func TestStopCtxDuringSessionInitAndListChildren503(t *testing.T) {
	t.Run("session init aborts during backoff", func(t *testing.T) {
		fake := newFakeDrive(t)
		policy, started := blockingRetryPolicy()
		client := testClient(fake, testTokens(), policy)
		content := makeUploadContent(1024)
		path, _ := writeLocalFile(t, "init.bin", content)
		sessions := newMemSessions()

		for i := 0; i < 4; i++ {
			fake.pushFault(fakeFault{method: http.MethodPost, pathContains: "/upload/drive/v3/files", status: http.StatusServiceUnavailable})
		}
		stopCtx, cancel := context.WithCancel(context.Background())
		defer cancel()
		forceCtx := context.Background()

		done := make(chan uploadOutcome, 1)
		go func() {
			result, err := client.UploadResumable(stopCtx, forceCtx, UploadRequest{
				JobName:        "job",
				RelPath:        "init.bin",
				LocalAbsPath:   path,
				ParentFolderID: fakeRootID,
				RemoteName:     "init.bin",
				ChunkSizeBytes: 256 * 1024,
			}, sessions)
			done <- uploadOutcome{result: result, err: err}
		}()

		awaitBackoff(t, started)
		cancel()
		result := awaitOutcome(t, done)
		if !errors.Is(result.err, ErrInterruptedAtChunk) {
			t.Fatalf("UploadResumable error = %v, want ErrInterruptedAtChunk", result.err)
		}
		if result.result != nil {
			t.Fatalf("UploadResumable result = %+v, want nil", result.result)
		}
		if got := sessions.count(); got != 0 {
			t.Fatalf("upload_sessions rows = %d, want 0 (no partial checkpoint)", got)
		}
	})

	t.Run("ListChildren aborts during backoff", func(t *testing.T) {
		fake := newFakeDrive(t)
		fake.addFile("a.txt", fake.rootID, []byte("a"))
		policy, started := blockingRetryPolicy()
		client := testClient(fake, testTokens(), policy)
		fake.pushFault(fakeFault{method: http.MethodGet, pathContains: "/drive/v3/files", status: http.StatusServiceUnavailable})

		stopCtx, cancel := context.WithCancel(context.Background())
		defer cancel()
		forceCtx := context.Background()

		done := make(chan error, 1)
		go func() {
			_, err := client.ListChildren(stopCtx, forceCtx, fakeRootID)
			done <- err
		}()

		awaitBackoff(t, started)
		cancel()
		select {
		case err := <-done:
			if !errors.Is(err, ErrOperationInterrupted) {
				t.Fatalf("ListChildren error = %v, want ErrOperationInterrupted", err)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("ListChildren did not return after stopCtx cancellation")
		}
	})
}

// awaitBackoff waits for the client to enter a retry backoff.
func awaitBackoff(t *testing.T, started <-chan time.Duration) {
	t.Helper()
	select {
	case <-started:
	case <-time.After(10 * time.Second):
		t.Fatal("client never entered retry backoff")
	}
}

type uploadOutcome struct {
	result *UploadResult
	err    error
}

// awaitOutcome waits for an upload goroutine result.
func awaitOutcome(t *testing.T, done <-chan uploadOutcome) uploadOutcome {
	t.Helper()
	select {
	case outcome := <-done:
		return outcome
	case <-time.After(10 * time.Second):
		t.Fatal("upload did not return")
		return uploadOutcome{}
	}
}

// makeUploadContent returns size deterministic pseudo-random bytes.
func makeUploadContent(size int) []byte {
	content := make([]byte, size)
	for index := range content {
		content[index] = byte((index*31 + 7) % 251)
	}
	return content
}

// writeLocalFile writes content into a fresh temp file and returns its path and
// mtime in Unix nanoseconds.
func writeLocalFile(t *testing.T, name string, content []byte) (string, int64) {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, content, 0o600); err != nil {
		t.Fatalf("write %s: %v", name, err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat %s: %v", name, err)
	}
	return path, info.ModTime().UnixNano()
}

// modifyLocalFile rewrites the file and forces a forward mtime step so the
// second-granularity of some filesystems cannot hide the change.
func modifyLocalFile(t *testing.T, path string, content []byte) {
	t.Helper()
	if err := os.WriteFile(path, content, 0o600); err != nil {
		t.Fatalf("rewrite %s: %v", path, err)
	}
	future := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(path, future, future); err != nil {
		t.Fatalf("chtimes %s: %v", path, err)
	}
}

func TestParseRetryAfter(t *testing.T) {
	now := time.Date(2026, 12, 15, 3, 0, 0, 0, time.UTC)
	cases := []struct {
		name      string
		value     string
		wantDelay time.Duration
		wantOK    bool
	}{
		{name: "seconds", value: "120", wantDelay: 2 * time.Minute, wantOK: true},
		{name: "zero seconds", value: "0", wantOK: true},
		{name: "http date", value: now.Add(45 * time.Second).Format(http.TimeFormat), wantDelay: 45 * time.Second, wantOK: true},
		{name: "past http date", value: now.Add(-time.Minute).Format(http.TimeFormat), wantOK: true},
		{name: "empty", value: "  ", wantOK: false},
		{name: "negative seconds", value: "-5", wantOK: false},
		{name: "garbage", value: "soon", wantOK: false},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			delay, ok := ParseRetryAfter(testCase.value, now)
			if ok != testCase.wantOK {
				t.Fatalf("ParseRetryAfter(%q) ok = %v, want %v", testCase.value, ok, testCase.wantOK)
			}
			if delay != testCase.wantDelay {
				t.Fatalf("ParseRetryAfter(%q) = %v, want %v", testCase.value, delay, testCase.wantDelay)
			}
		})
	}
}

func TestIsRateLimit403(t *testing.T) {
	cases := []struct {
		name string
		body string
		want bool
	}{
		{name: "rate limit", body: `{"error":{"errors":[{"reason":"rateLimitExceeded"}]}}`, want: true},
		{name: "user rate limit", body: `{"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}`, want: true},
		{name: "sharing rate limit", body: `{"error":{"errors":[{"reason":"sharingRateLimitExceeded"}]}}`, want: true},
		{name: "backend error", body: `{"error":{"errors":[{"reason":"backendError"}]}}`, want: true},
		{name: "quota", body: `{"error":{"errors":[{"reason":"storageQuotaExceeded"}]}}`, want: false},
		{name: "permission", body: `{"error":{"errors":[{"reason":"insufficientPermissions"}]}}`, want: false},
		{name: "empty", body: "", want: false},
		// The full Drive error document: a later reason must be found even when an
		// earlier one is permanent.
		{name: "second reason matches",
			body: `{"error":{"code":403,"message":"quota","errors":[{"reason":"storageQuotaExceeded"},{"reason":"rateLimitExceeded"}]}}`,
			want: true},
		// error.status carries the reason on the newer error format.
		{name: "error.status reason", body: `{"error":{"code":403,"status":"userRateLimitExceeded"}}`, want: true},
		{name: "error.status mismatch", body: `{"error":{"code":403,"status":"PERMISSION_DENIED"}}`, want: false},
		// A top-level reason is the third place Google publishes one.
		{name: "top-level reason", body: `{"reason":"sharingRateLimitExceeded"}`, want: true},
		// A structured body is decided by its reason fields alone: a permanent
		// reason must not become retryable through prose elsewhere in the document.
		{name: "structured reason wins over prose",
			body: `{"error":{"code":403,"message":"rateLimitExceeded is not the reason here","errors":[{"reason":"storageQuotaExceeded","message":"rateLimitExceeded"}]}}`,
			want: false},
		// Not the Drive error document: the substring fallback still applies.
		{name: "plain text fallback", body: `rateLimitExceeded`, want: true},
		{name: "html proxy fallback", body: `<html><body>403 userRateLimitExceeded</body></html>`, want: true},
		{name: "plain text without a reason", body: `forbidden: storageQuotaExceeded`, want: false},
		// A JSON value without any reason field is structurally unknown, so the
		// fallback decides.
		{name: "json without reason fields falls back", body: `{"detail":"backendError"}`, want: true},
		{name: "malformed json falls back", body: `{"error": {"errors": [{"reason":"rateLimitExceeded"`, want: true},
		{name: "json array is not the error document", body: `[{"reason":"backendError"}]`, want: true},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			if got := IsRateLimit403([]byte(testCase.body)); got != testCase.want {
				t.Fatalf("IsRateLimit403(%q) = %v, want %v", testCase.body, got, testCase.want)
			}
		})
	}
}

// stubTransport answers every request with one scripted status and body and
// counts the round trips, so a test can assert that a terminal failure was not
// retried.
type stubTransport struct {
	status  int
	newBody func() io.Reader
	calls   int
}

func (s *stubTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	s.calls++
	return &http.Response{
		StatusCode: s.status,
		Header:     make(http.Header),
		Body:       io.NopCloser(s.newBody()),
		Request:    request,
	}, nil
}

// countingBody produces up to remaining filler bytes and records how many the
// client actually pulled.
type countingBody struct {
	remaining int
	read      int
}

func (b *countingBody) Read(p []byte) (int, error) {
	if b.remaining <= 0 {
		return 0, io.EOF
	}
	n := len(p)
	if n > b.remaining {
		n = b.remaining
	}
	for index := 0; index < n; index++ {
		p[index] = 'x'
	}
	b.remaining -= n
	b.read += n
	return n, nil
}

// headerPaddingBody builds a metadata JSON document whose length is exactly
// total bytes, using an unknown field the decoder ignores.
func headerPaddingBody(total int) string {
	const (
		prefix = `{"id":"file-id","name":"n","size":"4","md5Checksum":"0123456789abcdef0123456789abcdef","padding":"`
		suffix = `"}`
	)
	return prefix + strings.Repeat("a", total-len(prefix)-len(suffix)) + suffix
}

// TestResponseBodyReadLimit covers the bounded read in attempt: a body past
// maxResponseBytes fails with the status and the limit instead of being read
// into memory, and the at-limit body still decodes.
func TestResponseBodyReadLimit(t *testing.T) {
	ctx := context.Background()

	t.Run("oversized body fails without being drained", func(t *testing.T) {
		body := &countingBody{remaining: 4 * maxResponseBytes}
		transport := &stubTransport{status: http.StatusOK, newBody: func() io.Reader { return body }}
		client := NewClient(ClientConfig{
			APIBaseURL: "https://drive.invalid",
			Tokens:     testTokens(),
			Retry:      fastRetryPolicyMust(t),
			HTTPClient: &http.Client{Transport: transport},
			Logger:     logging.NewLogger(io.Discard, slog.LevelError),
		})

		_, err := client.GetFile(ctx, ctx, "file-id")
		if !errors.Is(err, ErrResponseTooLarge) {
			t.Fatalf("GetFile error = %v, want ErrResponseTooLarge", err)
		}
		if want := maxResponseBytes + 1; body.read != want {
			t.Fatalf("bytes read from the response = %d, want %d (the body must not be drained)", body.read, want)
		}
		if transport.calls != 1 {
			t.Fatalf("HTTP round trips = %d, want 1 (an oversized body is terminal)", transport.calls)
		}
		text := err.Error()
		if !strings.Contains(text, "HTTP 200") || !strings.Contains(text, strconv.Itoa(maxResponseBytes)) {
			t.Fatalf("error = %q, want both the status and the byte limit", text)
		}
	})

	t.Run("body at the limit still decodes", func(t *testing.T) {
		body := headerPaddingBody(maxResponseBytes)
		transport := &stubTransport{status: http.StatusOK, newBody: func() io.Reader { return strings.NewReader(body) }}
		client := NewClient(ClientConfig{
			APIBaseURL: "https://drive.invalid",
			Tokens:     testTokens(),
			Retry:      fastRetryPolicyMust(t),
			HTTPClient: &http.Client{Transport: transport},
			Logger:     logging.NewLogger(io.Discard, slog.LevelError),
		})

		file, err := client.GetFile(ctx, ctx, "file-id")
		if err != nil {
			t.Fatalf("GetFile error = %v, want a decoded file at the limit", err)
		}
		if file.ID != "file-id" || file.Size != 4 {
			t.Fatalf("GetFile = %+v, want id file-id and size 4", file)
		}
		if transport.calls != 1 {
			t.Fatalf("HTTP round trips = %d, want 1", transport.calls)
		}
	})
}

// roundTripFunc adapts a function to an http.RoundTripper so a test can script a
// response (and cancel the stop context mid-request) without a server.
type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

// TestUnauthorizedAfterStopSignalSkipsRefresh covers the two-context contract: a
// 401 that arrives after the first stop signal must neither force a token refresh
// nor issue a second request.
func TestUnauthorizedAfterStopSignalSkipsRefresh(t *testing.T) {
	cases := []struct {
		name string
		call func(client *Client, stopCtx, forceCtx context.Context) error
	}{
		{
			name: "doWithRetry",
			call: func(client *Client, stopCtx, forceCtx context.Context) error {
				_, err := client.GetFile(stopCtx, forceCtx, "file-id")
				return err
			},
		},
		{
			name: "sendOnce",
			call: func(client *Client, stopCtx, forceCtx context.Context) error {
				_, _, err := client.sendOnce(stopCtx, forceCtx, apiRequest{
					method: http.MethodPut,
					url:    "https://upload.example/upload/session",
					body:   emptyBody,
				})
				return err
			},
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			tokens := testTokens()
			stopCtx, cancel := context.WithCancel(context.Background())
			defer cancel()

			requests := 0
			client := NewClient(ClientConfig{
				Tokens: tokens,
				Retry:  fastRetryPolicyMust(t),
				Logger: logging.NewLogger(io.Discard, slog.LevelError),
				HTTPClient: &http.Client{Transport: roundTripFunc(func(request *http.Request) (*http.Response, error) {
					requests++
					// The stop signal arrives while this request is in flight.
					cancel()
					return &http.Response{
						StatusCode: http.StatusUnauthorized,
						Header:     http.Header{},
						Body:       io.NopCloser(strings.NewReader(`{"error":{"message":"unauthorized"}}`)),
						Request:    request,
					}, nil
				})},
			})

			err := testCase.call(client, stopCtx, context.Background())
			if !errors.Is(err, ErrOperationInterrupted) {
				t.Fatalf("%s error = %v, want ErrOperationInterrupted", testCase.name, err)
			}
			if _, refreshes := tokens.counts(); refreshes != 0 {
				t.Fatalf("ForceRefresh calls = %d, want 0 after the stop signal", refreshes)
			}
			if requests != 1 {
				t.Fatalf("HTTP requests = %d, want 1", requests)
			}
		})
	}
}

// TestCreateFolderRetryIsIdempotent covers the lost-response retry: the POST
// created the folder remotely and the connection died, so the retry must reuse
// the existing folder instead of creating a duplicate name.
func TestCreateFolderRetryIsIdempotent(t *testing.T) {
	fake := newFakeDrive(t)
	fake.dropCreateFolderResponses = 1
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
	ctx := context.Background()

	id, err := client.CreateFolder(ctx, ctx, fakeRootID, "Backups")
	if err != nil {
		t.Fatalf("CreateFolder error = %v", err)
	}
	children := fake.filesIn(fakeRootID)
	if len(children) != 1 {
		t.Fatalf("folders under the root = %d, want 1 (%+v)", len(children), children)
	}
	if children[0].ID != id {
		t.Fatalf("CreateFolder returned %q, want the stored folder %q", id, children[0].ID)
	}
	if got := fake.countRequests(http.MethodPost, "/drive/v3/files"); got != 1 {
		t.Fatalf("folder creation POSTs = %d, want 1 (the retry must probe, not re-post)", got)
	}
}

// TestCreateFolderRetriesConfirmedAbsence covers the other half: a transient
// status whose write really was lost is retried after the probe finds nothing.
func TestCreateFolderRetriesConfirmedAbsence(t *testing.T) {
	fake := newFakeDrive(t)
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
	fake.pushFault(fakeFault{method: http.MethodPost, pathContains: "/drive/v3/files", status: http.StatusServiceUnavailable})
	ctx := context.Background()

	id, err := client.CreateFolder(ctx, ctx, fakeRootID, "Backups")
	if err != nil {
		t.Fatalf("CreateFolder error = %v", err)
	}
	children := fake.filesIn(fakeRootID)
	if len(children) != 1 || children[0].ID != id {
		t.Fatalf("folders under the root = %+v, want exactly %q", children, id)
	}
	if got := fake.countRequests(http.MethodPost, "/drive/v3/files"); got != 2 {
		t.Fatalf("folder creation POSTs = %d, want 2 (the fault plus one retry)", got)
	}
}

// TestCreateFolderOversizedResponseIsTerminal covers the bounded response read on
// the non-idempotent folder POST: a body past maxResponseBytes is terminal, so
// neither the folder probe nor the backoff may run before the error surfaces.
func TestCreateFolderOversizedResponseIsTerminal(t *testing.T) {
	fake := newFakeDrive(t)
	fake.pushFault(fakeFault{
		method:       http.MethodPost,
		pathContains: "/drive/v3/files",
		status:       http.StatusOK,
		body:         strings.Repeat("x", maxResponseBytes+1),
	})
	policy, sleeps := fastRetryPolicy()
	client := testClient(fake, testTokens(), policy)
	ctx := context.Background()

	_, err := client.CreateFolder(ctx, ctx, fakeRootID, "Backups")
	if !errors.Is(err, ErrResponseTooLarge) {
		t.Fatalf("CreateFolder error = %v, want ErrResponseTooLarge", err)
	}
	if got := fake.countRequests(http.MethodPost, "/drive/v3/files"); got != 1 {
		t.Fatalf("folder creation POSTs = %d, want 1 (an oversized body is terminal)", got)
	}
	if got := fake.countRequests(http.MethodGet, "/drive/v3/files"); got != 0 {
		t.Fatalf("folder probe GETs = %d, want 0 (the probe must not run)", got)
	}
	if delays := sleeps.snapshot(); len(delays) != 0 {
		t.Fatalf("backoff sleeps = %v, want none", delays)
	}
}

// TestFindChildByNameUsesOldestAndWarns covers a duplicated Drive name: the
// lookup is ordered by creation time (oldest first, ID as the tie-breaker) and
// the duplicates are reported instead of hidden.
func TestFindChildByNameUsesOldestAndWarns(t *testing.T) {
	fake := newFakeDrive(t)
	// The listing returns insertion order, so creating the newest first proves
	// the lookup sorts instead of taking the first hit.
	newestID := fake.addFileCreated("dup.bin", fakeRootID, time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC))
	oldestID := fake.addFileCreated("dup.bin", fakeRootID, time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC))

	logs := &bytes.Buffer{}
	client := NewClient(ClientConfig{
		APIBaseURL:    fake.server.URL,
		UploadBaseURL: fake.server.URL,
		Tokens:        testTokens(),
		Retry:         fastRetryPolicyMust(t),
		Logger:        logging.NewLogger(logs, slog.LevelDebug),
	})
	ctx := context.Background()

	found, err := client.FindChildByName(ctx, ctx, fakeRootID, "dup.bin", false)
	if err != nil {
		t.Fatalf("FindChildByName error = %v", err)
	}
	if found == nil || found.ID != oldestID {
		t.Fatalf("FindChildByName = %+v, want the oldest duplicate %q (not %q)", found, oldestID, newestID)
	}
	warned := logs.String()
	if !strings.Contains(warned, "share one name") {
		t.Fatalf("client log does not warn about the duplicate name:\n%s", warned)
	}
	if !strings.Contains(warned, oldestID) || !strings.Contains(warned, newestID) {
		t.Fatalf("duplicate warning does not name both file IDs:\n%s", warned)
	}
}
