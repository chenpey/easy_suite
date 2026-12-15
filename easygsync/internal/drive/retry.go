// Package drive implements the subset of the Google Drive REST v3 API that
// gsync needs: metadata queries, folder resolution, resumable chunked uploads
// with streaming MD5 and end-to-end integrity verification, and the single
// soft-delete path (PATCH {"trashed": true}).
//
// The package is deliberately free of any dependency on internal/state or
// internal/auth: callers bridge their own storage through the SessionStore
// interface and their own credentials through TokenSource.
package drive

import (
	"context"
	"encoding/json"
	"math/rand"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	defaultMaxRetries = 5
	defaultBaseDelay  = time.Second
	defaultMaxDelay   = 60 * time.Second
	jitterFraction    = 0.25
)

// RetryPolicy controls how transient Drive API failures are retried.
//
// Sleep is called with a waitCtx linked to both the caller's stopCtx and
// forceCtx, so a first SIGINT wakes the backoff in milliseconds instead of
// sleeping out the 30s forceCtx grace period.
type RetryPolicy struct {
	MaxRetries int
	BaseDelay  time.Duration
	MaxDelay   time.Duration
	Sleep      func(waitCtx context.Context, d time.Duration) error
	Jitter     func(d time.Duration) time.Duration
}

// DefaultRetryPolicy returns the frozen policy: 5 retries starting at 1s
// doubling up to a 60s ceiling with ±25% jitter.
func DefaultRetryPolicy() RetryPolicy {
	return RetryPolicy{
		MaxRetries: defaultMaxRetries,
		BaseDelay:  defaultBaseDelay,
		MaxDelay:   defaultMaxDelay,
		Sleep:      sleepContext,
		Jitter:     jitterDuration,
	}
}

// withDefaults fills every unset field so a zero RetryPolicy still retries.
func (p RetryPolicy) withDefaults() RetryPolicy {
	def := DefaultRetryPolicy()
	if p.MaxRetries <= 0 {
		p.MaxRetries = def.MaxRetries
	}
	if p.BaseDelay <= 0 {
		p.BaseDelay = def.BaseDelay
	}
	if p.MaxDelay <= 0 {
		p.MaxDelay = def.MaxDelay
	}
	if p.Sleep == nil {
		p.Sleep = def.Sleep
	}
	if p.Jitter == nil {
		p.Jitter = def.Jitter
	}
	return p
}

// backoff returns the jittered delay before retry number attempt (1-based).
func (p RetryPolicy) backoff(attempt int) time.Duration {
	delay := p.BaseDelay
	for i := 1; i < attempt; i++ {
		if delay >= p.MaxDelay {
			break
		}
		delay *= 2
	}
	if delay > p.MaxDelay {
		delay = p.MaxDelay
	}
	if p.Jitter != nil {
		delay = p.Jitter(delay)
	}
	if delay > p.MaxDelay {
		delay = p.MaxDelay
	}
	if delay < 0 {
		delay = 0
	}
	return delay
}

// sleepContext waits for d unless waitCtx is cancelled first.
func sleepContext(waitCtx context.Context, d time.Duration) error {
	if err := waitCtx.Err(); err != nil {
		return err
	}
	if d <= 0 {
		return nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-waitCtx.Done():
		return waitCtx.Err()
	case <-timer.C:
		return nil
	}
}

// jitterDuration spreads d by ±25% so parallel gsync instances do not retry in
// lockstep.
func jitterDuration(d time.Duration) time.Duration {
	if d <= 0 {
		return 0
	}
	factor := 1 + (rand.Float64()*2-1)*jitterFraction
	return time.Duration(float64(d) * factor)
}

// linkedWaitContext returns a context cancelled as soon as either stopCtx or
// forceCtx is cancelled.
func linkedWaitContext(stopCtx, forceCtx context.Context) (context.Context, context.CancelFunc) {
	waitCtx, cancel := context.WithCancel(forceCtx)
	stop := context.AfterFunc(stopCtx, cancel)
	return waitCtx, func() {
		stop()
		cancel()
	}
}

// ParseRetryAfter decodes a Retry-After header given either as a delay in
// seconds or as an HTTP-date. ok is false when the value is absent or invalid.
func ParseRetryAfter(val string, now time.Time) (time.Duration, bool) {
	val = strings.TrimSpace(val)
	if val == "" {
		return 0, false
	}
	if seconds, err := strconv.ParseInt(val, 10, 64); err == nil {
		if seconds < 0 {
			return 0, false
		}
		return time.Duration(seconds) * time.Second, true
	}
	when, err := http.ParseTime(val)
	if err != nil {
		return 0, false
	}
	delay := when.Sub(now)
	if delay < 0 {
		delay = 0
	}
	return delay, true
}

// rateLimitReasons are the Drive error reasons that mark a 403 as transient;
// any other 403 is a permanent failure and must not be retried.
var rateLimitReasons = []string{
	"rateLimitExceeded",
	"userRateLimitExceeded",
	"sharingRateLimitExceeded",
	"backendError",
}

// googleErrorEnvelope is the Drive error document. A transient reason is
// published in exactly one of three places: error.errors[].reason (the classic
// form), error.status (the newer enum) or a top-level reason.
type googleErrorEnvelope struct {
	Error struct {
		Status string `json:"status"`
		Errors []struct {
			Reason string `json:"reason"`
		} `json:"errors"`
	} `json:"error"`
	Reason string `json:"reason"`
}

// IsRateLimit403 reports whether a 403 response body carries a transient
// rate-limit reason. The structured reason is authoritative: a body that parses
// into the Drive error shape is decided by its reason fields alone, so an
// unrelated 403 whose message merely mentions a reason token is not retried.
// Only a body that is not shaped like a Google error document falls back to the
// substring scan for proxies and HTML error pages.
func IsRateLimit403(body []byte) bool {
	if len(body) == 0 {
		return false
	}
	matched, structured := rateLimitReasonsFromJSON(body)
	if structured {
		return matched
	}
	text := string(body)
	for _, reason := range rateLimitReasons {
		if strings.Contains(text, reason) {
			return true
		}
	}
	return false
}

// rateLimitReasonsFromJSON reads the reason fields of a Drive error document.
// structured is false when the payload is not that document (invalid JSON, or a
// JSON value without any reason field), which is what enables the fallback.
func rateLimitReasonsFromJSON(body []byte) (matched, structured bool) {
	var envelope googleErrorEnvelope
	if err := json.Unmarshal(body, &envelope); err != nil {
		return false, false
	}
	candidates := make([]string, 0, len(envelope.Error.Errors)+2)
	for _, item := range envelope.Error.Errors {
		candidates = append(candidates, item.Reason)
	}
	candidates = append(candidates, envelope.Error.Status, envelope.Reason)
	for _, candidate := range candidates {
		if candidate == "" {
			continue
		}
		structured = true
		for _, reason := range rateLimitReasons {
			if strings.EqualFold(candidate, reason) {
				return true, true
			}
		}
	}
	return false, structured
}
