package drive

import (
	"context"
	"crypto/md5"
	"encoding"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/logging"
)

// chunkSizeMultiple is the Drive requirement for resumable chunk sizes.
const chunkSizeMultiple = 256 * 1024

// readBlockSize bounds the memory used while hashing local data and is the
// granularity at which long reads check stopCtx.
const readBlockSize = 256 * 1024

var (
	// ErrDirtyRead reports that the local file changed while it was uploading;
	// the remote session was aborted and nothing was recorded.
	ErrDirtyRead = errors.New("local file modified during upload; session aborted")
	// ErrIntegrityMismatch reports that the finished remote object does not match
	// the local md5/size; the remote file was trashed.
	ErrIntegrityMismatch = errors.New("remote md5 or size mismatch; remote file trashed")
	// ErrInterruptedAtChunk reports a clean pause at a chunk boundary with the
	// upload_sessions row preserved for the next run.
	ErrInterruptedAtChunk = errors.New("upload paused cleanly at chunk boundary")
	// ErrSessionExpired reports that the resumable session disappeared and could
	// not be rebuilt.
	ErrSessionExpired = errors.New("resumable upload session expired")
	// ErrInvalidRangeOffset reports a server offset outside the file.
	ErrInvalidRangeOffset = errors.New("server returned out-of-bounds range offset")
	// ErrUploadNoProgress reports that the server kept accepting zero bytes.
	ErrUploadNoProgress = errors.New("resumable upload made no forward progress after max retries")
)

// UploadSession is the drive package's own resumable-session DTO. It exists so
// internal/drive never imports internal/state; the engine adapts *state.Store
// onto SessionStore.
type UploadSession struct {
	JobName    string
	RelPath    string
	SessionURI string
	LocalMtime int64
	LocalSize  int64
	CreatedAt  time.Time
}

// SessionStore persists resumable upload checkpoints. Every method binds
// forceCtx: a checkpoint must survive the first stop signal.
type SessionStore interface {
	Get(forceCtx context.Context, jobName, relPath string) (*UploadSession, error)
	Upsert(forceCtx context.Context, sess UploadSession) error
	Delete(forceCtx context.Context, jobName, relPath string) error
}

// UploadRequest describes one resumable upload.
type UploadRequest struct {
	JobName        string
	RelPath        string // '/'-normalised path; the archive name for snapshots
	LocalAbsPath   string
	ParentFolderID string // folder ID from PathResolver (canonical ID, or the root alias when drive.file hides root metadata)
	RemoteName     string // target file name in Drive
	ExistingFileID string // non-empty updates that file (PATCH); empty creates (POST)
	ChunkSizeBytes int64  // must be a positive multiple of 256KiB
}

// UploadResult is the verified outcome of a resumable upload.
type UploadResult struct {
	FileID      string
	MD5Checksum string
	Size        int64
	LocalMtime  int64
}

// ParseRangeHeader parses a Drive resumable "Range: bytes=0-N" response and
// returns N. ok is false for an absent or malformed header, for a range that
// does not start at byte 0 and for the one N whose successor does not fit in an
// int64 (the caller adds one to get the next offset).
func ParseRangeHeader(h string) (lastByte int64, ok bool) {
	h = strings.TrimSpace(h)
	if h == "" {
		return 0, false
	}
	const prefix = "bytes="
	if len(h) <= len(prefix) || !strings.EqualFold(h[:len(prefix)], prefix) {
		return 0, false
	}
	span := h[len(prefix):]
	dash := strings.IndexByte(span, '-')
	if dash <= 0 || dash == len(span)-1 {
		return 0, false
	}
	start, err := strconv.ParseInt(span[:dash], 10, 64)
	if err != nil || start != 0 {
		return 0, false
	}
	end, err := strconv.ParseInt(span[dash+1:], 10, 64)
	if err != nil || end < start || end == math.MaxInt64 {
		return 0, false
	}
	return end, true
}

// nextOffsetFromRange converts a 308 Range header into the next byte the client
// must send. An absent header means the server stored nothing yet.
func nextOffsetFromRange(resp *http.Response) (int64, error) {
	raw := resp.Header.Get("Range")
	if strings.TrimSpace(raw) == "" {
		return 0, nil
	}
	lastByte, ok := ParseRangeHeader(raw)
	if !ok {
		return 0, fmt.Errorf("drive: malformed Range response header %q", raw)
	}
	return lastByte + 1, nil
}

// MatchesExpectedRemote is the single idempotent-adoption predicate shared by
// adoption, 200/201 recovery and 404/410 rebuild decisions: ownership (first
// four conditions) plus integrity (last two). internal/engine reuses it for the
// pre-upload adoption check so the two copies cannot drift.
func MatchesExpectedRemote(remote *RemoteFile, remoteName, parentFolderID string, localSize int64, localMD5 string) bool {
	return OwnsExpectedRemote(remote, remoteName, parentFolderID) &&
		remote.Size == localSize &&
		strings.EqualFold(remote.MD5Checksum, localMD5)
}

// OwnsExpectedRemote checks only the ownership half of MatchesExpectedRemote:
// an untrashed file with the expected name living under the expected parent.
func OwnsExpectedRemote(remote *RemoteFile, remoteName, parentFolderID string) bool {
	return remote != nil &&
		!remote.Trashed &&
		remote.MimeType != FolderMimeType &&
		remote.Name == remoteName &&
		parentMatches(remote.Parents, parentFolderID)
}

// parentMatches compares a remote file's parents with an expected parent.
// Drive responses always carry the canonical parent ID, so a file created under
// the rootAlias anchor (drive.file cannot read root metadata) reports the
// canonical root ID instead of the alias; any non-empty parent matches it.
func parentMatches(parents []string, parentID string) bool {
	if slices.Contains(parents, parentID) {
		return true
	}
	return parentID == rootAlias && len(parents) > 0
}

