package auth

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/logging"
)

// fakeOAuthServer serves the /token and /revoke endpoints offline and records
// every request.
type fakeOAuthServer struct {
	mu             sync.Mutex
	tokenRequests  int
	revokeRequests int
	tokenForms     []url.Values
	revokeTokens   []string
	tokenDelay     time.Duration
	tokenResponse  func(call int) (int, string)
	revokeResponse func(call int) (int, string)
}

func (f *fakeOAuthServer) start(t *testing.T) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			http.Error(w, "bad form", http.StatusBadRequest)
			return
		}
		form := make(url.Values, len(r.PostForm))
		for key, values := range r.PostForm {
			form[key] = append([]string(nil), values...)
		}
		f.mu.Lock()
		f.tokenRequests++
		call := f.tokenRequests
		f.tokenForms = append(f.tokenForms, form)
		delay := f.tokenDelay
		respond := f.tokenResponse
		f.mu.Unlock()
		if delay > 0 {
			time.Sleep(delay)
		}
		status, body := http.StatusOK, "{}"
		if respond != nil {
			status, body = respond(call)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		io.WriteString(w, body)
	})
	mux.HandleFunc("/revoke", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			http.Error(w, "bad form", http.StatusBadRequest)
			return
		}
		f.mu.Lock()
		f.revokeRequests++
		call := f.revokeRequests
		f.revokeTokens = append(f.revokeTokens, r.PostForm.Get("token"))
		respond := f.revokeResponse
		f.mu.Unlock()
		status, body := http.StatusOK, ""
		if respond != nil {
			status, body = respond(call)
		}
		w.WriteHeader(status)
		io.WriteString(w, body)
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return server
}

func (f *fakeOAuthServer) tokenCallCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.tokenRequests
}

func (f *fakeOAuthServer) revokeCallCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.revokeRequests
}

func (f *fakeOAuthServer) tokenForm(call int) url.Values {
	f.mu.Lock()
	defer f.mu.Unlock()
	if call < 1 || call > len(f.tokenForms) {
		return nil
	}
	return f.tokenForms[call-1]
}

func (f *fakeOAuthServer) revokedTokens() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.revokeTokens...)
}

// testClientConfig points every endpoint at the fake server.
func testClientConfig(server *httptest.Server) ClientConfig {
	return ClientConfig{
		ClientID:     "test-client-id",
		ClientSecret: "test-client-secret",
		Endpoints: Endpoints{
			AuthURL:   server.URL + "/auth",
			TokenURL:  server.URL + "/token",
			RevokeURL: server.URL + "/revoke",
		},
	}
}

