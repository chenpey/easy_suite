package drive

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/logging"
)

const (
	// DefaultAPIBaseURL is the Google API host for metadata traffic.
	DefaultAPIBaseURL = "https://www.googleapis.com"
	// DefaultUploadBaseURL is the Google API host for resumable upload traffic.
	DefaultUploadBaseURL = "https://www.googleapis.com"
	// FolderMimeType is the Drive mime type of a folder.
	FolderMimeType = "application/vnd.google-apps.folder"

	// fileFields is the metadata projection shared by every file lookup.
	fileFields = "id,name,mimeType,size,md5Checksum,createdTime,parents,trashed"
	// listFields additionally carries the pagination cursor.
	listFields = "nextPageToken,files(" + fileFields + ")"
	// uploadFields is requested from resumable session startup and every chunk
	// response so the final integrity check has size and md5Checksum.
	uploadFields = "id,name,size,md5Checksum,mimeType,parents,trashed"

	listPageSize = 1000

	// maxResponseBytes bounds every Drive response body read by attempt. A file
	// metadata document or a resumable chunk reply is a few kilobytes, so a body
	// past this ceiling is a broken or hostile response that must fail loudly
	// instead of being read into memory.
	maxResponseBytes = 8 << 20

	// statusCancelled is Google's response to a cancelled resumable upload. It is
	// a terminal, non-error outcome only AbortUploadSession interprets.
	statusCancelled = 499
)

// UnauthorizedError reports a 401 that survived the single forced token refresh;
// callers surface it as "run 'gsync login'" (exit code 4). It is a comparable
// zero-value error, so errors.Is(err, ErrUnauthorized) keeps holding for every
// wrapped copy.
type UnauthorizedError struct{}

func (UnauthorizedError) Error() string {
	return "drive: HTTP 401 persisted after token refresh; run 'gsync login'"
}

// IsAuthExpired marks the stored credential unusable, so callers can classify it
// through engine.IsAuthExpired without importing the OAuth package.
func (UnauthorizedError) IsAuthExpired() bool { return true }

var (
	// ErrOperationInterrupted reports that stopCtx was cancelled and the call
	// bailed out at the next safe boundary.
	ErrOperationInterrupted = errors.New("drive operation interrupted by stop signal")

	// ErrUnauthorized is the 401 sentinel that survived the single forced token
	// refresh.
	ErrUnauthorized = UnauthorizedError{}

	// ErrResponseTooLarge reports a Drive response body past maxResponseBytes. It
	// is terminal: re-reading the same response cannot produce a smaller body.
	ErrResponseTooLarge = errors.New("drive response body exceeds the read limit")

	// ErrAccessNotConfigured marks a Drive 403 because the API is disabled for the
	// OAuth client's Google Cloud project. It is a configuration error the user
	// can fix in the Cloud Console, so the CLI maps it to exit code 4.
	ErrAccessNotConfigured = errors.New("Google Drive API is not enabled for the OAuth client's Google Cloud project")
)

// TokenSource supplies bearer tokens. Both methods bind forceCtx: a first stop
// signal must never interrupt an in-flight request's authentication.
type TokenSource interface {
	AccessToken(forceCtx context.Context) (string, error)
	ForceRefresh(forceCtx context.Context) (string, error)
}

// ClientConfig configures a Client. Every endpoint is injectable so tests run
// fully offline.
type ClientConfig struct {
	APIBaseURL    string
	UploadBaseURL string
	HTTPClient    *http.Client
	Tokens        TokenSource
	Retry         RetryPolicy
	Logger        *slog.Logger
}

// RemoteFile is a Drive v3 file resource as used by gsync.
type RemoteFile struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	MimeType    string    `json:"mimeType"`
	Size        int64     `json:"size,string"` // Drive encodes int64 as a JSON string; folders omit the field
	MD5Checksum string    `json:"md5Checksum"`
	CreatedTime time.Time `json:"createdTime"`
	Parents     []string  `json:"parents"`
	Trashed     bool      `json:"trashed"`
}

