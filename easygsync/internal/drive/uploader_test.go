package drive

import (
	"context"
	"crypto/md5"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

// chunkRequests returns the recorded data-chunk PUTs of resumable sessions;
// "bytes */<total>" offset probes are excluded.
func chunkRequests(fake *fakeDrive) []fakeRequest {
	var requests []fakeRequest
	for _, request := range fake.requestsSnapshot() {
		if request.Method != http.MethodPut || !strings.HasPrefix(request.Path, "/upload/session/") {
			continue
		}
		if strings.HasPrefix(request.Header.Get("Content-Range"), "bytes */") {
			continue
		}
		requests = append(requests, request)
	}
	return requests
}

// sessionStartRequests returns the recorded POST/PATCH resumable session starts.
func sessionStartRequests(fake *fakeDrive) []fakeRequest {
	var requests []fakeRequest
	for _, request := range fake.requestsSnapshot() {
		if !strings.HasPrefix(request.Path, "/upload/drive/v3/files") {
			continue
		}
		if request.Method == http.MethodPost || request.Method == http.MethodPatch {
			requests = append(requests, request)
		}
	}
	return requests
}

// newUploadRequest builds a request rooted at the canonical fake root folder.
func newUploadRequest(path, name string, chunkSize int64) UploadRequest {
	return UploadRequest{
		JobName:        "job",
		RelPath:        name,
		LocalAbsPath:   path,
		ParentFolderID: fakeRootID,
		RemoteName:     name,
		ChunkSizeBytes: chunkSize,
	}
}

func TestUploadDirtyReadAbortsSession(t *testing.T) {
	fake := newFakeDrive(t)
	content := makeUploadContent(512 * 1024)
	path, _ := writeLocalFile(t, "dirty.bin", content)
	sessions := newMemSessions()
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))

	var chunks int
	fake.onChunk = func(session *fakeSession, start int64, body []byte) fakeChunkReply {
		chunks++
		if start == 0 {
			// The local file changes while the first chunk is in flight.
			modifyLocalFile(t, path, append([]byte("changed"), content...))
		}
		return fakeChunkReply{Consume: len(body)}
	}

	ctx := context.Background()
	result, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "dirty.bin", 256*1024), sessions)
	if !errors.Is(err, ErrDirtyRead) {
		t.Fatalf("UploadResumable error = %v, want ErrDirtyRead", err)
	}
	if result != nil {
		t.Fatalf("UploadResumable result = %+v, want nil", result)
	}
	if chunks != 1 {
		t.Fatalf("chunks sent = %d, want 1 (dirty read detected before chunk 2)", chunks)
	}
	if got := fake.countRequests(http.MethodDelete, "/upload/session/"); got != 1 {
		t.Fatalf("session DELETE requests = %d, want 1", got)
	}
	if got := fake.countRequests(http.MethodDelete, "/drive/v3/files/"); got != 0 {
		t.Fatalf("DELETE /drive/v3/files requests = %d, want 0", got)
	}
	if got := sessions.count(); got != 0 {
		t.Fatalf("upload_sessions rows = %d, want 0", got)
	}
	if files := fake.filesIn(fakeRootID); len(files) != 0 {
		t.Fatalf("remote files = %+v, want none (upload abandoned)", files)
	}
}

func TestUploadRangeOffsetAlignment(t *testing.T) {
	fake := newFakeDrive(t)
	content := makeUploadContent(600 * 1024)
	path, _ := writeLocalFile(t, "align.bin", content)
	sessions := newMemSessions()
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))

	const confirmed = int64(300 * 1024)
	partialOnce := false
	fake.onChunk = func(session *fakeSession, start int64, body []byte) fakeChunkReply {
		if start == 0 && !partialOnce {
			partialOnce = true
			// The server durably stored only the first 300KiB of the chunk.
			return fakeChunkReply{Consume: int(confirmed)}
		}
		return fakeChunkReply{Consume: len(body)}
	}

	ctx := context.Background()
	result, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "align.bin", 512*1024), sessions)
	if err != nil {
		t.Fatalf("UploadResumable error = %v", err)
	}
	if result.Size != int64(len(content)) {
		t.Fatalf("result size = %d, want %d", result.Size, len(content))
	}
	if want := fmt.Sprintf("%x", md5.Sum(content)); result.MD5Checksum != want {
		t.Fatalf("result md5 = %s, want %s", result.MD5Checksum, want)
	}
	stored, ok := fake.fileByID(result.FileID)
	if !ok || string(stored.Content) != string(content) {
		t.Fatalf("remote content mismatch (found=%v, length=%d, want %d)", ok, len(stored.Content), len(content))
	}

	requests := chunkRequests(fake)
	if len(requests) != 2 {
		t.Fatalf("chunk PUTs = %d, want 2", len(requests))
	}
	if got := requests[0].Header.Get("Content-Range"); got != "bytes 0-524287/614400" {
		t.Fatalf("first chunk Content-Range = %q", got)
	}
	if got := requests[1].Header.Get("Content-Range"); got != "bytes 307200-614399/614400" {
		t.Fatalf("aligned chunk Content-Range = %q, want bytes 307200-614399/614400", got)
	}
	if got := requests[1].ContentLength; got != 614400-307200 {
		t.Fatalf("aligned chunk Content-Length = %d, want %d", got, 614400-307200)
	}
}

func TestUploadIntegrityMismatchTrashesRemote(t *testing.T) {
	content := makeUploadContent(256 * 1024)
	correctSize := int64(len(content))
	wrongSize := correctSize + 1

	cases := []struct {
		name  string
		reply fakeChunkReply
	}{
		{
			name:  "md5 mismatch",
			reply: fakeChunkReply{FinalMD5: strings.Repeat("0", 32)},
		},
		{
			name:  "size mismatch",
			reply: fakeChunkReply{FinalSize: &wrongSize},
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			fake := newFakeDrive(t)
			path, _ := writeLocalFile(t, "corrupt.bin", content)
			sessions := newMemSessions()
			client := testClient(fake, testTokens(), fastRetryPolicyMust(t))

			reply := testCase.reply
			fake.onChunk = func(session *fakeSession, start int64, body []byte) fakeChunkReply {
				reply.Consume = len(body)
				return reply
			}

			ctx := context.Background()
			result, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "corrupt.bin", 256*1024), sessions)
			if !errors.Is(err, ErrIntegrityMismatch) {
				t.Fatalf("UploadResumable error = %v, want ErrIntegrityMismatch", err)
			}
			if result != nil {
				t.Fatalf("UploadResumable result = %+v, want nil", result)
			}

			var trashPatches []fakeRequest
			for _, request := range fake.requestsSnapshot() {
				if request.Method == http.MethodPatch && strings.HasPrefix(request.Path, "/drive/v3/files/") {
					trashPatches = append(trashPatches, request)
				}
			}
			if len(trashPatches) != 1 {
				t.Fatalf("PATCH /drive/v3/files requests = %d, want 1", len(trashPatches))
			}
			if got := strings.TrimSpace(string(trashPatches[0].Body)); got != `{"trashed":true}` {
				t.Fatalf("trash body = %q", got)
			}
			trashedID := strings.TrimPrefix(trashPatches[0].Path, "/drive/v3/files/")
			stored, ok := fake.fileByID(trashedID)
			if !ok || !stored.Trashed {
				t.Fatalf("remote file %q trashed = %v, want true", trashedID, stored.Trashed)
			}
			if got := fake.countRequests(http.MethodDelete, "/drive/v3/files/"); got != 0 {
				t.Fatalf("DELETE /drive/v3/files requests = %d, want 0", got)
			}
			if got := sessions.count(); got != 0 {
				t.Fatalf("upload_sessions rows = %d, want 0", got)
			}
		})
	}
}