// matchesExpectedRemote applies MatchesExpectedRemote to an upload request.
func matchesExpectedRemote(remote *RemoteFile, req UploadRequest, localSize int64, localMD5 string) bool {
	return MatchesExpectedRemote(remote, req.RemoteName, req.ParentFolderID, localSize, localMD5)
}

// ownsExpectedRemote applies OwnsExpectedRemote to an upload request.
func ownsExpectedRemote(remote *RemoteFile, req UploadRequest) bool {
	return OwnsExpectedRemote(remote, req.RemoteName, req.ParentFolderID)
}

// UploadResumable uploads one local file to Drive with a resumable session.
//
// stopCtx covers the function entry, every chunk boundary, session startup, the
// offset probe and every retry backoff; forceCtx binds the in-flight HTTP
// request, the SessionStore and the TrashFile/AbortUploadSession cleanup.
func (c *Client) UploadResumable(stopCtx, forceCtx context.Context, req UploadRequest, sessions SessionStore) (*UploadResult, error) {
	if sessions == nil {
		return nil, errors.New("drive: UploadResumable requires a session store")
	}
	if req.ParentFolderID == "" || req.RemoteName == "" || req.LocalAbsPath == "" {
		return nil, errors.New("drive: UploadResumable requires parent folder ID, remote name and local path")
	}
	if req.ChunkSizeBytes <= 0 || req.ChunkSizeBytes%chunkSizeMultiple != 0 {
		return nil, fmt.Errorf("drive: chunk size %d must be a positive multiple of %d bytes",
			req.ChunkSizeBytes, chunkSizeMultiple)
	}
	if stopCtx.Err() != nil {
		return nil, ErrInterruptedAtChunk
	}
	u := &uploader{client: c, req: req, sessions: sessions, stopCtx: stopCtx, forceCtx: forceCtx}
	return u.run()
}

// uploader holds the state of one resumable upload.
type uploader struct {
	client   *Client
	req      UploadRequest
	sessions SessionStore
	stopCtx  context.Context
	forceCtx context.Context

	file       *os.File
	size       int64
	mtimeNS    int64
	sessionURI string
	hasher     hash.Hash
	offset     int64

	// rebuiltSession bounds session rebuilds to one per file per run.
	rebuiltSession bool
	// fellBackFromPatch bounds the PATCH-404 -> POST fallback to one attempt.
	fellBackFromPatch bool
}

// run resumes an existing session or starts a new one and then drives the chunk
// loop to completion.
func (u *uploader) run() (*UploadResult, error) {
	file, err := os.Open(u.req.LocalAbsPath)
	if err != nil {
		return nil, fmt.Errorf("drive: open %s: %w", u.req.LocalAbsPath, err)
	}
	defer func() {
		_ = file.Close()
	}()
	u.file = file
	if err := u.statLocal(); err != nil {
		return nil, err
	}

	session, err := u.sessions.Get(u.forceCtx, u.req.JobName, u.req.RelPath)
	if err != nil {
		return nil, fmt.Errorf("drive: load upload session for %s: %w", u.req.RelPath, err)
	}
	if session != nil {
		if session.LocalMtime == u.mtimeNS && session.LocalSize == u.size {
			result, done, resumeErr := u.resume(*session)
			if resumeErr != nil {
				return nil, resumeErr
			}
			if done {
				return result, nil
			}
			return u.uploadChunks()
		}
		// The file changed after the interrupted run: drop the stale session.
		u.client.logger.Warn("drive: local file changed since last run, restarting upload",
			"rel_path", u.req.RelPath)
		if abortErr := u.client.AbortUploadSession(u.forceCtx, session.SessionURI); abortErr != nil {
			u.client.logger.Warn("drive: abort stale upload session failed",
				"rel_path", u.req.RelPath, "error", abortErr)
		}
		if err := u.deleteSession(); err != nil {
			return nil, err
		}
	}
	if u.sessionURI == "" {
		if err := u.createSession(); err != nil {
			return nil, err
		}
	}
	return u.uploadChunks()
}

// resume queries the server offset of an existing session and aligns the local
// reader. done is true when the file turned out to be complete remotely.
func (u *uploader) resume(session UploadSession) (*UploadResult, bool, error) {
	u.sessionURI = session.SessionURI
	u.hasher = md5.New()
	outcome := u.probe()
	switch outcome.kind {
	case outcomeCompleted:
		return u.adoptCompleted(*outcome.remote)
	case outcomeExpired:
		return u.adoptOrRebuild()
	case outcomePartial:
		if outcome.nextOffset > u.size {
			return nil, false, ErrInvalidRangeOffset
		}
		// Restore the digest of the prefix the server already holds.
		if err := u.hashRange(0, outcome.nextOffset); err != nil {
			return nil, false, err
		}
		return nil, false, u.seekTo(outcome.nextOffset)
	default:
		return nil, false, outcome.err
	}
}

