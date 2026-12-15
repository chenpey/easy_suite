package cli

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/spf13/cobra"

	"github.com/chenpey/easy_suite/easygsync/internal/engine"
	"github.com/chenpey/easy_suite/easygsync/internal/lock"
	"github.com/chenpey/easy_suite/easygsync/internal/scheduler"
)

// forceGrace is the window between the first stop signal and the hard
// cancellation of forceCtx (design §5.5).
const forceGrace = 30 * time.Second

// newRunCmd executes one backup pass immediately, ignoring
// schedule.allowed_windows.
func newRunCmd(app *App) *cobra.Command {
	var (
		jobName string
		dryRun  bool
	)
	cmd := &cobra.Command{
		Use:   "run",
		Short: "Run one backup pass now (ignores schedule.allowed_windows)",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return app.runOnce(cmd.Context(), jobName, dryRun)
		},
	}
	cmd.Flags().StringVar(&jobName, "job", "", "run only the job with this name")
	cmd.Flags().BoolVar(&dryRun, "dry-run", false, "print the plan without any cloud write")
	return cmd
}

// newDaemonCmd starts the scheduler. It has exactly one entry point,
// ServiceManager.RunInteractiveOrService, so a terminal, a Task Scheduler
// session, launchd, systemd and a Windows SCM service all run the same code.
func newDaemonCmd(app *App) *cobra.Command {
	var dryRun bool
	cmd := &cobra.Command{
		Use:   "daemon",
		Short: "Run the scheduler until SIGINT/SIGTERM or a service stop",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return app.runDaemon(cmd.Context(), dryRun)
		},
	}
	cmd.Flags().BoolVar(&dryRun, "dry-run", false, "evaluate the schedule and print plans without any cloud write")
	return cmd
}

// runOnce is the body of `gsync run`: lock, credential preflight, then one
// engine pass driven by the two-signal context pair.
func (a *App) runOnce(cmdCtx context.Context, jobName string, cliDryRun bool) error {
	// The process lock is the first thing a run takes, exactly like the documented
	// order: a second process stops here with exit code 6 and zero cloud requests
	// even while config.toml is being edited. The data directory has to exist
	// first because the lock is a real file.
	if err := os.MkdirAll(a.Dirs.DataDir, 0o700); err != nil {
		return fmt.Errorf("create data directory %s: %w", a.Dirs.DataDir, err)
	}
	lockPath := a.Dirs.LockFile()
	locker := lock.NewFileLock(lockPath)
	acquired, err := locker.TryLock()
	if err != nil {
		return fmt.Errorf("acquire %s: %w", lockPath, err)
	}
	if !acquired {
		return fmt.Errorf("another gsync process holds %s: %w", lockPath, lock.ErrLocked)
	}
	defer func() {
		if uerr := locker.Unlock(); uerr != nil {
			a.logger().Warn("cli: release sync lock failed", "path", lockPath, "error", uerr)
		}
	}()

	cfg, err := a.loadConfig()
	if err != nil {
		return err
	}

	rt, err := a.openRuntime(cfg)
	if err != nil {
		return err
	}
	defer a.closeRuntime(rt)

	stopCtx, forceCtx, signals, release := newSignalPair(cmdCtx)
	defer release()

	summary, runErr := rt.engine.Run(stopCtx, forceCtx, engine.RunOptions{
		JobFilter: jobName,
		DryRun:    cliDryRun || cfg.Security.DryRun,
	})
	a.printRunSummary(summary)

	if sig := signals.first(); sig != nil {
		return signalExitError(sig, runErr)
	}
	return runErr
}

// signalExitError maps the first received signal onto its exit code sentinel
// (SIGINT 130, SIGTERM 143), keeping the engine failure as context only.
func signalExitError(sig os.Signal, runErr error) error {
	sentinel := errInterruptedSIGINT
	if sig == syscall.SIGTERM {
		sentinel = errInterruptedSIGTERM
	}
	if runErr != nil {
		return fmt.Errorf("%w (%v)", sentinel, runErr)
	}
	return sentinel
}

// runDaemon is the body of `gsync daemon`. Configuration and credentials are
// validated inside runFunc so they are checked after a service manager has
// completed its start handshake.
func (a *App) runDaemon(rootCtx context.Context, cliDryRun bool) error {
	return a.serviceManager().RunInteractiveOrService(rootCtx,
		func(stopCtx, forceCtx context.Context) error {
			cfg, err := a.loadConfig()
			if err != nil {
				return err
			}
			rt, err := a.openRuntime(cfg)
			if err != nil {
				return err
			}
			defer a.closeRuntime(rt)

			daemon := scheduler.NewDaemon(cfg, rt.engine, lock.NewFileLock(a.Dirs.LockFile()),
				func() time.Time { return a.clock() }, a.logger())
			return daemon.Run(stopCtx, forceCtx, cliDryRun)
		})
}

// printRunSummary reports the outcome of every job that ran.
func (a *App) printRunSummary(summary *engine.RunSummary) {
	if summary == nil {
		return
	}
	for _, job := range summary.Jobs {
		fmt.Fprintf(a.stdout(), "job %s (%s): %s, uploaded=%d skipped=%d trashed=%d bytes=%d\n",
			job.JobName, job.Strategy, job.Status,
			job.FilesUploaded, job.FilesSkipped, job.FilesTrashed, job.BytesUploaded)
	}
}

// signalState remembers the first stop signal for the exit code.
type signalState struct {
	mu  sync.Mutex
	sig os.Signal
}

func (s *signalState) record(sig os.Signal) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sig == nil {
		s.sig = sig
	}
}

func (s *signalState) first() os.Signal {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sig
}

// newSignalPair derives the two runtime contexts of a foreground `run`: the
// first SIGINT/SIGTERM cancels stopCtx and starts the 30s grace window, a second
// signal (or the window) cancels forceCtx. The returned release function
// restores the default signal handling.
func newSignalPair(rootCtx context.Context) (stopCtx, forceCtx context.Context, state *signalState, release func()) {
	signals := make(chan os.Signal, 2)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)

	stopCtx, stopCancel := context.WithCancel(rootCtx)
	forceCtx, forceCancel := context.WithCancel(rootCtx)
	state = &signalState{}
	done := make(chan struct{})

	go func() {
		select {
		case sig := <-signals:
			state.record(sig)
			stopCancel()
			grace := time.NewTimer(forceGrace)
			defer grace.Stop()
			select {
			case sig := <-signals:
				state.record(sig)
				forceCancel()
			case <-grace.C:
				forceCancel()
			case <-done:
				forceCancel()
			case <-rootCtx.Done():
				forceCancel()
			}
		case <-done:
		}
	}()

	release = func() {
		signal.Stop(signals)
		close(done)
		stopCancel()
		forceCancel()
	}
	return stopCtx, forceCtx, state, release
}
