package scheduler

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/config"
	"github.com/chenpey/easy_suite/easygsync/internal/drive"
	"github.com/chenpey/easy_suite/easygsync/internal/engine"
)

// fakeRunner records every cycle it is asked to run, together with the wall
// clock the daemon saw, so a test can prove a tick was skipped rather than run.
type fakeRunner struct {
	mu        sync.Mutex
	calls     int
	err       error
	lastOpts  engine.RunOptions
	runClocks []time.Time
	clock     func() time.Time
	// gate, when non-nil, makes every cycle block until the test sends on it.
	gate chan struct{}
	// panicOnRun makes every cycle panic instead of returning.
	panicOnRun bool
}

func (r *fakeRunner) Run(stopCtx, forceCtx context.Context, opts engine.RunOptions) (*engine.RunSummary, error) {
	r.mu.Lock()
	r.calls++
	r.lastOpts = opts
	r.runClocks = append(r.runClocks, r.clock())
	err := r.err
	gate := r.gate
	panicOnRun := r.panicOnRun
	r.mu.Unlock()
	if gate != nil {
		<-gate
	}
	if panicOnRun {
		panic("uploader panicked")
	}
	if err != nil {
		return nil, err
	}
	// Return one job so a regression that reintroduces the per-job summary log
	// in the scheduler is caught by TestSchedulerWindowsAndStop.
	return &engine.RunSummary{Jobs: []engine.JobSummary{{
		JobName:       "docs",
		Strategy:      "sync",
		Status:        "success",
		FilesUploaded: 1,
	}}}, nil
}

func (r *fakeRunner) callCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.calls
}

func (r *fakeRunner) clocks() []time.Time {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]time.Time(nil), r.runClocks...)
}

// fakeLocker counts TryLock/Unlock and can pretend another process holds the
// lock.
type fakeLocker struct {
	mu       sync.Mutex
	busy     bool
	tryCalls int
	unlocks  int
}

func (l *fakeLocker) TryLock() (bool, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.tryCalls++
	return !l.busy, nil
}

func (l *fakeLocker) Unlock() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.unlocks++
	return nil
}

func (l *fakeLocker) setBusy(busy bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.busy = busy
}

func (l *fakeLocker) tryLockCount() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.tryCalls
}

func (l *fakeLocker) unlockCount() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.unlocks
}

// timerFactory hands the daemon one-shot timers that share a single channel, so a
// test can fire a wait by hand and still observe how often the daemon armed one.
// Sending on the unbuffered channel blocks until the daemon receives the wait, so
// consecutive sends are ordered.
type timerFactory struct {
	channel chan time.Time

	mu   sync.Mutex
	arms int
}

func newTimerFactory() *timerFactory {
	return &timerFactory{channel: make(chan time.Time)}
}

func (f *timerFactory) newTimer(time.Duration) timer {
	f.mu.Lock()
	f.arms++
	f.mu.Unlock()
	return fakeTimer{channel: f.channel}
}

func (f *timerFactory) armCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.arms
}

func (f *timerFactory) wait() { f.channel <- time.Unix(0, 0) }

// fakeTimer is one armed wait of the fake factory.
type fakeTimer struct {
	channel chan time.Time
}

func (t fakeTimer) C() <-chan time.Time { return t.channel }

func (t fakeTimer) Stop() {}

// fakeClock is a mutex protected wall clock: the daemon goroutine and the test
// goroutine both touch it.
type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Set(now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = now
}

// syncBuffer is a bytes.Buffer safe for concurrent use.
type syncBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.String()
}

// testDaemon bundles a daemon with its fakes and a controllable clock.
type testDaemon struct {
	t      *testing.T
	daemon *Daemon
	runner *fakeRunner
	locker *fakeLocker
	timers *timerFactory
	clock  *fakeClock
	logs   *syncBuffer
}

