package cred

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/zalando/go-keyring"
	"golang.org/x/term"
)

const (
	// tokenFileMode and tokenDirMode are the only permissions token.enc and its
	// directory may carry: the encrypted blob is still a credential.
	tokenFileMode = 0o600
	tokenDirMode  = 0o700

	// maxTokenFileBytes bounds the bytes read from token.enc, so a corrupted or
	// hostile file cannot exhaust memory before decryption even starts.
	maxTokenFileBytes = 1 << 20

	tempFilePattern = ".token.enc-*"
)

// OSKeyring is the Keyring backed by the platform secret store.
type OSKeyring struct{}

// Get reads the stored secret.
func (OSKeyring) Get(service, user string) (string, error) {
	secret, err := keyring.Get(service, user)
	if err != nil {
		return "", mapKeyringError(err)
	}
	return secret, nil
}

// Set stores the secret.
func (OSKeyring) Set(service, user, secret string) error {
	return mapKeyringError(keyring.Set(service, user, secret))
}

// Delete removes the stored secret.
func (OSKeyring) Delete(service, user string) error {
	return mapKeyringError(keyring.Delete(service, user))
}

// mapKeyringError turns an empty keyring into ErrTokenNotFound and every other
// platform failure into ErrKeyringUnavailable, which is what lets Load, Save and
// Delete fall back to token.enc on a headless host.
func mapKeyringError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, keyring.ErrNotFound) {
		return fmt.Errorf("%w: %v", ErrTokenNotFound, err)
	}
	return fmt.Errorf("%w: %v", ErrKeyringUnavailable, err)
}

// EnvOrTTYPassphrase resolves the token.enc master key from GSYNC_MASTER_KEY and
// only prompts on an interactive terminal. Getenv and Stderr may be nil, in
// which case os.Getenv and os.Stderr are used.
type EnvOrTTYPassphrase struct {
	Getenv func(string) string
	Stdin  *os.File
	Stderr io.Writer
}

// MasterKeyAvailable reports whether a non-interactive master key is configured,
// so `gsync status` can say "locked" without ever prompting.
func (p *EnvOrTTYPassphrase) MasterKeyAvailable() bool {
	return strings.TrimSpace(p.lookupEnv(MasterKeyEnv)) != ""
}

// GetPassphrase returns GSYNC_MASTER_KEY when it is set and otherwise prompts on
// an interactive terminal. Without a terminal it reports ErrMasterKeyRequired
// instead of blocking a daemon or a cron job.
func (p *EnvOrTTYPassphrase) GetPassphrase(confirm bool) (string, error) {
	if key := strings.TrimSpace(p.lookupEnv(MasterKeyEnv)); key != "" {
		return key, nil
	}
	if p.Stdin == nil || !term.IsTerminal(int(p.Stdin.Fd())) {
		return "", ErrMasterKeyRequired
	}
	passphrase, err := p.prompt("Master key for token.enc: ")
	if err != nil {
		return "", err
	}
	if passphrase == "" {
		return "", ErrMasterKeyRequired
	}
	if !confirm {
		return passphrase, nil
	}
	repeated, err := p.prompt("Repeat master key: ")
	if err != nil {
		return "", err
	}
	if repeated != passphrase {
		return "", errors.New("master keys do not match")
	}
	return passphrase, nil
}

// lookupEnv reads the master key variable through the injected getter.
func (p *EnvOrTTYPassphrase) lookupEnv(key string) string {
	if p.Getenv != nil {
		return p.Getenv(key)
	}
	return os.Getenv(key)
}

// prompt reads one line from the terminal without echoing it.
func (p *EnvOrTTYPassphrase) prompt(prompt string) (string, error) {
	stderr := p.Stderr
	if stderr == nil {
		stderr = os.Stderr
	}
	fmt.Fprint(stderr, prompt)
	passphrase, err := term.ReadPassword(int(p.Stdin.Fd()))
	fmt.Fprintln(stderr)
	if err != nil {
		return "", fmt.Errorf("read master key: %w", err)
	}
	return string(passphrase), nil
}

// masterKeySource is the optional behaviour of a PassphraseProvider that can
// report a non-interactive master key without prompting.
type masterKeySource interface {
	MasterKeyAvailable() bool
}

