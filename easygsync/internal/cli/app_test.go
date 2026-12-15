package cli

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/auth"
	"github.com/chenpey/easy_suite/easygsync/internal/cred"
	"github.com/chenpey/easy_suite/easygsync/internal/drive"
	"github.com/chenpey/easy_suite/easygsync/internal/logging"
	"github.com/chenpey/easy_suite/easygsync/internal/paths"
	"github.com/chenpey/easy_suite/easygsync/internal/sysservice"
)

// fakeRootID is the canonical My Drive root ID the fake exposes for the "root"
// alias. Google never returns the literal "root", and neither does the fake.
const fakeRootID = "drive-root-id"

// cliHarness owns one fully injected App: temporary directories, in-memory
// keyring, offline OAuth and Drive servers and a fake service manager.
type cliHarness struct {
	t          *testing.T
	app        *App
	root       string
	stdout     *bytes.Buffer
	stderr     *bytes.Buffer
	logs       *bytes.Buffer
	keyring    *fakeKeyring
	passphrase *fakePassphrase
	drive      *fakeDriveServer
	oauth      *fakeOAuthServer
	service    *fakeServiceManager
}

func newHarness(t *testing.T) *cliHarness {
	t.Helper()
	t.Setenv(cred.MasterKeyEnv, "")

	root := t.TempDir()
	h := &cliHarness{
		t:          t,
		root:       root,
		stdout:     &bytes.Buffer{},
		stderr:     &bytes.Buffer{},
		logs:       &bytes.Buffer{},
		keyring:    &fakeKeyring{values: map[string]string{}},
		passphrase: &fakePassphrase{},
		drive:      newFakeDriveServer(t),
		oauth:      newFakeOAuthServer(t),
		service:    &fakeServiceManager{},
	}
	h.app = &App{
		Dirs: paths.Dirs{
			ConfigDir: filepath.Join(root, "config"),
			DataDir:   filepath.Join(root, "data"),
		},
		Stdout:        h.stdout,
		Stderr:        h.stderr,
		Logger:        logging.NewLogger(h.logs, slog.LevelDebug),
		Keyring:       h.keyring,
		Passphrase:    h.passphrase,
		HTTPClient:    &http.Client{Timeout: 10 * time.Second},
		Endpoints:     h.oauth.endpoints(),
		APIBaseURL:    h.drive.server.URL,
		UploadBaseURL: h.drive.server.URL,
		BrowserOpener: h.oauth.openBrowser,
		ServiceMgr:    h.service,
		Clock:         time.Now,
	}
	return h
}

// execute runs the command tree and returns its exit code.
func (h *cliHarness) execute(args ...string) int {
	h.t.Helper()
	return Execute(h.app, args)
}

// writeConfig writes config.toml, creating the config directory.
func (h *cliHarness) writeConfig(body string) {
	h.t.Helper()
	if err := os.MkdirAll(h.app.Dirs.ConfigDir, 0o700); err != nil {
		h.t.Fatalf("create config dir: %v", err)
	}
	if err := os.WriteFile(h.app.Dirs.ConfigFile(), []byte(body), 0o600); err != nil {
		h.t.Fatalf("write config.toml: %v", err)
	}
}

// writeCredentials writes the Google-shaped credentials.json.
func (h *cliHarness) writeCredentials(clientID, clientSecret string) {
	h.t.Helper()
	if err := os.MkdirAll(h.app.Dirs.ConfigDir, 0o700); err != nil {
		h.t.Fatalf("create config dir: %v", err)
	}
	body := fmt.Sprintf(`{"installed":{"client_id":%q,"client_secret":%q}}`, clientID, clientSecret)
	if err := os.WriteFile(h.app.Dirs.CredentialsFile(), []byte(body), 0o600); err != nil {
		h.t.Fatalf("write credentials.json: %v", err)
	}
}

// seedToken stores a valid, unexpired credential in the keyring.
func (h *cliHarness) seedToken(accessToken, refreshToken string) {
	h.t.Helper()
	raw, err := json.Marshal(cred.Token{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
		TokenType:    "Bearer",
		Expiry:       time.Now().Add(time.Hour),
		Scope:        "https://www.googleapis.com/auth/drive.file",
	})
	if err != nil {
		h.t.Fatalf("marshal token: %v", err)
	}
	h.keyring.values[cred.KeyringService+"\x00"+cred.KeyringUser] = string(raw)
}

// writeTokenFile places bytes at <DataDir>/token.enc with the required 0600
// permissions.
func (h *cliHarness) writeTokenFile(content string) {
	h.t.Helper()
	if err := os.MkdirAll(h.app.Dirs.DataDir, 0o700); err != nil {
		h.t.Fatalf("create data dir: %v", err)
	}
	if err := os.WriteFile(h.app.Dirs.TokenFile(), []byte(content), 0o600); err != nil {
		h.t.Fatalf("write token.enc: %v", err)
	}
}

