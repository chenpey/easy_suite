package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/cred"
	"github.com/chenpey/easy_suite/easygsync/internal/logging"
)

// fakeKeyring is an in-memory cred.Keyring.
type fakeKeyring struct {
	mu          sync.Mutex
	secret      string
	unavailable bool
}

func (f *fakeKeyring) Get(service, user string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.unavailable {
		return "", cred.ErrKeyringUnavailable
	}
	if f.secret == "" {
		return "", cred.ErrTokenNotFound
	}
	return f.secret, nil
}

func (f *fakeKeyring) Set(service, user, secret string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.unavailable {
		return cred.ErrKeyringUnavailable
	}
	f.secret = secret
	return nil
}

func (f *fakeKeyring) Delete(service, user string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.unavailable {
		return cred.ErrKeyringUnavailable
	}
	if f.secret == "" {
		return cred.ErrTokenNotFound
	}
	f.secret = ""
	return nil
}

func (f *fakeKeyring) value() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.secret
}

// countingPassphrase reports how often the master key was requested.
type countingPassphrase struct {
	mu         sync.Mutex
	passphrase string
	calls      int
}

func (c *countingPassphrase) GetPassphrase(confirm bool) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.calls++
	return c.passphrase, nil
}

func (c *countingPassphrase) callCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.calls
}

// providerFixture wires a ManagedTokenProvider against the fake OAuth server.
type providerFixture struct {
	provider  *ManagedTokenProvider
	store     *cred.Manager
	keyring   *fakeKeyring
	clock     *fakeClock
	tokenFile string
}

// fakeClock is a settable clock.
type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Set(now time.Time) {
	c.mu.Lock()
	c.now = now
	c.mu.Unlock()
}

// newProviderFixture seeds the credential store with initial and builds the
// provider on top of it.
func newProviderFixture(t *testing.T, serverURL, clientID string, initial *cred.Token, kr *fakeKeyring, pp cred.PassphraseProvider, logger *slog.Logger) *providerFixture {
	t.Helper()
	encoded, err := json.Marshal(initial)
	if err != nil {
		t.Fatalf("marshal initial token: %v", err)
	}
	if kr == nil {
		kr = &fakeKeyring{}
	}
	kr.secret = string(encoded)
	tokenFile := filepath.Join(t.TempDir(), "gsync", "token.enc")

	store := cred.NewManager(kr, tokenFile, pp, logger)
	if pp != nil {
		if _, err := store.Save(initial); err != nil {
			t.Fatalf("seed token store: %v", err)
		}
	}

	client := NewOAuthClient(ClientConfig{
		ClientID: clientID,
		Endpoints: Endpoints{
			AuthURL:   serverURL + "/auth",
			TokenURL:  serverURL + "/token",
			RevokeURL: serverURL + "/revoke",
		},
	}, nil, nil, io.Discard, logger)

	clock := &fakeClock{now: time.Now()}
	provider, err := NewManagedTokenProvider(client, store, clock.Now)
	if err != nil {
		t.Fatalf("NewManagedTokenProvider: %v", err)
	}
	return &providerFixture{provider: provider, store: store, keyring: kr, clock: clock, tokenFile: tokenFile}
}

