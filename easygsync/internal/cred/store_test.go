package cred

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zalando/go-keyring"
)

// fakeKeyring stands in for the OS keyring.
type fakeKeyring struct {
	mu          sync.Mutex
	secret      string
	unavailable bool
	getCalls    int
	setCalls    int
	deleteCalls int
}

func (f *fakeKeyring) Get(service, user string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.getCalls++
	if f.unavailable {
		return "", fmt.Errorf("%w: dbus connection refused", ErrKeyringUnavailable)
	}
	if f.secret == "" {
		return "", ErrTokenNotFound
	}
	return f.secret, nil
}

func (f *fakeKeyring) Set(service, user, secret string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.setCalls++
	if f.unavailable {
		return fmt.Errorf("%w: dbus connection refused", ErrKeyringUnavailable)
	}
	f.secret = secret
	return nil
}

func (f *fakeKeyring) Delete(service, user string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deleteCalls++
	if f.unavailable {
		return fmt.Errorf("%w: dbus connection refused", ErrKeyringUnavailable)
	}
	if f.secret == "" {
		return ErrTokenNotFound
	}
	f.secret = ""
	return nil
}

func (f *fakeKeyring) value() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.secret
}

// fakePassphrase counts how often the master key was requested.
type fakePassphrase struct {
	mu         sync.Mutex
	passphrase string
	err        error
	calls      int
	confirms   []bool
}

func (f *fakePassphrase) GetPassphrase(confirm bool) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	f.confirms = append(f.confirms, confirm)
	if f.err != nil {
		return "", f.err
	}
	return f.passphrase, nil
}

func (f *fakePassphrase) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

// newTestManager builds a manager whose token file lives in a fresh temp dir.
func newTestManager(t *testing.T, kr Keyring, pp PassphraseProvider) *Manager {
	t.Helper()
	return newTestManagerAt(t, kr, filepath.Join(t.TempDir(), "gsync", "token.enc"), pp)
}

// newTestManagerAt builds a manager for an explicit token path.
func newTestManagerAt(t *testing.T, kr Keyring, path string, pp PassphraseProvider) *Manager {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	return NewManager(kr, path, pp, logger)
}

// nonTerminalStdin returns a *os.File that is not an interactive terminal.
func nonTerminalStdin(t *testing.T) *os.File {
	t.Helper()
	f, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatalf("open %s: %v", os.DevNull, err)
	}
	t.Cleanup(func() { f.Close() })
	return f
}

