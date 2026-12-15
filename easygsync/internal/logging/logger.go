// Package logging provides the structured logger used by every gsync
// component together with the credential redaction layer required by the
// security contract: no token, secret, passphrase or API key may ever reach a
// log sink in plaintext.
package logging

import (
	"context"
	"io"
	"log/slog"
	"net/url"
	"strings"
)

// redactedMarker replaces any value whose attribute key looks like a credential.
const redactedMarker = "[REDACTED]"

// sensitiveKeyFragments are matched case-insensitively as substrings of slog
// attribute keys.
var sensitiveKeyFragments = []string{
	"token",
	"client_secret",
	"authorization",
	"master_key",
	"passphrase",
	"password",
	"secret",
	"api_key",
	"private_key",
}

// sensitiveExactKeys are matched case-insensitively against the whole attribute
// key. They are too short to be matched as substrings without redacting
// credential-free keys such as "keyword" or "keyring".
var sensitiveExactKeys = []string{"key"}

// sensitiveQueryKeys are stripped by SanitizeURL. The match is exact and
// case-insensitive, so `?Token=` and `?CODE=` are redacted as well.
var sensitiveQueryKeys = []string{
	"access_token",
	"refresh_token",
	"upload_id",
	"token",
	"code",
}

// RedactingHandler wraps another slog.Handler and rewrites credential-bearing
// attributes before they are formatted.
type RedactingHandler struct {
	next slog.Handler
}

// NewRedactingHandler wraps next so that every record it receives has been
// redacted.
func NewRedactingHandler(next slog.Handler) *RedactingHandler {
	return &RedactingHandler{next: next}
}

// Enabled reports whether the wrapped handler accepts records at level.
func (h *RedactingHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.next.Enabled(ctx, level)
}

// Handle redacts the record message and attributes and forwards it to the
// wrapped handler.
func (h *RedactingHandler) Handle(ctx context.Context, rec slog.Record) error {
	clean := slog.NewRecord(rec.Time, rec.Level, sanitizeText(rec.Message), rec.PC)
	rec.Attrs(func(attr slog.Attr) bool {
		clean.AddAttrs(redactAttr(attr))
		return true
	})
	return h.next.Handle(ctx, clean)
}

// WithAttrs redacts the attributes carried into child loggers.
func (h *RedactingHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	clean := make([]slog.Attr, len(attrs))
	for i, attr := range attrs {
		clean[i] = redactAttr(attr)
	}
	return &RedactingHandler{next: h.next.WithAttrs(clean)}
}

// WithGroup keeps the redaction wrapper around grouped child loggers.
func (h *RedactingHandler) WithGroup(name string) slog.Handler {
	return &RedactingHandler{next: h.next.WithGroup(name)}
}

// NewLogger builds a text logger writing to w at the given level, with all
// attributes passed through RedactingHandler.
func NewLogger(w io.Writer, level slog.Level) *slog.Logger {
	handler := slog.NewTextHandler(w, &slog.HandlerOptions{Level: level})
	return slog.New(NewRedactingHandler(handler))
}

// ParseLevel maps GSYNC_LOG_LEVEL values onto slog levels. Unknown values fall
// back to INFO.
func ParseLevel(s string) slog.Level {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "debug":
		return slog.LevelDebug
	case "warn", "warning":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}

// redactAttr returns attr with nested groups redacted and credential-bearing,
// URL-valued string or error attributes sanitised.
func redactAttr(attr slog.Attr) slog.Attr {
	if attr.Value.Kind() == slog.KindGroup {
		group := attr.Value.Group()
		clean := make([]slog.Attr, len(group))
		for i, inner := range group {
			clean[i] = redactAttr(inner)
		}
		return slog.Attr{Key: attr.Key, Value: slog.GroupValue(clean...)}
	}
	if isSensitiveKey(attr.Key) {
		return slog.String(attr.Key, redactedMarker)
	}
	switch attr.Value.Kind() {
	case slog.KindString:
		return slog.String(attr.Key, SanitizeURL(attr.Value.String()))
	case slog.KindAny:
		// A transport error such as *url.Error renders the request URL it
		// failed on, including a resumable session's upload_id. Redact the
		// formatted message instead of passing the object through.
		if err, ok := attr.Value.Any().(error); ok {
			return slog.String(attr.Key, SanitizeURL(err.Error()))
		}
	}
	return attr
}