// writeLocalFile creates a file below localDir and returns localDir.
func (h *cliHarness) writeLocalFile(localDir, name, content string) string {
	h.t.Helper()
	if err := os.MkdirAll(localDir, 0o700); err != nil {
		h.t.Fatalf("create local dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(localDir, name), []byte(content), 0o600); err != nil {
		h.t.Fatalf("write local file: %v", err)
	}
	return localDir
}

func (h *cliHarness) localDir() string { return filepath.Join(h.root, "local") }

// fakeKeyring is an in-memory cred.Keyring.
type fakeKeyring struct {
	mu      sync.Mutex
	values  map[string]string
	gets    int
	sets    int
	deletes int
}

func key(service, user string) string { return service + "\x00" + user }

func (k *fakeKeyring) Get(service, user string) (string, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.gets++
	secret, ok := k.values[key(service, user)]
	if !ok {
		return "", cred.ErrTokenNotFound
	}
	return secret, nil
}

func (k *fakeKeyring) Set(service, user, secret string) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.sets++
	k.values[key(service, user)] = secret
	return nil
}

func (k *fakeKeyring) Delete(service, user string) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.deletes++
	if _, ok := k.values[key(service, user)]; !ok {
		return cred.ErrTokenNotFound
	}
	delete(k.values, key(service, user))
	return nil
}

func (k *fakeKeyring) stored(service, user string) (string, bool) {
	k.mu.Lock()
	defer k.mu.Unlock()
	secret, ok := k.values[key(service, user)]
	return secret, ok
}

func (k *fakeKeyring) writeCount() int {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.sets
}

func (k *fakeKeyring) deleteCount() int {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.deletes
}

// fakePassphrase counts passphrase requests so a test can prove that `status`
// never prompts for a master key.
type fakePassphrase struct {
	mu    sync.Mutex
	value string
	err   error
	calls int
}

func (p *fakePassphrase) GetPassphrase(bool) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.calls++
	if p.err != nil {
		return "", p.err
	}
	return p.value, nil
}

func (p *fakePassphrase) count() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.calls
}

// fakeServiceManager records Install/Uninstall and drives the run function with
// the two contexts a service manager would hand to `daemon`.
type fakeServiceManager struct {
	mu         sync.Mutex
	installs   []sysservice.ServiceConfig
	uninstalls int
	runCalls   int
	// stopImmediately simulates a first SIGINT/SIGTERM that arrives before any
	// work starts: stopCtx is already cancelled when runFunc is entered.
	stopImmediately bool
}

func (m *fakeServiceManager) Install(cfg sysservice.ServiceConfig) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.installs = append(m.installs, cfg)
	return nil
}

func (m *fakeServiceManager) Uninstall() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.uninstalls++
	return nil
}

func (m *fakeServiceManager) RunInteractiveOrService(rootCtx context.Context, runFunc func(stopCtx, forceCtx context.Context) error) error {
	m.mu.Lock()
	m.runCalls++
	immediate := m.stopImmediately
	m.mu.Unlock()

	stopCtx, stopCancel := context.WithCancel(rootCtx)
	defer stopCancel()
	forceCtx, forceCancel := context.WithCancel(rootCtx)
	defer forceCancel()
	if immediate {
		stopCancel()
	}
	return runFunc(stopCtx, forceCtx)
}

func (m *fakeServiceManager) installCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.installs)
}

func (m *fakeServiceManager) uninstallCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.uninstalls
}

func (m *fakeServiceManager) runs() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.runCalls
}

// md5Hex returns the hex MD5 of content, the checksum Drive reports.
func md5Hex(content string) string {
	sum := md5.Sum([]byte(content))
	return hex.EncodeToString(sum[:])
}

// fakeFile is one Drive object held by the fake.
type fakeFile struct {
	id       string
	name     string
	mimeType string
	md5      string
	size     int64
	parents  []string
	trashed  bool
}

// fakeDriveServer serves the Drive v3 read endpoints the CLI needs and counts
// every write attempt, so a dry run can prove it issued none.
type fakeDriveServer struct {
	t        *testing.T
	server   *httptest.Server
	mu       sync.Mutex
	files    []*fakeFile
	requests int
	writes   int
	nextID   int
	// unauthorized makes every request fail with a Google-style 401.
	unauthorized bool
}

func newFakeDriveServer(t *testing.T) *fakeDriveServer {
	t.Helper()
	f := &fakeDriveServer{t: t}
	f.server = httptest.NewServer(f)
	t.Cleanup(f.server.Close)
	return f
}

