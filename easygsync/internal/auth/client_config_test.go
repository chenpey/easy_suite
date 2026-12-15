package auth

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestLoadClientConfigPrefersCredentialsFile covers §4.5: credentials.json wins
// over -ldflags, in both the Google `installed` shape and the flat shape.
func TestLoadClientConfigPrefersCredentialsFile(t *testing.T) {
	withLDFlags(t, "ldflag-id", "ldflag-secret")

	cases := []struct {
		name       string
		content    string
		wantID     string
		wantSecret string
	}{
		{
			name:       "installed_format",
			content:    `{"installed":{"client_id":"installed-id","client_secret":"installed-secret","auth_uri":"https://accounts.google.com/o/oauth2/v2/auth","token_uri":"https://oauth2.googleapis.com/token"}}`,
			wantID:     "installed-id",
			wantSecret: "installed-secret",
		},
		{
			name:       "flat_format",
			content:    `{"client_id":"flat-id","client_secret":"flat-secret"}`,
			wantID:     "flat-id",
			wantSecret: "flat-secret",
		},
		{
			name:       "empty_file_falls_back",
			content:    `{}`,
			wantID:     "ldflag-id",
			wantSecret: "ldflag-secret",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "credentials.json")
			if err := os.WriteFile(path, []byte(tc.content), 0o600); err != nil {
				t.Fatalf("write credentials file: %v", err)
			}
			cfg, err := LoadClientConfig(path)
			if err != nil {
				t.Fatalf("LoadClientConfig: %v", err)
			}
			if cfg.ClientID != tc.wantID {
				t.Errorf("ClientID = %q, want %q", cfg.ClientID, tc.wantID)
			}
			if cfg.ClientSecret != tc.wantSecret {
				t.Errorf("ClientSecret = %q, want %q", cfg.ClientSecret, tc.wantSecret)
			}
			if cfg.Endpoints != DefaultEndpoints() {
				t.Errorf("Endpoints = %+v, want %+v", cfg.Endpoints, DefaultEndpoints())
			}
		})
	}
}

// TestLoadClientConfigLDflagsFallback covers the compiled-in credential path.
func TestLoadClientConfigLDflagsFallback(t *testing.T) {
	withLDFlags(t, "ldflag-id", "ldflag-secret")
	missing := filepath.Join(t.TempDir(), "credentials.json")

	cfg, err := LoadClientConfig(missing)
	if err != nil {
		t.Fatalf("LoadClientConfig: %v", err)
	}
	if cfg.ClientID != "ldflag-id" || cfg.ClientSecret != "ldflag-secret" {
		t.Errorf("cfg = %+v, want ldflags defaults", cfg)
	}
}

// TestLoadClientConfigMissingClientID covers the exit-code-4 error path.
func TestLoadClientConfigMissingClientID(t *testing.T) {
	withLDFlags(t, "", "")
	path := filepath.Join(t.TempDir(), "credentials.json")
	_, err := LoadClientConfig(path)
	if !errors.Is(err, ErrMissingClientID) {
		t.Fatalf("LoadClientConfig error = %v, want ErrMissingClientID", err)
	}
	if !strings.Contains(err.Error(), path) {
		t.Errorf("LoadClientConfig error = %q, want it to name %s", err, path)
	}

	if err := os.WriteFile(path, []byte(`{}`), 0o600); err != nil {
		t.Fatalf("write empty credentials file: %v", err)
	}
	if _, err := LoadClientConfig(path); !errors.Is(err, ErrMissingClientID) || !strings.Contains(err.Error(), "no client_id") {
		t.Fatalf("LoadClientConfig on empty credentials = %v, want ErrMissingClientID naming the missing field", err)
	}
}

// TestLoadClientConfigInvalidJSON reports a corrupt credentials file instead of
// silently falling back.
func TestLoadClientConfigInvalidJSON(t *testing.T) {
	withLDFlags(t, "ldflag-id", "")
	path := filepath.Join(t.TempDir(), "credentials.json")
	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatalf("write credentials file: %v", err)
	}
	if _, err := LoadClientConfig(path); err == nil {
		t.Fatal("LoadClientConfig accepted an invalid credentials file")
	}
}

// TestDefaultEndpoints locks the production OAuth endpoints.
func TestDefaultEndpoints(t *testing.T) {
	endpoints := DefaultEndpoints()
	if endpoints.AuthURL != "https://accounts.google.com/o/oauth2/v2/auth" {
		t.Errorf("AuthURL = %q", endpoints.AuthURL)
	}
	if endpoints.TokenURL != "https://oauth2.googleapis.com/token" {
		t.Errorf("TokenURL = %q", endpoints.TokenURL)
	}
	if endpoints.RevokeURL != "https://oauth2.googleapis.com/revoke" {
		t.Errorf("RevokeURL = %q", endpoints.RevokeURL)
	}
	if DriveFileScope != "https://www.googleapis.com/auth/drive.file" {
		t.Errorf("DriveFileScope = %q", DriveFileScope)
	}
}

// withLDFlags sets the -ldflags injectable defaults for one test.
func withLDFlags(t *testing.T, clientID, clientSecret string) {
	t.Helper()
	previousID, previousSecret := DefaultClientID, DefaultClientSecret
	DefaultClientID, DefaultClientSecret = clientID, clientSecret
	t.Cleanup(func() {
		DefaultClientID, DefaultClientSecret = previousID, previousSecret
	})
}
