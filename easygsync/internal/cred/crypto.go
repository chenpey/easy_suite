package cred

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"

	"golang.org/x/crypto/argon2"
)

// token.enc layout: a fixed 45 byte self-describing header followed by the
// AES-256-GCM ciphertext and its 16 byte authentication tag. The header is the
// AEAD additional authenticated data, so flipping any header byte invalidates
// the whole blob.
const (
	magic         = "GSYK"
	formatVersion = 0x01
	kdfArgon2id   = 0x01

	headerLen    = 45
	saltOffset   = 16
	saltLen      = 16
	nonceLenOff  = 32
	nonceOffset  = 33
	nonceLen     = 12
	aeadKeyLen   = 32
	aeadTagBytes = 16
)

// Argon2id parameters are a package-level variable (never exported) so that
// unit tests can shrink them; production always uses these defaults.
type argon2Params struct {
	Time    uint32
	Memory  uint32 // KiB
	Threads uint8
}

var defaultArgon2Params = argon2Params{Time: 3, Memory: 65536, Threads: 4}

// Accepted header parameter ranges; anything outside them means the blob was
// tampered with and is rejected before key derivation.
const (
	minArgon2Time    = 1
	maxArgon2Time    = 100
	minArgon2Memory  = 8192
	maxArgon2Memory  = 1048576
	minArgon2Threads = 1
	maxArgon2Threads = 64
)

// EncryptTokenBlob derives a 32 byte key from passphrase with Argon2id and
// seals plaintext into the token.enc byte layout.
func EncryptTokenBlob(plaintext []byte, passphrase string) ([]byte, error) {
	params := defaultArgon2Params
	if err := params.validate(); err != nil {
		return nil, err
	}

	header := make([]byte, headerLen)
	copy(header[0:4], magic)
	header[4] = formatVersion
	header[5] = kdfArgon2id
	binary.BigEndian.PutUint32(header[6:10], params.Time)
	binary.BigEndian.PutUint32(header[10:14], params.Memory)
	header[14] = params.Threads
	header[15] = saltLen
	salt := header[saltOffset : saltOffset+saltLen]
	if _, err := rand.Read(salt); err != nil {
		return nil, fmt.Errorf("generate token salt: %w", err)
	}
	header[nonceLenOff] = nonceLen
	nonce := header[nonceOffset : nonceOffset+nonceLen]
	if _, err := rand.Read(nonce); err != nil {
		return nil, fmt.Errorf("generate token nonce: %w", err)
	}

	key := argon2.IDKey([]byte(passphrase), salt, params.Time, params.Memory, params.Threads, aeadKeyLen)
	defer zeroBytes(key)
	aead, err := newAEAD(key)
	if err != nil {
		return nil, err
	}

	blob := make([]byte, headerLen, headerLen+len(plaintext)+aead.Overhead())
	copy(blob, header)
	return aead.Seal(blob, nonce, plaintext, blob[:headerLen]), nil
}

// DecryptTokenBlob authenticates and opens a token.enc blob. A wrong
// passphrase, a tampered header byte or any modified ciphertext/tag byte yields
// ErrDecryptFailed.
func DecryptTokenBlob(blob []byte, passphrase string) ([]byte, error) {
	params, salt, nonce, err := parseBlobHeader(blob)
	if err != nil {
		return nil, err
	}

	key := argon2.IDKey([]byte(passphrase), salt, params.Time, params.Memory, params.Threads, aeadKeyLen)
	defer zeroBytes(key)
	aead, err := newAEAD(key)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrDecryptFailed, err)
	}
	plaintext, err := aead.Open(nil, nonce, blob[headerLen:], blob[:headerLen])
	if err != nil {
		return nil, fmt.Errorf("%w: authentication failed", ErrDecryptFailed)
	}
	return plaintext, nil
}

// parseBlobHeader validates the fixed header and returns the KDF parameters
// together with the salt and nonce views into blob.
func parseBlobHeader(blob []byte) (argon2Params, []byte, []byte, error) {
	var params argon2Params
	if len(blob) < headerLen+aeadTagBytes {
		return params, nil, nil, fmt.Errorf("%w: truncated token file", ErrDecryptFailed)
	}
	if string(blob[0:4]) != magic {
		return params, nil, nil, fmt.Errorf("%w: bad magic", ErrDecryptFailed)
	}
	if blob[4] != formatVersion {
		return params, nil, nil, fmt.Errorf("%w: unsupported format version %d", ErrDecryptFailed, blob[4])
	}
	if blob[5] != kdfArgon2id {
		return params, nil, nil, fmt.Errorf("%w: unsupported kdf id %d", ErrDecryptFailed, blob[5])
	}
	params = argon2Params{
		Time:    binary.BigEndian.Uint32(blob[6:10]),
		Memory:  binary.BigEndian.Uint32(blob[10:14]),
		Threads: blob[14],
	}
	if err := params.validate(); err != nil {
		return params, nil, nil, fmt.Errorf("%w: %v", ErrDecryptFailed, err)
	}
	if blob[15] != saltLen {
		return params, nil, nil, fmt.Errorf("%w: unexpected salt length %d", ErrDecryptFailed, blob[15])
	}
	if blob[nonceLenOff] != nonceLen {
		return params, nil, nil, fmt.Errorf("%w: unexpected nonce length %d", ErrDecryptFailed, blob[nonceLenOff])
	}
	return params, blob[saltOffset : saltOffset+saltLen], blob[nonceOffset : nonceOffset+nonceLen], nil
}

// validate enforces the header parameter ranges.
func (p argon2Params) validate() error {
	if p.Time < minArgon2Time || p.Time > maxArgon2Time {
		return fmt.Errorf("argon2 time %d out of range [%d,%d]", p.Time, minArgon2Time, maxArgon2Time)
	}
	if p.Memory < minArgon2Memory || p.Memory > maxArgon2Memory {
		return fmt.Errorf("argon2 memory %d out of range [%d,%d]", p.Memory, minArgon2Memory, maxArgon2Memory)
	}
	if p.Threads < minArgon2Threads || p.Threads > maxArgon2Threads {
		return fmt.Errorf("argon2 threads %d out of range [%d,%d]", p.Threads, minArgon2Threads, maxArgon2Threads)
	}
	return nil
}

// newAEAD builds the AES-256-GCM AEAD (12 byte nonce, 16 byte tag) for key.
func newAEAD(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, errors.New("init token cipher failed")
	}
	return cipher.NewGCM(block)
}

// zeroBytes overwrites a derived key after use.
func zeroBytes(b []byte) {
	for i := range b {
		b[i] = 0
	}
}