// adoptCompleted handles a server that reports the upload as finished. The
// local file is hashed in full and compared against the canonical adoption
// predicate.
func (u *uploader) adoptCompleted(remote RemoteFile) (*UploadResult, bool, error) {
	localMD5, err := u.hashLocalSnapshot()
	if err != nil {
		return nil, false, err
	}
	if matchesExpectedRemote(&remote, u.req, u.size, localMD5) {
		if err := u.deleteSession(); err != nil {
			return nil, false, err
		}
		u.client.logger.Info("drive: adopted already-completed remote upload",
			"rel_path", u.req.RelPath, "file_id", remote.ID)
		return &UploadResult{
			FileID:      remote.ID,
			MD5Checksum: localMD5,
			Size:        u.size,
			LocalMtime:  u.mtimeNS,
		}, true, nil
	}
	if !ownsExpectedRemote(&remote, u.req) {
		// The remote object drifted (renamed, moved or replaced by a folder):
		// never adopt it, rebuild under the expected parent as a new file.
		u.client.logger.Warn("drive: remote object no longer matches the upload target, rebuilding",
			"rel_path", u.req.RelPath, "file_id", remote.ID, "remote_name", remote.Name)
		if err := u.deleteSession(); err != nil {
			return nil, false, err
		}
		u.req.ExistingFileID = ""
		if u.rebuiltSession {
			return nil, false, ErrSessionExpired
		}
		u.rebuiltSession = true
		if err := u.checkStop(); err != nil {
			return nil, false, err
		}
		return nil, false, u.createSession()
	}
	u.client.logger.Error("drive: completed remote upload failed verification",
		"rel_path", u.req.RelPath, "file_id", remote.ID,
		"local_md5", localMD5, "remote_md5", remote.MD5Checksum,
		"local_size", u.size, "remote_size", remote.Size)
	if err := u.client.TrashFile(u.forceCtx, remote.ID); err != nil {
		return nil, false, errors.Join(ErrIntegrityMismatch,
			fmt.Errorf("drive: trash corrupt remote file %s: %w", remote.ID, err))
	}
	if err := u.deleteSession(); err != nil {
		return nil, false, errors.Join(ErrIntegrityMismatch, err)
	}
	return nil, false, ErrIntegrityMismatch
}

// adoptOrRebuild runs the 404/410 recovery path: verify idempotently whether the
// remote object is already the expected one, otherwise rebuild once from
// offset 0.
func (u *uploader) adoptOrRebuild() (*UploadResult, bool, error) {
	if err := u.checkStop(); err != nil {
		return nil, false, err
	}
	info, err := os.Stat(u.req.LocalAbsPath)
	if err != nil {
		return nil, false, fmt.Errorf("drive: stat %s: %w", u.req.LocalAbsPath, err)
	}
	if info.ModTime().UnixNano() != u.mtimeNS || info.Size() != u.size {
		// Local drift wins over remote recovery: abandon the stale session.
		if delErr := u.deleteSession(); delErr != nil {
			return nil, false, errors.Join(ErrDirtyRead, delErr)
		}
		return nil, false, ErrDirtyRead
	}
	localMD5, err := computeFileMD5(u.stopCtx, u.req.LocalAbsPath)
	if err != nil {
		if errors.Is(err, context.Canceled) || u.stopCtx.Err() != nil {
			return nil, false, ErrInterruptedAtChunk
		}
		return nil, false, fmt.Errorf("drive: hash %s: %w", u.req.LocalAbsPath, err)
	}
	// The (mtime, size) pair has to hold after the read as well: a digest of bytes
	// that are no longer on disk must not decide whether a remote object is
	// adopted or whether a session is rebuilt on top of it.
	unchanged, err := u.localSnapshotMatches()
	if err != nil {
		return nil, false, err
	}
	if !unchanged {
		return nil, false, u.abandonDirtyAdoption()
	}

	var remote *RemoteFile
	if u.req.ExistingFileID != "" {
		remote, err = u.client.GetFile(u.stopCtx, u.forceCtx, u.req.ExistingFileID)
	} else {
		remote, err = u.client.FindChildByName(u.stopCtx, u.forceCtx, u.req.ParentFolderID, u.req.RemoteName, false)
	}
	if err != nil {
		return nil, false, u.mapInterrupt(err)
	}

	if matchesExpectedRemote(remote, u.req, u.size, localMD5) {
		if err := u.deleteSession(); err != nil {
			return nil, false, err
		}
		u.client.logger.Info("drive: adopted completed remote upload after session expiry",
			"rel_path", u.req.RelPath, "file_id", remote.ID)
		return &UploadResult{
			FileID:      remote.ID,
			MD5Checksum: localMD5,
			Size:        u.size,
			LocalMtime:  u.mtimeNS,
		}, true, nil
	}

	if u.rebuiltSession {
		return nil, false, ErrSessionExpired
	}
	u.rebuiltSession = true
	if err := u.deleteSession(); err != nil {
		return nil, false, err
	}
	if !ownsExpectedRemote(remote, u.req) {
		// Ownership drift: never update a foreign object, create a new file.
		u.client.logger.Warn("drive: remote object drifted from the upload target",
			"rel_path", u.req.RelPath, "file_id", u.req.ExistingFileID)
		u.req.ExistingFileID = ""
	}
	if err := u.checkStop(); err != nil {
		return nil, false, err
	}
	if err := u.createSession(); err != nil {
		return nil, false, err
	}
	return nil, false, nil
}