// Manager writes and reads the OAuth credential. The OS keyring is preferred;
// an Argon2id encrypted token.enc is the headless fallback.
//
// The master key is cached in memory after the first successful use, so a
// daemon that rotates its refresh token overnight never waits on a terminal.
type Manager struct {
	keyring    Keyring
	tokenFile  string
	passphrase PassphraseProvider
	logger     *slog.Logger

	mu     sync.Mutex
	cached string
}

// NewManager returns a Manager. logger may be nil and then discards its records;
// a nil passphrase only disables the token.enc backend.
func NewManager(kr Keyring, tokenFile string, pp PassphraseProvider, logger *slog.Logger) *Manager {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Manager{keyring: kr, tokenFile: tokenFile, passphrase: pp, logger: logger}
}

// Save persists token in the keyring when it is usable and otherwise in
// token.enc, reporting which backend holds it.
func (m *Manager) Save(token *Token) (BackendKind, error) {
	if token == nil {
		return BackendNone, errors.New("cred: Save requires a token")
	}
	encoded, err := json.Marshal(token)
	if err != nil {
		return BackendNone, fmt.Errorf("cred: encode token: %w", err)
	}
	if err := m.saveToKeyring(encoded); err != nil {
		m.logger.Warn("cred: os keyring unavailable, storing the credential in token.enc",
			"path", m.tokenFile, "error", err)
		if fileErr := m.saveToFile(encoded); fileErr != nil {
			return BackendNone, fileErr
		}
		return BackendFile, nil
	}
	return BackendKeyring, nil
}

// saveToKeyring stores encoded in the OS keyring and drops the now stale file
// copy. A stale token.enc must never shadow the fresher keyring credential.
func (m *Manager) saveToKeyring(encoded []byte) error {
	if m.keyring == nil {
		return ErrKeyringUnavailable
	}
	if err := m.keyring.Set(KeyringService, KeyringUser, string(encoded)); err != nil {
		return err
	}
	if err := os.Remove(m.tokenFile); err != nil && !errors.Is(err, fs.ErrNotExist) {
		m.logger.Warn("cred: remove stale token.enc failed", "path", m.tokenFile, "error", err)
	}
	return nil
}

// saveToFile encrypts encoded into token.enc atomically with 0600 permissions.
func (m *Manager) saveToFile(encoded []byte) error {
	// Creating the file asks for a confirmed master key the first time; a
	// rewrite of an existing file only needs the key once.
	confirm := false
	if _, err := os.Lstat(m.tokenFile); errors.Is(err, fs.ErrNotExist) {
		confirm = true
	}
	passphrase, err := m.masterKey(confirm)
	if err != nil {
		return err
	}
	blob, err := EncryptTokenBlob(encoded, passphrase)
	if err != nil {
		return fmt.Errorf("cred: encrypt token: %w", err)
	}
	if err := m.writeTokenFile(blob); err != nil {
		return err
	}
	m.cachePassphrase(passphrase)
	return nil
}

// writeTokenFile publishes blob through a temporary file in the same directory,
// so token.enc is either the previous or the complete new credential.
func (m *Manager) writeTokenFile(blob []byte) error {
	dir := filepath.Dir(m.tokenFile)
	if _, err := os.Stat(dir); err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("cred: inspect token directory %s: %w", dir, err)
		}
		// Only a directory gsync creates itself gets the 0700 mode; an existing
		// one is left exactly as the operator set it up.
		if err := os.MkdirAll(dir, tokenDirMode); err != nil {
			return fmt.Errorf("cred: create token directory %s: %w", dir, err)
		}
	}
	temp, err := os.CreateTemp(dir, tempFilePattern)
	if err != nil {
		return fmt.Errorf("cred: create temporary token file: %w", err)
	}
	tempPath := temp.Name()
	published := false
	defer func() {
		if !published {
			_ = temp.Close()
			_ = os.Remove(tempPath)
		}
	}()
	if err := temp.Chmod(tokenFileMode); err != nil {
		return fmt.Errorf("cred: set token file permissions: %w", err)
	}
	if _, err := temp.Write(blob); err != nil {
		return fmt.Errorf("cred: write token file: %w", err)
	}
	if err := temp.Sync(); err != nil {
		return fmt.Errorf("cred: sync token file: %w", err)
	}
	if err := temp.Close(); err != nil {
		return fmt.Errorf("cred: close token file: %w", err)
	}
	if err := os.Rename(tempPath, m.tokenFile); err != nil {
		return fmt.Errorf("cred: publish token file: %w", err)
	}
	published = true
	m.syncDir(dir)
	return nil
}