func newTestDaemon(t *testing.T, windows []config.TimeWindow, now time.Time) *testDaemon {
	t.Helper()
	cfg := &config.Config{
		Version: 1,
		Schedule: config.ScheduleConfig{
			IntervalMinutes: 30,
			AllowedWindows:  windows,
		},
		Security: config.SecurityConfig{MaxDeleteCount: 20, MaxDeleteRatio: 0.10, ChunkSizeMB: 8},
		Jobs: []config.JobConfig{{
			Name:      "docs",
			LocalDir:  t.TempDir(),
			RemoteDir: "/docs",
			Strategy:  "sync",
		}},
	}
	clock := &fakeClock{now: now}
	logs := &syncBuffer{}
	td := &testDaemon{
		t:      t,
		runner: &fakeRunner{clock: clock.Now},
		locker: &fakeLocker{},
		timers: newTimerFactory(),
		clock:  clock,
		logs:   logs,
	}
	td.daemon = NewDaemon(cfg, td.runner, td.locker, clock.Now,
		slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})))
	td.daemon.newTimer = td.timers.newTimer
	return td
}

// start runs the daemon in the background and waits until its immediate cycle
// went through.
func (td *testDaemon) start() (context.CancelFunc, <-chan error) {
	stopCtx, cancel := context.WithCancel(context.Background())
	forceCtx, forceCancel := context.WithCancel(context.Background())
	result := make(chan error, 1)
	go func() {
		defer forceCancel()
		result <- td.daemon.Run(stopCtx, forceCtx, false)
	}()
	waitFor(td.t, func() bool { return td.locker.tryLockCount() >= 1 })
	return cancel, result
}