// createSession opens a resumable session and records the checkpoint before any
// chunk is sent.
func (u *uploader) createSession() error {
	if err := u.checkStop(); err != nil {
		return err
	}
	params := url.Values{}
	params.Set("uploadType", "resumable")
	params.Set("fields", uploadFields)

	var (
		request  apiRequest
		rawURL   string
		existing = u.req.ExistingFileID
	)
	header := jsonHeader()
	header.Set("X-Upload-Content-Type", "application/octet-stream")
	header.Set("X-Upload-Content-Length", strconv.FormatInt(u.size, 10))
	if existing != "" {
		// Updating an existing file always sends the expected name so a manual
		// rename in the Drive UI cannot leave a diverging name behind.
		payload, err := json.Marshal(struct {
			Name string `json:"name"`
		}{Name: u.req.RemoteName})
		if err != nil {
			return fmt.Errorf("drive: encode update session body: %w", err)
		}
		rawURL = u.client.uploadFileURL(existing) + "?" + params.Encode()
		request = apiRequest{
			method: http.MethodPatch,
			url:    rawURL,
			header: header,
			body:   bufferedBody(payload),
		}
	} else {
		payload, err := json.Marshal(struct {
			Name    string   `json:"name"`
			Parents []string `json:"parents"`
		}{Name: u.req.RemoteName, Parents: []string{u.req.ParentFolderID}})
		if err != nil {
			return fmt.Errorf("drive: encode create session body: %w", err)
		}
		rawURL = u.client.uploadFilesURL() + "?" + params.Encode()
		request = apiRequest{
			method: http.MethodPost,
			url:    rawURL,
			header: header,
			body:   bufferedBody(payload),
		}
	}

	resp, body, err := u.client.doWithRetry(u.stopCtx, u.forceCtx, request)
	if err != nil {
		return u.mapInterrupt(err)
	}
	switch resp.StatusCode {
	case http.StatusOK, http.StatusCreated:
	case http.StatusNotFound, http.StatusGone:
		if existing != "" && !u.fellBackFromPatch {
			// The remote file disappeared: recreate it under the same parent.
			u.client.logger.Warn("drive: remote file to update is gone, creating a new upload",
				"rel_path", u.req.RelPath, "file_id", existing)
			u.fellBackFromPatch = true
			u.req.ExistingFileID = ""
			return u.createSession()
		}
		return fmt.Errorf("%w: session startup for %s returned HTTP %d", ErrSessionExpired, u.req.RelPath, resp.StatusCode)
	default:
		return newAPIError(request.method, rawURL, resp.StatusCode, body)
	}

	location := strings.TrimSpace(resp.Header.Get("Location"))
	if location == "" {
		return errors.New("drive: resumable session response carried no Location header")
	}
	u.sessionURI = location
	u.offset = 0
	u.hasher = md5.New()
	if err := u.sessions.Upsert(u.forceCtx, UploadSession{
		JobName:    u.req.JobName,
		RelPath:    u.req.RelPath,
		SessionURI: location,
		LocalMtime: u.mtimeNS,
		LocalSize:  u.size,
		CreatedAt:  time.Now(),
	}); err != nil {
		return fmt.Errorf("drive: persist upload session for %s: %w", u.req.RelPath, err)
	}
	return nil
}

// uploadChunks drives the resumable protocol until the server accepts the file.
func (u *uploader) uploadChunks() (*UploadResult, error) {
	if u.size == 0 {
		// An empty file is uploaded with a zero-length body and no Content-Range
		// header, which Drive accepts as a complete upload.
		return u.uploadEmpty()
	}
	var (
		transientRetries int
		noProgress       int
	)
	for {
		if u.offset >= u.size {
			outcome := u.probe()
			switch outcome.kind {
			case outcomeCompleted:
				return u.finalize(*outcome.remote)
			case outcomeExpired:
				result, done, err := u.adoptOrRebuild()
				if err != nil {
					return nil, err
				}
				if done {
					return result, nil
				}
				continue
			case outcomePartial:
				if outcome.nextOffset > u.size {
					return nil, ErrInvalidRangeOffset
				}
				noProgress++
				if noProgress > u.client.retry.MaxRetries {
					return nil, ErrUploadNoProgress
				}
				if err := u.checkStop(); err != nil {
					return nil, err
				}
				if err := u.wait(outcome, noProgress); err != nil {
					return nil, err
				}
				if outcome.nextOffset < u.size {
					// The server lost bytes it had accepted: rewind and resend.
					if err := u.rewindTo(outcome.nextOffset); err != nil {
						return nil, err
					}
				}
				continue
			default:
				return nil, outcome.err
			}
		}

		if err := u.checkStop(); err != nil {
			return nil, err
		}
		if err := u.checkDirty(); err != nil {
			return nil, err
		}
		snapshot, err := marshalHasher(u.hasher)
		if err != nil {
			return nil, err
		}

		outcome := u.sendChunk(snapshot)
		switch outcome.kind {
		case outcomeCompleted:
			return u.finalize(*outcome.remote)
		case outcomeExpired:
			result, done, err := u.adoptOrRebuild()
			if err != nil {
				return nil, err
			}
			if done {
				return result, nil
			}
			continue
		case outcomeTransient:
			transientRetries++
			if transientRetries > u.client.retry.MaxRetries {
				return nil, outcome.err
			}
			if err := restoreHasher(u.hasher, snapshot); err != nil {
				return nil, err
			}
			if err := u.checkStop(); err != nil {
				return nil, err
			}
			if err := u.wait(outcome, transientRetries); err != nil {
				return nil, err
			}
			// Never resend blindly: re-probe the accepted offset first.
			probe := u.probe()
			if probe.kind == outcomeCompleted {
				// The bytes this chunk carried are already durable; only the response
				// was lost. Complete the digest of [u.offset, u.size) under forceCtx
				// before the integrity check, otherwise a healthy remote object would
				// be trashed.
				if err := u.hashRangeForced(u.offset, u.size); err != nil {
					return nil, err
				}
				return u.finalize(*probe.remote)
			}
			if probe.kind == outcomeExpired {
				result, done, err := u.adoptOrRebuild()
				if err != nil {
					return nil, err
				}
				if done {
					return result, nil
				}
				continue
			}
			if probe.kind != outcomePartial {
				return nil, probe.err
			}
			if probe.nextOffset > u.size {
				return nil, ErrInvalidRangeOffset
			}
			previousOffset := u.offset
			if err := u.align(probe.nextOffset, snapshot); err != nil {
				return nil, err
			}
			if u.offset > previousOffset {
				// Forward progress earned by the server: the failure budget restarts.
				transientRetries = 0
			}
			continue
		case outcomePartial:
			previousOffset := u.offset
			if err := u.applyPartial(outcome, snapshot, &noProgress); err != nil {
				return nil, err
			}
			if u.offset > previousOffset {
				transientRetries = 0
			}
			// Graceful stop at the chunk boundary: the checkpoint stays.
			if err := u.checkStop(); err != nil {
				return nil, err
			}
			continue
		default:
			return nil, outcome.err
		}
	}
}