func (f *fakeDriveServer) addFolder(name, parentID string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.addFolderLocked(name, parentID)
}

func (f *fakeDriveServer) addFolderLocked(name, parentID string) string {
	f.nextID++
	id := "folder-" + strconv.Itoa(f.nextID)
	f.files = append(f.files, &fakeFile{id: id, name: name, mimeType: drive.FolderMimeType, parents: []string{parentID}})
	return id
}

func (f *fakeDriveServer) addFile(name, parentID, content string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nextID++
	id := "file-" + strconv.Itoa(f.nextID)
	sum := md5Hex(content)
	f.files = append(f.files, &fakeFile{
		id: id, name: name, mimeType: "application/octet-stream",
		md5: sum, size: int64(len(content)), parents: []string{parentID},
	})
	return id
}

// writeAttempts reports how many mutating requests the fake received.
func (f *fakeDriveServer) writeAttempts() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.writes
}

func (f *fakeDriveServer) requestCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.requests
}

func (f *fakeDriveServer) setUnauthorized(value bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.unauthorized = value
}

func (f *fakeDriveServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()

	f.requests++
	if f.unauthorized {
		w.WriteHeader(http.StatusUnauthorized)
		io.WriteString(w, `{"error":{"code":401,"message":"Invalid Credentials","errors":[{"reason":"authError"}]}}`)
		return
	}

	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/drive/v3/files/root":
		f.writeResource(w, f.rootLocked())
	case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/drive/v3/files/"):
		id := strings.TrimPrefix(r.URL.Path, "/drive/v3/files/")
		target := f.findLocked(id)
		if target == nil {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		f.writeResource(w, target)
	case r.Method == http.MethodGet && r.URL.Path == "/drive/v3/files":
		f.listLocked(w, r.URL.Query().Get("q"))
	case r.Method == http.MethodPost && r.URL.Path == "/drive/v3/files":
		f.writes++
		var body struct {
			Name     string   `json:"name"`
			MimeType string   `json:"mimeType"`
			Parents  []string `json:"parents"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		parent := ""
		if len(body.Parents) > 0 {
			parent = body.Parents[0]
		}
		f.nextID++
		id := "created-" + strconv.Itoa(f.nextID)
		f.files = append(f.files, &fakeFile{id: id, name: body.Name, mimeType: body.MimeType, parents: []string{parent}})
		_ = json.NewEncoder(w).Encode(map[string]string{"id": id})
	case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/drive/v3/files/"):
		f.writes++
		id := strings.TrimPrefix(r.URL.Path, "/drive/v3/files/")
		target := f.findLocked(id)
		if target == nil {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		target.trashed = true
		f.writeResource(w, target)
	case strings.HasPrefix(r.URL.Path, "/upload/"):
		// Uploads are write traffic; the fake never accepts one so no test can
		// silently "pass" a dry run while uploading.
		f.writes++
		w.WriteHeader(http.StatusNotImplemented)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func (f *fakeDriveServer) rootLocked() *fakeFile {
	return &fakeFile{id: fakeRootID, name: "My Drive", mimeType: drive.FolderMimeType}
}

func (f *fakeDriveServer) findLocked(id string) *fakeFile {
	if id == "root" || id == fakeRootID {
		return f.rootLocked()
	}
	for _, file := range f.files {
		if file.id == id {
			return file
		}
	}
	return nil
}

var (
	parentQuery = regexp.MustCompile(`'([^']*)' in parents`)
	nameQuery   = regexp.MustCompile(`name = '([^']*)'`)
)

func (f *fakeDriveServer) listLocked(w http.ResponseWriter, query string) {
	parent := ""
	if m := parentQuery.FindStringSubmatch(query); m != nil {
		parent = m[1]
	}
	wantName := ""
	if m := nameQuery.FindStringSubmatch(query); m != nil {
		wantName = m[1]
	}
	onlyFolders := strings.Contains(query, "mimeType = '"+drive.FolderMimeType+"'")
	skipFolders := strings.Contains(query, "mimeType != '"+drive.FolderMimeType+"'")

	parent = strings.ReplaceAll(parent, `\'`, `'`)
	wantName = strings.ReplaceAll(wantName, `\'`, `'`)

	resources := make([]map[string]any, 0, len(f.files))
	for _, file := range f.files {
		if file.trashed || file.parents[0] != parent {
			continue
		}
		if wantName != "" && file.name != wantName {
			continue
		}
		if onlyFolders && file.mimeType != drive.FolderMimeType {
			continue
		}
		if skipFolders && file.mimeType == drive.FolderMimeType {
			continue
		}
		resources = append(resources, file.resource())
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"files": resources})
}