func TestUpload308ZeroProgressBounds(t *testing.T) {
	t.Run("missing Range means zero progress", func(t *testing.T) {
		fake := newFakeDrive(t)
		content := makeUploadContent(64 * 1024)
		path, _ := writeLocalFile(t, "stall.bin", content)
		sessions := newMemSessions()
		policy, sleeps := fastRetryPolicy()
		client := testClient(fake, testTokens(), policy)
		fake.onChunk = func(session *fakeSession, start int64, body []byte) fakeChunkReply {
			return fakeChunkReply{Consume: 0}
		}

		ctx := context.Background()
		_, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "stall.bin", 256*1024), sessions)
		if !errors.Is(err, ErrUploadNoProgress) {
			t.Fatalf("UploadResumable error = %v, want ErrUploadNoProgress", err)
		}
		if got := len(chunkRequests(fake)); got != 6 {
			t.Fatalf("chunk PUTs = %d, want 6 (1 attempt + 5 retries)", got)
		}
		if got := len(sleeps.snapshot()); got != 5 {
			t.Fatalf("backoff sleeps = %d, want 5", got)
		}
		if got := sessions.count(); got != 1 {
			t.Fatalf("upload_sessions rows = %d, want 1 (checkpoint kept for the next run)", got)
		}
	})

	t.Run("stalled server offset counts as no progress", func(t *testing.T) {
		fake := newFakeDrive(t)
		content := makeUploadContent(512 * 1024)
		path, _ := writeLocalFile(t, "stall2.bin", content)
		sessions := newMemSessions()
		client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
		staleRange := "bytes=0-262143" // the first chunk the server already holds
		fake.onChunk = func(session *fakeSession, start int64, body []byte) fakeChunkReply {
			if start == 0 {
				return fakeChunkReply{Consume: len(body)}
			}
			return fakeChunkReply{Consume: 0, RangeHeader: &staleRange}
		}

		ctx := context.Background()
		_, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "stall2.bin", 256*1024), sessions)
		if !errors.Is(err, ErrUploadNoProgress) {
			t.Fatalf("UploadResumable error = %v, want ErrUploadNoProgress", err)
		}
	})

	t.Run("offset beyond the file is rejected immediately", func(t *testing.T) {
		fake := newFakeDrive(t)
		content := makeUploadContent(64 * 1024)
		path, _ := writeLocalFile(t, "over.bin", content)
		sessions := newMemSessions()
		policy, sleeps := fastRetryPolicy()
		client := testClient(fake, testTokens(), policy)
		overrun := fmt.Sprintf("bytes=0-%d", len(content))
		fake.onChunk = func(session *fakeSession, start int64, body []byte) fakeChunkReply {
			return fakeChunkReply{Consume: 0, RangeHeader: &overrun}
		}

		ctx := context.Background()
		_, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "over.bin", 256*1024), sessions)
		if !errors.Is(err, ErrInvalidRangeOffset) {
			t.Fatalf("UploadResumable error = %v, want ErrInvalidRangeOffset", err)
		}
		if got := len(chunkRequests(fake)); got != 1 {
			t.Fatalf("chunk PUTs = %d, want 1 (zero retries)", got)
		}
		if got := len(sleeps.snapshot()); got != 0 {
			t.Fatalf("backoff sleeps = %d, want 0", got)
		}
	})
}

func TestUploadZeroByteFile(t *testing.T) {
	fake := newFakeDrive(t)
	path, _ := writeLocalFile(t, "empty.bin", nil)
	sessions := newMemSessions()
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))

	ctx := context.Background()
	result, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "empty.bin", 256*1024), sessions)
	if err != nil {
		t.Fatalf("UploadResumable error = %v", err)
	}
	if result.Size != 0 {
		t.Fatalf("result size = %d, want 0", result.Size)
	}
	if want := fmt.Sprintf("%x", md5.Sum(nil)); result.MD5Checksum != want {
		t.Fatalf("result md5 = %s, want %s", result.MD5Checksum, want)
	}
	requests := chunkRequests(fake)
	if len(requests) != 1 {
		t.Fatalf("chunk PUTs = %d, want 1", len(requests))
	}
	if got := requests[0].Header.Get("Content-Range"); got != "" {
		t.Fatalf("empty upload Content-Range = %q, want no header", got)
	}
	if requests[0].ContentLength != 0 {
		t.Fatalf("empty upload Content-Length = %d, want 0", requests[0].ContentLength)
	}
	stored, ok := fake.fileByID(result.FileID)
	if !ok || len(stored.Content) != 0 {
		t.Fatalf("remote empty file content length = %d, want 0", len(stored.Content))
	}
}