// uploadEmpty uploads a zero-byte file. It shares the error semantics of the
// chunked path: doWithRetry owns stopCtx admission, the transient retries (with
// Retry-After), the single 401 refresh and the zero-retry permanent 4xx, while
// the body factory re-verifies the local (mtime, size) pair before every attempt.
func (u *uploader) uploadEmpty() (*UploadResult, error) {
	request := apiRequest{
		method: http.MethodPut,
		url:    u.sessionURI,
		body: func() (io.Reader, int64, error) {
			if err := u.checkDirty(); err != nil {
				return nil, 0, err
			}
			return http.NoBody, 0, nil
		},
	}
	noProgress := 0
	for {
		resp, body, err := u.client.doWithRetry(u.stopCtx, u.forceCtx, request)
		if err != nil {
			return nil, u.mapInterrupt(err)
		}
		switch resp.StatusCode {
		case http.StatusOK, http.StatusCreated:
			return u.finalizeBody(body)
		case http.StatusNotFound, http.StatusGone:
			result, done, adoptErr := u.adoptOrRebuild()
			if adoptErr != nil {
				return nil, adoptErr
			}
			if done {
				return result, nil
			}
			// adoptOrRebuild opened a new session: retry against its URI.
			return u.uploadEmpty()
		case http.StatusPermanentRedirect:
			// A 308 for an empty upload means the server stored nothing; bound the
			// retries instead of resending without limit.
			noProgress++
			if noProgress > u.client.retry.MaxRetries {
				return nil, ErrUploadNoProgress
			}
			if err := u.checkStop(); err != nil {
				return nil, err
			}
			if err := u.wait(chunkOutcome{}, noProgress); err != nil {
				return nil, err
			}
		default:
			return nil, newAPIError(http.MethodPut, u.sessionURI, resp.StatusCode, body)
		}
	}
}

// finalizeBody decodes a completed chunk response and verifies it.
func (u *uploader) finalizeBody(body []byte) (*UploadResult, error) {
	var remote RemoteFile
	if err := json.Unmarshal(body, &remote); err != nil {
		return nil, fmt.Errorf("drive: decode completed upload for %s: %w", u.req.RelPath, err)
	}
	return u.finalize(remote)
}

// finalize enforces the end-to-end md5/size check and trashes a corrupt remote
// object.
func (u *uploader) finalize(remote RemoteFile) (*UploadResult, error) {
	if err := u.recheckAfterFinalChunk(remote.ID); err != nil {
		return nil, err
	}
	localMD5 := hex.EncodeToString(u.hasher.Sum(nil))
	if remote.Size != u.size || !strings.EqualFold(remote.MD5Checksum, localMD5) {
		u.client.logger.Error("drive: remote checksum mismatch, trashing remote file",
			"rel_path", u.req.RelPath, "file_id", remote.ID,
			"local_md5", localMD5, "remote_md5", remote.MD5Checksum,
			"local_size", u.size, "remote_size", remote.Size)
		if err := u.client.TrashFile(u.forceCtx, remote.ID); err != nil {
			return nil, errors.Join(ErrIntegrityMismatch,
				fmt.Errorf("drive: trash corrupt remote file %s: %w", remote.ID, err))
		}
		if err := u.deleteSession(); err != nil {
			return nil, errors.Join(ErrIntegrityMismatch, err)
		}
		return nil, ErrIntegrityMismatch
	}
	// The checkpoint row is removed by the caller inside the same transaction
	// that commits sync_state.
	return &UploadResult{
		FileID:      remote.ID,
		MD5Checksum: localMD5,
		Size:        u.size,
		LocalMtime:  u.mtimeNS,
	}, nil
}

// recheckAfterFinalChunk re-verifies the local (mtime, size) pair at the
// finalize entry. checkDirty runs before a chunk is sent, so a file modified
// while the last chunk was streaming would otherwise be recorded from torn
// bytes; the completed remote object is trashed instead and the checkpoint is
// dropped so the next run re-reads the whole file.
func (u *uploader) recheckAfterFinalChunk(remoteFileID string) error {
	info, statErr := os.Stat(u.req.LocalAbsPath)
	if statErr == nil && info.ModTime().UnixNano() == u.mtimeNS && info.Size() == u.size {
		return nil
	}
	u.client.logger.Warn("drive: local file changed while the final chunk was in flight, trashing the remote file",
		"rel_path", u.req.RelPath, "file_id", remoteFileID)
	var errs []error
	if err := u.client.TrashFile(u.forceCtx, remoteFileID); err != nil {
		errs = append(errs, fmt.Errorf("drive: trash dirty remote file %s: %w", remoteFileID, err))
	}
	if err := u.deleteSession(); err != nil {
		errs = append(errs, err)
	}
	if statErr != nil {
		errs = append(errs, fmt.Errorf("drive: stat %s: %w", u.req.LocalAbsPath, statErr))
	}
	return errors.Join(append([]error{ErrDirtyRead}, errs...)...)
}

// chunkOutcomeKind classifies one chunk PUT or offset probe response.
type chunkOutcomeKind int

const (
	outcomeCompleted chunkOutcomeKind = iota
	outcomePartial
	outcomeExpired
	outcomeTransient
	outcomeFatal
)

// chunkOutcome is the interpreted result of one chunk PUT or offset probe.
type chunkOutcome struct {
	kind          chunkOutcomeKind
	nextOffset    int64
	remote        *RemoteFile
	err           error
	retryAfter    time.Duration
	hasRetryAfter bool
}