// Client is a minimal Google Drive v3 client.
//
// Every retryable call runs through doWithRetry: the in-flight HTTP request is
// bound to forceCtx while request admission, pagination boundaries and every
// retry sleep observe stopCtx.
type Client struct {
	apiBaseURL    string
	uploadBaseURL string
	httpClient    *http.Client
	tokens        TokenSource
	retry         RetryPolicy
	logger        *slog.Logger
}

// NewClient returns a Client, filling any unset configuration field with its
// production default.
func NewClient(cfg ClientConfig) *Client {
	cfg.APIBaseURL = strings.TrimRight(strings.TrimSpace(cfg.APIBaseURL), "/")
	if cfg.APIBaseURL == "" {
		cfg.APIBaseURL = DefaultAPIBaseURL
	}
	cfg.UploadBaseURL = strings.TrimRight(strings.TrimSpace(cfg.UploadBaseURL), "/")
	if cfg.UploadBaseURL == "" {
		cfg.UploadBaseURL = DefaultUploadBaseURL
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = http.DefaultClient
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Client{
		apiBaseURL:    cfg.APIBaseURL,
		uploadBaseURL: cfg.UploadBaseURL,
		httpClient:    cfg.HTTPClient,
		tokens:        cfg.Tokens,
		retry:         cfg.Retry.withDefaults(),
		logger:        cfg.Logger,
	}
}

// bodyFactory builds a fresh request body for every attempt; the length is the
// HTTP Content-Length the request must advertise.
type bodyFactory func() (io.Reader, int64, error)

// apiRequest is one Drive API call that is retried as a unit.
type apiRequest struct {
	method string
	url    string
	header http.Header
	body   bodyFactory
}

// bufferedBody serves an in-memory payload that can be replayed per attempt.
func bufferedBody(raw []byte) bodyFactory {
	return func() (io.Reader, int64, error) {
		return bytes.NewReader(raw), int64(len(raw)), nil
	}
}

// emptyBody sends Content-Length: 0 without a payload.
func emptyBody() (io.Reader, int64, error) {
	return http.NoBody, 0, nil
}

// jsonHeader marks a request body as a JSON document.
func jsonHeader() http.Header {
	return http.Header{"Content-Type": []string{"application/json; charset=UTF-8"}}
}

func (c *Client) filesURL() string {
	return c.apiBaseURL + "/drive/v3/files"
}

func (c *Client) fileURL(fileID string) string {
	return c.filesURL() + "/" + url.PathEscape(fileID)
}

func (c *Client) uploadFilesURL() string {
	return c.uploadBaseURL + "/upload/drive/v3/files"
}

func (c *Client) uploadFileURL(fileID string) string {
	return c.uploadFilesURL() + "/" + url.PathEscape(fileID)
}

// escapeQueryValue escapes a value embedded in a Drive "q" expression: Drive
// uses its own literal syntax where both backslash and single quote must be
// escaped.
func escapeQueryValue(value string) string {
	value = strings.ReplaceAll(value, `\`, `\\`)
	return strings.ReplaceAll(value, "'", `\'`)
}

// GetFile returns the metadata of fileID. The "root" alias is accepted and
// resolves to the canonical My Drive root ID. A missing file returns nil, nil.
func (c *Client) GetFile(stopCtx, forceCtx context.Context, fileID string) (*RemoteFile, error) {
	if strings.TrimSpace(fileID) == "" {
		return nil, errors.New("drive: GetFile requires a file ID")
	}
	params := url.Values{}
	params.Set("fields", fileFields)
	resp, body, err := c.doWithRetry(stopCtx, forceCtx, apiRequest{
		method: http.MethodGet,
		url:    c.fileURL(fileID) + "?" + params.Encode(),
	})
	if err != nil {
		return nil, err
	}
	switch resp.StatusCode {
	case http.StatusNotFound, http.StatusGone:
		return nil, nil
	case http.StatusOK:
	default:
		return nil, newAPIError(http.MethodGet, c.fileURL(fileID), resp.StatusCode, body)
	}
	var file RemoteFile
	if err := json.Unmarshal(body, &file); err != nil {
		return nil, fmt.Errorf("drive: decode metadata of file %s: %w", fileID, err)
	}
	return &file, nil
}

// ListChildren returns every non-trashed direct child of parentID, following
// nextPageToken to completion. Each page boundary observes stopCtx.
func (c *Client) ListChildren(stopCtx, forceCtx context.Context, parentID string) ([]RemoteFile, error) {
	if strings.TrimSpace(parentID) == "" {
		return nil, errors.New("drive: ListChildren requires a parent folder ID")
	}
	query := fmt.Sprintf("'%s' in parents and trashed = false", escapeQueryValue(parentID))
	return c.listFiles(stopCtx, forceCtx, query, func(RemoteFile) bool { return true })
}

// FindChildByName returns the direct child of parentID called name, restricted
// to folders when wantFolder is set. A missing match returns nil, nil.
func (c *Client) FindChildByName(stopCtx, forceCtx context.Context, parentID, name string, wantFolder bool) (*RemoteFile, error) {
	if strings.TrimSpace(parentID) == "" {
		return nil, errors.New("drive: FindChildByName requires a parent folder ID")
	}
	query := fmt.Sprintf("'%s' in parents and trashed = false and name = '%s'",
		escapeQueryValue(parentID), escapeQueryValue(name))
	if wantFolder {
		query += fmt.Sprintf(" and mimeType = '%s'", FolderMimeType)
	} else {
		query += fmt.Sprintf(" and mimeType != '%s'", FolderMimeType)
	}
	keep := func(candidate RemoteFile) bool {
		if candidate.Name != name {
			return false
		}
		if wantFolder {
			return candidate.MimeType == FolderMimeType
		}
		return candidate.MimeType != FolderMimeType
	}
	files, err := c.listFiles(stopCtx, forceCtx, query, keep)
	if err != nil {
		return nil, err
	}
	c.warnMultipleMatches(parentID, name, files)
	return oldestMatch(files), nil
}

// oldestMatch picks the oldest file of a same-name set. Drive allows several
// children with one name, so the choice must be deterministic instead of
// following the listing order: creation time first, ID as the tie-breaker.
func oldestMatch(files []RemoteFile) *RemoteFile {
	if len(files) == 0 {
		return nil
	}
	sort.SliceStable(files, func(i, j int) bool {
		if !files[i].CreatedTime.Equal(files[j].CreatedTime) {
			return files[i].CreatedTime.Before(files[j].CreatedTime)
		}
		return files[i].ID < files[j].ID
	})
	match := files[0]
	return &match
}

// warnMultipleMatches reports a duplicated name so an operator can clean up the
// copy the client deliberately ignores.
func (c *Client) warnMultipleMatches(parentID, name string, files []RemoteFile) {
	if len(files) < 2 {
		return
	}
	ids := make([]string, 0, len(files))
	for _, file := range files {
		ids = append(ids, file.ID)
	}
	c.logger.Warn("drive: several children share one name, using the oldest",
		"parent_id", parentID, "name", name, "file_ids", strings.Join(ids, ","))
}

// listFiles paginates a files.list query to completion, collecting every result
// accepted by keep. Page boundaries and retry sleeps observe stopCtx.
func (c *Client) listFiles(stopCtx, forceCtx context.Context, query string, keep func(RemoteFile) bool) ([]RemoteFile, error) {
	var (
		matches   []RemoteFile
		pageToken string
	)
	for {
		if stopCtx.Err() != nil {
			return nil, ErrOperationInterrupted
		}
		params := url.Values{}
		params.Set("q", query)
		params.Set("spaces", "drive")
		params.Set("pageSize", strconv.Itoa(listPageSize))
		params.Set("fields", listFields)
		if pageToken != "" {
			params.Set("pageToken", pageToken)
		}
		resp, body, err := c.doWithRetry(stopCtx, forceCtx, apiRequest{
			method: http.MethodGet,
			url:    c.filesURL() + "?" + params.Encode(),
		})
		if err != nil {
			return nil, err
		}
		if resp.StatusCode != http.StatusOK {
			return nil, newAPIError(http.MethodGet, c.filesURL(), resp.StatusCode, body)
		}
		var page struct {
			NextPageToken string       `json:"nextPageToken"`
			Files         []RemoteFile `json:"files"`
		}
		if err := json.Unmarshal(body, &page); err != nil {
			return nil, fmt.Errorf("drive: decode files.list page: %w", err)
		}
		for _, file := range page.Files {
			if keep(file) {
				matches = append(matches, file)
			}
		}
		pageToken = page.NextPageToken
		if pageToken == "" {
			return matches, nil
		}
	}
}

// CreateFolder creates a folder called name under parentID and returns its ID.
//
// The POST is never handed to the generic retry loop: a response lost in transit
// leaves the folder created remotely, so a blind retry would produce a duplicate
// name. Every uncertain attempt (transport failure, 5xx or 429) first probes the
// parent for a folder of that name and returns the probe result; only a
// confirmed absence is retried, within retry.MaxRetries and stopCtx.
func (c *Client) CreateFolder(stopCtx, forceCtx context.Context, parentID, name string) (string, error) {
	if strings.TrimSpace(parentID) == "" {
		return "", errors.New("drive: CreateFolder requires a parent folder ID")
	}
	if strings.TrimSpace(name) == "" {
		return "", errors.New("drive: CreateFolder requires a folder name")
	}
	payload, err := json.Marshal(struct {
		Name     string   `json:"name"`
		MimeType string   `json:"mimeType"`
		Parents  []string `json:"parents"`
	}{Name: name, MimeType: FolderMimeType, Parents: []string{parentID}})
	if err != nil {
		return "", fmt.Errorf("drive: encode folder creation body: %w", err)
	}
	params := url.Values{}
	params.Set("fields", "id")
	requestURL := c.filesURL() + "?" + params.Encode()
	request := apiRequest{
		method: http.MethodPost,
		url:    requestURL,
		header: jsonHeader(),
		body:   bufferedBody(payload),
	}

	var retries int
	for {
		if stopCtx.Err() != nil {
			return "", ErrOperationInterrupted
		}
		resp, body, err := c.sendOnce(stopCtx, forceCtx, request)

		var (
			attemptErr    error
			retryAfter    time.Duration
			hasRetryAfter bool
		)
		switch {
		case err != nil:
			if errors.Is(err, ErrUnauthorized) {
				return "", err
			}
			if errors.Is(err, ErrOperationInterrupted) || stopCtx.Err() != nil {
				return "", ErrOperationInterrupted
			}
			if forceCtx.Err() != nil {
				return "", err
			}
			if isTerminalAttemptError(err) {
				// Local state or a bounded read already decided the outcome: probing
				// and retrying could only fail the same way.
				return "", err
			}
			attemptErr = err
		case resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusCreated:
			return decodeCreatedFolder(body, name)
		case !isTransientStatus(resp.StatusCode, body):
			// Permanent failure (bad name, missing parent, quota): zero retries.
			return "", newAPIError(http.MethodPost, requestURL, resp.StatusCode, body)
		default:
			attemptErr = newAPIError(http.MethodPost, requestURL, resp.StatusCode, body)
			retryAfter, hasRetryAfter = ParseRetryAfter(resp.Header.Get("Retry-After"), time.Now())
		}

		// The attempt failed in a way that leaves the folder's existence unknown: a
		// lost response, a 5xx or a 429 may all have created it. Probe by name and
		// re-use whatever is already there before creating anything again.
		c.logger.Warn("drive: folder creation attempt failed, probing before retrying",
			"url", logging.SanitizeURL(requestURL), "name", name, "error", attemptErr)
		createdID, probeErr := c.probeCreatedFolder(stopCtx, forceCtx, parentID, name)
		if probeErr != nil {
			return "", probeErr
		}
		if createdID != "" {
			c.logger.Info("drive: reusing the folder the failed attempt already created",
				"parent_id", parentID, "name", name, "file_id", createdID)
			return createdID, nil
		}
		retries++
		if retries > c.retry.MaxRetries {
			return "", fmt.Errorf("drive: create folder %q under %s failed after %d attempt(s): %w",
				name, parentID, retries, attemptErr)
		}
		if waitErr := c.waitBeforeRetry(stopCtx, forceCtx, retries, retryAfter, hasRetryAfter); waitErr != nil {
			return "", waitErr
		}
	}
}

// decodeCreatedFolder reads the id of a successful folder creation response.
func decodeCreatedFolder(body []byte, name string) (string, error) {
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(body, &created); err != nil {
		return "", fmt.Errorf("drive: decode created folder: %w", err)
	}
	if created.ID == "" {
		return "", fmt.Errorf("drive: created folder %q returned no ID", name)
	}
	return created.ID, nil
}

// probeCreatedFolder reports the ID of a folder named name under parentID, or
// "" when no such folder exists: the outcome of an uncertain CreateFolder POST.
func (c *Client) probeCreatedFolder(stopCtx, forceCtx context.Context, parentID, name string) (string, error) {
	folder, err := c.FindChildByName(stopCtx, forceCtx, parentID, name, true)
	if err != nil {
		return "", err
	}
	if folder == nil {
		return "", nil
	}
	return folder.ID, nil
}

// TrashFile moves fileID to the Drive trash. It is the only delete path in
// gsync: files.delete is never called. It binds forceCtx so a first stop signal
// cannot interrupt the cleanup of a corrupt remote file.
func (c *Client) TrashFile(forceCtx context.Context, fileID string) error {
	if strings.TrimSpace(fileID) == "" {
		return errors.New("drive: TrashFile requires a file ID")
	}
	params := url.Values{}
	params.Set("fields", "id,trashed")
	requestURL := c.fileURL(fileID) + "?" + params.Encode()
	resp, body, err := c.doForced(forceCtx, apiRequest{
		method: http.MethodPatch,
		url:    requestURL,
		header: jsonHeader(),
		body:   bufferedBody([]byte(`{"trashed":true}`)),
	})
	if err != nil {
		return err
	}
	switch resp.StatusCode {
	case http.StatusOK:
		return nil
	case http.StatusNotFound, http.StatusGone:
		// Already gone remotely: the soft-delete goal is met.
		return nil
	default:
		return newAPIError(http.MethodPatch, requestURL, resp.StatusCode, body)
	}
}

// AbortUploadSession cancels a resumable upload. The DELETE is sent to the
// session URI only, never to a /drive/v3/files/{id} resource. It binds forceCtx
// so dirty-read cleanup survives the first stop signal.
func (c *Client) AbortUploadSession(forceCtx context.Context, sessionURI string) error {
	if strings.TrimSpace(sessionURI) == "" {
		return errors.New("drive: AbortUploadSession requires a resumable session URI")
	}
	resp, body, err := c.doForced(forceCtx, apiRequest{method: http.MethodDelete, url: sessionURI})
	if err != nil {
		return err
	}
	switch resp.StatusCode {
	case http.StatusOK, http.StatusNoContent, http.StatusNotFound, statusCancelled:
		return nil
	default:
		return newAPIError(http.MethodDelete, sessionURI, resp.StatusCode, body)
	}
}

// doForced runs a request bound only to forceCtx: TrashFile and
// AbortUploadSession must complete after the first stop signal.
func (c *Client) doForced(forceCtx context.Context, request apiRequest) (*http.Response, []byte, error) {
	return c.doWithRetry(context.Background(), forceCtx, request)
}

// doWithRetry executes request, retrying transient failures with the configured
// backoff. stopCtx is checked before every attempt and every backoff sleep; the
// in-flight HTTP request itself binds forceCtx.
func (c *Client) doWithRetry(stopCtx, forceCtx context.Context, request apiRequest) (*http.Response, []byte, error) {
	if c.tokens == nil {
		return nil, nil, errors.New("drive: client has no token source")
	}
	var (
		token     string
		refreshed bool
		retries   int
	)
	for {
		if stopCtx.Err() != nil {
			return nil, nil, ErrOperationInterrupted
		}
		if token == "" {
			accessToken, err := c.tokens.AccessToken(forceCtx)
			if err != nil {
				return nil, nil, err
			}
			token = accessToken
		}

		resp, body, err := c.attempt(forceCtx, request, token)

		if err != nil {
			// Transport-level failure: network reset, DNS failure or a
			// truncated response body. A sentinel raised by the per-attempt
			// body factory is local state, not a transport hiccup: retrying it
			// would burn the backoff budget without any chance of success.
			if forceCtx.Err() != nil {
				return nil, nil, err
			}
			if stopCtx.Err() != nil {
				return nil, nil, ErrOperationInterrupted
			}
			if isTerminalAttemptError(err) {
				return nil, nil, err
			}
			retries++
			if retries > c.retry.MaxRetries {
				return nil, nil, fmt.Errorf("drive: %s %s failed after %d attempts: %w",
					request.method, logging.SanitizeURL(request.url), retries, err)
			}
			c.logger.Warn("drive: transient transport failure, retrying",
				"method", request.method, "url", logging.SanitizeURL(request.url), "error", err)
			if waitErr := c.waitBeforeRetry(stopCtx, forceCtx, retries, 0, false); waitErr != nil {
				return nil, nil, waitErr
			}
			token = ""
			continue
		}

		switch {
		case resp.StatusCode == http.StatusUnauthorized:
			if refreshed {
				return nil, body, ErrUnauthorized
			}
			if stopCtx.Err() != nil {
				// The stop signal arrived while the request was in flight: never
				// refresh a token or issue another request for a winding-down run.
				return nil, body, ErrOperationInterrupted
			}
			refreshed = true
			c.logger.Warn("drive: access token rejected, forcing refresh",
				"method", request.method, "url", logging.SanitizeURL(request.url))
			accessToken, refreshErr := c.tokens.ForceRefresh(forceCtx)
			if refreshErr != nil {
				return nil, body, refreshErr
			}
			token = accessToken
			// A 401 is retried immediately, outside the backoff budget.
			continue

		case isTransientStatus(resp.StatusCode, body):
			retries++
			if retries > c.retry.MaxRetries {
				return nil, body, fmt.Errorf("drive: %s %s still failing with HTTP %d after %d retries (reason %q)",
					request.method, logging.SanitizeURL(request.url), resp.StatusCode, retries, googleErrorReason(body))
			}
			retryAfter, hasRetryAfter := ParseRetryAfter(resp.Header.Get("Retry-After"), time.Now())
			c.logger.Warn("drive: transient API failure, retrying",
				"method", request.method, "url", logging.SanitizeURL(request.url),
				"status", resp.StatusCode, "retry_after", retryAfter)
			if waitErr := c.waitBeforeRetry(stopCtx, forceCtx, retries, retryAfter, hasRetryAfter); waitErr != nil {
				return nil, body, waitErr
			}
			token = ""
			continue

		case resp.StatusCode == http.StatusForbidden,
			resp.StatusCode >= 400 && resp.StatusCode != http.StatusNotFound &&
				resp.StatusCode != http.StatusGone && resp.StatusCode != statusCancelled:
			// Permanent failure (e.g. storageQuotaExceeded): zero retries.
			return nil, body, newAPIError(request.method, request.url, resp.StatusCode, body)

		default:
			// 2xx, 308 resume-incomplete, 404 and 410 are terminal outcomes the
			// caller interprets.
			return resp, body, nil
		}
	}
}

// isTransientStatus reports whether an HTTP status must be retried.
func isTransientStatus(status int, body []byte) bool {
	switch {
	case status == http.StatusTooManyRequests, status == http.StatusRequestTimeout:
		return true
	case status >= 500:
		return true
	case status == http.StatusForbidden:
		return IsRateLimit403(body)
	default:
		return false
	}
}

// isTerminalAttemptError reports whether err was raised by the request's body
// factory, its cleanup path or a bounded response read and must abort the retry
// loop immediately: the local upload state already decided the outcome, and a
// re-read of an oversized body can only fail the same way.
func isTerminalAttemptError(err error) bool {
	return errors.Is(err, ErrDirtyRead) ||
		errors.Is(err, ErrInterruptedAtChunk) ||
		errors.Is(err, ErrOperationInterrupted) ||
		errors.Is(err, ErrResponseTooLarge)
}

// waitBeforeRetry sleeps for the jittered (and Retry-After adjusted) delay of
// retry number attempt. The sleep aborts as soon as stopCtx or forceCtx is
// cancelled and reports ErrOperationInterrupted.
func (c *Client) waitBeforeRetry(stopCtx, forceCtx context.Context, attempt int, retryAfter time.Duration, hasRetryAfter bool) error {
	delay := c.retry.backoff(attempt)
	if hasRetryAfter && retryAfter > delay {
		delay = retryAfter
	}
	if delay > c.retry.MaxDelay {
		delay = c.retry.MaxDelay
	}
	if stopCtx.Err() != nil {
		return ErrOperationInterrupted
	}
	waitCtx, cancel := linkedWaitContext(stopCtx, forceCtx)
	defer cancel()
	if err := c.retry.Sleep(waitCtx, delay); err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || waitCtx.Err() != nil {
			return ErrOperationInterrupted
		}
		return err
	}
	if stopCtx.Err() != nil {
		return ErrOperationInterrupted
	}
	return nil
}

// attempt performs exactly one HTTP round trip with the given bearer token.
func (c *Client) attempt(forceCtx context.Context, request apiRequest, token string) (*http.Response, []byte, error) {
	var (
		body   io.Reader
		length int64
	)
	if request.body != nil {
		reader, size, err := request.body()
		if err != nil {
			return nil, nil, err
		}
		body, length = reader, size
		if size == 0 {
			body = http.NoBody
		}
	}
	httpReq, err := http.NewRequestWithContext(forceCtx, request.method, request.url, body)
	if err != nil {
		return nil, nil, fmt.Errorf("drive: build %s %s request: %w", request.method, logging.SanitizeURL(request.url), err)
	}
	if request.body != nil {
		httpReq.ContentLength = length
	}
	for key, values := range request.header {
		for _, value := range values {
			httpReq.Header.Set(key, value)
		}
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)

	c.logger.Debug("drive request", "method", request.method, "url", logging.SanitizeURL(request.url))
	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return nil, nil, err
	}
	defer func() {
		_ = resp.Body.Close()
	}()
	payload, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return resp, nil, err
	}
	if len(payload) > maxResponseBytes {
		return resp, nil, fmt.Errorf("%w: %s %s returned HTTP %d with a body larger than %d bytes",
			ErrResponseTooLarge, request.method, logging.SanitizeURL(request.url), resp.StatusCode, maxResponseBytes)
	}
	c.logger.Debug("drive response", "method", request.method,
		"url", logging.SanitizeURL(request.url), "status", resp.StatusCode)
	return resp, payload, nil
}