// syncDir flushes the completed rename into the directory entry, so a crash right
// after a token rotation cannot leave token.enc pointing at nothing. A failure is
// only a warning: the credential itself is already in place.
func (m *Manager) syncDir(dir string) {
	handle, err := os.Open(dir)
	if err != nil {
		m.logger.Warn("cred: open token directory for fsync failed", "path", dir, "error", err)
		return
	}
	defer func() {
		_ = handle.Close()
	}()
	if err := handle.Sync(); err != nil {
		m.logger.Warn("cred: fsync token directory failed", "path", dir, "error", err)
	}
}

// Load returns the stored credential and the backend that holds it.
func (m *Manager) Load() (*Token, BackendKind, error) {
	token, keyringErr := m.loadFromKeyring()
	switch {
	case keyringErr == nil:
		return token, BackendKeyring, nil
	case errors.Is(keyringErr, ErrTokenNotFound) || errors.Is(keyringErr, ErrKeyringUnavailable):
		// No usable keyring entry: fall back to token.enc.
	default:
		// The keyring holds an entry that cannot be decoded: report it instead of
		// silently reading a possibly older token.enc.
		return nil, BackendNone, keyringErr
	}
	token, fileErr := m.loadFromFile()
	if fileErr != nil {
		return nil, BackendNone, fileErr
	}
	return token, BackendFile, nil
}

// loadFromKeyring decodes the keyring credential.
func (m *Manager) loadFromKeyring() (*Token, error) {
	if m.keyring == nil {
		return nil, ErrKeyringUnavailable
	}
	secret, err := m.keyring.Get(KeyringService, KeyringUser)
	if err != nil {
		return nil, err
	}
	token, err := decodeToken([]byte(secret))
	if err != nil {
		return nil, fmt.Errorf("cred: decode keyring credential: %w", err)
	}
	return token, nil
}

// loadFromFile decrypts token.enc. Every read-side security guard (symbolic
// link, regular file, permission mode, size bound) lives in readTokenFile so no
// caller can reach the ciphertext around them.
func (m *Manager) loadFromFile() (*Token, error) {
	blob, err := m.readTokenFile()
	if err != nil {
		return nil, err
	}
	passphrase, err := m.masterKey(false)
	if err != nil {
		return nil, err
	}
	plaintext, err := DecryptTokenBlob(blob, passphrase)
	if err != nil {
		return nil, err
	}
	m.cachePassphrase(passphrase)
	token, err := decodeToken(plaintext)
	if err != nil {
		return nil, fmt.Errorf("cred: decode %s: %w", m.tokenFile, err)
	}
	return token, nil
}

// readTokenFile reads token.enc after refusing a symbolic link, a non-regular
// file and an unsafe permission mode, and with the size bound applied while
// reading.
func (m *Manager) readTokenFile() ([]byte, error) {
	info, err := os.Lstat(m.tokenFile)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, fmt.Errorf("cred: %s: %w", m.tokenFile, ErrTokenNotFound)
		}
		return nil, fmt.Errorf("cred: inspect %s: %w", m.tokenFile, err)
	}
	if err := m.checkTokenFileMode(info); err != nil {
		return nil, err
	}
	file, err := os.Open(m.tokenFile)
	if err != nil {
		return nil, fmt.Errorf("cred: open %s: %w", m.tokenFile, err)
	}
	defer func() {
		_ = file.Close()
	}()
	// Re-check the opened handle instead of trusting the Lstat above: the check
	// has to describe the file whose bytes are decrypted, not the name that was
	// pointed at a moment earlier.
	opened, err := file.Stat()
	if err != nil {
		return nil, fmt.Errorf("cred: stat %s: %w", m.tokenFile, err)
	}
	if err := m.checkTokenFileMode(opened); err != nil {
		return nil, err
	}
	blob, err := io.ReadAll(io.LimitReader(file, maxTokenFileBytes+1))
	if err != nil {
		return nil, fmt.Errorf("cred: read %s: %w", m.tokenFile, err)
	}
	if len(blob) > maxTokenFileBytes {
		return nil, fmt.Errorf("cred: %s is larger than the %d byte limit", m.tokenFile, maxTokenFileBytes)
	}
	return blob, nil
}