func TestCrashAfter200SessionGoneConverges(t *testing.T) {
	content := makeUploadContent(300 * 1024)
	checksum := fmt.Sprintf("%x", md5.Sum(content))
	deadURI := "/upload/session/gone-session"

	cases := []struct {
		name           string
		useExistingID  bool
		seedRemote     bool
		goneStatus     int
		wantSessionNew int
	}{
		{name: "find by name adopts", seedRemote: true, goneStatus: http.StatusNotFound},
		{name: "get by file id adopts", useExistingID: true, seedRemote: true, goneStatus: http.StatusGone},
		{name: "no remote object rebuilds", goneStatus: http.StatusNotFound, wantSessionNew: 1},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			fake := newFakeDrive(t)
			path, mtime := writeLocalFile(t, "snapshot.tar.zst", content)
			sessions := newMemSessions()
			request := newUploadRequest(path, "snapshot.tar.zst", 256*1024)

			var remoteID string
			if testCase.seedRemote {
				remoteID = fake.addFile("snapshot.tar.zst", fakeRootID, content)
			}
			if testCase.useExistingID {
				if remoteID == "" {
					t.Fatalf("useExistingID requires a seeded remote file")
				}
				request.ExistingFileID = remoteID
			}
			if err := sessions.Upsert(context.Background(), UploadSession{
				JobName:    request.JobName,
				RelPath:    request.RelPath,
				SessionURI: fake.server.URL + deadURI,
				LocalMtime: mtime,
				LocalSize:  int64(len(content)),
			}); err != nil {
				t.Fatalf("seed session: %v", err)
			}
			fake.pushFault(fakeFault{
				method:       http.MethodPut,
				pathContains: deadURI,
				status:       testCase.goneStatus,
			})

			client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
			ctx := context.Background()
			result, err := client.UploadResumable(ctx, ctx, request, sessions)
			if err != nil {
				t.Fatalf("UploadResumable error = %v", err)
			}
			if result.MD5Checksum != checksum || result.Size != int64(len(content)) {
				t.Fatalf("result = %+v, want md5 %s size %d", result, checksum, len(content))
			}
			if got := len(chunkRequests(fake)); got != 0 && testCase.wantSessionNew == 0 {
				t.Fatalf("chunk PUTs = %d, want 0 (idempotent adoption)", got)
			}
			if got := len(sessionStartRequests(fake)); got != testCase.wantSessionNew {
				t.Fatalf("session start requests = %d, want %d", got, testCase.wantSessionNew)
			}
			if testCase.seedRemote && result.FileID != remoteID {
				t.Fatalf("adopted file id = %q, want %q", result.FileID, remoteID)
			}
			if files := fake.filesIn(fakeRootID); len(files) != 1 {
				t.Fatalf("remote files in root = %d, want 1 (no duplicate)", len(files))
			}
			if testCase.wantSessionNew == 0 {
				if got := sessions.count(); got != 0 {
					t.Fatalf("upload_sessions rows = %d, want 0 after adoption", got)
				}
			}
		})
	}
}

func TestAdoptRejectsRenamedOrMovedFileID(t *testing.T) {
	content := makeUploadContent(300 * 1024)
	checksum := fmt.Sprintf("%x", md5.Sum(content))

	drifts := []struct {
		name     string
		drift    func(fake *fakeDrive, fileID string)
		wantName string
	}{
		{
			name:     "renamed remotely",
			drift:    func(fake *fakeDrive, fileID string) { fake.rename(fileID, "renamed.txt", fakeRootID) },
			wantName: "renamed.txt",
		},
		{
			name:     "moved to another folder",
			drift:    func(fake *fakeDrive, fileID string) { fake.rename(fileID, "target.txt", "other-folder") },
			wantName: "target.txt",
		},
		{
			name:     "replaced by a folder",
			drift:    func(fake *fakeDrive, fileID string) { fake.setFolderType(fileID) },
			wantName: "target.txt",
		},
	}
	for _, drift := range drifts {
		t.Run(drift.name, func(t *testing.T) {
			fake := newFakeDrive(t)
			path, mtime := writeLocalFile(t, "target.txt", content)
			existingID := fake.addFile("target.txt", fakeRootID, content)
			drift.drift(fake, existingID)
			sessions := newMemSessions()
			request := newUploadRequest(path, "target.txt", 256*1024)
			request.ExistingFileID = existingID
			if err := sessions.Upsert(context.Background(), UploadSession{
				JobName:    request.JobName,
				RelPath:    request.RelPath,
				SessionURI: fake.server.URL + "/upload/session/stale",
				LocalMtime: mtime,
				LocalSize:  int64(len(content)),
			}); err != nil {
				t.Fatalf("seed session: %v", err)
			}
			fake.pushFault(fakeFault{method: http.MethodPut, pathContains: "/upload/session/stale", status: http.StatusGone})

			client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
			ctx := context.Background()
			result, err := client.UploadResumable(ctx, ctx, request, sessions)
			if err != nil {
				t.Fatalf("UploadResumable error = %v", err)
			}
			starts := sessionStartRequests(fake)
			if len(starts) != 1 || starts[0].Method != http.MethodPost {
				t.Fatalf("session start requests = %+v, want one POST rebuild", starts)
			}
			var payload struct {
				Name    string   `json:"name"`
				Parents []string `json:"parents"`
			}
			if err := json.Unmarshal(starts[0].Body, &payload); err != nil {
				t.Fatalf("decode session start body: %v", err)
			}
			if payload.Name != "target.txt" || !containsString(payload.Parents, fakeRootID) {
				t.Fatalf("POST session body = %+v, want name target.txt under %q", payload, fakeRootID)
			}
			drifted, ok := fake.fileByID(existingID)
			if !ok {
				t.Fatalf("original file %q disappeared", existingID)
			}
			if drifted.Name != drift.wantName {
				t.Fatalf("drifted file %q name = %q, want it left untouched as %q", existingID, drifted.Name, drift.wantName)
			}
			stored, ok := fake.fileByID(result.FileID)
			if !ok || string(stored.Content) != string(content) {
				t.Fatalf("rebuilt file content mismatch")
			}
			if result.FileID == existingID {
				t.Fatalf("rebuilt upload reused the drifted file id %q", existingID)
			}
		})
	}

	t.Run("integrity mismatch keeps the file id and PATCHes the name", func(t *testing.T) {
		fake := newFakeDrive(t)
		path, mtime := writeLocalFile(t, "target.txt", content)
		existingID := fake.addFile("target.txt", fakeRootID, []byte("stale remote bytes"))
		sessions := newMemSessions()
		request := newUploadRequest(path, "target.txt", 256*1024)
		request.ExistingFileID = existingID
		if err := sessions.Upsert(context.Background(), UploadSession{
			JobName:    request.JobName,
			RelPath:    request.RelPath,
			SessionURI: fake.server.URL + "/upload/session/stale",
			LocalMtime: mtime,
			LocalSize:  int64(len(content)),
		}); err != nil {
			t.Fatalf("seed session: %v", err)
		}
		fake.pushFault(fakeFault{method: http.MethodPut, pathContains: "/upload/session/stale", status: http.StatusGone})

		client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
		ctx := context.Background()
		result, err := client.UploadResumable(ctx, ctx, request, sessions)
		if err != nil {
			t.Fatalf("UploadResumable error = %v", err)
		}
		if result.FileID != existingID {
			t.Fatalf("result file id = %q, want the existing file %q", result.FileID, existingID)
		}
		if result.MD5Checksum != checksum {
			t.Fatalf("result md5 = %s, want %s", result.MD5Checksum, checksum)
		}
		starts := sessionStartRequests(fake)
		if len(starts) != 1 || starts[0].Method != http.MethodPatch {
			t.Fatalf("session start requests = %+v, want one PATCH", starts)
		}
		if got := strings.TrimSpace(string(starts[0].Body)); got != `{"name":"target.txt"}` {
			t.Fatalf("PATCH session body = %q, want fixed name payload", got)
		}
		if got := fake.filesIn(fakeRootID); len(got) != 1 {
			t.Fatalf("remote files in root = %d, want 1 (no duplicate)", len(got))
		}
	})
}

