// Package scheduler turns gsync into a long-running backup agent: it evaluates
// the configured time windows, guards against re-entry with the process lock and
// drives the engine on the configured interval.
package scheduler

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"time"

	"github.com/chenpey/easy_suite/easygsync/internal/config"
	"github.com/chenpey/easy_suite/easygsync/internal/engine"
	"github.com/chenpey/easy_suite/easygsync/internal/lock"
)

// Runner executes one backup cycle; *engine.Engine implements it.
type Runner interface {
	Run(stopCtx, forceCtx context.Context, opts engine.RunOptions) (*engine.RunSummary, error)
}

// Compile-time contract: the engine is the production Runner.
var _ Runner = (*engine.Engine)(nil)

// timer is the one-shot wait primitive the daemon needs, so tests can drive the
// cycle from a channel they control.
type timer interface {
	C() <-chan time.Time
	Stop()
}

// systemTimer adapts *time.Timer to timer.
type systemTimer struct {
	timer *time.Timer
}

func (t systemTimer) C() <-chan time.Time { return t.timer.C }

func (t systemTimer) Stop() { t.timer.Stop() }

// Daemon schedules backup cycles until stopCtx is cancelled.
type Daemon struct {
	cfg    *config.Config
	runner Runner
	locker lock.Locker
	clock  func() time.Time

	newTimer func(time.Duration) timer
	logger   *slog.Logger
}

// NewDaemon returns a Daemon. clock and logger may be nil and then fall back to
// time.Now and a discarding logger.
func NewDaemon(cfg *config.Config, runner Runner, locker lock.Locker, clock func() time.Time, logger *slog.Logger) *Daemon {
	if clock == nil {
		clock = time.Now
	}
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Daemon{
		cfg:    cfg,
		runner: runner,
		locker: locker,
		clock:  clock,
		newTimer: func(interval time.Duration) timer {
			return systemTimer{timer: time.NewTimer(interval)}
		},
		logger: logger,
	}
}

// Run evaluates the schedule once immediately and then once per
// schedule.interval_minutes until stopCtx is cancelled.
//
// A busy process lock, a closed time window, a tripped circuit breaker or a
// failing job never stops the daemon; only a cancelled stopCtx (a clean
// shutdown) and an expired credential (engine.IsAuthExpired, reported unchanged so
// the CLI can map it to exit code 4) end the loop.
func (d *Daemon) Run(stopCtx, forceCtx context.Context, cliDryRun bool) (err error) {
	if d.cfg == nil {
		return errors.New("scheduler: daemon requires a configuration")
	}
	if d.runner == nil {
		return errors.New("scheduler: daemon requires a runner")
	}
	if err := d.cfg.Validate(); err != nil {
		return fmt.Errorf("scheduler: %w", err)
	}

	d.logger.Info("scheduler: daemon started",
		"interval_minutes", d.cfg.Schedule.IntervalMinutes,
		"allowed_windows", len(d.cfg.Schedule.AllowedWindows),
		"dry_run", cliDryRun || d.cfg.Security.DryRun)
	defer func() {
		if err == nil {
			d.logger.Info("scheduler: daemon stopped")
			return
		}
		d.logger.Error("scheduler: daemon stopped with error", "error", err)
	}()

	if err := d.safeTick(stopCtx, forceCtx, cliDryRun); err != nil {
		return err
	}

	interval := time.Duration(d.cfg.Schedule.IntervalMinutes) * time.Minute
	for {
		// The next wait starts only after the previous cycle finished, so a backup
		// that outlasts interval_minutes does not stack a second run on top of
		// itself (a fixed ticker would already have fired).
		wait := d.newTimer(interval)
		select {
		case <-stopCtx.Done():
			wait.Stop()
			return nil
		case <-wait.C():
			wait.Stop()
			if err := d.safeTick(stopCtx, forceCtx, cliDryRun); err != nil {
				return err
			}
		}
	}
}

// safeTick runs one cycle and converts a panic into an error. The daemon must not
// keep running on a corrupted state, but it also must not die without a record:
// the recovered panic is logged at ERROR and returned so the service stops with a
// visible cause instead of a silent crash.
func (d *Daemon) safeTick(stopCtx, forceCtx context.Context, cliDryRun bool) (err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			d.logger.Error("scheduler: backup cycle panicked; stopping the daemon", "panic", recovered)
			err = fmt.Errorf("scheduler: backup cycle panicked: %v", recovered)
		}
	}()
	return d.tick(stopCtx, forceCtx, cliDryRun)
}

// tick runs one scheduled cycle: the time window gate, the non-blocking
// re-entrancy lock and the runner invocation. An error from here terminates the
// daemon.
func (d *Daemon) tick(stopCtx, forceCtx context.Context, cliDryRun bool) error {
	if stopCtx.Err() != nil {
		return nil
	}

	now := d.clock()
	allowed, err := config.InAllowedWindows(now, d.cfg.Schedule.AllowedWindows)
	if err != nil {
		return fmt.Errorf("scheduler: %w", err)
	}
	if !allowed {
		d.logger.Debug("scheduler: outside the allowed windows, skipping tick",
			"now", now.Format(time.RFC3339))
		return nil
	}

	if d.locker != nil {
		acquired, lockErr := d.locker.TryLock()
		if lockErr != nil {
			return fmt.Errorf("scheduler: %w", lockErr)
		}
		if !acquired {
			d.logger.Warn("previous sync still running, skipping tick")
			return nil
		}
		defer func() {
			if unlockErr := d.locker.Unlock(); unlockErr != nil {
				d.logger.Warn("scheduler: releasing the sync lock failed", "error", unlockErr)
			}
		}()
	}

	_, runErr := d.runner.Run(stopCtx, forceCtx, engine.RunOptions{DryRun: cliDryRun})
	if runErr == nil {
		return nil
	}
	if engine.IsAuthExpired(runErr) {
		// Without a usable credential every further tick repeats this failure;
		// stop here and let the CLI surface exit code 4.
		return runErr
	}
	if stopCtx.Err() != nil {
		return nil
	}
	d.logger.Error("scheduler: backup cycle failed, waiting for the next tick", "error", runErr)
	return nil
}