// checkTokenFileMode enforces the file type and permission bits of token.enc.
// Windows has no POSIX group/other permission bits (a regular file always
// reports 0666 or 0444 there and Chmod cannot clear them), so the mode check only
// runs where the bits mean what they say; the per-user %APPDATA% ACL is what
// protects the file there.
func (m *Manager) checkTokenFileMode(info fs.FileInfo) error {
	if info.Mode()&fs.ModeSymlink != 0 {
		// A link could redirect the credential read to a file the operator never
		// intended to decrypt (or to a planted one). Lstat, not Stat, so the link
		// itself is what gets rejected.
		return fmt.Errorf("cred: %s must not be a symbolic link: %w", m.tokenFile, ErrInsecurePerms)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("cred: %s is not a regular file: %w", m.tokenFile, ErrInsecurePerms)
	}
	if runtime.GOOS == "windows" {
		return nil
	}
	if perm := info.Mode().Perm(); perm&0o077 != 0 {
		return fmt.Errorf("cred: %s has mode %#o: %w", m.tokenFile, perm, ErrInsecurePerms)
	}
	return nil
}

// Status reports the offline credential state. It never prompts: a token.enc
// whose master key is unavailable is reported as locked.
func (m *Manager) Status() StatusInfo {
	status := StatusInfo{Backend: BackendNone}
	if m.keyring != nil {
		if _, err := m.keyring.Get(KeyringService, KeyringUser); err == nil {
			status.LoggedIn = true
			status.Backend = BackendKeyring
			return status
		}
	}
	if _, err := os.Lstat(m.tokenFile); err != nil {
		return status
	}
	status.LoggedIn = true
	status.Backend = BackendFile
	status.Locked = !m.masterKeyAvailable()
	return status
}

// masterKeyAvailable reports whether a master key can be obtained without
// prompting. It prefers a provider that can answer for its own environment (so
// an injected getter is honoured) and falls back to the process environment.
func (m *Manager) masterKeyAvailable() bool {
	m.mu.Lock()
	cached := m.cached
	m.mu.Unlock()
	if cached != "" {
		return true
	}
	if provider, ok := m.passphrase.(masterKeySource); ok {
		return provider.MasterKeyAvailable()
	}
	return strings.TrimSpace(os.Getenv(MasterKeyEnv)) != ""
}

// Delete clears both backends. An unusable keyring never blocks the local
// cleanup: the command exists precisely to remove a credential from a headless
// host.
func (m *Manager) Delete() error {
	var errs []error
	if m.keyring != nil {
		if err := m.keyring.Delete(KeyringService, KeyringUser); err != nil &&
			!errors.Is(err, ErrTokenNotFound) && !errors.Is(err, ErrKeyringUnavailable) {
			errs = append(errs, fmt.Errorf("cred: delete keyring credential: %w", err))
		}
	}
	if err := os.Remove(m.tokenFile); err != nil && !errors.Is(err, fs.ErrNotExist) {
		errs = append(errs, fmt.Errorf("cred: remove %s: %w", m.tokenFile, err))
	}
	m.mu.Lock()
	m.cached = ""
	m.mu.Unlock()
	return errors.Join(errs...)
}

// masterKey returns the token.enc master key, reusing the cached one so a daemon
// never prompts twice.
func (m *Manager) masterKey(confirm bool) (string, error) {
	m.mu.Lock()
	cached := m.cached
	m.mu.Unlock()
	if cached != "" {
		return cached, nil
	}
	if m.passphrase == nil {
		return "", ErrMasterKeyRequired
	}
	passphrase, err := m.passphrase.GetPassphrase(confirm)
	if err != nil {
		return "", err
	}
	if passphrase == "" {
		return "", ErrMasterKeyRequired
	}
	return passphrase, nil
}

// cachePassphrase keeps a master key that already decrypted or encrypted
// token.enc successfully.
func (m *Manager) cachePassphrase(passphrase string) {
	m.mu.Lock()
	m.cached = passphrase
	m.mu.Unlock()
}

// decodeToken parses the JSON credential payload.
func decodeToken(raw []byte) (*Token, error) {
	var token Token
	if err := json.Unmarshal(raw, &token); err != nil {
		return nil, err
	}
	return &token, nil
}