// resource renders the file as Drive v3 JSON: size is a JSON string and folders
// omit size and md5Checksum.
func (f *fakeFile) resource() map[string]any {
	out := map[string]any{
		"id":          f.id,
		"name":        f.name,
		"mimeType":    f.mimeType,
		"createdTime": "2026-12-15T00:00:00Z",
		"parents":     f.parents,
		"trashed":     f.trashed,
	}
	if f.mimeType != drive.FolderMimeType {
		out["size"] = strconv.FormatInt(f.size, 10)
		out["md5Checksum"] = f.md5
	}
	return out
}

func (f *fakeDriveServer) writeResource(w http.ResponseWriter, file *fakeFile) {
	_ = json.NewEncoder(w).Encode(file.resource())
}

// fakeOAuthServer serves the token and revoke endpoints and can act as the user
// agent that completes the loopback login.
type fakeOAuthServer struct {
	t        *testing.T
	server   *httptest.Server
	client   *http.Client
	mu       sync.Mutex
	access   string
	refresh  string
	authCode string
	// tokenStatus/tokenError shape the token endpoint reply.
	tokenStatus int
	tokenError  string
	// revokeStatus shapes the revoke endpoint reply; revokeBody is written
	// verbatim for a non-200 status.
	revokeStatus int
	revokeBody   string
	revokes      int
	revokedToken string
	tokenCalls   int
	lastAuthURL  string
}

func newFakeOAuthServer(t *testing.T) *fakeOAuthServer {
	t.Helper()
	o := &fakeOAuthServer{
		t:        t,
		client:   &http.Client{Timeout: 5 * time.Second},
		access:   "access-token-default",
		refresh:  "refresh-token-default",
		authCode: "test-authorization-code",
	}
	o.server = httptest.NewServer(http.HandlerFunc(o.handle))
	t.Cleanup(o.server.Close)
	return o
}

func (o *fakeOAuthServer) endpoints() auth.Endpoints {
	return auth.Endpoints{
		AuthURL:   o.server.URL + "/o/oauth2/v2/auth",
		TokenURL:  o.server.URL + "/token",
		RevokeURL: o.server.URL + "/revoke",
	}
}

func (o *fakeOAuthServer) handle(w http.ResponseWriter, r *http.Request) {
	o.mu.Lock()
	defer o.mu.Unlock()

	switch r.URL.Path {
	case "/token":
		o.tokenCalls++
		if o.tokenStatus != 0 && o.tokenStatus != http.StatusOK {
			w.WriteHeader(o.tokenStatus)
			if o.tokenError != "" {
				fmt.Fprintf(w, `{"error":%q}`, o.tokenError)
			}
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token":  o.access,
			"refresh_token": o.refresh,
			"token_type":    "Bearer",
			"expires_in":    3600,
			"scope":         "https://www.googleapis.com/auth/drive.file",
		})
	case "/revoke":
		o.revokes++
		_ = r.ParseForm()
		o.revokedToken = r.PostForm.Get("token")
		if o.revokeStatus != 0 && o.revokeStatus != http.StatusOK {
			w.WriteHeader(o.revokeStatus)
			if o.revokeBody != "" {
				fmt.Fprint(w, o.revokeBody)
			}
			return
		}
		w.WriteHeader(http.StatusOK)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

// openBrowser plays the user agent: it extracts state and redirect_uri from the
// printed authorization URL and completes the loopback callback.
func (o *fakeOAuthServer) openBrowser(rawURL string) error {
	return o.completeCallback(rawURL)
}

// completeCallback performs the loopback redirect exactly as a browser would.
func (o *fakeOAuthServer) completeCallback(rawURL string) error {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return err
	}
	query := parsed.Query()
	o.mu.Lock()
	o.lastAuthURL = rawURL
	redirectURI := query.Get("redirect_uri")
	code := o.authCode
	o.mu.Unlock()
	if redirectURI == "" {
		return errors.New("authorization URL carries no redirect_uri")
	}
	callback := redirectURI + "?code=" + url.QueryEscape(code) + "&state=" + url.QueryEscape(query.Get("state"))
	resp, err := o.client.Get(callback)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	return nil
}

// failBrowser reports the browser launch failure path and then plays the
// operator who copies the printed URL into a browser by hand.
func (o *fakeOAuthServer) failBrowser(rawURL string) error {
	go func() {
		time.Sleep(20 * time.Millisecond)
		_ = o.completeCallback(rawURL)
	}()
	return errors.New("no browser available in this environment")
}

func (o *fakeOAuthServer) tokenCallCount() int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.tokenCalls
}

func (o *fakeOAuthServer) authURL() string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.lastAuthURL
}