// TestSchedulerWindowsAndStop covers the daemon contract: the window is evaluated
// immediately, normal and overnight windows gate each cycle, and cancelling
// stopCtx ends Run without an error.
func TestSchedulerWindowsAndStop(t *testing.T) {
	t.Run("normal window", func(t *testing.T) {
		daemon := newTestDaemon(t, []config.TimeWindow{{Start: "02:00", End: "04:00"}},
			time.Date(2026, 12, 15, 3, 0, 0, 0, time.Local))
		cancel, result := daemon.start()
		defer cancel()

		if got := daemon.runner.callCount(); got != 1 {
			t.Fatalf("immediate cycle count = %d, want 1", got)
		}

		// Outside the window the tick is skipped.
		daemon.clock.Set(time.Date(2026, 12, 15, 12, 0, 0, 0, time.Local))
		daemon.timers.wait()
		waitFor(t, func() bool { return strings.Count(daemon.logs.String(), outOfWindowLog) == 1 })
		// Inside the window again the cycle runs.
		daemon.clock.Set(time.Date(2026, 12, 15, 3, 30, 0, 0, time.Local))
		daemon.timers.wait()
		waitFor(t, func() bool { return daemon.runner.callCount() == 2 })

		clocks := daemon.runner.clocks()
		if len(clocks) != 2 {
			t.Fatalf("recorded cycles = %d, want 2", len(clocks))
		}
		if clocks[1].Hour() != 3 || clocks[1].Minute() != 30 {
			t.Fatalf("second cycle ran at %s, want 03:30 (the 12:00 tick must be skipped)", clocks[1])
		}
		if got := daemon.locker.tryLockCount(); got != 2 {
			t.Fatalf("lock attempts = %d, want 2 (one per allowed tick)", got)
		}

		cancel()
		if err := <-result; err != nil {
			t.Fatalf("Run error = %v, want nil after a clean stop", err)
		}
		if daemon.locker.unlockCount() != 2 {
			t.Fatalf("lock releases = %d, want 2", daemon.locker.unlockCount())
		}
		logs := daemon.logs.String()
		for _, want := range []string{
			daemonStartedLog, "interval_minutes=30", "allowed_windows=1", "dry_run=false",
			`msg="` + daemonStoppedLog + `"`,
		} {
			if !strings.Contains(logs, want) {
				t.Fatalf("daemon logs are missing %q:\n%s", want, logs)
			}
		}
		if strings.Contains(logs, "scheduler: job finished") {
			t.Fatalf("daemon still emits the duplicate per-job summary log:\n%s", logs)
		}
		if strings.Contains(logs, daemonStoppedWithErrorLog) {
			t.Fatalf("clean stop logged an error:\n%s", logs)
		}
	})

	t.Run("overnight window", func(t *testing.T) {
		daemon := newTestDaemon(t, []config.TimeWindow{{Start: "22:00", End: "06:00"}},
			time.Date(2026, 12, 15, 23, 30, 0, 0, time.Local))
		cancel, result := daemon.start()
		defer cancel()

		if got := daemon.runner.callCount(); got != 1 {
			t.Fatalf("cycle count at 23:30 = %d, want 1", got)
		}

		daemon.clock.Set(time.Date(2026, 12, 15, 3, 0, 0, 0, time.Local))
		daemon.timers.wait()
		waitFor(t, func() bool { return daemon.runner.callCount() == 2 })

		daemon.clock.Set(time.Date(2026, 12, 15, 6, 30, 0, 0, time.Local))
		daemon.timers.wait()
		waitFor(t, func() bool { return strings.Count(daemon.logs.String(), outOfWindowLog) == 1 })
		daemon.clock.Set(time.Date(2026, 12, 15, 3, 0, 0, 0, time.Local))
		daemon.timers.wait()
		waitFor(t, func() bool { return daemon.runner.callCount() == 3 })

		clocks := daemon.runner.clocks()
		if clocks[2].Hour() != 3 {
			t.Fatalf("third cycle ran at %s, want 03:00 (the 06:30 tick must be skipped)", clocks[2])
		}

		cancel()
		if err := <-result; err != nil {
			t.Fatalf("Run error = %v, want nil", err)
		}
	})

	t.Run("empty window allows every time", func(t *testing.T) {
		daemon := newTestDaemon(t, nil, time.Date(2026, 12, 15, 12, 0, 0, 0, time.Local))
		cancel, result := daemon.start()
		defer cancel()

		daemon.timers.wait()
		waitFor(t, func() bool { return daemon.runner.callCount() == 2 })

		cancel()
		if err := <-result; err != nil {
			t.Fatalf("Run error = %v, want nil", err)
		}
		if daemon.runner.lastOpts.DryRun {
			t.Fatal("RunOptions.DryRun = true, want false without --dry-run")
		}
	})

	t.Run("expired credential stops the daemon", func(t *testing.T) {
		daemon := newTestDaemon(t, nil, time.Date(2026, 12, 15, 12, 0, 0, 0, time.Local))
		// A 401 that survived the forced token refresh is a dead credential too.
		daemon.runner.err = drive.ErrUnauthorized

		stopCtx, cancel := context.WithCancel(context.Background())
		defer cancel()
		result := make(chan error, 1)
		go func() { result <- daemon.daemon.Run(stopCtx, context.Background(), false) }()

		select {
		case err := <-result:
			if !engine.IsAuthExpired(err) {
				t.Fatalf("Run error = %v, want a credential-expiry error", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("Run kept running after the credential expired")
		}
		logs := daemon.logs.String()
		for _, want := range []string{
			`msg="` + daemonStartedLog + `"`,
			`msg="` + daemonStoppedWithErrorLog + `"`,
			"level=ERROR", "error=", "401",
		} {
			if !strings.Contains(logs, want) {
				t.Fatalf("credential-expiry logs are missing %q:\n%s", want, logs)
			}
		}
		if strings.Contains(logs, `msg="`+daemonStoppedLog+`"`) {
			t.Fatalf("abnormal stop also logged a clean stop:\n%s", logs)
		}
	})
}

// TestReentrantLockSkip covers the daemon half of AC-12: a busy sync.lock is a
// WARN and a skipped tick, never an exit.
func TestReentrantLockSkip(t *testing.T) {
	daemon := newTestDaemon(t, nil, time.Date(2026, 12, 15, 12, 0, 0, 0, time.Local))
	daemon.locker.setBusy(true)

	cancel, result := daemon.start()
	defer cancel()

	if got := daemon.runner.callCount(); got != 0 {
		t.Fatalf("cycle count with a busy lock = %d, want 0", got)
	}
	waitFor(t, func() bool { return strings.Contains(daemon.logs.String(), busyLockLog) })
	if !strings.Contains(daemon.logs.String(), busyLockLog) {
		t.Fatalf("daemon did not log the skipped tick:\n%s", daemon.logs.String())
	}
	select {
	case err := <-result:
		t.Fatalf("the daemon exited on a busy lock: %v", err)
	default:
	}

	// Once the lock is free the next tick runs normally.
	daemon.locker.setBusy(false)
	daemon.timers.wait()
	waitFor(t, func() bool { return daemon.runner.callCount() == 1 })

	cancel()
	if err := <-result; err != nil {
		t.Fatalf("Run error = %v, want nil", err)
	}
}

// Log fragments the scheduler must emit; tests wait for them to synchronise with
// the daemon goroutine instead of sleeping.
const (
	outOfWindowLog            = "outside the allowed windows"
	busyLockLog               = "previous sync still running, skipping tick"
	daemonStartedLog          = "scheduler: daemon started"
	daemonStoppedLog          = "scheduler: daemon stopped"
	daemonStoppedWithErrorLog = "scheduler: daemon stopped with error"
)

// waitFor polls condition until it holds or the test times out.
func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("condition not reached before the timeout")
		}
		time.Sleep(time.Millisecond)
	}
}