// TestLoginPKCE covers AC-18 item 1: PKCE S256 parameters, loopback callback and
// the browser-failure fallback.
func TestLoginPKCE(t *testing.T) {
	t.Run("successful_loopback_login", func(t *testing.T) {
		fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
			return http.StatusOK, `{"access_token":"login-access","refresh_token":"login-refresh","token_type":"Bearer","expires_in":3600,"scope":"https://www.googleapis.com/auth/drive.file"}`
		}}
		server := fake.start(t)

		var mu sync.Mutex
		var authQuery url.Values
		var out bytes.Buffer
		client := NewOAuthClient(testClientConfig(server), server.Client(), func(rawURL string) error {
			parsed, err := url.Parse(rawURL)
			if err != nil {
				return err
			}
			mu.Lock()
			authQuery = parsed.Query()
			mu.Unlock()
			callback := parsed.Query().Get("redirect_uri") + "?code=test-code&state=" + url.QueryEscape(parsed.Query().Get("state"))
			resp, err := http.Get(callback)
			if err != nil {
				return err
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				return errors.New("callback rejected")
			}
			return nil
		}, &out, nil)

		token, err := client.Login(context.Background())
		if err != nil {
			t.Fatalf("Login: %v", err)
		}
		if token.AccessToken != "login-access" || token.RefreshToken != "login-refresh" {
			t.Errorf("token = %+v, want login response values", token)
		}
		if token.TokenType != "Bearer" || token.Scope != DriveFileScope {
			t.Errorf("token = %+v, want type Bearer and drive.file scope", token)
		}
		if token.Expiry.Before(time.Now().Add(50 * time.Minute)) {
			t.Errorf("token expiry = %v, want ~1h in the future", token.Expiry)
		}
		if !strings.Contains(out.String(), "http://127.0.0.1:") {
			t.Errorf("stdout does not contain the authorization URL: %q", out.String())
		}

		mu.Lock()
		query := authQuery
		mu.Unlock()
		if query == nil {
			t.Fatal("BrowserOpener never received an authorization URL")
		}
		if got := query.Get("client_id"); got != "test-client-id" {
			t.Errorf("client_id = %q, want %q", got, "test-client-id")
		}
		if got := query.Get("response_type"); got != "code" {
			t.Errorf("response_type = %q, want code", got)
		}
		if got := query.Get("scope"); got != DriveFileScope {
			t.Errorf("scope = %q, want %q", got, DriveFileScope)
		}
		if got := query.Get("access_type"); got != "offline" {
			t.Errorf("access_type = %q, want offline", got)
		}
		if got := query.Get("prompt"); got != "consent" {
			t.Errorf("prompt = %q, want consent", got)
		}
		if got := query.Get("code_challenge_method"); got != "S256" {
			t.Errorf("code_challenge_method = %q, want S256", got)
		}
		challenge := query.Get("code_challenge")
		if challenge == "" {
			t.Error("code_challenge missing from authorization URL")
		}
		state := query.Get("state")
		if len(state) != 43 {
			t.Errorf("state length = %d, want 43 (32 bytes base64url)", len(state))
		}
		redirectURI := query.Get("redirect_uri")
		if matched, _ := regexp.MatchString(`^http://127\.0\.0\.1:\d+/callback$`, redirectURI); !matched {
			t.Errorf("redirect_uri = %q, want 127.0.0.1 loopback callback", redirectURI)
		}

		form := fake.tokenForm(1)
		if form == nil {
			t.Fatal("token endpoint was never called")
		}
		if got := form.Get("grant_type"); got != "authorization_code" {
			t.Errorf("grant_type = %q, want authorization_code", got)
		}
		if got := form.Get("code"); got != "test-code" {
			t.Errorf("code = %q, want test-code", got)
		}
		if got := form.Get("redirect_uri"); got != redirectURI {
			t.Errorf("redirect_uri = %q, want %q", got, redirectURI)
		}
		if got := form.Get("client_id"); got != "test-client-id" {
			t.Errorf("client_id = %q, want %q", got, "test-client-id")
		}
		if got := form.Get("client_secret"); got != "test-client-secret" {
			t.Errorf("client_secret = %q, want %q", got, "test-client-secret")
		}
		verifier := form.Get("code_verifier")
		if len(verifier) < 43 || len(verifier) > 128 {
			t.Errorf("code_verifier length = %d, want 43..128", len(verifier))
		}
		sum := sha256.Sum256([]byte(verifier))
		if want := base64.RawURLEncoding.EncodeToString(sum[:]); challenge != want {
			t.Errorf("code_challenge = %q, want S256 of code_verifier %q", challenge, want)
		}
	})

	t.Run("wrong_state_rejected", func(t *testing.T) {
		fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
			return http.StatusOK, `{"access_token":"login-access","expires_in":3600}`
		}}
		server := fake.start(t)

		var forgedStatus, validStatus int
		var out bytes.Buffer
		client := NewOAuthClient(testClientConfig(server), server.Client(), func(rawURL string) error {
			parsed, err := url.Parse(rawURL)
			if err != nil {
				return err
			}
			redirect := parsed.Query().Get("redirect_uri")
			state := parsed.Query().Get("state")

			resp, err := http.Get(redirect + "?code=forged-code&state=forged-state")
			if err != nil {
				return err
			}
			forgedStatus = resp.StatusCode
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			if fake.tokenCallCount() != 0 {
				return errors.New("token endpoint called for a forged state")
			}

			resp, err = http.Get(redirect + "?code=real-code&state=" + url.QueryEscape(state))
			if err != nil {
				return err
			}
			validStatus = resp.StatusCode
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			return nil
		}, &out, nil)

		token, err := client.Login(context.Background())
		if err != nil {
			t.Fatalf("Login: %v", err)
		}
		if forgedStatus != http.StatusBadRequest {
			t.Errorf("forged callback status = %d, want 400", forgedStatus)
		}
		if validStatus != http.StatusOK {
			t.Errorf("valid callback status = %d, want 200", validStatus)
		}
		if calls := fake.tokenCallCount(); calls != 1 {
			t.Errorf("token endpoint calls = %d, want 1", calls)
		}
		if form := fake.tokenForm(1); form == nil || form.Get("code") != "real-code" {
			t.Errorf("exchanged code = %v, want real-code", form.Get("code"))
		}
		if token.AccessToken != "login-access" {
			t.Errorf("access token = %q, want login-access", token.AccessToken)
		}
	})

	t.Run("error_before_state_is_rejected", func(t *testing.T) {
		fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
			return http.StatusOK, `{"access_token":"late-access","expires_in":3600}`
		}}
		server := fake.start(t)

		var deniedStatus, statelessStatus, validStatus int
		var out bytes.Buffer
		client := NewOAuthClient(testClientConfig(server), server.Client(), func(rawURL string) error {
			parsed, err := url.Parse(rawURL)
			if err != nil {
				return err
			}
			redirect := parsed.Query().Get("redirect_uri")
			state := parsed.Query().Get("state")

			// A stray browser tab aborts the flow with an error and a foreign
			// state: it must be refused without ending the real login.
			resp, err := http.Get(redirect + "?error=access_denied&state=wrong")
			if err != nil {
				return err
			}
			deniedStatus = resp.StatusCode
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			if fake.tokenCallCount() != 0 {
				return errors.New("token endpoint called for an error without a valid state")
			}

			// The same holds for an error without any state at all.
			resp, err = http.Get(redirect + "?error=access_denied")
			if err != nil {
				return err
			}
			statelessStatus = resp.StatusCode
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			if fake.tokenCallCount() != 0 {
				return errors.New("token endpoint called for an error without any state")
			}

			// The real redirect still completes the login afterwards.
			resp, err = http.Get(redirect + "?code=real-code&state=" + url.QueryEscape(state))
			if err != nil {
				return err
			}
			validStatus = resp.StatusCode
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			return nil
		}, &out, nil)

		token, err := client.Login(context.Background())
		if err != nil {
			t.Fatalf("Login: %v", err)
		}
		if deniedStatus != http.StatusBadRequest {
			t.Errorf("error callback with a wrong state = %d, want 400", deniedStatus)
		}
		if statelessStatus != http.StatusBadRequest {
			t.Errorf("error callback without a state = %d, want 400", statelessStatus)
		}
		if validStatus != http.StatusOK {
			t.Errorf("valid callback status = %d, want 200", validStatus)
		}
		if token.AccessToken != "late-access" {
			t.Errorf("access token = %q, want late-access", token.AccessToken)
		}
		if calls := fake.tokenCallCount(); calls != 1 {
			t.Errorf("token endpoint calls = %d, want 1", calls)
		}
	})

	t.Run("browser_failure_still_logs_in", func(t *testing.T) {
		fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
			return http.StatusOK, `{"access_token":"manual-access","refresh_token":"manual-refresh","expires_in":3600}`
		}}
		server := fake.start(t)

		callbackDone := make(chan error, 1)
		var out bytes.Buffer
		client := NewOAuthClient(testClientConfig(server), server.Client(), func(rawURL string) error {
			// Simulate the operator opening the printed URL by hand after the
			// automatic launch failed.
			go func() {
				parsed, err := url.Parse(rawURL)
				if err != nil {
					callbackDone <- err
					return
				}
				callback := parsed.Query().Get("redirect_uri") + "?code=manual-code&state=" + url.QueryEscape(parsed.Query().Get("state"))
				resp, err := http.Get(callback)
				if err != nil {
					callbackDone <- err
					return
				}
				defer resp.Body.Close()
				io.Copy(io.Discard, resp.Body)
				if resp.StatusCode != http.StatusOK {
					callbackDone <- errors.New("manual callback rejected")
					return
				}
				callbackDone <- nil
			}()
			return errors.New("no browser available")
		}, &out, nil)

		token, err := client.Login(context.Background())
		if err != nil {
			t.Fatalf("Login with failing browser: %v", err)
		}
		if token.AccessToken != "manual-access" {
			t.Errorf("access token = %q, want manual-access", token.AccessToken)
		}
		if err := <-callbackDone; err != nil {
			t.Fatalf("manual callback: %v", err)
		}
		printed := out.String()
		if !strings.Contains(printed, "http://127.0.0.1:") {
			t.Errorf("authorization URL was not printed before the browser failed: %q", printed)
		}
		if !strings.Contains(printed, "ssh -L") {
			t.Errorf("stdout lacks the manual/ssh fallback hint: %q", printed)
		}
	})

	t.Run("missing_client_id", func(t *testing.T) {
		client := NewOAuthClient(ClientConfig{Endpoints: DefaultEndpoints()}, nil, nil, io.Discard, nil)
		if _, err := client.Login(context.Background()); !errors.Is(err, ErrMissingClientID) {
			t.Fatalf("Login error = %v, want ErrMissingClientID", err)
		}
	})
}