// TestManagedTokenProviderSingleFlight covers AC-18: three concurrent refreshes
// produce exactly one HTTP round trip and persist the rotated refresh token.
func TestManagedTokenProviderSingleFlight(t *testing.T) {
	fake := &fakeOAuthServer{
		tokenDelay: 40 * time.Millisecond,
		tokenResponse: func(int) (int, string) {
			return 200, `{"access_token":"refreshed-access","refresh_token":"rotated-refresh","expires_in":3600}`
		},
	}
	server := fake.start(t)

	initial := &cred.Token{
		AccessToken:  "initial-access",
		RefreshToken: "initial-refresh",
		TokenType:    "Bearer",
		Expiry:       time.Now().Add(time.Hour),
	}
	fixture := newProviderFixture(t, server.URL, "test-client-id", initial, nil, nil, nil)

	const callers = 3
	results := make([]string, callers)
	errs := make([]error, callers)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			results[idx], errs[idx] = fixture.provider.ForceRefresh(context.Background())
		}(i)
	}
	close(start)
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("caller %d refresh error: %v", i, err)
		}
	}
	for i, token := range results {
		if token != "refreshed-access" {
			t.Errorf("caller %d access token = %q, want refreshed-access", i, token)
		}
	}
	if calls := fake.tokenCallCount(); calls != 1 {
		t.Fatalf("token endpoint calls = %d, want 1 (single flight)", calls)
	}
	form := fake.tokenForm(1)
	if got := form.Get("refresh_token"); got != "initial-refresh" {
		t.Errorf("refresh_token = %q, want initial-refresh", got)
	}

	loaded, backend, err := fixture.store.Load()
	if err != nil {
		t.Fatalf("Load persisted token: %v", err)
	}
	if backend != cred.BackendKeyring {
		t.Errorf("persisted backend = %q, want keyring", backend)
	}
	if loaded.AccessToken != "refreshed-access" || loaded.RefreshToken != "rotated-refresh" {
		t.Errorf("persisted token = %+v, want rotated values", loaded)
	}
}

// TestManagedTokenProviderRefreshesAheadOfExpiry verifies the 60s margin.
func TestManagedTokenProviderRefreshesAheadOfExpiry(t *testing.T) {
	fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
		return 200, `{"access_token":"second-access","refresh_token":"second-refresh","expires_in":3600}`
	}}
	server := fake.start(t)

	base := time.Date(2026, 12, 15, 2, 30, 0, 0, time.UTC)
	initial := &cred.Token{
		AccessToken:  "first-access",
		RefreshToken: "first-refresh",
		Expiry:       base.Add(time.Hour),
	}
	fixture := newProviderFixture(t, server.URL, "test-client-id", initial, nil, nil, nil)
	fixture.clock.Set(base)

	if token, err := fixture.provider.AccessToken(context.Background()); err != nil || token != "first-access" {
		t.Fatalf("AccessToken = (%q, %v), want cached first-access", token, err)
	}
	if calls := fake.tokenCallCount(); calls != 0 {
		t.Fatalf("token endpoint calls = %d, want 0 for a cached token", calls)
	}

	// 30 seconds before expiry is inside the 60 second refresh margin.
	fixture.clock.Set(base.Add(time.Hour - 30*time.Second))
	token, err := fixture.provider.AccessToken(context.Background())
	if err != nil {
		t.Fatalf("AccessToken near expiry: %v", err)
	}
	if token != "second-access" {
		t.Errorf("AccessToken = %q, want refreshed second-access", token)
	}
	if calls := fake.tokenCallCount(); calls != 1 {
		t.Errorf("token endpoint calls = %d, want 1", calls)
	}
}

// TestManagedTokenProviderRefreshReusesCachedPassphrase proves a daemon refresh
// writes token.enc without asking for the master key again.
func TestManagedTokenProviderRefreshReusesCachedPassphrase(t *testing.T) {
	fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
		return 200, `{"access_token":"daemon-access","refresh_token":"daemon-refresh","expires_in":3600}`
	}}
	server := fake.start(t)

	pp := &countingPassphrase{passphrase: "daemon-master-key"}
	kr := &fakeKeyring{unavailable: true}
	initial := &cred.Token{
		AccessToken:  "first-access",
		RefreshToken: "first-refresh",
		Expiry:       time.Now().Add(-time.Minute),
	}
	fixture := newProviderFixture(t, server.URL, "test-client-id", initial, kr, pp, nil)

	token, err := fixture.provider.ForceRefresh(context.Background())
	if err != nil {
		t.Fatalf("ForceRefresh: %v", err)
	}
	if token != "daemon-access" {
		t.Errorf("access token = %q, want daemon-access", token)
	}
	if calls := pp.callCount(); calls != 1 {
		t.Errorf("passphrase provider calls = %d, want 1 (seeded save only)", calls)
	}

	loaded, backend, err := fixture.store.Load()
	if err != nil {
		t.Fatalf("Load refreshed token: %v", err)
	}
	if backend != cred.BackendFile {
		t.Errorf("backend = %q, want file", backend)
	}
	if loaded.RefreshToken != "daemon-refresh" {
		t.Errorf("persisted refresh token = %q, want daemon-refresh", loaded.RefreshToken)
	}
	if calls := pp.callCount(); calls != 1 {
		t.Errorf("passphrase provider calls after reload = %d, want 1", calls)
	}
}