// sendOnce performs one request without applying the retry policy to transient
// statuses; only a single forced token refresh is retried inline. The resumable
// chunk loop needs this because every retry must first re-probe the server
// offset, and blindly resending the same range would corrupt the upload.
func (c *Client) sendOnce(stopCtx, forceCtx context.Context, request apiRequest) (*http.Response, []byte, error) {
	if c.tokens == nil {
		return nil, nil, errors.New("drive: client has no token source")
	}
	if stopCtx.Err() != nil {
		return nil, nil, ErrOperationInterrupted
	}
	token, err := c.tokens.AccessToken(forceCtx)
	if err != nil {
		return nil, nil, err
	}
	resp, body, err := c.attempt(forceCtx, request, token)
	if err != nil || resp.StatusCode != http.StatusUnauthorized {
		return resp, body, err
	}
	if stopCtx.Err() != nil {
		// The stop signal arrived while the chunk PUT was in flight: no refresh and
		// no second PUT for a winding-down upload.
		return resp, body, ErrOperationInterrupted
	}
	refreshedToken, refreshErr := c.tokens.ForceRefresh(forceCtx)
	if refreshErr != nil {
		return nil, body, refreshErr
	}
	resp, body, err = c.attempt(forceCtx, request, refreshedToken)
	if err != nil {
		return resp, body, err
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return resp, body, ErrUnauthorized
	}
	return resp, body, nil
}