// isSensitiveKey reports whether a log attribute key names a credential.
func isSensitiveKey(key string) bool {
	lower := strings.ToLower(key)
	for _, exact := range sensitiveExactKeys {
		if lower == exact {
			return true
		}
	}
	for _, fragment := range sensitiveKeyFragments {
		if strings.Contains(lower, fragment) {
			return true
		}
	}
	return false
}

// SanitizeURL erases OAuth codes, tokens and upload identifiers from URL query
// strings. Non-URL strings and URLs without sensitive parameters are returned
// unchanged; text that merely embeds a URL (an error message, for example) has
// its "key=value" credentials scrubbed in place.
func SanitizeURL(raw string) string {
	parsed, err := url.Parse(raw)
	if err == nil && parsed.RawQuery != "" {
		query := parsed.Query()
		var sensitive []string
		for key := range query {
			if isSensitiveName(key) {
				sensitive = append(sensitive, key)
			}
		}
		if len(sensitive) == 0 {
			return raw
		}
		for _, key := range sensitive {
			query.Set(key, redactedMarker)
		}
		parsed.RawQuery = query.Encode()
		return parsed.String()
	}
	if !strings.Contains(raw, "=") {
		return raw
	}
	return scrubSensitivePairs(raw, true)
}

// sanitizeText redacts credential-bearing "key=value" pairs in free text, such
// as a log message or an error string, where the pair is not necessarily part of
// a URL query.
func sanitizeText(text string) string {
	if !strings.Contains(text, "=") {
		return text
	}
	return scrubSensitivePairs(text, false)
}

// isSensitiveQueryKey reports whether a query parameter name is a credential.
// The comparison is case-insensitive: OAuth servers and hand-built URLs spell
// these parameters inconsistently (`?Token=`, `?CODE=`).
func isSensitiveQueryKey(key string) bool {
	lower := strings.ToLower(key)
	for _, sensitive := range sensitiveQueryKeys {
		if lower == sensitive {
			return true
		}
	}
	return false
}

// isSensitiveName reports whether a query parameter or key=value name carries a
// credential, accepting both the exact OAuth parameter spellings and the broader
// attribute-key rules (so `client_secret=` and `api_key=` are caught inside free
// text as well).
func isSensitiveName(key string) bool {
	return isSensitiveQueryKey(key) || isSensitiveKey(key)
}

// scrubSensitivePairs replaces `<sensitive key>=<value>` with a redaction marker.
// With requireQuerySeparator the pair must follow a '?', '&' or ';' (or start the
// text), because only those introduce query parameters. Positions always come
// from the original string and only ASCII key bytes are stepped over, so a
// lower-cased copy can never shift the offsets (İ lower-cases to two runes).
func scrubSensitivePairs(text string, requireQuerySeparator bool) string {
	var out strings.Builder
	cursor, copied := 0, 0
	for cursor < len(text) {
		equals := strings.IndexByte(text[cursor:], '=')
		if equals < 0 {
			break
		}
		equals += cursor
		start := equals
		for start > cursor && isKeyByte(text[start-1]) {
			start--
		}
		key := text[start:equals]
		precededBySeparator := start == 0 || isQuerySeparator(text[start-1])
		if !isSensitiveName(key) || (requireQuerySeparator && !precededBySeparator) {
			cursor = equals + 1
			continue
		}
		end := equals + 1
		for end < len(text) && !isQueryValueTerminator(text[end]) {
			end++
		}
		out.WriteString(text[copied:start])
		out.WriteString(key)
		out.WriteString("=")
		out.WriteString(redactedMarker)
		cursor, copied = end, end
	}
	out.WriteString(text[copied:])
	return out.String()
}

// isKeyByte reports whether b can be part of a query parameter name.
func isKeyByte(b byte) bool {
	switch {
	case b >= 'a' && b <= 'z', b >= 'A' && b <= 'Z', b >= '0' && b <= '9':
		return true
	case b == '_', b == '-', b == '.':
		return true
	default:
		return false
	}
}

// isQuerySeparator reports whether b can precede a query parameter name.
func isQuerySeparator(b byte) bool {
	return b == '?' || b == '&' || b == ';'
}

// isQueryValueTerminator reports whether b ends a query parameter value.
func isQueryValueTerminator(b byte) bool {
	switch b {
	case '&', ';', ' ', '\t', '\n', '\r', '"', '\'', ')', '>', ',':
		return true
	default:
		return false
	}
}