// TestRefreshTokenContract covers the refresh grant: rotated refresh tokens are
// adopted, unrotated responses keep the previous one and invalid_grant maps onto
// ErrAuthExpired.
func TestRefreshTokenContract(t *testing.T) {
	t.Run("adopts_rotated_refresh_token", func(t *testing.T) {
		fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
			return http.StatusOK, `{"access_token":"rotated-access","refresh_token":"rotated-refresh","expires_in":3600}`
		}}
		server := fake.start(t)
		client := NewOAuthClient(testClientConfig(server), server.Client(), nil, io.Discard, nil)

		token, err := client.Refresh(context.Background(), "old-refresh")
		if err != nil {
			t.Fatalf("Refresh: %v", err)
		}
		if token.AccessToken != "rotated-access" || token.RefreshToken != "rotated-refresh" {
			t.Errorf("token = %+v, want rotated values", token)
		}
		form := fake.tokenForm(1)
		if got := form.Get("grant_type"); got != "refresh_token" {
			t.Errorf("grant_type = %q, want refresh_token", got)
		}
		if got := form.Get("refresh_token"); got != "old-refresh" {
			t.Errorf("refresh_token = %q, want old-refresh", got)
		}
		if got := form.Get("client_id"); got != "test-client-id" {
			t.Errorf("client_id = %q, want test-client-id", got)
		}
	})

	t.Run("keeps_previous_refresh_token", func(t *testing.T) {
		fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
			return http.StatusOK, `{"access_token":"plain-access","expires_in":3600}`
		}}
		server := fake.start(t)
		client := NewOAuthClient(testClientConfig(server), server.Client(), nil, io.Discard, nil)

		token, err := client.Refresh(context.Background(), "kept-refresh")
		if err != nil {
			t.Fatalf("Refresh: %v", err)
		}
		if token.RefreshToken != "kept-refresh" {
			t.Errorf("refresh token = %q, want kept-refresh", token.RefreshToken)
		}
	})

	t.Run("invalid_grant_is_auth_expired", func(t *testing.T) {
		fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
			return http.StatusBadRequest, `{"error":"invalid_grant","error_description":"Token has been expired or revoked."}`
		}}
		server := fake.start(t)
		client := NewOAuthClient(testClientConfig(server), server.Client(), nil, io.Discard, nil)

		if _, err := client.Refresh(context.Background(), "revoked-refresh"); !errors.Is(err, ErrAuthExpired) {
			t.Fatalf("Refresh error = %v, want ErrAuthExpired", err)
		}
	})

	t.Run("empty_refresh_token_is_auth_expired", func(t *testing.T) {
		fake := &fakeOAuthServer{}
		server := fake.start(t)
		client := NewOAuthClient(testClientConfig(server), server.Client(), nil, io.Discard, nil)

		if _, err := client.Refresh(context.Background(), ""); !errors.Is(err, ErrAuthExpired) {
			t.Fatalf("Refresh error = %v, want ErrAuthExpired", err)
		}
		if calls := fake.tokenCallCount(); calls != 0 {
			t.Errorf("token endpoint calls = %d, want 0", calls)
		}
	})
}

