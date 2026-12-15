package cli

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/zalando/go-keyring"

	"github.com/chenpey/easy_suite/easygsync/internal/auth"
	"github.com/chenpey/easy_suite/easygsync/internal/cred"
)

// TestLoginPKCEStoresToken covers AC-18 item 1: the printed authorization URL
// carries the PKCE S256 challenge and the drive.file scope, and the exchanged
// token lands in the keyring.
func TestLoginPKCEStoresToken(t *testing.T) {
	h := newHarness(t)
	h.writeCredentials("test-client-id", "test-client-secret")
	h.oauth.access = "access-token-login"
	h.oauth.refresh = "refresh-token-login"

	if code := h.execute("login"); code != exitSuccess {
		t.Fatalf("login exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	if !strings.Contains(h.stdout.String(), "Open this URL in a browser") {
		t.Fatalf("login stdout %q does not print the authorization URL", h.stdout)
	}
	if !strings.Contains(h.stdout.String(), "logged in (credential backend: keyring)") {
		t.Fatalf("login stdout %q does not report the backend", h.stdout)
	}
	authURL := h.oauth.authURL()
	for _, want := range []string{
		"code_challenge_method=S256",
		"scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive.file",
		"client_id=test-client-id",
	} {
		if !strings.Contains(authURL, want) {
			t.Fatalf("authorization URL %q is missing %q", authURL, want)
		}
	}
	if got := h.oauth.tokenCallCount(); got != 1 {
		t.Fatalf("token endpoint calls = %d, want 1", got)
	}
	if got := h.keyring.writeCount(); got != 1 {
		t.Fatalf("keyring writes = %d, want 1", got)
	}
	stored, ok := h.keyring.stored(cred.KeyringService, cred.KeyringUser)
	if !ok {
		t.Fatalf("login did not store a credential in the keyring")
	}
	if !strings.Contains(stored, "access-token-login") || !strings.Contains(stored, "refresh-token-login") {
		t.Fatalf("keyring credential %q does not hold the exchanged tokens", stored)
	}
}

// TestLoginWithoutBrowserStillSucceeds covers the degraded path: a failed
// browser launch is not fatal because the URL was already printed.
func TestLoginWithoutBrowserStillSucceeds(t *testing.T) {
	h := newHarness(t)
	h.writeCredentials("test-client-id", "test-client-secret")
	h.app.BrowserOpener = h.oauth.failBrowser

	if code := h.execute("login"); code != exitSuccess {
		t.Fatalf("login exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	if !strings.Contains(h.stdout.String(), "Open this URL in a browser") {
		t.Fatalf("login stdout %q does not print the authorization URL", h.stdout)
	}
	if !strings.Contains(h.stdout.String(), "Could not open a browser automatically") {
		t.Fatalf("login stdout %q does not explain the manual fallback", h.stdout)
	}
}

// TestLoginMissingClientID reports exit code 4 when neither credentials.json nor
// the build-time defaults carry a client_id.
func TestLoginMissingClientID(t *testing.T) {
	h := newHarness(t)

	if code := h.execute("login"); code != exitAuth {
		t.Fatalf("login exit code = %d, want 4 (stderr: %s)", code, h.stderr)
	}
	if !strings.Contains(h.stderr.String(), "client_id") {
		t.Fatalf("login stderr %q does not mention the missing client_id", h.stderr)
	}
}

// TestLogoutRevokesAndClears covers AC-18 item 2: the refresh token is revoked
// and both credential backends are cleared, including on a headless host whose
// keyring cannot be reached at all.
func TestLogoutRevokesAndClears(t *testing.T) {
	t.Run("both backends", func(t *testing.T) {
		h := newHarness(t)
		h.writeCredentials("test-client-id", "test-client-secret")
		h.seedToken("access-token-logout", "refresh-token-logout")
		h.writeTokenFile("stale-token-file")

		if code := h.execute("logout"); code != exitSuccess {
			t.Fatalf("logout exit code = %d, want 0 (stderr: %s)", code, h.stderr)
		}
		if h.oauth.revokes != 1 {
			t.Fatalf("revoke calls = %d, want 1", h.oauth.revokes)
		}
		if h.oauth.revokedToken != "refresh-token-logout" {
			t.Fatalf("revoked token = %q, want the refresh token", h.oauth.revokedToken)
		}
		if _, ok := h.keyring.stored(cred.KeyringService, cred.KeyringUser); ok {
			t.Fatalf("logout left the keyring credential in place")
		}
		if got := h.keyring.deleteCount(); got == 0 {
			t.Fatalf("logout never called the keyring Delete")
		}
		if _, err := os.Stat(h.app.Dirs.TokenFile()); !os.IsNotExist(err) {
			t.Fatalf("logout left token.enc in place (stat err = %v)", err)
		}
		if !strings.Contains(h.stdout.String(), "logged out") {
			t.Fatalf("logout stdout %q does not confirm the logout", h.stdout)
		}
	})

	// A headless Linux host has no D-Bus/Secret Service: the production
	// cred.OSKeyring reports ErrKeyringUnavailable and logout must still clear
	// token.enc and exit 0 instead of surfacing a platform error.
	t.Run("keyring unavailable", func(t *testing.T) {
		keyring.MockInitWithError(errors.New("dbus connection refused"))
		t.Cleanup(keyring.MockInit)

		h := newHarness(t)
		h.app.Keyring = cred.OSKeyring{}
		h.writeCredentials("test-client-id", "test-client-secret")
		h.writeTokenFile("not an encrypted token")

		if code := h.execute("logout"); code != exitSuccess {
			t.Fatalf("logout exit code = %d, want 0 (stderr: %s)", code, h.stderr)
		}
		if !strings.Contains(h.stdout.String(), "logged out") {
			t.Fatalf("logout stdout %q does not confirm the logout", h.stdout)
		}
		if _, err := os.Stat(h.app.Dirs.TokenFile()); !os.IsNotExist(err) {
			t.Fatalf("logout left token.enc in place (stat err = %v)", err)
		}
		if h.oauth.revokes != 0 {
			t.Fatalf("revoke calls = %d, want 0 without a readable credential", h.oauth.revokes)
		}
	})
}

// TestLogoutUnconfirmedRevocationStillClearsLocal covers the network failure
// contract: the local credential is removed, the operator is warned and the
// command fails with exit code 1.
func TestLogoutUnconfirmedRevocationStillClearsLocal(t *testing.T) {
	h := newHarness(t)
	h.writeCredentials("test-client-id", "test-client-secret")
	h.seedToken("access-token-logout", "refresh-token-logout")
	h.oauth.revokeStatus = 503

	if code := h.execute("logout"); code != exitFailure {
		t.Fatalf("logout exit code = %d, want 1", code)
	}
	if !strings.Contains(h.stderr.String(), "remote revocation is unconfirmed") {
		t.Fatalf("logout stderr %q does not warn about the unconfirmed revocation", h.stderr)
	}
	if _, ok := h.keyring.stored(cred.KeyringService, cred.KeyringUser); ok {
		t.Fatalf("logout kept the keyring credential after a failed revocation")
	}
}

// TestLogRedaction covers AC-18 item 3 at the CLI boundary: neither the emitted
// logs nor the command output may contain a token or the client secret.
func TestLogRedaction(t *testing.T) {
	const (
		accessToken  = "access-token-that-must-not-leak"
		refreshToken = "refresh-token-that-must-not-leak"
		clientSecret = "client-secret-that-must-not-leak"
	)
	h := newHarness(t)
	h.writeCredentials("test-client-id", clientSecret)
	h.oauth.access = accessToken
	h.oauth.refresh = refreshToken

	if code := h.execute("login"); code != exitSuccess {
		t.Fatalf("login exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}

	// A rejected credential logs the whole failure path, which is exactly where
	// a secret would leak if it were ever formatted into a record.
	h.writeLocalFile(h.localDir(), "notes.txt", "hello")
	h.writeConfig(syncConfigOptions{jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups"}.render())
	h.drive.setUnauthorized(true)
	h.oauth.tokenStatus = 400
	h.oauth.tokenError = "invalid_grant"
	h.stderr.Reset()
	if code := h.execute("run"); code != exitAuth {
		t.Fatalf("run exit code = %d, want 4 (stderr: %s)", code, h.stderr)
	}
	if h.logs.Len() == 0 {
		t.Fatalf("no log records were produced, the redaction assertion would be vacuous")
	}

	for _, secret := range []string{accessToken, refreshToken, clientSecret} {
		for name, buffer := range map[string]string{
			"logs":   h.logs.String(),
			"stdout": h.stdout.String(),
			"stderr": h.stderr.String(),
		} {
			if strings.Contains(buffer, secret) {
				t.Fatalf("%s contains the plaintext secret %q:\n%s", name, secret, buffer)
			}
		}
	}
}

// TestLogoutWithoutCredentialsFile covers the revoke path that must not depend on
// credentials.json: Google's /revoke endpoint takes the token alone, so a host
// that only kept token.enc can still revoke and clear.
func TestLogoutWithoutCredentialsFile(t *testing.T) {
	h := newHarness(t)
	const masterKey = "{{SECRET_vdnwq4ad}}"
	h.passphrase.value = masterKey

	raw, err := json.Marshal(cred.Token{
		AccessToken:  "access-token-logout",
		RefreshToken: "refresh-token-logout",
		TokenType:    "Bearer",
		Expiry:       time.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatalf("marshal token: %v", err)
	}
	blob, err := cred.EncryptTokenBlob(raw, masterKey)
	if err != nil {
		t.Fatalf("encrypt token: %v", err)
	}
	h.writeTokenFile(string(blob))
	if _, err := os.Stat(h.app.Dirs.CredentialsFile()); !os.IsNotExist(err) {
		t.Fatalf("the harness wrote credentials.json unexpectedly (stat err = %v)", err)
	}

	if code := h.execute("logout"); code != exitSuccess {
		t.Fatalf("logout exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	if h.oauth.revokes != 1 {
		t.Fatalf("revoke calls = %d, want 1 without credentials.json", h.oauth.revokes)
	}
	if h.oauth.revokedToken != "refresh-token-logout" {
		t.Fatalf("revoked token = %q, want the refresh token", h.oauth.revokedToken)
	}
	if _, err := os.Stat(h.app.Dirs.TokenFile()); !os.IsNotExist(err) {
		t.Fatalf("logout left token.enc in place (stat err = %v)", err)
	}
	if !strings.Contains(h.stdout.String(), "logged out (credential backend: file)") {
		t.Fatalf("logout stdout %q does not confirm the file backend", h.stdout)
	}
}

// TestLogoutAlreadyInvalidTokenIsIdempotent covers the deleted/already revoked
// credential: Google answers `400 {"error":"invalid_token"}`, which is success.
func TestLogoutAlreadyInvalidTokenIsIdempotent(t *testing.T) {
	h := newHarness(t)
	h.seedToken("access-token-logout", "refresh-token-logout")
	h.oauth.revokeStatus = 400
	h.oauth.revokeBody = `{"error":"invalid_token"}`

	if code := h.execute("logout"); code != exitSuccess {
		t.Fatalf("logout exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	if h.oauth.revokes != 1 {
		t.Fatalf("revoke calls = %d, want 1", h.oauth.revokes)
	}
	if _, ok := h.keyring.stored(cred.KeyringService, cred.KeyringUser); ok {
		t.Fatalf("logout kept the keyring credential")
	}
}

// TestLogoutWithoutStoredToken exits 0 with a hint instead of failing: there is
// nothing to revoke and nothing left to clean up.
func TestLogoutWithoutStoredToken(t *testing.T) {
	h := newHarness(t)

	if code := h.execute("logout"); code != exitSuccess {
		t.Fatalf("logout exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	if h.oauth.revokes != 0 {
		t.Fatalf("revoke calls = %d, want 0 without a stored token", h.oauth.revokes)
	}
	if !strings.Contains(h.stdout.String(), "not logged in") {
		t.Fatalf("logout stdout %q does not say that nothing was stored", h.stdout)
	}
}

// TestLogoutNetworkFailureStillClearsLocal covers the unreachable-endpoint case:
// the local credential is removed, the operator is told the revocation is
// unconfirmed and the command exits 1.
func TestLogoutNetworkFailureStillClearsLocal(t *testing.T) {
	h := newHarness(t)
	h.seedToken("access-token-logout", "refresh-token-logout")
	h.app.Endpoints = auth.Endpoints{
		AuthURL:   h.oauth.endpoints().AuthURL,
		TokenURL:  h.oauth.endpoints().TokenURL,
		RevokeURL: "http://127.0.0.1:1/revoke",
	}

	if code := h.execute("logout"); code != exitFailure {
		t.Fatalf("logout exit code = %d, want 1 (stderr: %s)", code, h.stderr)
	}
	if !strings.Contains(h.stderr.String(), "remote revocation is unconfirmed") {
		t.Fatalf("logout stderr %q does not warn about the unconfirmed revocation", h.stderr)
	}
	if _, ok := h.keyring.stored(cred.KeyringService, cred.KeyringUser); ok {
		t.Fatalf("logout kept the keyring credential after a network failure")
	}
}
