package cred

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// shrinkArgon2Params lowers the KDF cost for a test and restores it afterwards.
func shrinkArgon2Params(t *testing.T) {
	t.Helper()
	previous := defaultArgon2Params
	defaultArgon2Params = argon2Params{Time: 1, Memory: 8192, Threads: 1}
	t.Cleanup(func() { defaultArgon2Params = previous })
}

func sampleTokenJSON(t *testing.T) []byte {
	t.Helper()
	encoded, err := json.Marshal(&Token{
		AccessToken:  "access-token-value",
		RefreshToken: "refresh-token-value",
		TokenType:    "Bearer",
		Scope:        "https://www.googleapis.com/auth/drive.file",
	})
	if err != nil {
		t.Fatalf("marshal sample token: %v", err)
	}
	return encoded
}

// TestTokenEncCryptoAndPerms covers AC-13 items 1-4: the token.enc round trip,
// wrong master key, single-bit tampering anywhere in the blob and the 0600 file
// permission contract.
func TestTokenEncCryptoAndPerms(t *testing.T) {
	shrinkArgon2Params(t)
	plaintext := sampleTokenJSON(t)
	const passphrase = "correct horse battery staple"

	t.Run("roundtrip_and_header_layout", func(t *testing.T) {
		blob, err := EncryptTokenBlob(plaintext, passphrase)
		if err != nil {
			t.Fatalf("EncryptTokenBlob: %v", err)
		}
		if len(blob) < headerLen+aeadTagBytes {
			t.Fatalf("blob length %d shorter than header + tag", len(blob))
		}
		if got := string(blob[0:4]); got != magic {
			t.Errorf("magic = %q, want %q", got, magic)
		}
		if blob[4] != formatVersion {
			t.Errorf("version = %d, want %d", blob[4], formatVersion)
		}
		if blob[5] != kdfArgon2id {
			t.Errorf("kdf id = %d, want %d", blob[5], kdfArgon2id)
		}
		if got := binary.BigEndian.Uint32(blob[6:10]); got != defaultArgon2Params.Time {
			t.Errorf("argon2 time = %d, want %d", got, defaultArgon2Params.Time)
		}
		if got := binary.BigEndian.Uint32(blob[10:14]); got != defaultArgon2Params.Memory {
			t.Errorf("argon2 memory = %d, want %d", got, defaultArgon2Params.Memory)
		}
		if got := blob[14]; got != defaultArgon2Params.Threads {
			t.Errorf("argon2 threads = %d, want %d", got, defaultArgon2Params.Threads)
		}
		if got := blob[15]; got != saltLen {
			t.Errorf("salt length byte = %d, want %d", got, saltLen)
		}
		if got := blob[nonceLenOff]; got != nonceLen {
			t.Errorf("nonce length byte = %d, want %d", got, nonceLen)
		}
		if bytes.Equal(blob[saltOffset:saltOffset+saltLen], make([]byte, saltLen)) {
			t.Error("salt is all zeroes; expected crypto/rand output")
		}
		if bytes.Equal(blob[nonceOffset:nonceOffset+nonceLen], make([]byte, nonceLen)) {
			t.Error("nonce is all zeroes; expected crypto/rand output")
		}

		// Two encryptions of the same plaintext must not share salt or nonce.
		second, err := EncryptTokenBlob(plaintext, passphrase)
		if err != nil {
			t.Fatalf("EncryptTokenBlob second: %v", err)
		}
		if bytes.Equal(blob[saltOffset:saltOffset+saltLen], second[saltOffset:saltOffset+saltLen]) {
			t.Error("salt reused across encryptions")
		}
		if bytes.Equal(blob[nonceOffset:nonceOffset+nonceLen], second[nonceOffset:nonceOffset+nonceLen]) {
			t.Error("nonce reused across encryptions")
		}

		decrypted, err := DecryptTokenBlob(blob, passphrase)
		if err != nil {
			t.Fatalf("DecryptTokenBlob: %v", err)
		}
		if !bytes.Equal(decrypted, plaintext) {
			t.Errorf("decrypted plaintext mismatch: got %q want %q", decrypted, plaintext)
		}
	})

	t.Run("wrong_master_key", func(t *testing.T) {
		blob, err := EncryptTokenBlob(plaintext, passphrase)
		if err != nil {
			t.Fatalf("EncryptTokenBlob: %v", err)
		}
		if _, err := DecryptTokenBlob(blob, "wrong master key"); !errors.Is(err, ErrDecryptFailed) {
			t.Fatalf("DecryptTokenBlob wrong key error = %v, want ErrDecryptFailed", err)
		}
	})

	t.Run("tampered_byte", func(t *testing.T) {
		blob, err := EncryptTokenBlob(plaintext, passphrase)
		if err != nil {
			t.Fatalf("EncryptTokenBlob: %v", err)
		}
		for offset := 0; offset < len(blob); offset++ {
			tampered := append([]byte(nil), blob...)
			tampered[offset] ^= 0x01
			if _, err := DecryptTokenBlob(tampered, passphrase); !errors.Is(err, ErrDecryptFailed) {
				t.Fatalf("flipping byte %d: error = %v, want ErrDecryptFailed", offset, err)
			}
		}
	})

	t.Run("truncated_blob", func(t *testing.T) {
		blob, err := EncryptTokenBlob(plaintext, passphrase)
		if err != nil {
			t.Fatalf("EncryptTokenBlob: %v", err)
		}
		if _, err := DecryptTokenBlob(blob[:headerLen+aeadTagBytes-1], passphrase); !errors.Is(err, ErrDecryptFailed) {
			t.Fatalf("truncated blob error = %v, want ErrDecryptFailed", err)
		}
	})

	t.Run("insecure_permissions_rejected", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX permission bits are not enforced on Windows")
		}
		manager := newTestManager(t, nil, &fakePassphrase{passphrase: passphrase})
		if _, err := manager.Save(&Token{AccessToken: "a", RefreshToken: "r"}); err != nil {
			t.Fatalf("Save: %v", err)
		}
		if err := os.Chmod(manager.tokenFile, 0o644); err != nil {
			t.Fatalf("chmod 0644: %v", err)
		}
		if _, _, err := manager.Load(); !errors.Is(err, ErrInsecurePerms) {
			t.Fatalf("Load error = %v, want ErrInsecurePerms", err)
		}
	})

	t.Run("atomic_write_permissions", func(t *testing.T) {
		manager := newTestManager(t, nil, &fakePassphrase{passphrase: passphrase})
		if backend, err := manager.Save(&Token{AccessToken: "a", RefreshToken: "r"}); err != nil {
			t.Fatalf("Save: %v", err)
		} else if backend != BackendFile {
			t.Fatalf("Save backend = %q, want %q", backend, BackendFile)
		}
		if runtime.GOOS != "windows" {
			info, err := os.Stat(manager.tokenFile)
			if err != nil {
				t.Fatalf("stat token file: %v", err)
			}
			if perm := info.Mode().Perm(); perm != 0o600 {
				t.Errorf("token file mode = %#o, want 0600", perm)
			}
			dirInfo, err := os.Stat(filepath.Dir(manager.tokenFile))
			if err != nil {
				t.Fatalf("stat token dir: %v", err)
			}
			if perm := dirInfo.Mode().Perm(); perm != 0o700 {
				t.Errorf("token dir mode = %#o, want 0700", perm)
			}
		}
		entries, err := os.ReadDir(filepath.Dir(manager.tokenFile))
		if err != nil {
			t.Fatalf("read token dir: %v", err)
		}
		for _, entry := range entries {
			if entry.Name() != filepath.Base(manager.tokenFile) {
				t.Errorf("unexpected leftover file %q in token dir", entry.Name())
			}
		}
	})
}

// TestEncryptTokenBlobDefaultArgon2Params keeps one case on the production KDF
// parameters (Argon2id time=3, memory=65536 KiB, threads=4).
func TestEncryptTokenBlobDefaultArgon2Params(t *testing.T) {
	params := defaultArgon2Params
	if params != (argon2Params{Time: 3, Memory: 65536, Threads: 4}) {
		t.Fatalf("default argon2 params = %+v, want {3 65536 4}", params)
	}
	plaintext := []byte(`{"access_token":"default-params"}`)
	blob, err := EncryptTokenBlob(plaintext, "default-params-key")
	if err != nil {
		t.Fatalf("EncryptTokenBlob: %v", err)
	}
	decrypted, err := DecryptTokenBlob(blob, "default-params-key")
	if err != nil {
		t.Fatalf("DecryptTokenBlob: %v", err)
	}
	if !bytes.Equal(decrypted, plaintext) {
		t.Fatalf("round trip mismatch: got %q want %q", decrypted, plaintext)
	}
}