// apiError is a permanent Drive API failure carrying Google's own reason,
// human-readable message and error envelope.
type apiError struct {
	Method     string
	URL        string
	StatusCode int
	Reason     string
	Message    string
	Body       string
}

func (e *apiError) Error() string {
	if e.Reason != "" && e.Message != "" && e.Message != e.Reason {
		return fmt.Sprintf("drive: %s %s returned HTTP %d (%s): %s", e.Method, e.URL, e.StatusCode, e.Reason, e.Message)
	}
	if e.Reason != "" {
		return fmt.Sprintf("drive: %s %s returned HTTP %d (%s)", e.Method, e.URL, e.StatusCode, e.Reason)
	}
	return fmt.Sprintf("drive: %s %s returned HTTP %d", e.Method, e.URL, e.StatusCode)
}

// Unwrap exposes ErrAccessNotConfigured so callers can classify a disabled API
// project without string matching.
func (e *apiError) Unwrap() error {
	if e.Reason == "accessNotConfigured" {
		return ErrAccessNotConfigured
	}
	return nil
}

func newAPIError(method, requestURL string, status int, body []byte) *apiError {
	reason, message := googleErrorDetails(body)
	if reason == "" {
		reason = message
	}
	if reason == "" {
		reason = truncateBody(body)
	}
	if message == reason {
		message = ""
	}
	return &apiError{
		Method:     method,
		URL:        logging.SanitizeURL(requestURL),
		StatusCode: status,
		Reason:     reason,
		Message:    truncateString(message, 512),
		Body:       truncateBody(body),
	}
}

// googleErrorReason extracts the first error reason from a Google error payload,
// falling back to its human-readable message.
func googleErrorReason(body []byte) string {
	reason, message := googleErrorDetails(body)
	if reason != "" {
		return reason
	}
	return message
}

// googleErrorDetails extracts the first error reason and the top-level error
// message from a Google error payload.
func googleErrorDetails(body []byte) (reason, message string) {
	var payload struct {
		Error struct {
			Message string `json:"message"`
			Errors  []struct {
				Reason  string `json:"reason"`
				Message string `json:"message"`
			} `json:"errors"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", ""
	}
	for _, item := range payload.Error.Errors {
		if item.Reason != "" {
			reason = item.Reason
			break
		}
	}
	return reason, strings.TrimSpace(payload.Error.Message)
}

// truncateBody keeps an API error message readable.
func truncateBody(body []byte) string {
	return truncateString(string(body), 256)
}

// truncateString keeps an API error message readable without splitting a rune.
func truncateString(text string, limit int) string {
	runes := []rune(text)
	if len(runes) <= limit {
		return text
	}
	return string(runes[:limit]) + "…"
}
