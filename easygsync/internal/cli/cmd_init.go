package cli

import (
	"errors"
	"fmt"
	"os"

	"github.com/spf13/cobra"

	"github.com/chenpey/easy_suite/easygsync/internal/config"
)

// newInitCmd writes the commented config.toml template for the host OS. An
// existing file is never overwritten: losing a hand-tuned configuration would
// be worse than a failed command.
func newInitCmd(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "init",
		Short: "Create the default config.toml in the config directory",
		Args:  noArgs,
		RunE: func(_ *cobra.Command, _ []string) error {
			configDir := app.Dirs.ConfigDir
			if err := os.MkdirAll(configDir, 0o700); err != nil {
				return fmt.Errorf("create config directory %s: %w", configDir, err)
			}
			path := app.Dirs.ConfigFile()

			file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
			if errors.Is(err, os.ErrExist) {
				fmt.Fprintf(app.stdout(), "config already exists: %s\n", path)
				return fmt.Errorf("config %s already exists; keeping the existing file", path)
			}
			if err != nil {
				return fmt.Errorf("create %s: %w", path, err)
			}
			if _, err := file.WriteString(config.DefaultTemplate()); err != nil {
				file.Close()
				return fmt.Errorf("write %s: %w", path, err)
			}
			if err := file.Close(); err != nil {
				return fmt.Errorf("close %s: %w", path, err)
			}
			fmt.Fprintf(app.stdout(), "wrote %s\n", path)
			return nil
		},
	}
}
