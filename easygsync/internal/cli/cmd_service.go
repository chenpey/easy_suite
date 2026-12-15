package cli

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/spf13/cobra"

	"github.com/chenpey/easy_suite/easygsync/internal/sysservice"
)

// newServiceCmd groups the two service verbs. Only `install` validates
// config.toml first: a service registered for an unusable configuration would
// only fail later, in the background, where nobody reads the log. `uninstall`
// must keep working when config.toml is missing or broken, otherwise a broken
// deployment could never be removed from launchd/systemd.
func newServiceCmd(app *App) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "service",
		Short: "Install or remove the OS background service",
	}
	cmd.AddCommand(newServiceInstallCmd(app), newServiceUninstallCmd(app))
	return cmd
}

func newServiceInstallCmd(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "install",
		Short: "Register gsync as a per-user background service",
		Args:  noArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			return app.installService()
		},
	}
}

func newServiceUninstallCmd(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "uninstall",
		Short: "Stop and remove the gsync background service",
		Args:  noArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			return app.uninstallService()
		},
	}
}

func (a *App) installService() error {
	if _, err := a.loadConfig(); err != nil {
		return err
	}
	execPath, err := os.Executable()
	if err != nil {
		return fmt.Errorf("resolve the gsync executable: %w", err)
	}
	execPath, err = filepath.Abs(execPath)
	if err != nil {
		return fmt.Errorf("resolve the gsync executable path: %w", err)
	}

	// The manager prints its own remediation guidance; App.Execute prints the
	// error, so the refusal must never be announced twice.
	if err := a.serviceManager().Install(sysservice.ServiceConfig{
		ExecPath:  execPath,
		ConfigDir: a.Dirs.ConfigDir,
		DataDir:   a.Dirs.DataDir,
	}); err != nil {
		return err
	}
	fmt.Fprintf(a.stdout(), "service installed (config %s, data %s)\n", a.Dirs.ConfigDir, a.Dirs.DataDir)
	return nil
}

func (a *App) uninstallService() error {
	// No configuration validation here: removing the service must not depend on
	// the file the service could no longer read.
	if err := a.serviceManager().Uninstall(); err != nil {
		return err
	}
	fmt.Fprintln(a.stdout(),
		"service uninstalled; config.toml, state.db and the stored credential were kept")
	return nil
}