func TestStopCtxDuringChunkRetryExitsCleanly(t *testing.T) {
	fake := newFakeDrive(t)
	content := makeUploadContent(512 * 1024)
	path, _ := writeLocalFile(t, "retry.bin", content)
	sessions := newMemSessions()
	policy, started := blockingRetryPolicy()
	client := testClient(fake, testTokens(), policy)
	for i := 0; i < 8; i++ {
		fake.pushFault(fakeFault{method: http.MethodPut, pathContains: "/upload/session/", status: http.StatusServiceUnavailable})
	}

	stopCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	forceCtx := context.Background()

	done := make(chan uploadOutcome, 1)
	begin := time.Now()
	go func() {
		result, err := client.UploadResumable(stopCtx, forceCtx, newUploadRequest(path, "retry.bin", 256*1024), sessions)
		done <- uploadOutcome{result: result, err: err}
	}()

	awaitBackoff(t, started)
	cancel()
	outcome := awaitOutcome(t, done)
	if !errors.Is(outcome.err, ErrInterruptedAtChunk) {
		t.Fatalf("UploadResumable error = %v, want ErrInterruptedAtChunk", outcome.err)
	}
	if elapsed := time.Since(begin); elapsed > 5*time.Second {
		t.Fatalf("retry backoff waited %v, want an immediate wake-up", elapsed)
	}
	if got := sessions.count(); got != 1 {
		t.Fatalf("upload_sessions rows = %d, want 1 (checkpoint preserved)", got)
	}
	row, ok := sessions.row("job", "retry.bin")
	if !ok || row.SessionURI == "" {
		t.Fatalf("preserved session row = %+v", row)
	}
}

func TestUploadResumesAtChunkBoundary(t *testing.T) {
	fake := newFakeDrive(t)
	content := makeUploadContent(768 * 1024)
	path, _ := writeLocalFile(t, "resume.bin", content)
	sessions := newMemSessions()
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
	request := newUploadRequest(path, "resume.bin", 256*1024)

	stopCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	fake.onChunk = func(session *fakeSession, start int64, body []byte) fakeChunkReply {
		if start == 0 {
			// A stop signal arrives while the first chunk is in flight.
			cancel()
		}
		return fakeChunkReply{Consume: len(body)}
	}

	first, err := client.UploadResumable(stopCtx, context.Background(), request, sessions)
	if !errors.Is(err, ErrInterruptedAtChunk) {
		t.Fatalf("first UploadResumable error = %v, want ErrInterruptedAtChunk", err)
	}
	if first != nil {
		t.Fatalf("first UploadResumable result = %+v, want nil", first)
	}
	if got := sessions.count(); got != 1 {
		t.Fatalf("upload_sessions rows after pause = %d, want 1", got)
	}
	firstChunkCount := len(chunkRequests(fake))

	fake.mu.Lock()
	fake.onChunk = nil
	fake.mu.Unlock()

	second, err := client.UploadResumable(context.Background(), context.Background(), request, sessions)
	if err != nil {
		t.Fatalf("second UploadResumable error = %v", err)
	}
	if second.Size != int64(len(content)) {
		t.Fatalf("second result size = %d, want %d", second.Size, len(content))
	}
	if want := fmt.Sprintf("%x", md5.Sum(content)); second.MD5Checksum != want {
		t.Fatalf("second result md5 = %s, want %s", second.MD5Checksum, want)
	}
	stored, ok := fake.fileByID(second.FileID)
	if !ok || string(stored.Content) != string(content) {
		t.Fatalf("remote content mismatch after resume (length=%d, want %d)", len(stored.Content), len(content))
	}
	requests := chunkRequests(fake)
	if len(requests) <= firstChunkCount {
		t.Fatalf("second run sent no chunks (%d total)", len(requests))
	}
	resumed := requests[firstChunkCount]
	if got := resumed.Header.Get("Content-Range"); got != "bytes 262144-524287/786432" {
		t.Fatalf("resumed chunk Content-Range = %q, want bytes 262144-524287/786432", got)
	}
}

func TestFinalChunkCompletesAfterStopSignal(t *testing.T) {
	fake := newFakeDrive(t)
	content := makeUploadContent(200 * 1024)
	path, _ := writeLocalFile(t, "last.bin", content)
	sessions := newMemSessions()
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))

	stopCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	fake.onChunk = func(session *fakeSession, start int64, body []byte) fakeChunkReply {
		// The stop signal arrives while the final chunk is in flight; the
		// in-flight request and the verification still bind forceCtx.
		cancel()
		return fakeChunkReply{Consume: len(body)}
	}

	result, err := client.UploadResumable(stopCtx, context.Background(), newUploadRequest(path, "last.bin", 256*1024), sessions)
	if err != nil {
		t.Fatalf("UploadResumable error = %v, want a verified result despite the stop signal", err)
	}
	if want := fmt.Sprintf("%x", md5.Sum(content)); result.MD5Checksum != want {
		t.Fatalf("result md5 = %s, want %s", result.MD5Checksum, want)
	}
	if got := sessions.count(); got != 1 {
		t.Fatalf("upload_sessions rows = %d, want 1 (deleted by the caller's commit)", got)
	}
}