// TestManagedTokenProviderAuthExpired propagates a revoked grant.
func TestManagedTokenProviderAuthExpired(t *testing.T) {
	fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
		return 400, `{"error":"invalid_grant"}`
	}}
	server := fake.start(t)

	fixture := newProviderFixture(t, server.URL, "test-client-id", &cred.Token{
		AccessToken:  "access",
		RefreshToken: "revoked-refresh",
		Expiry:       time.Now().Add(-time.Hour),
	}, nil, nil, nil)

	if _, err := fixture.provider.AccessToken(context.Background()); err == nil || !strings.Contains(err.Error(), "gsync login") {
		t.Fatalf("AccessToken error = %v, want auth-expired guidance", err)
	}
}

// TestManagedTokenProviderRequiresStoredToken verifies construction fails when
// nothing is logged in.
func TestManagedTokenProviderRequiresStoredToken(t *testing.T) {
	client := NewOAuthClient(ClientConfig{ClientID: "id", Endpoints: DefaultEndpoints()}, nil, nil, io.Discard, nil)
	store := cred.NewManager(&fakeKeyring{}, filepath.Join(t.TempDir(), "gsync", "token.enc"), nil, nil)
	if _, err := NewManagedTokenProvider(client, store, nil); err == nil {
		t.Fatal("NewManagedTokenProvider succeeded without a stored token")
	}
}

// TestLogRedaction covers AC-18 item 3 for the auth package: everything the
// OAuth client logs passes through logging.RedactingHandler and never carries a
// token, refresh token or client secret.
func TestLogRedaction(t *testing.T) {
	const (
		secretAccess  = "super-secret-access-token"
		secretRefresh = "super-secret-refresh-token"
		secretClient  = "super-secret-client-secret"
	)
	fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
		return 200, `{"access_token":"` + secretAccess + `","refresh_token":"` + secretRefresh + `","expires_in":3600}`
	}}
	server := fake.start(t)

	var logBuf bytes.Buffer
	logger := logging.NewLogger(&logBuf, slog.LevelDebug)

	kr := &fakeKeyring{}
	encoded, err := json.Marshal(&cred.Token{
		AccessToken:  "initial-access",
		RefreshToken: "initial-refresh",
		Expiry:       time.Now().Add(-time.Hour),
	})
	if err != nil {
		t.Fatalf("marshal initial token: %v", err)
	}
	kr.secret = string(encoded)
	store := cred.NewManager(kr, filepath.Join(t.TempDir(), "gsync", "token.enc"), nil, logger)
	client := NewOAuthClient(ClientConfig{
		ClientID:     "test-client-id",
		ClientSecret: secretClient,
		Endpoints:    Endpoints{AuthURL: server.URL + "/auth", TokenURL: server.URL + "/token", RevokeURL: server.URL + "/revoke"},
	}, nil, nil, io.Discard, logger)
	provider, err := NewManagedTokenProvider(client, store, time.Now)
	if err != nil {
		t.Fatalf("NewManagedTokenProvider: %v", err)
	}
	if _, err := provider.ForceRefresh(context.Background()); err != nil {
		t.Fatalf("ForceRefresh: %v", err)
	}
	if err := client.Revoke(context.Background(), secretRefresh); err != nil {
		t.Fatalf("Revoke: %v", err)
	}

	logs := logBuf.String()
	if logs == "" {
		t.Fatal("expected auth log output, got none")
	}
	for _, secret := range []string{secretAccess, secretRefresh, secretClient} {
		if strings.Contains(logs, secret) {
			t.Errorf("log output leaked credential %q: %s", secret, logs)
		}
	}
	if !strings.Contains(logs, "oauth access token refreshed") {
		t.Errorf("expected a refresh log line, got: %s", logs)
	}
}

