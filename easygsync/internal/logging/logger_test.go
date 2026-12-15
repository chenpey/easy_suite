package logging

import (
	"bytes"
	"errors"
	"log/slog"
	"net/url"
	"strings"
	"testing"
)

func TestRedactingHandlerRedactsSensitiveKeys(t *testing.T) {
	const (
		accessToken  = "fake-access-token-0001"
		refreshToken = "fake-refresh-token-0002"
		clientSecret = "SUPERSECRETCLIENTSECRET"
		masterKey    = "SUPERSECRETMASTERKEY"
		passphrase   = "SUPERSECRETPASSPHRASE"
		password     = "SUPERSECRETPASSWORD"
	)

	var buf bytes.Buffer
	logger := NewLogger(&buf, slog.LevelDebug)
	logger.Info("authorising",
		"access_token", accessToken,
		"refresh_token", refreshToken,
		"client_secret", clientSecret,
		"GSYNC_MASTER_KEY", masterKey,
		"passphrase", passphrase,
		"password", password,
		"Authorization", "Bearer "+accessToken,
		"rel_path", "docs/report.txt",
	)

	out := buf.String()
	for _, secret := range []string{accessToken, refreshToken, clientSecret, masterKey, passphrase, password} {
		if strings.Contains(out, secret) {
			t.Errorf("log output leaked secret %q: %s", secret, out)
		}
	}
	if got := strings.Count(out, redactedMarker); got != 7 {
		t.Errorf("redaction marker count = %d, want 7; output: %s", got, out)
	}
	if !strings.Contains(out, "docs/report.txt") {
		t.Errorf("non-sensitive attributes must survive redaction: %s", out)
	}
}

func TestRedactingHandlerRedactsURLValuesAndGroups(t *testing.T) {
	var buf bytes.Buffer
	logger := NewLogger(&buf, slog.LevelDebug).With("session", slog.GroupValue(
		slog.String("token", "GROUPEDTOKEN"),
		slog.String("url", "https://example.test/callback?code=AUTHCODE&state=xyz"),
	))
	logger.Info("callback")

	out := buf.String()
	for _, secret := range []string{"GROUPEDTOKEN", "AUTHCODE"} {
		if strings.Contains(out, secret) {
			t.Errorf("log output leaked %q: %s", secret, out)
		}
	}
	if !strings.Contains(out, "state=xyz") {
		t.Errorf("non-sensitive query parameters must survive: %s", out)
	}
}

const (
	fakeAccessToken  = "fake-access-token-0003"
	fakeRefreshToken = "fake-refresh-token-0004"
	fakeUploadID     = "fake-upload-id-0005"
)

// TestRedactingHandlerRedactsErrorValues covers the transport-error leak: a
// *url.Error renders the resumable session URI it failed on, upload_id
// included, and slog stores an error attribute as slog.KindAny.
func TestRedactingHandlerRedactsErrorValues(t *testing.T) {
	var buf bytes.Buffer
	logger := NewLogger(&buf, slog.LevelDebug)
	logger.Error("drive: transfer failed", "error", &url.Error{
		Op:  "Put",
		URL: "https://example.test/upload?uploadType=resumable&upload_id=" + fakeUploadID,
		Err: errors.New("broken pipe"),
	})

	out := buf.String()
	if strings.Contains(out, fakeUploadID) {
		t.Fatalf("log output leaked the resumable upload id: %s", out)
	}
	if !strings.Contains(out, redactedMarker) {
		t.Fatalf("log output carries no redaction marker: %s", out)
	}
	if !strings.Contains(out, "broken pipe") {
		t.Fatalf("log output lost the underlying failure reason: %s", out)
	}
}