func TestChunkTransientFailureReprobesOffset(t *testing.T) {
	fake := newFakeDrive(t)
	content := makeUploadContent(512 * 1024)
	path, _ := writeLocalFile(t, "reprobe.bin", content)
	sessions := newMemSessions()
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
	fake.pushFault(fakeFault{
		method:       http.MethodPut,
		pathContains: "/upload/session/",
		status:       http.StatusServiceUnavailable,
	})

	ctx := context.Background()
	result, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "reprobe.bin", 256*1024), sessions)
	if err != nil {
		t.Fatalf("UploadResumable error = %v", err)
	}
	stored, ok := fake.fileByID(result.FileID)
	if !ok || string(stored.Content) != string(content) {
		t.Fatalf("remote content mismatch after retry (length=%d, want %d)", len(stored.Content), len(content))
	}

	var sequence []string
	for _, request := range fake.requestsSnapshot() {
		if request.Method != http.MethodPut || !strings.HasPrefix(request.Path, "/upload/session/") {
			continue
		}
		sequence = append(sequence, request.Header.Get("Content-Range"))
	}
	want := []string{"bytes 0-262143/524288", "bytes */524288", "bytes 0-262143/524288", "bytes 262144-524287/524288"}
	if len(sequence) != len(want) {
		t.Fatalf("resumable PUT sequence = %v, want %v", sequence, want)
	}
	for index := range want {
		if sequence[index] != want[index] {
			t.Fatalf("resumable PUT sequence = %v, want %v", sequence, want)
		}
	}
}

// TestChunkOversizedResponseIsTerminal covers the bounded response read on a
// chunk PUT: a body past maxResponseBytes is fatal, so no offset re-probe and no
// backoff may follow the failed attempt.
func TestChunkOversizedResponseIsTerminal(t *testing.T) {
	fake := newFakeDrive(t)
	content := makeUploadContent(256 * 1024)
	path, _ := writeLocalFile(t, "oversized.bin", content)
	sessions := newMemSessions()
	policy, sleeps := fastRetryPolicy()
	client := testClient(fake, testTokens(), policy)
	fake.pushFault(fakeFault{
		method:       http.MethodPut,
		pathContains: "/upload/session/",
		status:       http.StatusPermanentRedirect,
		body:         strings.Repeat("x", maxResponseBytes+1),
	})

	ctx := context.Background()
	_, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "oversized.bin", 256*1024), sessions)
	if !errors.Is(err, ErrResponseTooLarge) {
		t.Fatalf("UploadResumable error = %v, want ErrResponseTooLarge", err)
	}
	if got := fake.countRequests(http.MethodPut, "/upload/session/"); got != 1 {
		t.Fatalf("session PUTs = %d, want 1 (an oversized body is terminal, so no re-probe)", got)
	}
	if delays := sleeps.snapshot(); len(delays) != 0 {
		t.Fatalf("backoff sleeps = %v, want none", delays)
	}
}

func TestUploadPatchSessionFallsBackToPost(t *testing.T) {
	fake := newFakeDrive(t)
	content := makeUploadContent(64 * 1024)
	path, _ := writeLocalFile(t, "ghost.bin", content)
	sessions := newMemSessions()
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
	request := newUploadRequest(path, "ghost.bin", 256*1024)
	request.ExistingFileID = "file-that-vanished"

	ctx := context.Background()
	result, err := client.UploadResumable(ctx, ctx, request, sessions)
	if err != nil {
		t.Fatalf("UploadResumable error = %v", err)
	}
	starts := sessionStartRequests(fake)
	if len(starts) != 2 {
		t.Fatalf("session start requests = %d, want 2 (PATCH then POST)", len(starts))
	}
	if starts[0].Method != http.MethodPatch || starts[1].Method != http.MethodPost {
		t.Fatalf("session start methods = [%s %s], want [PATCH POST]", starts[0].Method, starts[1].Method)
	}
	if got := strings.TrimSpace(string(starts[0].Body)); got != `{"name":"ghost.bin"}` {
		t.Fatalf("PATCH session body = %q, want fixed name payload", got)
	}
	stored, ok := fake.fileByID(result.FileID)
	if !ok || string(stored.Content) != string(content) {
		t.Fatalf("remote content mismatch after POST fallback")
	}
	files := fake.filesIn(fakeRootID)
	if len(files) != 1 || files[0].ID != result.FileID {
		t.Fatalf("remote files in root = %+v, want only %q", files, result.FileID)
	}
}

func TestStalledFinalChunkRewindsAndCompletes(t *testing.T) {
	fake := newFakeDrive(t)
	content := makeUploadContent(64 * 1024)
	path, _ := writeLocalFile(t, "stalled.bin", content)
	sessions := newMemSessions()
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
	// The server claims it accepted the whole chunk while durable bytes are
	// still zero, so the offset probe reports a stale progress point.
	fake.pushFault(fakeFault{
		method:       http.MethodPut,
		pathContains: "/upload/session/",
		status:       http.StatusPermanentRedirect,
		header:       http.Header{"Range": []string{fmt.Sprintf("bytes=0-%d", len(content)-1)}},
	})

	ctx := context.Background()
	result, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "stalled.bin", 256*1024), sessions)
	if err != nil {
		t.Fatalf("UploadResumable error = %v", err)
	}
	stored, ok := fake.fileByID(result.FileID)
	if !ok || string(stored.Content) != string(content) {
		t.Fatalf("remote content mismatch after rewind (length=%d, want %d)", len(stored.Content), len(content))
	}
	requests := chunkRequests(fake)
	if len(requests) != 2 {
		t.Fatalf("data chunk PUTs = %d, want 2 (rejected claim then resend)", len(requests))
	}
	for _, request := range requests {
		if got := request.Header.Get("Content-Range"); got != fmt.Sprintf("bytes 0-%d/%d", len(content)-1, len(content)) {
			t.Fatalf("data chunk Content-Range = %q, want a full resend from offset 0", got)
		}
	}
}

// TestUpload308OffsetRollbackRewindsDigest covers the server rolling back to an
// earlier offset after the second chunk: the digest must be rebuilt from the
// file, not restored from the pre-chunk snapshot, or the resent bytes are hashed
// twice and the healthy remote object is trashed.
func TestUpload308OffsetRollbackRewindsDigest(t *testing.T) {
	fake := newFakeDrive(t)
	content := makeUploadContent(512 * 1024)
	path, _ := writeLocalFile(t, "rollback.bin", content)
	sessions := newMemSessions()
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))

	rolledBack := false
	fake.onChunk = func(session *fakeSession, start int64, body []byte) fakeChunkReply {
		if start == 256*1024 && !rolledBack {
			rolledBack = true
			// The server lost everything it had accepted and answers 308 with no
			// Range header, which means "the next byte is 0".
			session.content = nil
			return fakeChunkReply{Consume: 0}
		}
		return fakeChunkReply{Consume: len(body)}
	}

	ctx := context.Background()
	result, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "rollback.bin", 256*1024), sessions)
	if err != nil {
		t.Fatalf("UploadResumable error = %v", err)
	}
	if want := fmt.Sprintf("%x", md5.Sum(content)); result.MD5Checksum != want {
		t.Fatalf("result md5 = %s, want %s", result.MD5Checksum, want)
	}
	stored, ok := fake.fileByID(result.FileID)
	if !ok || string(stored.Content) != string(content) {
		t.Fatalf("remote content mismatch after the rollback (found=%v, length=%d, want %d)",
			ok, len(stored.Content), len(content))
	}
	if stored.Trashed {
		t.Fatal("the verified remote file was trashed")
	}
	if got := trashRequests(fake); got != 0 {
		t.Fatalf("trash requests = %d, want 0", got)
	}
	fromZero := 0
	for _, request := range chunkRequests(fake) {
		if request.Header.Get("Content-Range") == "bytes 0-262143/524288" {
			fromZero++
		}
	}
	if fromZero != 2 {
		t.Fatalf("chunks sent from offset 0 = %d, want 2 (before and after the rollback)", fromZero)
	}
}

