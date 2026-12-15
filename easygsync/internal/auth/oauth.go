package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/cred"
)

// AuthExpiredError reports a revoked or expired grant that requires a new
// interactive login. It is a comparable zero-value error, so errors.Is(err,
// ErrAuthExpired) keeps holding for every wrapped copy.
type AuthExpiredError struct{}

func (AuthExpiredError) Error() string {
	return "oauth token expired or revoked; run 'gsync login'"
}

// IsAuthExpired marks the stored credential unusable, so callers can classify it
// through engine.IsAuthExpired without importing this package.
func (AuthExpiredError) IsAuthExpired() bool { return true }

var (
	// ErrMissingClientID reports that no OAuth client_id is configured.
	ErrMissingClientID = errors.New("oauth client_id not configured")
	// ErrAuthExpired is the credential-expiry sentinel.
	ErrAuthExpired = AuthExpiredError{}
	// ErrStateMismatch reports an OAuth callback whose state value does not
	// match the one this process generated.
	ErrStateMismatch = errors.New("oauth callback state mismatch")
	// ErrUnusableTokenResponse reports a token endpoint reply gsync cannot cache.
	// Without a positive expires_in the credential would look expired the moment
	// it is stored, so every single request would trigger another refresh.
	ErrUnusableTokenResponse = errors.New("oauth token response carries no positive expires_in")
)

const (
	// callbackPath is the loopback redirect path registered with Google.
	callbackPath = "/callback"
	// pkceVerifierBytes produce a 43 character base64url verifier (43-128).
	pkceVerifierBytes = 32
	// stateBytes produce a 32 byte base64url state value.
	stateBytes = 32
	// maxTokenResponseBytes caps the token/revoke response body.
	maxTokenResponseBytes = 1 << 20

	// callbackReadHeaderTimeout and callbackIdleTimeout bound the loopback
	// callback listener. It only ever serves one browser redirect, so a stalled
	// or kept-alive connection must not outlive the login flow.
	callbackReadHeaderTimeout = 10 * time.Second
	callbackIdleTimeout       = 30 * time.Second
	// callbackShutdownTimeout bounds the listener shutdown when Login returns.
	callbackShutdownTimeout = 2 * time.Second
)

// BrowserOpener launches a URL in the user's browser. A failure is never fatal:
// the operator can always open the printed URL by hand.
type BrowserOpener func(url string) error

// TokenProvider supplies bearer tokens. It is satisfied by
// *ManagedTokenProvider and by drive.TokenSource.
type TokenProvider interface {
	AccessToken(forceCtx context.Context) (string, error)
	ForceRefresh(forceCtx context.Context) (string, error)
}

// OAuthClient runs the interactive login flow and the token/revoke endpoints.
type OAuthClient struct {
	cfg         ClientConfig
	httpClient  *http.Client
	clock       func() time.Time
	openBrowser BrowserOpener
	out         io.Writer
	logger      *slog.Logger
}

// NewOAuthClient builds an OAuth client. A nil httpClient uses http.DefaultClient,
// a nil openBrowser disables browser launching and a nil logger stays silent.
func NewOAuthClient(cfg ClientConfig, httpClient *http.Client, openBrowser BrowserOpener, out io.Writer, logger *slog.Logger) *OAuthClient {
	if httpClient == nil {
		httpClient = http.DefaultClient
	}
	if out == nil {
		out = io.Discard
	}
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if cfg.Endpoints.AuthURL == "" {
		cfg.Endpoints = DefaultEndpoints()
	}
	return &OAuthClient{
		cfg:         cfg,
		httpClient:  httpClient,
		clock:       time.Now,
		openBrowser: openBrowser,
		out:         out,
		logger:      logger,
	}
}

// callbackResult is handed from the HTTP handler to Login.
type callbackResult struct {
	code string
	err  error
}