// probe asks the server which byte it will accept next.
func (u *uploader) probe() chunkOutcome {
	request := apiRequest{
		method: http.MethodPut,
		url:    u.sessionURI,
		header: http.Header{"Content-Range": []string{"bytes */" + strconv.FormatInt(u.size, 10)}},
		body:   emptyBody,
	}
	resp, body, err := u.client.doWithRetry(u.stopCtx, u.forceCtx, request)
	if err != nil {
		return u.failureOutcome(http.MethodPut, u.sessionURI, err)
	}
	switch resp.StatusCode {
	case http.StatusOK, http.StatusCreated:
		remote, decodeErr := decodeRemoteFile(body)
		if decodeErr != nil {
			return chunkOutcome{kind: outcomeFatal, err: decodeErr}
		}
		return chunkOutcome{kind: outcomeCompleted, remote: remote}
	case http.StatusNotFound, http.StatusGone:
		return chunkOutcome{kind: outcomeExpired}
	case http.StatusPermanentRedirect:
		nextOffset, rangeErr := nextOffsetFromRange(resp)
		if rangeErr != nil {
			return chunkOutcome{kind: outcomeFatal, err: rangeErr}
		}
		return chunkOutcome{kind: outcomePartial, nextOffset: nextOffset}
	default:
		return chunkOutcome{kind: outcomeFatal, err: newAPIError(http.MethodPut, u.sessionURI, resp.StatusCode, body)}
	}
}

// sendChunk sends the chunk at the current offset exactly once and classifies
// the response.
func (u *uploader) sendChunk(snapshot []byte) chunkOutcome {
	start := u.offset
	end := start + u.chunkLen() - 1
	length := end - start + 1
	request := apiRequest{
		method: http.MethodPut,
		url:    u.sessionURI,
		header: http.Header{
			"Content-Range": []string{fmt.Sprintf("bytes %d-%d/%d", start, end, u.size)},
		},
		body: func() (io.Reader, int64, error) {
			// Every attempt restarts from the same digest snapshot and file
			// position so a retried chunk cannot double-feed the hasher.
			if err := restoreHasher(u.hasher, snapshot); err != nil {
				return nil, 0, err
			}
			if _, err := u.file.Seek(start, io.SeekStart); err != nil {
				return nil, 0, err
			}
			return io.TeeReader(io.LimitReader(u.file, length), u.hasher), length, nil
		},
	}
	resp, body, err := u.client.sendOnce(u.stopCtx, u.forceCtx, request)
	if err != nil {
		return u.failureOutcome(http.MethodPut, u.sessionURI, err)
	}
	retryAfter, hasRetryAfter := ParseRetryAfter(resp.Header.Get("Retry-After"), time.Now())
	switch resp.StatusCode {
	case http.StatusOK, http.StatusCreated:
		remote, decodeErr := decodeRemoteFile(body)
		if decodeErr != nil {
			return chunkOutcome{kind: outcomeFatal, err: decodeErr}
		}
		return chunkOutcome{kind: outcomeCompleted, remote: remote}
	case http.StatusNotFound, http.StatusGone:
		return chunkOutcome{kind: outcomeExpired}
	case http.StatusPermanentRedirect:
		nextOffset, rangeErr := nextOffsetFromRange(resp)
		if rangeErr != nil {
			return chunkOutcome{kind: outcomeFatal, err: rangeErr}
		}
		return chunkOutcome{kind: outcomePartial, nextOffset: nextOffset}
	}
	if isTransientStatus(resp.StatusCode, body) {
		return chunkOutcome{
			kind:          outcomeTransient,
			err:           fmt.Errorf("drive: chunk upload failed with HTTP %d (reason %q)", resp.StatusCode, googleErrorReason(body)),
			retryAfter:    retryAfter,
			hasRetryAfter: hasRetryAfter,
		}
	}
	return chunkOutcome{kind: outcomeFatal, err: newAPIError(http.MethodPut, u.sessionURI, resp.StatusCode, body)}
}

// failureOutcome classifies a transport-level failure of one request.
func (u *uploader) failureOutcome(method, requestURL string, err error) chunkOutcome {
	switch {
	case errors.Is(err, ErrOperationInterrupted), errors.Is(err, ErrInterruptedAtChunk):
		return chunkOutcome{kind: outcomeFatal, err: ErrInterruptedAtChunk}
	case errors.Is(err, ErrUnauthorized):
		return chunkOutcome{kind: outcomeFatal, err: err}
	case u.forceCtx.Err() != nil:
		// forceCtx cancellation is the hard kill switch: never retry.
		return chunkOutcome{kind: outcomeFatal, err: err}
	case u.stopCtx.Err() != nil:
		return chunkOutcome{kind: outcomeFatal, err: ErrInterruptedAtChunk}
	case isTerminalAttemptError(err):
		// The body factory, its cleanup path or a bounded response read already
		// decided the outcome: re-probing the offset and resending the chunk
		// could only fail the same way.
		return chunkOutcome{kind: outcomeFatal, err: err}
	default:
		return chunkOutcome{
			kind: outcomeTransient,
			err:  fmt.Errorf("drive: %s %s failed: %w", method, logging.SanitizeURL(requestURL), err),
		}
	}
}