// TestFinalChunkLostResponseCompletesDigest covers a final chunk whose bytes are
// durable while its response was lost: the probe answers 200 OK and the digest
// of the last chunk must be completed under forceCtx before verification.
func TestFinalChunkLostResponseCompletesDigest(t *testing.T) {
	fake := newFakeDrive(t)
	content := makeUploadContent(300 * 1024)
	path, _ := writeLocalFile(t, "lost.bin", content)
	sessions := newMemSessions()
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))

	fake.onChunk = func(session *fakeSession, start int64, body []byte) fakeChunkReply {
		if start+int64(len(body)) == session.total {
			// The upload finished server-side but the response was lost.
			return fakeChunkReply{Consume: len(body), Status: http.StatusServiceUnavailable}
		}
		return fakeChunkReply{Consume: len(body)}
	}

	ctx := context.Background()
	result, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "lost.bin", 256*1024), sessions)
	if err != nil {
		t.Fatalf("UploadResumable error = %v", err)
	}
	if want := fmt.Sprintf("%x", md5.Sum(content)); result.MD5Checksum != want {
		t.Fatalf("result md5 = %s, want %s", result.MD5Checksum, want)
	}
	if result.Size != int64(len(content)) {
		t.Fatalf("result size = %d, want %d", result.Size, len(content))
	}
	stored, ok := fake.fileByID(result.FileID)
	if !ok || string(stored.Content) != string(content) {
		t.Fatalf("remote content mismatch after the lost response (found=%v, length=%d, want %d)",
			ok, len(stored.Content), len(content))
	}
	if stored.Trashed {
		t.Fatal("the verified remote file was trashed")
	}
	if got := trashRequests(fake); got != 0 {
		t.Fatalf("trash requests = %d, want 0", got)
	}
	probes := 0
	for _, request := range fake.requestsSnapshot() {
		if request.Method == http.MethodPut && request.Header.Get("Content-Range") == "bytes */307200" {
			probes++
		}
	}
	if probes != 1 {
		t.Fatalf("offset probes = %d, want 1", probes)
	}
}

// TestUploadTransientRetriesResetOnForwardProgress covers the retry budget across
// chunks: one transient failure per chunk must never exhaust MaxRetries, because
// every chunk that moved the offset forward earned a fresh budget.
func TestUploadTransientRetriesResetOnForwardProgress(t *testing.T) {
	const chunks = 6
	fake := newFakeDrive(t)
	content := makeUploadContent(chunks * 256 * 1024)
	path, _ := writeLocalFile(t, "six.bin", content)
	sessions := newMemSessions()
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))

	failed := make(map[int64]int, chunks)
	fake.onChunk = func(session *fakeSession, start int64, body []byte) fakeChunkReply {
		if failed[start] == 0 {
			failed[start] = 1
			return fakeChunkReply{Consume: 0, Status: http.StatusServiceUnavailable}
		}
		return fakeChunkReply{Consume: len(body)}
	}

	ctx := context.Background()
	result, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "six.bin", 256*1024), sessions)
	if err != nil {
		t.Fatalf("UploadResumable error = %v, want success after %d recoverable 503s", err, chunks)
	}
	if want := fmt.Sprintf("%x", md5.Sum(content)); result.MD5Checksum != want {
		t.Fatalf("result md5 = %s, want %s", result.MD5Checksum, want)
	}
	if got := len(failed); got != chunks {
		t.Fatalf("chunks that hit a transient failure = %d, want %d", got, chunks)
	}
	stored, ok := fake.fileByID(result.FileID)
	if !ok || string(stored.Content) != string(content) {
		t.Fatalf("remote content mismatch (found=%v, length=%d, want %d)", ok, len(stored.Content), len(content))
	}
	if got := trashRequests(fake); got != 0 {
		t.Fatalf("trash requests = %d, want 0", got)
	}
}