// TestCredStatusNoTTYAndDaemonPassphraseCache covers AC-13 items 5-6: Status
// never consults the passphrase provider, and a daemon token refresh reuses the
// master key unlocked by the first Load.
func TestCredStatusNoTTYAndDaemonPassphraseCache(t *testing.T) {
	t.Setenv(MasterKeyEnv, "")
	shrinkArgon2Params(t)

	t.Run("status_is_offline_and_locked", func(t *testing.T) {
		kr := &fakeKeyring{unavailable: true}
		path := filepath.Join(t.TempDir(), "gsync", "token.enc")
		writer := newTestManagerAt(t, kr, path, &fakePassphrase{passphrase: "unlocked-key"})
		if _, err := writer.Save(&Token{AccessToken: "access", RefreshToken: "refresh"}); err != nil {
			t.Fatalf("Save: %v", err)
		}

		// `gsync status` builds a fresh manager: no in-memory key is cached yet.
		observer := &fakePassphrase{passphrase: "unlocked-key"}
		manager := newTestManagerAt(t, kr, path, observer)

		status := manager.Status()
		if !status.LoggedIn {
			t.Error("Status.LoggedIn = false, want true")
		}
		if status.Backend != BackendFile {
			t.Errorf("Status.Backend = %q, want %q", status.Backend, BackendFile)
		}
		if !status.Locked {
			t.Error("Status.Locked = false, want true without GSYNC_MASTER_KEY")
		}
		if observer.callCount() != 0 {
			t.Errorf("Status called the passphrase provider %d times, want 0", observer.callCount())
		}

		t.Setenv(MasterKeyEnv, "env-master-key")
		if status = manager.Status(); status.Locked {
			t.Error("Status.Locked = true with GSYNC_MASTER_KEY set, want false")
		}
	})

	t.Run("status_unlocked_after_load", func(t *testing.T) {
		kr := &fakeKeyring{unavailable: true}
		provider := &fakePassphrase{passphrase: "unlocked-key"}
		manager := newTestManager(t, kr, provider)
		if _, err := manager.Save(&Token{AccessToken: "access"}); err != nil {
			t.Fatalf("Save: %v", err)
		}
		if _, _, err := manager.Load(); err != nil {
			t.Fatalf("Load: %v", err)
		}
		status := manager.Status()
		if status.Locked {
			t.Error("Status.Locked = true after a successful Load, want false")
		}
	})

	t.Run("status_reports_injected_master_key", func(t *testing.T) {
		kr := &fakeKeyring{unavailable: true}
		path := filepath.Join(t.TempDir(), "gsync", "token.enc")
		envKey := "injected-master-key"
		provider := &EnvOrTTYPassphrase{
			Getenv: func(string) string { return envKey },
			Stdin:  nonTerminalStdin(t),
			Stderr: io.Discard,
		}
		manager := newTestManagerAt(t, kr, path, provider)
		if _, err := manager.Save(&Token{AccessToken: "access"}); err != nil {
			t.Fatalf("Save with an injected master key: %v", err)
		}

		// A fresh manager has no cached passphrase, so Status has to ask the
		// provider whether a non-interactive master key is available.
		observer := newTestManagerAt(t, kr, path, provider)
		envKey = ""
		if status := observer.Status(); !status.Locked {
			t.Fatalf("Status = %+v, want Locked while the injected Getenv returns no key", status)
		}
		envKey = "injected-master-key"
		if status := observer.Status(); status.Locked {
			t.Fatalf("Status = %+v, want unlocked while the injected Getenv returns a key", status)
		}
	})

	t.Run("daemon_refresh_reuses_cached_passphrase", func(t *testing.T) {
		kr := &fakeKeyring{unavailable: true}
		provider := &fakePassphrase{passphrase: "unlocked-key"}
		manager := newTestManager(t, kr, provider)

		if _, err := manager.Save(&Token{AccessToken: "first-access", RefreshToken: "first-refresh"}); err != nil {
			t.Fatalf("Save: %v", err)
		}
		loaded, backend, err := manager.Load()
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if backend != BackendFile {
			t.Fatalf("Load backend = %q, want %q", backend, BackendFile)
		}
		if loaded.AccessToken != "first-access" {
			t.Fatalf("Load access token = %q, want %q", loaded.AccessToken, "first-access")
		}
		calls := provider.callCount()

		refreshed := &Token{
			AccessToken:  "second-access",
			RefreshToken: "second-refresh",
			Expiry:       time.Now().Add(time.Hour),
		}
		if backend, err = manager.Save(refreshed); err != nil {
			t.Fatalf("Save refreshed token: %v", err)
		}
		if backend != BackendFile {
			t.Fatalf("Save backend = %q, want %q", backend, BackendFile)
		}
		if provider.callCount() != calls {
			t.Errorf("passphrase provider calls during daemon refresh = %d, want %d (cached)", provider.callCount(), calls)
		}

		reloaded, _, err := manager.Load()
		if err != nil {
			t.Fatalf("Load refreshed: %v", err)
		}
		if reloaded.AccessToken != "second-access" || reloaded.RefreshToken != "second-refresh" {
			t.Errorf("reloaded token = %+v, want refreshed values", reloaded)
		}
	})
}

