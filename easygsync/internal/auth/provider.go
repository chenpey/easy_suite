package auth

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/cred"
)

const (
	// refreshMargin refreshes the access token 60 seconds before it expires.
	refreshMargin = 60 * time.Second

	// refreshTimeout bounds one refresh round trip. It is deliberately detached
	// from the caller's context: the refresh is shared by every waiting caller,
	// so one cancelled caller must not abort it for the others.
	refreshTimeout = 30 * time.Second
)

// ManagedTokenProvider caches the OAuth token, refreshes it ahead of expiry,
// collapses concurrent refreshes into a single HTTP round trip and persists
// rotated refresh tokens through cred.Manager.
type ManagedTokenProvider struct {
	oauth *OAuthClient
	store *cred.Manager
	clock func() time.Time

	mu       sync.Mutex
	token    *cred.Token
	inflight *refreshCall
}

// refreshCall is the shared outcome of one in-flight refresh. token and err are
// written before done is closed, so every waiter reads them without the lock.
type refreshCall struct {
	done  chan struct{}
	token *cred.Token
	err   error
}

// NewManagedTokenProvider loads the persisted token and returns a provider for
// it. A missing or unreadable credential is an error: callers must ask the user
// to run `gsync login`.
func NewManagedTokenProvider(oauth *OAuthClient, store *cred.Manager, clock func() time.Time) (*ManagedTokenProvider, error) {
	if oauth == nil {
		return nil, errors.New("managed token provider requires an oauth client")
	}
	if store == nil {
		return nil, errors.New("managed token provider requires a credential store")
	}
	if clock == nil {
		clock = time.Now
	}
	token, _, err := store.Load()
	if err != nil {
		return nil, err
	}
	return &ManagedTokenProvider{oauth: oauth, store: store, clock: clock, token: token}, nil
}

// AccessToken returns a valid access token, refreshing it when it expires
// within refreshMargin.
func (p *ManagedTokenProvider) AccessToken(forceCtx context.Context) (string, error) {
	p.mu.Lock()
	observed := p.token
	p.mu.Unlock()
	if tokenIsFresh(observed, p.clock()) {
		return observed.AccessToken, nil
	}
	return p.refreshShared(forceCtx, observed)
}

// ForceRefresh refreshes unconditionally, as required after a 401. A token that
// replaced the failed one while the caller was on its way here is reused instead
// of being refreshed a second time.
func (p *ManagedTokenProvider) ForceRefresh(forceCtx context.Context) (string, error) {
	p.mu.Lock()
	observed := p.token
	p.mu.Unlock()
	return p.refreshShared(forceCtx, observed)
}

// refreshShared returns a token newer than observed. Concurrent callers share one
// refresh; each caller only waits as long as its own context allows.
func (p *ManagedTokenProvider) refreshShared(forceCtx context.Context, observed *cred.Token) (string, error) {
	p.mu.Lock()
	call := p.inflight
	if call == nil {
		// Re-check under the lock: another goroutine may have installed a fresh
		// token between the caller's unlocked read and this point, in which case a
		// second 401 would otherwise be answered with a redundant refresh.
		if p.token != observed && tokenIsFresh(p.token, p.clock()) {
			fresh := p.token
			p.mu.Unlock()
			return fresh.AccessToken, nil
		}
		call = &refreshCall{done: make(chan struct{})}
		p.inflight = call
		go p.runRefresh(call, p.token, forceCtx)
	}
	p.mu.Unlock()

	select {
	case <-call.done:
	case <-forceCtx.Done():
		return "", forceCtx.Err()
	}
	if call.err != nil {
		return "", call.err
	}
	return call.token.AccessToken, nil
}

// runRefresh performs the single in-flight refresh. It runs on a detached,
// bounded context so the caller that happens to lead the refresh cannot cancel
// the round trip every other waiter depends on. Context values are preserved.
func (p *ManagedTokenProvider) runRefresh(call *refreshCall, current *cred.Token, leaderCtx context.Context) {
	refreshCtx, cancel := context.WithTimeout(context.WithoutCancel(leaderCtx), refreshTimeout)
	defer cancel()

	token, err := p.performRefresh(refreshCtx, current)

	p.mu.Lock()
	p.inflight = nil
	call.token, call.err = token, err
	p.mu.Unlock()
	close(call.done)
}

// performRefresh exchanges the refresh token, caches the result immediately and
// then persists it (reusing the in-memory master key for token.enc so a daemon
// never waits on a terminal).
func (p *ManagedTokenProvider) performRefresh(refreshCtx context.Context, current *cred.Token) (*cred.Token, error) {
	if current == nil || current.RefreshToken == "" {
		return nil, ErrAuthExpired
	}
	refreshed, err := p.oauth.Refresh(refreshCtx, current.RefreshToken)
	if err != nil {
		return nil, err
	}
	if refreshed.AccessToken == "" {
		return nil, ErrAuthExpired
	}

	// Publish before persisting: a rotated refresh token that never reaches the
	// store must still be used, otherwise every later refresh replays the
	// now-invalid old token and the daemon stays locked out until a new
	// interactive login.
	p.mu.Lock()
	p.token = refreshed
	p.mu.Unlock()

	if _, err := p.store.Save(refreshed); err != nil {
		p.oauth.logger.Warn("oauth token refreshed but the rotated refresh token could not be persisted; the new token stays in use until gsync restarts",
			"error", err)
	}
	return refreshed, nil
}

// tokenIsFresh reports whether token can still be handed out without a refresh.
func tokenIsFresh(token *cred.Token, now time.Time) bool {
	return token != nil && token.AccessToken != "" && now.Add(refreshMargin).Before(token.Expiry)
}