// TestUploadEmptyErrorSemantics covers the zero-byte path: a non-rate-limit 403
// fails on the first attempt with Google's reason, a 503 is retried and a dirty
// zero-byte file aborts the session before the body is sent.
func TestUploadEmptyErrorSemantics(t *testing.T) {
	t.Run("non rate limit 403 is not retried", func(t *testing.T) {
		fake := newFakeDrive(t)
		path, _ := writeLocalFile(t, "empty403.bin", nil)
		sessions := newMemSessions()
		policy, sleeps := fastRetryPolicy()
		client := testClient(fake, testTokens(), policy)
		fake.pushFault(fakeFault{
			method: http.MethodPut,
			status: http.StatusForbidden,
			body:   `{"error":{"message":"quota","errors":[{"reason":"storageQuotaExceeded"}]}}`,
		})

		ctx := context.Background()
		_, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "empty403.bin", 256*1024), sessions)
		if err == nil {
			t.Fatal("UploadResumable succeeded, want a permanent 403 failure")
		}
		if !strings.Contains(err.Error(), "storageQuotaExceeded") {
			t.Fatalf("error %q lost Google's reason", err)
		}
		if got := emptyChunkPuts(fake); got != 1 {
			t.Fatalf("zero-byte PUTs = %d, want 1 (zero retries)", got)
		}
		if got := len(sleeps.snapshot()); got != 0 {
			t.Fatalf("backoff sleeps = %d, want 0", got)
		}
	})

	t.Run("503 is retried", func(t *testing.T) {
		fake := newFakeDrive(t)
		path, _ := writeLocalFile(t, "empty503.bin", nil)
		sessions := newMemSessions()
		client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
		fake.pushFault(fakeFault{method: http.MethodPut, status: http.StatusServiceUnavailable})

		ctx := context.Background()
		result, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "empty503.bin", 256*1024), sessions)
		if err != nil {
			t.Fatalf("UploadResumable error = %v", err)
		}
		if result.Size != 0 {
			t.Fatalf("result size = %d, want 0", result.Size)
		}
		if got := emptyChunkPuts(fake); got != 2 {
			t.Fatalf("zero-byte PUTs = %d, want 2 (1 attempt + 1 retry)", got)
		}
		stored, ok := fake.fileByID(result.FileID)
		if !ok || len(stored.Content) != 0 {
			t.Fatalf("remote empty file content length = %d, want 0", len(stored.Content))
		}
	})

	t.Run("dirty read aborts the session", func(t *testing.T) {
		fake := newFakeDrive(t)
		path, _ := writeLocalFile(t, "emptydirty.bin", nil)
		sessions := newMemSessions()
		policy, sleeps := fastRetryPolicy()
		client := testClient(fake, testTokens(), policy)
		fake.onSessionStart = func() {
			// The file is edited between session startup and the zero-byte PUT.
			modifyLocalFile(t, path, []byte("no longer empty"))
		}

		ctx := context.Background()
		_, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "emptydirty.bin", 256*1024), sessions)
		if !errors.Is(err, ErrDirtyRead) {
			t.Fatalf("UploadResumable error = %v, want ErrDirtyRead", err)
		}
		if err != ErrDirtyRead {
			t.Fatalf("UploadResumable error = %v, want the ErrDirtyRead sentinel unwrapped", err)
		}
		if got := emptyChunkPuts(fake); got != 0 {
			t.Fatalf("zero-byte PUTs = %d, want 0 (dirty read detected first)", got)
		}
		if got := len(sleeps.snapshot()); got != 0 {
			t.Fatalf("backoff sleeps = %d, want 0 (a dirty read is not a transient failure)", got)
		}
		if got := fake.countRequests(http.MethodDelete, "/upload/session/"); got != 1 {
			t.Fatalf("session DELETE requests = %d, want 1", got)
		}
		if got := sessions.count(); got != 0 {
			t.Fatalf("upload_sessions rows = %d, want 0", got)
		}
	})
}

// trashRequests counts the soft-delete PATCHes the fake received.
func trashRequests(fake *fakeDrive) int {
	return fake.countRequests(http.MethodPatch, "/drive/v3/files/")
}

// emptyChunkPuts counts the zero-length data PUTs of a resumable session; the
// "bytes */<total>" offset probes are excluded.
func emptyChunkPuts(fake *fakeDrive) int {
	count := 0
	for _, request := range fake.requestsSnapshot() {
		if request.Method != http.MethodPut || !strings.HasPrefix(request.Path, "/upload/session/") {
			continue
		}
		if request.Header.Get("Content-Range") != "" {
			continue
		}
		count++
	}
	return count
}

// TestParseRangeHeaderRejectsUnsupportedRanges pins the resumable range contract:
// only "bytes=0-N" is meaningful, and N must leave room for the next offset.
func TestParseRangeHeaderRejectsUnsupportedRanges(t *testing.T) {
	cases := []struct {
		header   string
		wantLast int64
		wantOK   bool
	}{
		{header: "bytes=0-99", wantLast: 99, wantOK: true},
		{header: " Bytes=0-0 ", wantLast: 0, wantOK: true},
		{header: "", wantOK: false},
		{header: "bytes=", wantOK: false},
		{header: "bytes=0-", wantOK: false},
		{header: "bytes=10-20", wantOK: false},
		{header: "bytes=-1-20", wantOK: false},
		{header: "bytes=20-10", wantOK: false},
		{header: "items=0-10", wantOK: false},
		{header: "bytes=0-9223372036854775807", wantOK: false},
	}
	for _, testCase := range cases {
		last, ok := ParseRangeHeader(testCase.header)
		if ok != testCase.wantOK {
			t.Fatalf("ParseRangeHeader(%q) ok = %v, want %v", testCase.header, ok, testCase.wantOK)
		}
		if ok && last != testCase.wantLast {
			t.Fatalf("ParseRangeHeader(%q) = %d, want %d", testCase.header, last, testCase.wantLast)
		}
	}
}

// TestFailureOutcomeSanitizesSessionURI covers the error text the engine writes
// into job_runs.error_message: the upload_id of a resumable session is a secret.
func TestFailureOutcomeSanitizesSessionURI(t *testing.T) {
	u := &uploader{
		req:      UploadRequest{RelPath: "a.bin"},
		stopCtx:  context.Background(),
		forceCtx: context.Background(),
	}
	outcome := u.failureOutcome(http.MethodPut,
		"https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=SECRET123",
		errors.New("connection reset"))
	if outcome.kind != outcomeTransient {
		t.Fatalf("outcome kind = %v, want outcomeTransient", outcome.kind)
	}
	text := outcome.err.Error()
	if strings.Contains(text, "SECRET123") {
		t.Fatalf("failureOutcome error leaks upload_id: %q", text)
	}
	if !strings.Contains(text, "REDACTED") {
		t.Fatalf("failureOutcome error = %q, want the redacted upload_id marker", text)
	}
}

// TestAdoptCompletedDirtyLocalFileIsNotAdopted covers the 200/201 adoption path:
// an interrupted run left its checkpoint behind, the server reports the upload as
// finished, and the local file changes after statLocal captured its (mtime, size)
// pair. The digest of the changed file can never match the remote object, so the
// adoption must stop at ErrDirtyRead instead of falling through to the
// integrity-mismatch branch that soft-deletes the remote file.
func TestAdoptCompletedDirtyLocalFileIsNotAdopted(t *testing.T) {
	fake := newFakeDrive(t)
	content := makeUploadContent(300 * 1024)
	path, _ := writeLocalFile(t, "adopt-dirty.bin", content)
	sessions := newMemSessions()
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
	ctx := context.Background()
	request := newUploadRequest(path, "adopt-dirty.bin", 256*1024)

	// First run completes the upload; as in production the checkpoint row survives
	// until the caller commits sync_state.
	first, err := client.UploadResumable(ctx, ctx, request, sessions)
	if err != nil {
		t.Fatalf("first UploadResumable error = %v", err)
	}
	if _, ok := sessions.row(request.JobName, request.RelPath); !ok {
		t.Fatal("the first run left no checkpoint row; the adoption path cannot be reached")
	}

	// Second run: the checkpoint still matches the stat snapshot, then the file is
	// edited before the uploader reads the row.
	dirty := dirtyingSessions{memSessions: sessions, edit: func() {
		modifyLocalFile(t, path, append([]byte("edit"), content...))
	}}
	result, err := client.UploadResumable(ctx, ctx, request, dirty)
	if !errors.Is(err, ErrDirtyRead) {
		t.Fatalf("UploadResumable error = %v, want ErrDirtyRead", err)
	}
	if errors.Is(err, ErrIntegrityMismatch) {
		t.Fatal("a dirty read must be reported as ErrDirtyRead, not as an integrity mismatch")
	}
	if result != nil {
		t.Fatalf("UploadResumable result = %+v, want nil (sync_state may never be written)", result)
	}
	if got := trashRequests(fake); got != 0 {
		t.Fatalf("soft-delete PATCH requests = %d, want 0 (a healthy remote file must survive)", got)
	}
	stored, ok := fake.fileByID(first.FileID)
	if !ok || stored.Trashed {
		t.Fatalf("remote file %s is gone or trashed, want it untouched", first.FileID)
	}
	if got := sessions.count(); got != 0 {
		t.Fatalf("upload_sessions rows = %d, want 0 (the stale checkpoint is dropped)", got)
	}
	if got := len(sessionStartRequests(fake)); got != 1 {
		t.Fatalf("session start requests = %d, want 1 (the dirty run must not re-upload)", got)
	}
	if got := len(chunkRequests(fake)); got != 2 {
		t.Fatalf("chunk PUTs = %d, want 2 (the dirty run must not send data)", got)
	}
}