// Login runs the PKCE authorization-code flow over a 127.0.0.1 loopback
// listener and returns the exchanged credential.
func (c *OAuthClient) Login(cmdCtx context.Context) (*cred.Token, error) {
	if c.cfg.ClientID == "" {
		return nil, ErrMissingClientID
	}

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen for oauth callback: %w", err)
	}
	tcpAddr, ok := listener.Addr().(*net.TCPAddr)
	if !ok {
		listener.Close()
		return nil, errors.New("unexpected oauth callback address type")
	}
	redirectURI := fmt.Sprintf("http://127.0.0.1:%d%s", tcpAddr.Port, callbackPath)

	verifier, challenge, err := GeneratePKCE()
	if err != nil {
		listener.Close()
		return nil, err
	}
	state, err := randomState()
	if err != nil {
		listener.Close()
		return nil, err
	}
	authURL, err := c.authorizationURL(redirectURI, challenge, state)
	if err != nil {
		listener.Close()
		return nil, err
	}

	results := make(chan callbackResult, 1)
	mux := http.NewServeMux()
	mux.HandleFunc(callbackPath, func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		if subtle.ConstantTimeCompare([]byte(query.Get("state")), []byte(state)) != 1 {
			// The state is verified first: a stale, forged or error-carrying request
			// without the expected state must never exchange a code, abort the flow
			// or be trusted as the authorization server's answer. Answer 400 and
			// keep waiting for the real redirect.
			http.Error(w, "state mismatch", http.StatusBadRequest)
			c.logger.Warn("oauth callback rejected", "reason", ErrStateMismatch)
			return
		}
		if failure := query.Get("error"); failure != "" {
			http.Error(w, "authorization failed: "+failure, http.StatusBadRequest)
			deliverResult(results, callbackResult{err: fmt.Errorf("oauth authorization failed: %s", failure)})
			return
		}
		code := query.Get("code")
		if code == "" {
			http.Error(w, "missing authorization code", http.StatusBadRequest)
			deliverResult(results, callbackResult{err: errors.New("oauth callback missing authorization code")})
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		fmt.Fprintln(w, "Authorization received. You can close this window and return to gsync.")
		deliverResult(results, callbackResult{code: code})
	})

	server := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: callbackReadHeaderTimeout,
		IdleTimeout:       callbackIdleTimeout,
	}
	serveErr := make(chan error, 1)
	go func() {
		serveErr <- server.Serve(listener)
	}()
	// Every return path below releases the loopback listener; nothing may keep
	// the port open after Login handed back a credential (or an error).
	defer shutdownCallbackServer(server)

	fmt.Fprintf(c.out, "Open this URL in a browser to authorize gsync:\n\n%s\n\n", authURL)
	if c.openBrowser != nil {
		if err := c.openBrowser(authURL); err != nil {
			c.logger.Warn("could not open the system browser", "error", err)
			fmt.Fprintf(c.out, "Could not open a browser automatically. Open the URL above manually; on a remote host forward the port with: ssh -L %d:127.0.0.1:%d <host>\n", tcpAddr.Port, tcpAddr.Port)
		}
	}

	var code string
	select {
	case res := <-results:
		if res.err != nil {
			return nil, res.err
		}
		code = res.code
	case err := <-serveErr:
		if err != nil {
			return nil, fmt.Errorf("oauth callback server: %w", err)
		}
		return nil, errors.New("oauth callback server stopped before authorization completed")
	case <-cmdCtx.Done():
		return nil, cmdCtx.Err()
	}

	return c.exchangeCode(cmdCtx, code, redirectURI, verifier)
}

// shutdownCallbackServer closes the loopback listener and waits for the server
// goroutine to finish. The bound keeps a wedged in-flight callback from delaying
// the return; a shutdown error is irrelevant here because nothing is served any
// more.
func shutdownCallbackServer(server *http.Server) {
	shutdownCtx, cancel := context.WithTimeout(context.Background(), callbackShutdownTimeout)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		_ = server.Close()
	}
}