func TestSanitizeURL(t *testing.T) {
	tests := []struct {
		name        string
		in          string
		mustNotHave []string
		mustHave    []string
	}{
		{
			name:        "oauth callback code",
			in:          "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&code=SECRETCODE&scope=drive.file",
			mustNotHave: []string{"SECRETCODE"},
			mustHave:    []string{"client_id=abc", "scope=drive.file"},
		},
		{
			name:        "access and refresh tokens",
			in:          "https://example.test/token?access_token=" + fakeAccessToken + "&refresh_token=" + fakeRefreshToken,
			mustNotHave: []string{fakeAccessToken, fakeRefreshToken},
			mustHave:    []string{"REDACTED"},
		},
		{
			name:        "url without sensitive parameters is untouched",
			in:          "https://example.test/drive/v3/files?pageSize=1000&spaces=drive",
			mustHave:    []string{"pageSize=1000", "spaces=drive"},
			mustNotHave: nil,
		},
		{
			name:        "upload session id",
			in:          "https://example.test/upload?uploadType=resumable&upload_id=" + fakeUploadID,
			mustNotHave: []string{fakeUploadID},
			mustHave:    []string{"uploadType=resumable"},
		},
		{
			name:     "plain text is untouched",
			in:       "docs/report.txt",
			mustHave: []string{"docs/report.txt"},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := SanitizeURL(test.in)
			for _, secret := range test.mustNotHave {
				if strings.Contains(got, secret) {
					t.Errorf("SanitizeURL(%q) = %q, must not contain %q", test.in, got, secret)
				}
			}
			for _, want := range test.mustHave {
				if !strings.Contains(got, want) {
					t.Errorf("SanitizeURL(%q) = %q, must contain %q", test.in, got, want)
				}
			}
		})
	}
}

// TestSanitizeURLOnUnparsableInput covers error messages that embed a URL: the
// whole string is not a URL, so url.Parse fails and the credentials still must
// not survive.
func TestSanitizeURLOnUnparsableInput(t *testing.T) {
	tests := []struct {
		name        string
		in          string
		mustNotHave []string
	}{
		{
			name:        "url.Error text with an upload id",
			in:          `Put "https://example.test/upload?uploadType=resumable&upload_id=` + fakeUploadID + `": connection reset`,
			mustNotHave: []string{fakeUploadID},
		},
		{
			name:        "oauth code in surrounding prose",
			in:          "callback failed for https://example.test/oauth?code=SECRETCODE&state=xyz (timeout)",
			mustNotHave: []string{"SECRETCODE"},
		},
		{
			name:        "access token in a malformed percent escape",
			in:          "GET https://example.test/x?access_token=" + fakeAccessToken + "&q=%zz: invalid URL escape",
			mustNotHave: []string{fakeAccessToken},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := SanitizeURL(test.in)
			for _, secret := range test.mustNotHave {
				if strings.Contains(got, secret) {
					t.Fatalf("SanitizeURL(%q) = %q, must not contain %q", test.in, got, secret)
				}
			}
			if !strings.Contains(got, redactedMarker) {
				t.Fatalf("SanitizeURL(%q) = %q, want a redaction marker", test.in, got)
			}
		})
	}
}

func TestParseLevel(t *testing.T) {
	tests := map[string]slog.Level{
		"debug":   slog.LevelDebug,
		"DEBUG":   slog.LevelDebug,
		"info":    slog.LevelInfo,
		"":        slog.LevelInfo,
		"verbose": slog.LevelInfo,
		"warn":    slog.LevelWarn,
		"warning": slog.LevelWarn,
		"error":   slog.LevelError,
		" Error ": slog.LevelError,
	}
	for in, want := range tests {
		if got := ParseLevel(in); got != want {
			t.Errorf("ParseLevel(%q) = %v, want %v", in, got, want)
		}
	}
}

func TestNewLoggerHonoursLevel(t *testing.T) {
	var buf bytes.Buffer
	logger := NewLogger(&buf, slog.LevelWarn)
	logger.Info("suppressed")
	logger.Warn("emitted")

	out := buf.String()
	if strings.Contains(out, "suppressed") {
		t.Errorf("info record must be filtered at warn level: %s", out)
	}
	if !strings.Contains(out, "emitted") {
		t.Errorf("warn record must be emitted: %s", out)
	}
}

// TestRedactingHandlerCaseInsensitiveKeys covers the case-insensitive match: a
// query parameter spelled ?Token= or ?CODE= is as sensitive as the canonical
// lower-case spelling, and the new exact key "key" is redacted without catching
// credential-free keys such as keyword.
func TestRedactingHandlerCaseInsensitiveKeys(t *testing.T) {
	const (
		mixedCaseToken = "MIXEDCASETOKENSECRET"
		mixedCaseCode  = "MIXEDCASECODESECRET"
		bareKey        = "BAREKEYSECRET"
		apiKey         = "APIKEYSECRET"
		privateKey     = "PRIVATEKEYSECRET"
	)

	var buf bytes.Buffer
	logger := NewLogger(&buf, slog.LevelDebug)
	logger.Info("mixed case",
		"url", "https://example.test/cb?Token="+mixedCaseToken+"&CODE="+mixedCaseCode+"&state=xyz",
		"key", bareKey,
		"api_key", apiKey,
		"private_key", privateKey,
		"keyword", "harmless",
	)

	out := buf.String()
	for _, secret := range []string{mixedCaseToken, mixedCaseCode, bareKey, apiKey, privateKey} {
		if strings.Contains(out, secret) {
			t.Errorf("log output leaked %q: %s", secret, out)
		}
	}
	if !strings.Contains(out, "state=xyz") {
		t.Errorf("non-sensitive query parameter must survive: %s", out)
	}
	if !strings.Contains(out, "harmless") {
		t.Errorf("a key merely containing \"key\" must survive (keyword): %s", out)
	}
}