// TestManagedTokenProviderDoesNotTouchNetworkForFreshToken guards against
// redundant refresh traffic.
func TestManagedTokenProviderDoesNotTouchNetworkForFreshToken(t *testing.T) {
	fake := &fakeOAuthServer{}
	server := fake.start(t)
	fixture := newProviderFixture(t, server.URL, "test-client-id", &cred.Token{
		AccessToken:  "fresh-access",
		RefreshToken: "fresh-refresh",
		Expiry:       time.Now().Add(2 * time.Hour),
	}, nil, nil, nil)

	if _, err := fixture.provider.AccessToken(context.Background()); err != nil {
		t.Fatalf("AccessToken: %v", err)
	}
	if calls := fake.tokenCallCount(); calls != 0 {
		t.Errorf("token endpoint calls = %d, want 0", calls)
	}
}

// TestManagedTokenProviderKeepsRefreshedTokenWhenPersistingFails covers the
// token-rotation dead end: when the rotated refresh token cannot be written to
// token.enc, the new token must still be published and used. Failing the refresh
// would make the daemon replay the now-invalid old refresh token forever.
func TestManagedTokenProviderKeepsRefreshedTokenWhenPersistingFails(t *testing.T) {
	fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
		return 200, `{"access_token":"refreshed-access","refresh_token":"rotated-refresh","expires_in":3600}`
	}}
	server := fake.start(t)

	var logBuf bytes.Buffer
	logger := logging.NewLogger(&logBuf, slog.LevelDebug)

	// A headless host: the keyring is unusable, so every save goes to token.enc.
	kr := &fakeKeyring{unavailable: true}
	pp := &countingPassphrase{passphrase: "{{SECRET_7hdp2nra}}"}
	initial := &cred.Token{
		AccessToken:  "initial-access",
		RefreshToken: "initial-refresh",
		Expiry:       time.Now().Add(-time.Hour),
	}
	fixture := newProviderFixture(t, server.URL, "test-client-id", initial, kr, pp, logger)

	// Break the token.enc location after the credential was loaded: the file can
	// no longer be published.
	tokenDir := filepath.Dir(fixture.tokenFile)
	if err := os.RemoveAll(tokenDir); err != nil {
		t.Fatalf("remove token dir: %v", err)
	}
	if err := os.WriteFile(tokenDir, []byte("not a directory"), 0o600); err != nil {
		t.Fatalf("replace token dir with a file: %v", err)
	}

	token, err := fixture.provider.ForceRefresh(context.Background())
	if err != nil {
		t.Fatalf("ForceRefresh returned an error although the token was refreshed: %v", err)
	}
	if token != "refreshed-access" {
		t.Fatalf("refreshed token = %q, want refreshed-access", token)
	}

	// The in-memory token must be the new one, so the next call needs no refresh.
	cached, err := fixture.provider.AccessToken(context.Background())
	if err != nil {
		t.Fatalf("AccessToken after the failed save: %v", err)
	}
	if cached != "refreshed-access" {
		t.Errorf("AccessToken = %q, want refreshed-access", cached)
	}
	if calls := fake.tokenCallCount(); calls != 1 {
		t.Errorf("token endpoint calls = %d, want 1 (the new token must be reused)", calls)
	}

	logs := logBuf.String()
	if !strings.Contains(logs, "could not be persisted") {
		t.Fatalf("no WARN about the unpersisted refresh token:\n%s", logs)
	}
	if !strings.Contains(logs, "level=WARN") {
		t.Fatalf("the unpersisted refresh token was not logged at WARN:\n%s", logs)
	}
	for _, secret := range []string{"refreshed-access", "rotated-refresh"} {
		if strings.Contains(logs, secret) {
			t.Errorf("log output leaked the credential %q:\n%s", secret, logs)
		}
	}
}