// TestLogoutRevoke covers AC-18 item 2: the revoke endpoint is called with the
// refresh token and `400 invalid_token` is idempotent.
func TestLogoutRevoke(t *testing.T) {
	cases := []struct {
		name        string
		response    func(call int) (int, string)
		wantErr     bool
		wantRevoked []string
	}{
		{
			name:        "revoked_ok",
			response:    func(int) (int, string) { return http.StatusOK, "" },
			wantRevoked: []string{"refresh-token-value"},
		},
		{
			name:        "already_invalid",
			response:    func(int) (int, string) { return http.StatusBadRequest, `{"error":"invalid_token"}` },
			wantRevoked: []string{"refresh-token-value"},
		},
		{
			name:        "server_error",
			response:    func(int) (int, string) { return http.StatusInternalServerError, "boom" },
			wantErr:     true,
			wantRevoked: []string{"refresh-token-value"},
		},
		{
			name:        "bad_request_other_error",
			response:    func(int) (int, string) { return http.StatusBadRequest, `{"error":"unsupported_token_type"}` },
			wantErr:     true,
			wantRevoked: []string{"refresh-token-value"},
		},
		{
			// Only the decoded error code decides: a description that happens to
			// mention invalid_token must not mask a real revoke failure.
			name: "description_mentions_invalid_token",
			response: func(int) (int, string) {
				return http.StatusBadRequest, `{"error":"unsupported_token_type","error_description":"invalid_token"}`
			},
			wantErr:     true,
			wantRevoked: []string{"refresh-token-value"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeOAuthServer{revokeResponse: tc.response}
			server := fake.start(t)
			client := NewOAuthClient(testClientConfig(server), server.Client(), nil, io.Discard, nil)

			err := client.Revoke(context.Background(), "refresh-token-value")
			if tc.wantErr && err == nil {
				t.Fatal("Revoke returned nil, want an error")
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("Revoke: %v", err)
			}
			if got := fake.revokedTokens(); len(got) != len(tc.wantRevoked) || (len(got) == 1 && got[0] != tc.wantRevoked[0]) {
				t.Errorf("revoked tokens = %v, want %v", got, tc.wantRevoked)
			}
		})
	}

	t.Run("empty_token_is_noop", func(t *testing.T) {
		fake := &fakeOAuthServer{}
		server := fake.start(t)
		client := NewOAuthClient(testClientConfig(server), server.Client(), nil, io.Discard, nil)

		if err := client.Revoke(context.Background(), ""); err != nil {
			t.Fatalf("Revoke empty token: %v", err)
		}
		if calls := fake.revokeCallCount(); calls != 0 {
			t.Errorf("revoke calls = %d, want 0", calls)
		}
	})
}