// Refresh exchanges a refresh token for a new access token. A rotated refresh
// token returned by the endpoint is adopted.
func (c *OAuthClient) Refresh(forceCtx context.Context, refreshToken string) (*cred.Token, error) {
	if refreshToken == "" {
		return nil, fmt.Errorf("%w: no refresh token stored", ErrAuthExpired)
	}
	form := url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {refreshToken},
		"client_id":     {c.cfg.ClientID},
	}
	if c.cfg.ClientSecret != "" {
		form.Set("client_secret", c.cfg.ClientSecret)
	}
	token, err := c.tokenRequest(forceCtx, form)
	if err != nil {
		return nil, err
	}
	if token.RefreshToken == "" {
		token.RefreshToken = refreshToken
	}
	c.checkGrantedScope(token.Scope)
	c.logger.Info("oauth access token refreshed", "expires_at", token.Expiry.UTC())
	return token, nil
}

// Revoke invalidates a token remotely. An `invalid_token` 400 means the token
// is already gone and is treated as success.
func (c *OAuthClient) Revoke(cmdCtx context.Context, token string) error {
	if token == "" {
		return nil
	}
	form := url.Values{"token": {token}}
	req, err := http.NewRequestWithContext(cmdCtx, http.MethodPost, c.cfg.Endpoints.RevokeURL, strings.NewReader(form.Encode()))
	if err != nil {
		return fmt.Errorf("build revoke request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("request token revoke: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxTokenResponseBytes))
	if err != nil {
		return fmt.Errorf("read token revoke response: %w", err)
	}
	if resp.StatusCode == http.StatusOK {
		c.logger.Info("oauth token revoked")
		return nil
	}
	if resp.StatusCode == http.StatusBadRequest && isInvalidTokenBody(body) {
		c.logger.Info("oauth token already invalid", "status", resp.StatusCode)
		return nil
	}
	return fmt.Errorf("revoke token: unexpected http status %d", resp.StatusCode)
}

// GeneratePKCE returns a 43 character base64url verifier and its S256
// challenge.
func GeneratePKCE() (verifier, challenge string, err error) {
	buf := make([]byte, pkceVerifierBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", "", fmt.Errorf("generate pkce verifier: %w", err)
	}
	verifier = base64.RawURLEncoding.EncodeToString(buf)
	sum := sha256.Sum256([]byte(verifier))
	return verifier, base64.RawURLEncoding.EncodeToString(sum[:]), nil
}

// OpenSystemBrowser opens rawURL with the platform's default browser.
func OpenSystemBrowser(rawURL string) error {
	var name string
	var args []string
	switch runtime.GOOS {
	case "darwin":
		name, args = "open", []string{rawURL}
	case "windows":
		name, args = "rundll32", []string{"url.dll,FileProtocolHandler", rawURL}
	default:
		name, args = "xdg-open", []string{rawURL}
	}
	cmd := exec.Command(name, args...)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start browser %s: %w", name, err)
	}
	go func() {
		_ = cmd.Wait()
	}()
	return nil
}

// authorizationURL builds the browser authorization request.
func (c *OAuthClient) authorizationURL(redirectURI, challenge, state string) (string, error) {
	parsed, err := url.Parse(c.cfg.Endpoints.AuthURL)
	if err != nil {
		return "", fmt.Errorf("parse oauth auth endpoint: %w", err)
	}
	query := parsed.Query()
	query.Set("client_id", c.cfg.ClientID)
	query.Set("redirect_uri", redirectURI)
	query.Set("response_type", "code")
	query.Set("scope", DriveFileScope)
	query.Set("access_type", "offline")
	query.Set("prompt", "consent")
	query.Set("state", state)
	query.Set("code_challenge", challenge)
	query.Set("code_challenge_method", "S256")
	parsed.RawQuery = query.Encode()
	return parsed.String(), nil
}