// applyPartial handles a 308 response: validate the offset, realign the reader
// and digest, and bound zero-progress retries.
func (u *uploader) applyPartial(outcome chunkOutcome, snapshot []byte, noProgress *int) error {
	next := outcome.nextOffset
	if next > u.size {
		return ErrInvalidRangeOffset
	}
	if next < u.offset {
		// The server rolled back to an earlier offset. The digest must be rebuilt
		// by re-reading [0, next) from the file: restoring the pre-chunk snapshot
		// would leave it holding bytes the server no longer has.
		*noProgress = *noProgress + 1
		if *noProgress > u.client.retry.MaxRetries {
			return ErrUploadNoProgress
		}
		if err := u.checkStop(); err != nil {
			return err
		}
		if err := u.wait(outcome, *noProgress); err != nil {
			return err
		}
		return u.rewindTo(next)
	}
	if next == u.offset {
		*noProgress = *noProgress + 1
		if *noProgress > u.client.retry.MaxRetries {
			return ErrUploadNoProgress
		}
		if err := restoreHasher(u.hasher, snapshot); err != nil {
			return err
		}
		if err := u.checkStop(); err != nil {
			return err
		}
		if err := u.wait(outcome, *noProgress); err != nil {
			return err
		}
		return u.seekTo(next)
	}
	*noProgress = 0
	// Rebuild the digest from the pre-chunk snapshot instead of assuming the
	// transport fed the whole chunk into it: an early 308 can end the request body
	// write while bytes are still unread, and a digest that silently missed them
	// would fail the integrity check and trash a healthy remote object. Re-reading
	// at most one chunk on this rare path is cheaper than trusting the reader.
	if err := restoreHasher(u.hasher, snapshot); err != nil {
		return err
	}
	if err := u.hashRange(u.offset, next); err != nil {
		return err
	}
	return u.seekTo(next)
}

// align realigns the reader and digest to the server offset after a re-probe.
func (u *uploader) align(next int64, snapshot []byte) error {
	if next > u.size {
		return ErrInvalidRangeOffset
	}
	switch {
	case next == u.offset:
		return restoreHasher(u.hasher, snapshot)
	case next > u.offset:
		if err := restoreHasher(u.hasher, snapshot); err != nil {
			return err
		}
		if err := u.hashRange(u.offset, next); err != nil {
			return err
		}
	default:
		return u.rewindTo(next)
	}
	return u.seekTo(next)
}

// rewindTo rebuilds the digest from the start of the file and repositions the
// reader on next.
func (u *uploader) rewindTo(next int64) error {
	u.hasher = md5.New()
	if err := u.hashRange(0, next); err != nil {
		return err
	}
	return u.seekTo(next)
}

// wait sleeps for the backoff of retry number attempt, aborting on a stop
// signal.
func (u *uploader) wait(outcome chunkOutcome, attempt int) error {
	if err := u.client.waitBeforeRetry(u.stopCtx, u.forceCtx, attempt, outcome.retryAfter, outcome.hasRetryAfter); err != nil {
		return u.mapInterrupt(err)
	}
	return nil
}

// checkStop reports a clean interruption at the current chunk boundary.
func (u *uploader) checkStop() error {
	if u.stopCtx.Err() != nil {
		return ErrInterruptedAtChunk
	}
	return nil
}

// checkForce reports a hard cancellation while forceCtx-bound work (the digest
// of an already-durable chunk) is still running.
func (u *uploader) checkForce() error {
	return u.forceCtx.Err()
}

// checkDirty re-verifies (mtime, size) before sending the next chunk and aborts
// the remote session on drift.
func (u *uploader) checkDirty() error {
	info, err := os.Stat(u.req.LocalAbsPath)
	if err != nil {
		return u.abortDirty(fmt.Errorf("drive: stat %s: %w", u.req.LocalAbsPath, err))
	}
	if info.ModTime().UnixNano() != u.mtimeNS || info.Size() != u.size {
		return u.abortDirty(nil)
	}
	return nil
}

// abortDirty terminates the remote session, drops the checkpoint and reports
// ErrDirtyRead. sync_state is never written for a dirty read.
func (u *uploader) abortDirty(cause error) error {
	u.client.logger.Warn("drive: local file changed during upload, aborting session",
		"rel_path", u.req.RelPath, "path", u.req.LocalAbsPath)
	if u.sessionURI != "" {
		if err := u.client.AbortUploadSession(u.forceCtx, u.sessionURI); err != nil {
			u.client.logger.Warn("drive: abort dirty upload session failed",
				"rel_path", u.req.RelPath, "error", err)
		}
	}
	if err := u.deleteSession(); err != nil {
		return errors.Join(ErrDirtyRead, err)
	}
	if cause != nil {
		return errors.Join(ErrDirtyRead, cause)
	}
	return ErrDirtyRead
}

// hashLocalSnapshot hashes the local file for the adoption predicate and
// requires the (mtime, size) snapshot taken by statLocal to hold before and
// after the read. A file that changed under the hasher yields a digest the
// remote never confirmed, and feeding that digest to the adoption comparison
// would take the integrity-mismatch branch and soft-delete a healthy remote
// object; the drift is reported as ErrDirtyRead instead.
func (u *uploader) hashLocalSnapshot() (string, error) {
	unchanged, err := u.localSnapshotMatches()
	if err != nil {
		return "", err
	}
	if !unchanged {
		return "", u.abandonDirtyAdoption()
	}
	localMD5, err := computeFileMD5(u.forceCtx, u.req.LocalAbsPath)
	if err != nil {
		return "", fmt.Errorf("drive: hash %s: %w", u.req.LocalAbsPath, err)
	}
	unchanged, err = u.localSnapshotMatches()
	if err != nil {
		return "", err
	}
	if !unchanged {
		return "", u.abandonDirtyAdoption()
	}
	return localMD5, nil
}

// localSnapshotMatches reports whether the local file still carries the
// (mtime, size) pair statLocal captured.
func (u *uploader) localSnapshotMatches() (bool, error) {
	info, err := os.Stat(u.req.LocalAbsPath)
	if err != nil {
		return false, fmt.Errorf("drive: stat %s: %w", u.req.LocalAbsPath, err)
	}
	return info.ModTime().UnixNano() == u.mtimeNS && info.Size() == u.size, nil
}