// TestGeneratePKCE covers the verifier/challenge contract.
func TestGeneratePKCE(t *testing.T) {
	verifier, challenge, err := GeneratePKCE()
	if err != nil {
		t.Fatalf("GeneratePKCE: %v", err)
	}
	if len(verifier) < 43 || len(verifier) > 128 {
		t.Errorf("verifier length = %d, want 43..128", len(verifier))
	}
	sum := sha256.Sum256([]byte(verifier))
	if want := base64.RawURLEncoding.EncodeToString(sum[:]); challenge != want {
		t.Errorf("challenge = %q, want %q", challenge, want)
	}

	second, secondChallenge, err := GeneratePKCE()
	if err != nil {
		t.Fatalf("GeneratePKCE second: %v", err)
	}
	if verifier == second || challenge == secondChallenge {
		t.Error("GeneratePKCE produced identical values twice")
	}
}

// TestTokenResponseRequiresPositiveExpiresIn covers the expires_in guard: a
// token without a positive lifetime would look expired the moment it is cached,
// so the daemon would refresh on every single request.
func TestTokenResponseRequiresPositiveExpiresIn(t *testing.T) {
	cases := map[string]string{
		"zero":     `{"access_token":"an-access","refresh_token":"a-refresh","expires_in":0}`,
		"missing":  `{"access_token":"an-access","refresh_token":"a-refresh"}`,
		"negative": `{"access_token":"an-access","refresh_token":"a-refresh","expires_in":-60}`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
				return http.StatusOK, body
			}}
			server := fake.start(t)
			client := NewOAuthClient(testClientConfig(server), server.Client(), nil, io.Discard, nil)

			token, err := client.Refresh(context.Background(), "old-refresh")
			if !errors.Is(err, ErrUnusableTokenResponse) {
				t.Fatalf("Refresh error = %v, want ErrUnusableTokenResponse", err)
			}
			if !strings.Contains(err.Error(), "expires_in") {
				t.Errorf("error %q does not name the missing expires_in", err)
			}
			if token != nil {
				t.Errorf("Refresh returned a token (%+v) for an unusable response", token)
			}
		})
	}
}

