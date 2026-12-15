// Package auth implements the OAuth 2.0 desktop flow with PKCE against Google
// Drive, plus the managed access-token provider used by the transfer layer.
// Every endpoint is injectable so `go test` never reaches the network.
package auth

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
)

// DriveFileScope is the only OAuth scope gsync ever requests (spec §3.1).
const DriveFileScope = "https://www.googleapis.com/auth/drive.file"

// DefaultClientID and DefaultClientSecret are populated at build time via
// `-ldflags -X`; a credentials.json file takes precedence over them.
var (
	DefaultClientID     string
	DefaultClientSecret string
)

// Endpoints holds the three OAuth 2.0 endpoint URLs.
type Endpoints struct {
	AuthURL   string
	TokenURL  string
	RevokeURL string
}

// ClientConfig is the resolved OAuth client configuration.
type ClientConfig struct {
	ClientID     string
	ClientSecret string
	Endpoints    Endpoints
}

// DefaultEndpoints returns the Google production endpoints.
func DefaultEndpoints() Endpoints {
	return Endpoints{
		AuthURL:   "https://accounts.google.com/o/oauth2/v2/auth",
		TokenURL:  "https://oauth2.googleapis.com/token",
		RevokeURL: "https://oauth2.googleapis.com/revoke",
	}
}

// credentialsFile covers both supported credentials.json shapes: the Google
// Cloud Console `{"installed":{...}}` download and a flat
// `{"client_id":"...","client_secret":"..."}` file.
type credentialsFile struct {
	Installed *struct {
		ClientID     string `json:"client_id"`
		ClientSecret string `json:"client_secret"`
	} `json:"installed"`
	ClientID     string `json:"client_id"`
	ClientSecret string `json:"client_secret"`
}

// LoadClientConfig resolves the client credentials, preferring credentialsPath
// over the -ldflags defaults. A missing file is not an error.
func LoadClientConfig(credentialsPath string) (*ClientConfig, error) {
	cfg := &ClientConfig{
		ClientID:     DefaultClientID,
		ClientSecret: DefaultClientSecret,
		Endpoints:    DefaultEndpoints(),
	}

	if credentialsPath != "" {
		data, err := os.ReadFile(credentialsPath)
		switch {
		case err == nil:
			var parsed credentialsFile
			if err := json.Unmarshal(data, &parsed); err != nil {
				return nil, fmt.Errorf("parse credentials file %s: %w", credentialsPath, err)
			}
			clientID, clientSecret := parsed.ClientID, parsed.ClientSecret
			if parsed.Installed != nil && parsed.Installed.ClientID != "" {
				clientID, clientSecret = parsed.Installed.ClientID, parsed.Installed.ClientSecret
			}
			if clientID != "" {
				cfg.ClientID = clientID
				cfg.ClientSecret = clientSecret
			}
		case errors.Is(err, os.ErrNotExist):
			// Fall back to the compiled-in defaults.
		default:
			return nil, fmt.Errorf("read credentials file %s: %w", credentialsPath, err)
		}
	}

	if cfg.ClientID == "" {
		return nil, ErrMissingClientID
	}
	return cfg, nil
}
