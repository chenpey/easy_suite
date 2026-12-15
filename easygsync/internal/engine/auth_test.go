package engine

import (
	"context"
	"errors"
	"testing"

	"github.com/chenpey/easy_suite/easygsync/internal/drive"
)

// failingAuthError is a test double for a credential error that is not the
// engine's business to know about.
type failingAuthError struct{ expired bool }

func (e failingAuthError) Error() string       { return "test credential error" }
func (e failingAuthError) IsAuthExpired() bool { return e.expired }

// TestIsAuthExpiredClassification pins the classification shared by the sync
// loop, the daemon and the CLI exit code table.
func TestIsAuthExpiredClassification(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{name: "drive 401 after refresh", err: drive.ErrUnauthorized, want: true},
		{name: "wrapped drive 401", err: errors.Join(errors.New("job failed"), drive.ErrUnauthorized), want: true},
		{name: "credential error type", err: failingAuthError{expired: true}, want: true},
		{name: "type saying not expired", err: failingAuthError{expired: false}, want: false},
		{name: "plain error", err: errors.New("disk full"), want: false},
		{name: "nil", err: nil, want: false},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			if got := IsAuthExpired(testCase.err); got != testCase.want {
				t.Fatalf("IsAuthExpired(%v) = %v, want %v", testCase.err, got, testCase.want)
			}
		})
	}
}

// TestPersistedUnauthorizedStopsRemainingWork covers the dead-credential
// contract: a 401 that survived the forced refresh stops the remaining files of
// the running job and every following job, matching the auth.ErrAuthExpired
// behaviour the CLI maps onto exit code 4.
func TestPersistedUnauthorizedStopsRemainingWork(t *testing.T) {
	firstDir := t.TempDir()
	secondDir := t.TempDir()
	writeTestFile(t, firstDir, "a.txt", "alpha")
	writeTestFile(t, firstDir, "b.txt", "bravo")
	writeTestFile(t, secondDir, "c.txt", "charlie")

	harness := newHarness(t,
		syncJob("first", firstDir, "/first", false),
		syncJob("second", secondDir, "/second", false),
	)
	// This test pins the deterministic serial ordering (a.txt uploaded before
	// b.txt fails); concurrent ordering is covered by TestSyncConcurrentUploads.
	harness.cfg.Security.MaxConcurrentUploads = 1
	harness.drive.mu.Lock()
	harness.drive.findErr = func(name string) error {
		if name == "b.txt" {
			return drive.ErrUnauthorized
		}
		return nil
	}
	harness.drive.mu.Unlock()

	summary, err := harness.run(RunOptions{})
	if !IsAuthExpired(err) {
		t.Fatalf("Run error = %v, want a credential-expiry error", err)
	}
	if len(summary.Jobs) != 1 {
		t.Fatalf("job summaries = %d, want 1 (the engine stops after the dead credential)", len(summary.Jobs))
	}
	if got := summary.Jobs[0].Status; got != statusFailed {
		t.Fatalf("first job status = %q, want %q", got, statusFailed)
	}
	if got := summary.Jobs[0].FilesUploaded; got != 1 {
		t.Fatalf("first job uploaded = %d, want 1 (a.txt only, b.txt aborts the job)", got)
	}
	if got := harness.drive.uploadCalls; got != 1 {
		t.Fatalf("upload calls = %d, want 1", got)
	}
	stats, err := harness.store.GetJobStats(context.Background(), "second")
	if err != nil {
		t.Fatalf("read stats of job second: %v", err)
	}
	if stats.LastRun != nil {
		t.Fatalf("job second ran despite the dead credential: %+v", stats.LastRun)
	}
}