// abandonDirtyAdoption drops the checkpoint and reports ErrDirtyRead without
// touching the remote object. A local edit says nothing about whether the
// remote file is this upload's product, so soft-deleting it could destroy a
// healthy cloud copy; sync_state is never written because the caller only
// records one for a returned UploadResult.
func (u *uploader) abandonDirtyAdoption() error {
	u.client.logger.Warn("drive: local file changed before the completed upload could be adopted, not adopting it",
		"rel_path", u.req.RelPath, "path", u.req.LocalAbsPath)
	if err := u.deleteSession(); err != nil {
		return errors.Join(ErrDirtyRead, err)
	}
	return ErrDirtyRead
}

// deleteSession drops the checkpoint row bound to forceCtx.
func (u *uploader) deleteSession() error {
	if err := u.sessions.Delete(u.forceCtx, u.req.JobName, u.req.RelPath); err != nil {
		return fmt.Errorf("drive: delete upload session for %s: %w", u.req.RelPath, err)
	}
	u.sessionURI = ""
	return nil
}

// statLocal captures the (mtime, size) pair used for dirty-read detection.
func (u *uploader) statLocal() error {
	info, err := u.file.Stat()
	if err != nil {
		return fmt.Errorf("drive: stat %s: %w", u.req.LocalAbsPath, err)
	}
	u.size = info.Size()
	u.mtimeNS = info.ModTime().UnixNano()
	return nil
}

// chunkLen returns the length of the next chunk.
func (u *uploader) chunkLen() int64 {
	remaining := u.size - u.offset
	if remaining < u.req.ChunkSizeBytes {
		return remaining
	}
	return u.req.ChunkSizeBytes
}

// seekTo moves the local reader and the recorded offset to next.
func (u *uploader) seekTo(next int64) error {
	if _, err := u.file.Seek(next, io.SeekStart); err != nil {
		return fmt.Errorf("drive: seek %s to %d: %w", u.req.LocalAbsPath, next, err)
	}
	u.offset = next
	return nil
}

// hashRange feeds the local byte range [from, to) into the hasher, checking
// stopCtx at every block boundary.
func (u *uploader) hashRange(from, to int64) error {
	return u.hashRangeWith(u.checkStop, from, to)
}

// hashRangeForced is hashRange for the post-200 convergence check: the digest of
// bytes the server already accepted must be completed after a first stop signal,
// so the read binds forceCtx.
func (u *uploader) hashRangeForced(from, to int64) error {
	return u.hashRangeWith(u.checkForce, from, to)
}

// hashRangeWith re-reads [from, to) into the hasher, aborting through check at
// every block boundary.
func (u *uploader) hashRangeWith(check func() error, from, to int64) error {
	if to <= from {
		return nil
	}
	if _, err := u.file.Seek(from, io.SeekStart); err != nil {
		return fmt.Errorf("drive: seek %s to %d: %w", u.req.LocalAbsPath, from, err)
	}
	remaining := to - from
	buffer := make([]byte, readBlockSize)
	for remaining > 0 {
		if err := check(); err != nil {
			return err
		}
		want := int64(len(buffer))
		if remaining < want {
			want = remaining
		}
		written, err := io.CopyN(u.hasher, u.file, want)
		remaining -= written
		if err != nil {
			return fmt.Errorf("drive: read %s: %w", u.req.LocalAbsPath, err)
		}
	}
	return nil
}

// mapInterrupt converts a stop-signal interruption into ErrInterruptedAtChunk.
func (u *uploader) mapInterrupt(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, ErrInterruptedAtChunk) {
		return ErrInterruptedAtChunk
	}
	if errors.Is(err, ErrOperationInterrupted) || u.stopCtx.Err() != nil {
		return errors.Join(ErrInterruptedAtChunk, err)
	}
	return err
}

// decodeRemoteFile decodes a Drive file resource with the JSON string size
// contract.
func decodeRemoteFile(body []byte) (*RemoteFile, error) {
	var remote RemoteFile
	if err := json.Unmarshal(body, &remote); err != nil {
		return nil, fmt.Errorf("drive: decode remote file resource: %w", err)
	}
	return &remote, nil
}

// marshalHasher snapshots the MD5 state at the current offset. The snapshot is
// treated as an opaque []byte: its length is whatever crypto/md5 reports.
func marshalHasher(hasher hash.Hash) ([]byte, error) {
	marshaler, ok := hasher.(encoding.BinaryMarshaler)
	if !ok {
		return nil, errors.New("drive: md5 digest does not support binary marshalling")
	}
	state, err := marshaler.MarshalBinary()
	if err != nil {
		return nil, fmt.Errorf("drive: snapshot md5 state: %w", err)
	}
	return state, nil
}

// restoreHasher resets the MD5 state from an opaque snapshot.
func restoreHasher(hasher hash.Hash, snapshot []byte) error {
	unmarshaler, ok := hasher.(encoding.BinaryUnmarshaler)
	if !ok {
		return errors.New("drive: md5 digest does not support binary unmarshalling")
	}
	if err := unmarshaler.UnmarshalBinary(snapshot); err != nil {
		return fmt.Errorf("drive: restore md5 state: %w", err)
	}
	return nil
}

// computeFileMD5 hashes a whole file, checking readCtx at every block boundary.
func computeFileMD5(readCtx context.Context, absPath string) (string, error) {
	file, err := os.Open(absPath)
	if err != nil {
		return "", err
	}
	defer func() {
		_ = file.Close()
	}()
	hasher := md5.New()
	buffer := make([]byte, readBlockSize)
	for {
		if err := readCtx.Err(); err != nil {
			return "", err
		}
		read, readErr := file.Read(buffer)
		if read > 0 {
			hasher.Write(buffer[:read])
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return "", readErr
		}
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}