// dirtyingSessions edits the local file when the uploader loads its checkpoint,
// i.e. in the window after statLocal captured the original (mtime, size) pair.
type dirtyingSessions struct {
	*memSessions
	edit func()
}

func (s dirtyingSessions) Get(forceCtx context.Context, jobName, relPath string) (*UploadSession, error) {
	s.edit()
	return s.memSessions.Get(forceCtx, jobName, relPath)
}

// TestUploadDirtyFinalChunkTrashesRemote covers the finalize-time dirty check:
// checkDirty only runs before a chunk is sent, so a file edited while the last
// chunk is already in flight would be recorded from torn bytes. The remote
// object is trashed (a later run must never adopt it) and the checkpoint is
// dropped; sync_state is only written when UploadResumable returns a result.
func TestUploadDirtyFinalChunkTrashesRemote(t *testing.T) {
	fake := newFakeDrive(t)
	content := makeUploadContent(512 * 1024)
	path, _ := writeLocalFile(t, "tail-dirty.bin", content)
	sessions := newMemSessions()
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))

	fake.onChunk = func(session *fakeSession, start int64, body []byte) fakeChunkReply {
		if start+int64(len(body)) == session.total {
			// The server already read every byte of the final chunk: the edit lands
			// after the last checkDirty and before the 200 response.
			modifyLocalFile(t, path, append([]byte("torn"), content...))
		}
		return fakeChunkReply{Consume: len(body)}
	}

	ctx := context.Background()
	result, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "tail-dirty.bin", 256*1024), sessions)
	if !errors.Is(err, ErrDirtyRead) {
		t.Fatalf("UploadResumable error = %v, want ErrDirtyRead", err)
	}
	if errors.Is(err, ErrIntegrityMismatch) {
		t.Fatal("a dirty read must be reported as ErrDirtyRead, not as an integrity mismatch")
	}
	if result != nil {
		t.Fatalf("UploadResumable result = %+v, want nil (nothing may be recorded)", result)
	}
	if got := trashRequests(fake); got != 1 {
		t.Fatalf("soft-delete PATCH requests = %d, want 1 (the torn remote file is trashed)", got)
	}
	if files := fake.filesIn(fakeRootID); len(files) != 0 {
		t.Fatalf("remote files = %+v, want none (the uploaded object must be trashed)", files)
	}
	if got := fake.countRequests(http.MethodDelete, "/upload/session/"); got != 0 {
		t.Fatalf("session DELETE requests = %d, want 0 (the session already completed)", got)
	}
	if got := sessions.count(); got != 0 {
		t.Fatalf("upload_sessions rows = %d, want 0", got)
	}
}

// TestUpload308OffsetBeyondChunkCompletesDigest covers a 308 whose offset lies
// past the end of the chunk just sent: the server confirmed bytes this chunk
// never carried, so the digest of [chunkEnd, next) still has to be read from the
// file. Leaving that gap short would trash a healthy remote object.
func TestUpload308OffsetBeyondChunkCompletesDigest(t *testing.T) {
	const chunk = int64(256 * 1024)
	fake := newFakeDrive(t)
	content := makeUploadContent(int(4 * chunk))
	path, _ := writeLocalFile(t, "beyond.bin", content)
	sessions := newMemSessions()
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))

	const (
		thirdChunkStart = 2 * chunk         // the third chunk PUT
		beyondEnd       = 3*chunk + 64*1024 // where the server says the next byte is
	)
	jumped := false
	fake.onChunk = func(session *fakeSession, start int64, body []byte) fakeChunkReply {
		if start == thirdChunkStart && !jumped {
			jumped = true
			// The server durably holds the chunk plus another 64KiB of the file and
			// reports an offset beyond the chunk end.
			session.content = append(session.content, body...)
			session.content = append(session.content, content[beyondEnd-64*1024:beyondEnd]...)
			header := fmt.Sprintf("bytes=0-%d", beyondEnd-1)
			return fakeChunkReply{Consume: 0, RangeHeader: &header}
		}
		return fakeChunkReply{Consume: len(body)}
	}

	ctx := context.Background()
	result, err := client.UploadResumable(ctx, ctx, newUploadRequest(path, "beyond.bin", chunk), sessions)
	if err != nil {
		t.Fatalf("UploadResumable error = %v", err)
	}
	if want := fmt.Sprintf("%x", md5.Sum(content)); result.MD5Checksum != want {
		t.Fatalf("result md5 = %s, want %s", result.MD5Checksum, want)
	}
	stored, ok := fake.fileByID(result.FileID)
	if !ok || string(stored.Content) != string(content) {
		t.Fatalf("remote content mismatch (found=%v, length=%d, want %d)", ok, len(stored.Content), len(content))
	}
	if stored.Trashed {
		t.Fatal("the verified remote file was trashed")
	}
	if got := trashRequests(fake); got != 0 {
		t.Fatalf("soft-delete PATCH requests = %d, want 0", got)
	}
	lastChunk := chunkRequests(fake)[len(chunkRequests(fake))-1]
	wantRange := fmt.Sprintf("bytes %d-%d/%d", beyondEnd, int64(len(content))-1, len(content))
	if got := lastChunk.Header.Get("Content-Range"); got != wantRange {
		t.Fatalf("final chunk Content-Range = %q, want %q", got, wantRange)
	}
}