// TestRefreshSharedReusesTokenRefreshedWhileWaiting covers the under-lock
// re-check: a caller that judged an old token stale (for example after a 401)
// must adopt the token another goroutine installed in the meantime instead of
// spending a second HTTP round trip.
func TestRefreshSharedReusesTokenRefreshedWhileWaiting(t *testing.T) {
	fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
		return 200, `{"access_token":"refreshed-access","refresh_token":"rotated-refresh","expires_in":3600}`
	}}
	server := fake.start(t)
	fixture := newProviderFixture(t, server.URL, "test-client-id", &cred.Token{
		AccessToken:  "initial-access",
		RefreshToken: "initial-refresh",
		Expiry:       time.Now().Add(-time.Hour),
	}, nil, nil, nil)

	fixture.provider.mu.Lock()
	stale := fixture.provider.token
	fixture.provider.mu.Unlock()

	if _, err := fixture.provider.ForceRefresh(context.Background()); err != nil {
		t.Fatalf("first ForceRefresh: %v", err)
	}
	// The slow caller now arrives with the token it saw before the refresh.
	token, err := fixture.provider.refreshShared(context.Background(), stale)
	if err != nil {
		t.Fatalf("refreshShared with a stale observation: %v", err)
	}
	if token != "refreshed-access" {
		t.Errorf("refreshShared = %q, want the already refreshed token", token)
	}
	if calls := fake.tokenCallCount(); calls != 1 {
		t.Fatalf("token endpoint calls = %d, want 1 (no duplicate refresh)", calls)
	}
}

// TestRefreshSurvivesLeaderCancellation covers the shared-refresh lifetime: the
// refresh runs on its own context, so the caller that happens to lead it being
// cancelled must not fail every follower waiting on the same round trip.
func TestRefreshSurvivesLeaderCancellation(t *testing.T) {
	fake := &fakeOAuthServer{
		tokenDelay: 300 * time.Millisecond,
		tokenResponse: func(int) (int, string) {
			return 200, `{"access_token":"refreshed-access","refresh_token":"rotated-refresh","expires_in":3600}`
		},
	}
	server := fake.start(t)
	fixture := newProviderFixture(t, server.URL, "test-client-id", &cred.Token{
		AccessToken:  "initial-access",
		RefreshToken: "initial-refresh",
		Expiry:       time.Now().Add(-time.Hour),
	}, nil, nil, nil)

	leaderCtx, cancelLeader := context.WithCancel(context.Background())
	leaderResult := make(chan error, 1)
	go func() {
		_, err := fixture.provider.ForceRefresh(leaderCtx)
		leaderResult <- err
	}()

	// Wait until the refresh actually reached the endpoint before cancelling.
	deadline := time.Now().Add(2 * time.Second)
	for fake.tokenCallCount() == 0 {
		if time.Now().After(deadline) {
			t.Fatal("the refresh never reached the token endpoint")
		}
		time.Sleep(time.Millisecond)
	}

	type followerResult struct {
		token string
		err   error
	}
	followers := make(chan followerResult, 2)
	for i := 0; i < 2; i++ {
		go func() {
			token, err := fixture.provider.ForceRefresh(context.Background())
			followers <- followerResult{token: token, err: err}
		}()
	}

	// The leader gives up (a cancelled request), the followers stay waiting.
	cancelLeader()
	select {
	case err := <-leaderResult:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("leader error = %v, want context.Canceled", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the cancelled leader did not return")
	}

	for i := 0; i < 2; i++ {
		select {
		case got := <-followers:
			if got.err != nil {
				t.Fatalf("follower %d error = %v, want the shared refresh result", i, got.err)
			}
			if got.token != "refreshed-access" {
				t.Errorf("follower %d token = %q, want refreshed-access", i, got.token)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("a follower never received the shared refresh result")
		}
	}
	if calls := fake.tokenCallCount(); calls != 1 {
		t.Fatalf("token endpoint calls = %d, want exactly 1 shared refresh", calls)
	}
}