// TestManagerKeyringPreference verifies the keyring-first write path and that a
// stale token.enc is removed once the keyring holds the credential.
func TestManagerKeyringPreference(t *testing.T) {
	shrinkArgon2Params(t)
	kr := &fakeKeyring{}
	provider := &fakePassphrase{passphrase: "file-key"}
	manager := newTestManager(t, kr, provider)

	// A token.enc left behind by an earlier headless run must be cleaned up.
	if err := os.MkdirAll(filepath.Dir(manager.tokenFile), 0o700); err != nil {
		t.Fatalf("mkdir token dir: %v", err)
	}
	if err := os.WriteFile(manager.tokenFile, []byte("legacy"), 0o600); err != nil {
		t.Fatalf("write legacy token file: %v", err)
	}

	token := &Token{AccessToken: "access", RefreshToken: "refresh", Scope: "https://www.googleapis.com/auth/drive.file"}
	backend, err := manager.Save(token)
	if err != nil {
		t.Fatalf("Save: %v", err)
	}
	if backend != BackendKeyring {
		t.Fatalf("Save backend = %q, want %q", backend, BackendKeyring)
	}
	if _, err := os.Stat(manager.tokenFile); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("token.enc still present after keyring save: %v", err)
	}
	var stored Token
	if err := json.Unmarshal([]byte(kr.value()), &stored); err != nil {
		t.Fatalf("decode keyring secret: %v", err)
	}
	if stored.AccessToken != "access" || stored.RefreshToken != "refresh" {
		t.Errorf("keyring secret = %+v, want saved token", stored)
	}
	if provider.callCount() != 0 {
		t.Errorf("passphrase calls with a working keyring = %d, want 0", provider.callCount())
	}

	loaded, backend, err := manager.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if backend != BackendKeyring {
		t.Errorf("Load backend = %q, want %q", backend, BackendKeyring)
	}
	if loaded.AccessToken != "access" {
		t.Errorf("Load access token = %q, want %q", loaded.AccessToken, "access")
	}
	if provider.callCount() != 0 {
		t.Errorf("passphrase calls during keyring Load = %d, want 0", provider.callCount())
	}

	status := manager.Status()
	if !status.LoggedIn || status.Backend != BackendKeyring || status.Locked {
		t.Errorf("Status = %+v, want logged in on keyring and unlocked", status)
	}
}

// TestManagerKeyringUnavailableFallback verifies the headless token.enc path.
func TestManagerKeyringUnavailableFallback(t *testing.T) {
	shrinkArgon2Params(t)
	kr := &fakeKeyring{unavailable: true}
	provider := &fakePassphrase{passphrase: "headless-key"}
	manager := newTestManager(t, kr, provider)

	backend, err := manager.Save(&Token{AccessToken: "access", RefreshToken: "refresh"})
	if err != nil {
		t.Fatalf("Save: %v", err)
	}
	if backend != BackendFile {
		t.Fatalf("Save backend = %q, want %q", backend, BackendFile)
	}
	if _, err := os.Stat(manager.tokenFile); err != nil {
		t.Fatalf("token.enc missing after fallback save: %v", err)
	}
	if provider.confirms[0] != true {
		t.Error("first token.enc write did not ask for a confirmed passphrase")
	}

	loaded, backend, err := manager.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if backend != BackendFile {
		t.Errorf("Load backend = %q, want %q", backend, BackendFile)
	}
	if loaded.RefreshToken != "refresh" {
		t.Errorf("Load refresh token = %q, want %q", loaded.RefreshToken, "refresh")
	}
}

// TestManagerNoMasterKeyNonTTY verifies the headless failure mode.
func TestManagerNoMasterKeyNonTTY(t *testing.T) {
	kr := &fakeKeyring{unavailable: true}
	provider := &EnvOrTTYPassphrase{
		Getenv: func(string) string { return "" },
		Stdin:  nonTerminalStdin(t),
		Stderr: io.Discard,
	}
	manager := newTestManager(t, kr, provider)

	_, err := manager.Save(&Token{AccessToken: "access"})
	if !errors.Is(err, ErrMasterKeyRequired) {
		t.Fatalf("Save error = %v, want ErrMasterKeyRequired", err)
	}
	if _, err := os.Stat(manager.tokenFile); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("token.enc written despite missing master key: %v", err)
	}
	if _, _, err := manager.Load(); !errors.Is(err, ErrTokenNotFound) {
		t.Fatalf("Load error = %v, want ErrTokenNotFound", err)
	}
}

// TestEnvOrTTYPassphraseEnvWins verifies GSYNC_MASTER_KEY beats the terminal.
func TestEnvOrTTYPassphraseEnvWins(t *testing.T) {
	provider := &EnvOrTTYPassphrase{
		Getenv: func(key string) string {
			if key != MasterKeyEnv {
				t.Fatalf("unexpected env lookup %q", key)
			}
			return "env-master-key"
		},
		Stdin:  nonTerminalStdin(t),
		Stderr: io.Discard,
	}
	for _, confirm := range []bool{false, true} {
		passphrase, err := provider.GetPassphrase(confirm)
		if err != nil {
			t.Fatalf("GetPassphrase(confirm=%v): %v", confirm, err)
		}
		if passphrase != "env-master-key" {
			t.Errorf("GetPassphrase(confirm=%v) = %q, want %q", confirm, passphrase, "env-master-key")
		}
	}
}

