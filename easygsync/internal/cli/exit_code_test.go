package cli

import (
	"errors"
	"fmt"
	"os"
	"syscall"
	"testing"

	"github.com/chenpey/easy_suite/easygsync/internal/auth"
	"github.com/chenpey/easy_suite/easygsync/internal/drive"
	"github.com/chenpey/easy_suite/easygsync/internal/engine"
	"github.com/chenpey/easy_suite/easygsync/internal/lock"
)

// TestExitCodeTable pins the frozen exit code table, including the severity
// aggregation 130/143 > 6 > 4 > 3 > 2 > 1 of design §7.2.
func TestExitCodeTable(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want int
	}{
		{"success", nil, exitSuccess},
		{"sigint", signalExitError(os.Interrupt, nil), exitInterruptedINT},
		{"sigterm", signalExitError(syscall.SIGTERM, nil), exitInterruptedTRM},
		{"signal beats everything", signalExitError(os.Interrupt, engine.ErrCircuitBreakerTripped), exitInterruptedINT},
		{"lock", lock.ErrLocked, exitLockBusy},
		{"auth wins over circuit breaker", errors.Join(engine.ErrCircuitBreakerTripped, auth.ErrAuthExpired), exitAuth},
		{"revoked grant", auth.ErrAuthExpired, exitAuth},
		{"401 after refresh", drive.ErrUnauthorized, exitAuth},
		{"401 after refresh wins over circuit breaker", errors.Join(engine.ErrCircuitBreakerTripped, drive.ErrUnauthorized), exitAuth},
		{"drive api disabled", fmt.Errorf("drive: create folder: %w", drive.ErrAccessNotConfigured), exitAuth},
		{"missing client id", auth.ErrMissingClientID, exitAuth},
		{"circuit breaker", engine.ErrCircuitBreakerTripped, exitCircuitBreaker},
		{"unknown job", engine.ErrJobNotFound, exitConfig},
		{"config error", errInvalidInput, exitConfig},
		{"config error yields to auth", errors.Join(errInvalidInput, auth.ErrAuthExpired), exitAuth},
		{"generic", errors.New("disk full"), exitFailure},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			if got := exitCode(testCase.err); got != testCase.want {
				t.Fatalf("exitCode(%v) = %d, want %d", testCase.err, got, testCase.want)
			}
		})
	}
}