// TestRedactingHandlerRedactsMessage covers the message body: slog leaves the
// message untouched unless the handler scrubs it, and a message that formats a
// secret is the easiest way for one to reach a log sink.
func TestRedactingHandlerRedactsMessage(t *testing.T) {
	const (
		secret   = "MESSAGESECRET"
		uploadID = "MESSAGEUPLOADID"
	)

	var buf bytes.Buffer
	logger := NewLogger(&buf, slog.LevelDebug)
	logger.Info("token exchange failed for client_secret=" + secret + " while posting https://example.test/upload?upload_id=" + uploadID)

	out := buf.String()
	for _, leaked := range []string{secret, uploadID} {
		if strings.Contains(out, leaked) {
			t.Fatalf("log message leaked %q: %s", leaked, out)
		}
	}
	if !strings.Contains(out, redactedMarker) {
		t.Fatalf("log message carries no redaction marker: %s", out)
	}
	if !strings.Contains(out, "token exchange failed for") {
		t.Fatalf("redaction destroyed the message text: %s", out)
	}
}

// TestSanitizeTextRuneSafety covers the byte-offset trap: "İ" lower-cases to two
// runes, so a scrubber that slices the original string with offsets taken from a
// lower-cased copy panics or corrupts the text. Offsets now come from the
// original string only.
func TestSanitizeTextRuneSafety(t *testing.T) {
	scrubCases := []struct {
		name        string
		in          string
		mustNotHave []string
		mustHave    []string
	}{
		{
			name:        "dotted capital I before the pair",
			in:          "İİİ client_secret=" + fakeAccessToken + " 备份失败",
			mustNotHave: []string{fakeAccessToken},
			mustHave:    []string{"İİİ", "备份失败"},
		},
		{
			name:        "dotted capital I inside the value",
			in:          "?code=İ" + fakeUploadID + "İ done",
			mustNotHave: []string{fakeUploadID},
			mustHave:    []string{"done"},
		},
		{
			name:        "multi-byte text after the pair",
			in:          "?upload_id=" + fakeUploadID + " 备份失败",
			mustNotHave: []string{fakeUploadID},
			mustHave:    []string{"备份失败"},
		},
	}
	for _, testCase := range scrubCases {
		t.Run("text/"+testCase.name, func(t *testing.T) {
			assertSanitized(t, sanitizeText(testCase.in), testCase.mustNotHave, testCase.mustHave)
		})
	}

	urlCases := []struct {
		name        string
		in          string
		mustNotHave []string
		mustHave    []string
	}{
		{
			// An unparsable URL takes the in-place scrub path.
			name:        "error text with a bad escape",
			in:          "İİİ Put https://example.test/cb?Token=" + fakeAccessToken + "&Code=%zz",
			mustNotHave: []string{fakeAccessToken},
			mustHave:    []string{"İİİ"},
		},
		{
			name:        "multi-byte path stays readable",
			in:          "https://example.test/备份?Token=" + fakeAccessToken,
			mustNotHave: []string{fakeAccessToken},
			mustHave:    []string{"%E5%A4%87%E4%BB%BD"},
		},
	}
	for _, testCase := range urlCases {
		t.Run("url/"+testCase.name, func(t *testing.T) {
			assertSanitized(t, SanitizeURL(testCase.in), testCase.mustNotHave, testCase.mustHave)
		})
	}
}

// assertSanitized checks one scrubbed string against the values that must be gone
// and the text that must have survived.
func assertSanitized(t *testing.T, got string, mustNotHave, mustHave []string) {
	t.Helper()
	for _, secret := range mustNotHave {
		if strings.Contains(got, secret) {
			t.Errorf("sanitised %q still contains %q", got, secret)
		}
	}
	for _, want := range mustHave {
		if !strings.Contains(got, want) {
			t.Errorf("sanitised %q lost %q", got, want)
		}
	}
}