// TestTokenResponseScopeCheck covers the drive.file scope assertion: the exchange
// still succeeds (the token itself is valid) but a grant set without drive.file
// must be visible as a WARN instead of failing silently later in the run.
func TestTokenResponseScopeCheck(t *testing.T) {
	cases := []struct {
		name       string
		scope      string
		wantWarned bool
	}{
		{name: "drive.file granted", scope: DriveFileScope},
		{name: "drive.file among others", scope: "https://www.googleapis.com/auth/drive " + DriveFileScope},
		{name: "empty scope field", scope: ""},
		{name: "missing drive.file", scope: "https://www.googleapis.com/auth/drive", wantWarned: true},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			body := `{"access_token":"an-access","expires_in":3600`
			if testCase.scope != "" {
				body += `,"scope":"` + testCase.scope + `"`
			}
			body += "}"
			fake := &fakeOAuthServer{tokenResponse: func(int) (int, string) {
				return http.StatusOK, body
			}}
			server := fake.start(t)

			var logBuf bytes.Buffer
			logger := logging.NewLogger(&logBuf, slog.LevelDebug)
			client := NewOAuthClient(testClientConfig(server), server.Client(), nil, io.Discard, logger)

			token, err := client.Refresh(context.Background(), "old-refresh")
			if err != nil {
				t.Fatalf("Refresh: %v", err)
			}
			if token.AccessToken != "an-access" {
				t.Fatalf("access token = %q, want an-access", token.AccessToken)
			}

			logs := logBuf.String()
			warned := strings.Contains(logs, "does not grant the drive.file scope")
			if warned != testCase.wantWarned {
				t.Fatalf("scope mismatch warning present = %t, want %t:\n%s", warned, testCase.wantWarned, logs)
			}
			if testCase.wantWarned && !strings.Contains(logs, "level=WARN") {
				t.Fatalf("the scope mismatch was not logged at WARN:\n%s", logs)
			}
		})
	}
}