// TestOSKeyringMapsPlatformFailures covers design §4.4.1(1) for the production
// keyring: every platform failure other than "not found" must surface as
// ErrKeyringUnavailable so Manager.Delete and Load can fall back to token.enc.
func TestOSKeyringMapsPlatformFailures(t *testing.T) {
	platformErr := errors.New("dbus: connection refused")
	keyring.MockInitWithError(platformErr)
	t.Cleanup(keyring.MockInit)

	keyringStore := OSKeyring{}
	if _, err := keyringStore.Get(KeyringService, KeyringUser); !errors.Is(err, ErrKeyringUnavailable) {
		t.Fatalf("OSKeyring.Get error = %v, want ErrKeyringUnavailable", err)
	}
	if err := keyringStore.Set(KeyringService, KeyringUser, "{}"); !errors.Is(err, ErrKeyringUnavailable) {
		t.Fatalf("OSKeyring.Set error = %v, want ErrKeyringUnavailable", err)
	}
	if err := keyringStore.Delete(KeyringService, KeyringUser); !errors.Is(err, ErrKeyringUnavailable) {
		t.Fatalf("OSKeyring.Delete error = %v, want ErrKeyringUnavailable", err)
	}

	keyring.MockInitWithError(keyring.ErrNotFound)
	if _, err := keyringStore.Get(KeyringService, KeyringUser); !errors.Is(err, ErrTokenNotFound) {
		t.Fatalf("OSKeyring.Get error = %v, want ErrTokenNotFound for an empty keyring", err)
	}
	if err := keyringStore.Delete(KeyringService, KeyringUser); !errors.Is(err, ErrTokenNotFound) {
		t.Fatalf("OSKeyring.Delete error = %v, want ErrTokenNotFound for an empty keyring", err)
	}
}

// TestManagerDeleteClearsBothBackends covers the logout cleanup contract: both
// backends are cleared and an unusable keyring never blocks the local cleanup.
func TestManagerDeleteClearsBothBackends(t *testing.T) {
	shrinkArgon2Params(t)
	newManager := func(t *testing.T, kr Keyring) *Manager {
		t.Helper()
		manager := newTestManager(t, kr, &fakePassphrase{passphrase: "file-key"})
		if err := os.MkdirAll(filepath.Dir(manager.tokenFile), 0o700); err != nil {
			t.Fatalf("mkdir token dir: %v", err)
		}
		if err := os.WriteFile(manager.tokenFile, []byte("stale"), 0o600); err != nil {
			t.Fatalf("write stale token file: %v", err)
		}
		return manager
	}

	t.Run("both backends", func(t *testing.T) {
		kr := &fakeKeyring{secret: `{"access_token":"keyring-access"}`}
		manager := newManager(t, kr)

		if err := manager.Delete(); err != nil {
			t.Fatalf("Delete: %v", err)
		}
		if kr.value() != "" {
			t.Errorf("keyring secret still present: %q", kr.value())
		}
		if _, err := os.Stat(manager.tokenFile); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("token.enc still present after Delete: %v", err)
		}
		if _, _, err := manager.Load(); !errors.Is(err, ErrTokenNotFound) {
			t.Errorf("Load after Delete error = %v, want ErrTokenNotFound", err)
		}
		if status := manager.Status(); status.LoggedIn {
			t.Errorf("Status after Delete = %+v, want logged out", status)
		}
		if err := manager.Delete(); err != nil {
			t.Errorf("second Delete = %v, want nil (idempotent)", err)
		}
	})

	t.Run("keyring unavailable", func(t *testing.T) {
		kr := &fakeKeyring{unavailable: true}
		manager := newManager(t, kr)

		if err := manager.Delete(); err != nil {
			t.Fatalf("Delete with an unusable keyring: %v, want nil", err)
		}
		if kr.deleteCalls != 1 {
			t.Errorf("keyring Delete calls = %d, want 1", kr.deleteCalls)
		}
		if _, err := os.Stat(manager.tokenFile); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("token.enc still present after Delete with an unusable keyring: %v", err)
		}
	})
}