// exchangeCode trades an authorization code for a token.
func (c *OAuthClient) exchangeCode(cmdCtx context.Context, code, redirectURI, verifier string) (*cred.Token, error) {
	form := url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {redirectURI},
		"client_id":     {c.cfg.ClientID},
		"code_verifier": {verifier},
	}
	if c.cfg.ClientSecret != "" {
		form.Set("client_secret", c.cfg.ClientSecret)
	}
	token, err := c.tokenRequest(cmdCtx, form)
	if err != nil {
		return nil, err
	}
	c.checkGrantedScope(token.Scope)
	c.logger.Info("oauth login completed", "scope", token.Scope, "expires_at", token.Expiry.UTC())
	return token, nil
}

// checkGrantedScope warns when the endpoint answered with a scope set that does
// not contain drive.file. gsync does not fail the exchange over it: the token is
// valid and the grant may still work for the files the app creates, but every
// Drive call outside that scope would fail with 403, so the mismatch has to be
// visible instead of silent. An empty scope field is not treated as a mismatch
// because some endpoints omit it on refresh, where the original grant stands.
func (c *OAuthClient) checkGrantedScope(scope string) {
	if scope == "" {
		return
	}
	for _, granted := range strings.Fields(scope) {
		if granted == DriveFileScope {
			return
		}
	}
	c.logger.Warn("oauth token response does not grant the drive.file scope; Google Drive calls may fail with 403",
		"scope", scope)
}

// tokenRequest posts form to the token endpoint and decodes the response.
func (c *OAuthClient) tokenRequest(ctx context.Context, form url.Values) (*cred.Token, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.cfg.Endpoints.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, fmt.Errorf("build oauth token request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("request oauth token: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxTokenResponseBytes))
	if err != nil {
		return nil, fmt.Errorf("read oauth token response: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, classifyTokenError(resp.StatusCode, body)
	}

	var payload struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		TokenType    string `json:"token_type"`
		ExpiresIn    int64  `json:"expires_in"`
		Scope        string `json:"scope"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, fmt.Errorf("decode oauth token response: %w", err)
	}
	if payload.AccessToken == "" {
		return nil, errors.New("oauth token response missing access_token")
	}
	if payload.ExpiresIn <= 0 {
		// A zero/missing expires_in would make the credential look expired as soon
		// as it is cached, turning every request into another refresh.
		return nil, fmt.Errorf("%w: expires_in=%d", ErrUnusableTokenResponse, payload.ExpiresIn)
	}
	return &cred.Token{
		AccessToken:  payload.AccessToken,
		RefreshToken: payload.RefreshToken,
		TokenType:    payload.TokenType,
		Expiry:       c.clock().Add(time.Duration(payload.ExpiresIn) * time.Second),
		Scope:        payload.Scope,
	}, nil
}

// classifyTokenError maps OAuth error codes onto gsync errors without echoing
// any credential.
func classifyTokenError(status int, body []byte) error {
	var payload struct {
		Error       string `json:"error"`
		Description string `json:"error_description"`
	}
	_ = json.Unmarshal(body, &payload)
	switch payload.Error {
	case "invalid_grant", "invalid_token", "unauthorized_client":
		return fmt.Errorf("%w (oauth error: %s)", ErrAuthExpired, payload.Error)
	case "":
		return fmt.Errorf("oauth token endpoint returned http status %d", status)
	default:
		return fmt.Errorf("oauth token endpoint returned http status %d: %s", status, payload.Error)
	}
}

// isInvalidTokenBody reports Google's `{"error":"invalid_token"}` revoke reply.
// Only the decoded error code counts: a description that merely mentions
// invalid_token must not mask a real revoke failure.
func isInvalidTokenBody(body []byte) bool {
	var payload struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return false
	}
	return payload.Error == "invalid_token"
}

// randomState returns a base64url encoded 32 byte state value.
func randomState() (string, error) {
	buf := make([]byte, stateBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate oauth state: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// deliverResult hands one callback outcome to Login without ever blocking the
// HTTP handler.
func deliverResult(results chan<- callbackResult, res callbackResult) {
	select {
	case results <- res:
	default:
	}
}
