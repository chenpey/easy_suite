// Package cred stores OAuth credentials with a tiered backend: the OS keyring
// is preferred, and an Argon2id derived AES-256-GCM encrypted file
// (token.enc) is the headless fallback described by spec §3.2.
package cred

import (
	"errors"
	"time"
)

const (
	// KeyringService is the service name used for the OS keyring entry.
	KeyringService = "gsync"
	// KeyringUser is the user name used for the OS keyring entry.
	KeyringUser = "google-drive-token"

	// MasterKeyEnv names the environment variable holding the headless master
	// key for token.enc.
	MasterKeyEnv = "GSYNC_MASTER_KEY"
)

var (
	// ErrTokenNotFound reports that no stored credential exists.
	ErrTokenNotFound = errors.New("token not found")
	// ErrKeyringUnavailable reports that the OS keyring cannot be used.
	ErrKeyringUnavailable = errors.New("os keyring unavailable")
	// ErrMasterKeyRequired reports that token.enc needs a master key and no
	// non-interactive source is available.
	ErrMasterKeyRequired = errors.New("master key required for encrypted token file")
	// ErrDecryptFailed reports a wrong master key or a tampered token.enc.
	ErrDecryptFailed = errors.New("failed to decrypt token file")
	// ErrInsecurePerms reports token.enc permissions that expose it to other
	// local users.
	ErrInsecurePerms = errors.New("token file permissions too open; require 0600")
)

// Token is the persisted OAuth credential.
type Token struct {
	AccessToken  string    `json:"access_token"`
	RefreshToken string    `json:"refresh_token"`
	TokenType    string    `json:"token_type"`
	Expiry       time.Time `json:"expiry"`
	Scope        string    `json:"scope"`
}

// BackendKind identifies the storage backend that holds the credential.
type BackendKind string

const (
	// BackendKeyring means the credential lives in the OS keyring.
	BackendKeyring BackendKind = "keyring"
	// BackendFile means the credential lives in the encrypted token.enc file.
	BackendFile BackendKind = "file"
	// BackendNone means no credential is stored anywhere.
	BackendNone BackendKind = "none"
)

// StatusInfo is the offline credential status reported by `gsync status`. It is
// produced without any keyring or terminal interaction that could block.
type StatusInfo struct {
	LoggedIn bool
	Backend  BackendKind
	Locked   bool // token.enc exists but no master key is available yet
}

// Keyring abstracts the OS keyring so tests never touch the real keychain.
type Keyring interface {
	Get(service, user string) (string, error)
	Set(service, user, secret string) error
	Delete(service, user string) error
}

// PassphraseProvider supplies the token.enc master key. GetPassphrase(true)
// asks for a confirmation; implementations must never block on a terminal when
// stdin is not interactive.
type PassphraseProvider interface {
	GetPassphrase(confirm bool) (string, error)
}