// TestManagerRejectsSymlinkedTokenFile covers the read-side link guard: token.enc
// must be the file gsync wrote, never a link that redirects the decryption to a
// file the operator never intended.
func TestManagerRejectsSymlinkedTokenFile(t *testing.T) {
	shrinkArgon2Params(t)
	root := t.TempDir()
	target := filepath.Join(root, "planted.enc")
	if err := os.WriteFile(target, []byte("not a token"), 0o600); err != nil {
		t.Fatalf("write planted file: %v", err)
	}
	dataDir := filepath.Join(root, "gsync")
	if err := os.MkdirAll(dataDir, tokenDirMode); err != nil {
		t.Fatalf("create data dir: %v", err)
	}
	tokenPath := filepath.Join(dataDir, "token.enc")
	if err := os.Symlink(target, tokenPath); err != nil {
		t.Fatalf("create symlink: %v", err)
	}

	manager := newTestManagerAt(t, &fakeKeyring{unavailable: true}, tokenPath,
		&fakePassphrase{passphrase: "headless-key"})
	_, _, err := manager.Load()
	if err == nil {
		t.Fatal("Load accepted a symlinked token.enc")
	}
	if !errors.Is(err, ErrInsecurePerms) {
		t.Errorf("Load error = %v, want ErrInsecurePerms", err)
	}
	if !strings.Contains(err.Error(), "symbolic link") {
		t.Errorf("Load error %q does not explain the symbolic link refusal", err)
	}
}

// TestManagerRejectsOversizedTokenFile covers the 1 MiB read bound: the limit is
// applied while reading, so a corrupted or hostile file cannot exhaust memory
// before decryption even starts.
func TestManagerRejectsOversizedTokenFile(t *testing.T) {
	shrinkArgon2Params(t)
	manager := newTestManager(t, &fakeKeyring{unavailable: true}, &fakePassphrase{passphrase: "headless-key"})
	if err := os.MkdirAll(filepath.Dir(manager.tokenFile), tokenDirMode); err != nil {
		t.Fatalf("create data dir: %v", err)
	}
	oversized := make([]byte, maxTokenFileBytes+1)
	if err := os.WriteFile(manager.tokenFile, oversized, tokenFileMode); err != nil {
		t.Fatalf("write oversized token.enc: %v", err)
	}

	_, _, err := manager.Load()
	if err == nil {
		t.Fatal("Load accepted an oversized token.enc")
	}
	if !strings.Contains(err.Error(), "larger than") {
		t.Errorf("Load error %q does not report the size limit", err)
	}
}

// TestManagerTokenDirPermissions covers the directory side effect: a directory
// gsync creates itself is 0700, while an existing one keeps whatever the operator
// set up instead of being silently tightened.
func TestManagerTokenDirPermissions(t *testing.T) {
	shrinkArgon2Params(t)
	token := &Token{AccessToken: "access", RefreshToken: "refresh"}

	t.Run("created directory is 0700", func(t *testing.T) {
		manager := newTestManager(t, &fakeKeyring{unavailable: true}, &fakePassphrase{passphrase: "headless-key"})
		if _, err := manager.Save(token); err != nil {
			t.Fatalf("Save: %v", err)
		}
		info, err := os.Stat(filepath.Dir(manager.tokenFile))
		if err != nil {
			t.Fatalf("stat token directory: %v", err)
		}
		if perm := info.Mode().Perm(); perm != tokenDirMode {
			t.Errorf("created token directory mode = %#o, want %#o", perm, tokenDirMode)
		}
	})

	t.Run("existing directory keeps its mode", func(t *testing.T) {
		root := t.TempDir()
		dataDir := filepath.Join(root, "gsync")
		if err := os.MkdirAll(dataDir, 0o755); err != nil {
			t.Fatalf("create data dir: %v", err)
		}
		if err := os.Chmod(dataDir, 0o755); err != nil {
			t.Fatalf("chmod data dir: %v", err)
		}
		manager := newTestManagerAt(t, &fakeKeyring{unavailable: true}, filepath.Join(dataDir, "token.enc"),
			&fakePassphrase{passphrase: "headless-key"})
		if _, err := manager.Save(token); err != nil {
			t.Fatalf("Save: %v", err)
		}
		info, err := os.Stat(dataDir)
		if err != nil {
			t.Fatalf("stat data dir: %v", err)
		}
		if perm := info.Mode().Perm(); perm != 0o755 {
			t.Errorf("existing token directory mode = %#o, want 0755 unchanged", perm)
		}
	})
}