// TestDaemonRearmsAfterCycleFinishes covers the re-arm contract: the next wait is
// started only once the running cycle returned, so a backup that outlasts
// interval_minutes cannot overlap with its successor.
func TestDaemonRearmsAfterCycleFinishes(t *testing.T) {
	daemon := newTestDaemon(t, nil, time.Date(2026, 12, 15, 12, 0, 0, 0, time.Local))
	gate := make(chan struct{}, 1)
	daemon.runner.mu.Lock()
	daemon.runner.gate = gate
	daemon.runner.mu.Unlock()

	stopCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- daemon.daemon.Run(stopCtx, context.Background(), false) }()

	// The immediate cycle is still running: no wait may be armed yet.
	waitFor(t, func() bool { return daemon.runner.callCount() == 1 })
	if got := daemon.timers.armCount(); got != 0 {
		t.Fatalf("timers armed while the first cycle was still running = %d, want 0", got)
	}

	gate <- struct{}{}
	waitFor(t, func() bool { return daemon.timers.armCount() == 1 })

	// The second cycle runs long again: the re-arm must wait for it.
	daemon.timers.wait()
	waitFor(t, func() bool { return daemon.runner.callCount() == 2 })
	if got := daemon.timers.armCount(); got != 1 {
		t.Fatalf("timers armed while the second cycle was still running = %d, want 1", got)
	}

	gate <- struct{}{}
	waitFor(t, func() bool { return daemon.timers.armCount() == 2 })

	cancel()
	if err := <-result; err != nil {
		t.Fatalf("Run error = %v, want nil after a clean stop", err)
	}
}

// TestDaemonRecoversPanic covers the loop guard: a panicking cycle is logged at
// ERROR, the sync lock is still released and the panic surfaces as the daemon
// error so the service stops with a visible cause.
func TestDaemonRecoversPanic(t *testing.T) {
	daemon := newTestDaemon(t, nil, time.Date(2026, 12, 15, 12, 0, 0, 0, time.Local))
	daemon.runner.panicOnRun = true

	stopCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- daemon.daemon.Run(stopCtx, context.Background(), false) }()

	select {
	case err := <-result:
		if err == nil || !strings.Contains(err.Error(), "panicked") {
			t.Fatalf("Run error = %v, want a panic-derived error", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Run kept running after a cycle panicked")
	}
	logs := daemon.logs.String()
	if !strings.Contains(logs, "level=ERROR") || !strings.Contains(logs, "panicked") {
		t.Fatalf("the panic was not logged at ERROR:\n%s", logs)
	}
	if !strings.Contains(logs, `msg="`+daemonStoppedWithErrorLog+`"`) {
		t.Fatalf("panic exit did not log daemon stopped with error:\n%s", logs)
	}
	if got := daemon.locker.unlockCount(); got != 1 {
		t.Fatalf("sync lock releases = %d, want 1 (the panic must not leak the lock)", got)
	}
}
