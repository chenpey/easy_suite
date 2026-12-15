package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/spf13/cobra"

	"github.com/chenpey/easy_suite/easygsync/internal/config"
	"github.com/chenpey/easy_suite/easygsync/internal/cred"
	"github.com/chenpey/easy_suite/easygsync/internal/state"
)

// newStatusCmd reports the offline state. It never takes sync.lock, never
// probes it, and never asks for the master key: an operator (or a monitoring
// script) can always run it, even while a backup is in flight.
func newStatusCmd(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "status",
		Short: "Show login state, directories and per-job history (offline, read-only)",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return app.printStatus(cmd.Context())
		},
	}
}

func (a *App) printStatus(cmdCtx context.Context) error {
	out := a.stdout()
	dirs := a.Dirs

	// Status() reads the keyring and checks for token.enc; it never calls the
	// passphrase provider, so it cannot block on a terminal.
	fmt.Fprintf(out, "version:     %s\n", version)
	// A nil logger keeps status off the persistent log sink: a failing status
	// must not create <DataDir>/logs (zero side effects).
	info := cred.NewManager(a.keyring(), dirs.TokenFile(), a.passphrase(), nil).Status()
	switch {
	case info.LoggedIn && info.Locked:
		fmt.Fprintln(out, "credentials: locked (token.enc needs GSYNC_MASTER_KEY)")
	case info.LoggedIn:
		fmt.Fprintf(out, "credentials: logged in (backend: %s)\n", info.Backend)
	default:
		fmt.Fprintln(out, "credentials: not logged in")
	}
	fmt.Fprintf(out, "config:      %s\n", dirs.ConfigFile())
	fmt.Fprintf(out, "data:        %s\n", dirs.DataDir)
	fmt.Fprintf(out, "log file:    %s\n", dirs.LogFile())
	fmt.Fprintf(out, "lock file:   %s (status does not probe or take it)\n", dirs.LockFile())

	cfg, err := config.Load(dirs.ConfigFile())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			fmt.Fprintln(out, "jobs:        none (no config.toml yet; run 'gsync init')")
			return nil
		}
		return fmt.Errorf("%w: %v", errInvalidInput, err)
	}

	statePath := dirs.StateDBFile()
	var store *state.Store
	switch _, statErr := os.Stat(statePath); {
	case statErr == nil:
		// Read-only: status never creates state.db and never migrates it. The
		// connection reads the WAL view, so a daemon that keeps its own connection
		// open still reports its newest rows, without taking sync.lock.
		store, err = state.OpenReadOnly(statePath)
		if err != nil {
			if errors.Is(err, state.ErrNotFound) {
				fmt.Fprintln(out, "history:     no history yet (state.db does not exist)")
				break
			}
			return fmt.Errorf("open state.db read-only: %w", err)
		}
		defer func() {
			if cerr := store.Close(); cerr != nil {
				fmt.Fprintf(a.stderr(), "gsync: warning: close state.db %s: %v\n", statePath, cerr)
			}
		}()
	case errors.Is(statErr, os.ErrNotExist):
		fmt.Fprintln(out, "history:     no history yet (state.db does not exist)")
	default:
		// An unreadable or inaccessible state.db is a real problem, not "no
		// history yet": report it instead of printing zeroed counters.
		return fmt.Errorf("inspect state.db %s: %w", statePath, statErr)
	}

	for _, job := range cfg.Jobs {
		if err := a.printJobStatus(cmdCtx, out, job, store); err != nil {
			return err
		}
	}
	return nil
}

// printJobStatus renders one configured job: strategy, enabled flag, last run
// and the state.db counters that drive the next incremental pass.
func (a *App) printJobStatus(cmdCtx context.Context, out io.Writer, job config.JobConfig, store *state.Store) error {
	fmt.Fprintf(out, "job %s:\n", job.Name)
	fmt.Fprintf(out, "  strategy: %s (enabled: %t)\n", job.Strategy, job.IsEnabled())
	fmt.Fprintf(out, "  local_dir:  %s\n", job.LocalDir)
	fmt.Fprintf(out, "  remote_dir: %s\n", job.RemoteDir)

	if store == nil {
		fmt.Fprintln(out, "  last run: never recorded (no state.db yet)")
		fmt.Fprintln(out, "  tracked files: 0, pending resumes: 0")
		return nil
	}
	stats, err := store.GetJobStats(cmdCtx, job.Name)
	if err != nil {
		return fmt.Errorf("read stats of job %s: %w", job.Name, err)
	}
	if stats.LastRun == nil {
		fmt.Fprintln(out, "  last run: never recorded")
	} else {
		fmt.Fprintf(out, "  last run: %s, status %s (uploaded=%d skipped=%d trashed=%d bytes=%d)\n",
			stats.LastRun.FinishedAt.UTC().Format(time.RFC3339), stats.LastRun.Status,
			stats.LastRun.FilesUploaded, stats.LastRun.FilesSkipped,
			stats.LastRun.FilesTrashed, stats.LastRun.BytesUploaded)
		if stats.LastRun.ErrorMessage != "" {
			fmt.Fprintf(out, "  last error: %s\n", stats.LastRun.ErrorMessage)
		}
	}
	fmt.Fprintf(out, "  tracked files: %d (%d bytes), pending resumes: %d\n",
		stats.TrackedFiles, stats.TrackedBytes, stats.PendingResumes)
	return nil
}
