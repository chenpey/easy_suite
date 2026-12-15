package cli

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/spf13/cobra"

	"github.com/chenpey/easy_suite/easygsync/internal/config"
)

// initOptions holds the flags of `gsync init`. With --local-dir and --remote-dir
// the config is generated directly; in a terminal without them the same values
// become prompt defaults.
type initOptions struct {
	localDir        string
	remoteDir       string
	name            string
	strategy        string
	intervalMinutes int
	windows         []string
	exclude         []string
	deleteExtra     bool
	keepVersions    int
	force           bool
}

// newInitCmd writes config.toml. It supports three modes: flags, an interactive
// terminal wizard, and a minimal template when stdin is not a terminal (the
// installers rely on the last one). An existing file is never overwritten
// unless --force is given or the interactive prompt is answered yes.
func newInitCmd(app *App) *cobra.Command {
	var opts initOptions
	cmd := &cobra.Command{
		Use:   "init",
		Short: "Create config.toml interactively or from flags",
		Long: "Create config.toml in the config directory.\n\n" +
			"With --local-dir and --remote-dir the file is generated directly from the\n" +
			"flags. In a terminal without those flags an interactive setup asks for the\n" +
			"schedule, optional allowed windows and each backup job. Without a terminal\n" +
			"and without flags a minimal template is written (used by the installers).\n" +
			"An existing config.toml is never overwritten unless --force is given or\n" +
			"the interactive prompt is answered yes.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return app.runInit(cmd, opts)
		},
	}
	flags := cmd.Flags()
	flags.StringVar(&opts.localDir, "local-dir", "", "local absolute directory to back up")
	flags.StringVar(&opts.remoteDir, "remote-dir", "", "Google Drive directory starting with /")
	flags.StringVar(&opts.name, "name", "", "job name (default: derived from --remote-dir)")
	flags.StringVar(&opts.strategy, "strategy", "sync", "backup strategy: sync or archive")
	flags.IntVar(&opts.intervalMinutes, "interval-minutes", 30, "daemon polling interval in minutes (1-10080)")
	flags.StringArrayVar(&opts.windows, "window", nil, "allowed sync window HH:MM-HH:MM (repeatable; empty = 24/7)")
	flags.StringArrayVar(&opts.exclude, "exclude", nil, "glob to ignore (repeatable)")
	flags.BoolVar(&opts.deleteExtra, "delete-extra", false, "sync strategy: mirror by trashing cloud files missing locally")
	flags.IntVar(&opts.keepVersions, "keep-versions", 14, "archive strategy: snapshots to keep (0 = keep all)")
	flags.BoolVar(&opts.force, "force", false, "overwrite an existing config.toml")
	return cmd
}

func (a *App) runInit(cmd *cobra.Command, opts initOptions) error {
	configDir := a.Dirs.ConfigDir
	configPath := a.Dirs.ConfigFile()
	interactive := a.stdinIsTerminal()

	prompter := newInitPrompter(a)
	overwrite := opts.force
	if _, err := os.Stat(configPath); err == nil {
		if !overwrite {
			if interactive {
				ok, promptErr := prompter.askYesNo(fmt.Sprintf("%s already exists; overwrite it?", configPath), false)
				if promptErr != nil {
					return promptErr
				}
				overwrite = ok
			}
			if !overwrite {
				fmt.Fprintf(a.stdout(), "config already exists: %s\n", configPath)
				return fmt.Errorf("config %s already exists; keeping the existing file", configPath)
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect %s: %w", configPath, err)
	}

	var (
		content string
		err     error
	)
	switch {
	case opts.localDir == "" && opts.remoteDir == "":
		if initFlagsSpecified(cmd) && !interactive {
			return fmt.Errorf("%w: --local-dir and --remote-dir are required when init flags are used", errInvalidInput)
		}
		if interactive {
			content, err = a.promptInit(prompter, opts)
		} else {
			content = config.DefaultTemplate()
		}
	case opts.localDir == "" || opts.remoteDir == "":
		return fmt.Errorf("%w: --local-dir and --remote-dir must be used together", errInvalidInput)
	default:
		content, err = renderInitOptions(cmd, opts)
	}
	if err != nil {
		return err
	}
	if cfg, parseErr := config.Parse([]byte(content)); parseErr != nil {
		return fmt.Errorf("%w: %v", errInvalidInput, parseErr)
	} else if dirErr := cfg.ValidateWithDirs(a.Dirs.DataDir, a.Dirs.ConfigDir); dirErr != nil {
		return fmt.Errorf("%w: %v", errInvalidInput, dirErr)
	}

	if err := os.MkdirAll(configDir, 0o700); err != nil {
		return fmt.Errorf("create config directory %s: %w", configDir, err)
	}
	if err := writeConfigFile(configPath, content, overwrite); err != nil {
		if errors.Is(err, os.ErrExist) {
			fmt.Fprintf(a.stdout(), "config already exists: %s\n", configPath)
			return fmt.Errorf("config %s already exists; keeping the existing file", configPath)
		}
		return err
	}
	fmt.Fprintf(a.stdout(), "wrote %s\n", configPath)
	return nil
}

// initFlagsSpecified reports whether a flag other than --force was set. It
// guards against silently ignoring e.g. --window when no job flags were given
// in a non-interactive shell.
func initFlagsSpecified(cmd *cobra.Command) bool {
	for _, name := range []string{
		"name", "strategy", "interval-minutes", "window", "exclude",
		"delete-extra", "keep-versions",
	} {
		if cmd.Flags().Changed(name) {
			return true
		}
	}
	return false
}

// renderInitOptions turns flags into config.toml. Validation failures are
// tagged as input errors so they map onto exit code 2.
func renderInitOptions(cmd *cobra.Command, opts initOptions) (string, error) {
	windows := make([]config.TimeWindow, 0, len(opts.windows))
	for _, spec := range opts.windows {
		window, err := config.ParseTimeWindow(spec)
		if err != nil {
			return "", fmt.Errorf("%w: %v", errInvalidInput, err)
		}
		windows = append(windows, window)
	}
	name := opts.name
	if name == "" {
		name = defaultJobName(opts.remoteDir)
	}
	job := config.JobConfig{
		Name:      name,
		LocalDir:  opts.localDir,
		RemoteDir: opts.remoteDir,
		Strategy:  opts.strategy,
		Exclude:   opts.exclude,
	}
	switch opts.strategy {
	case "sync":
		if cmd.Flags().Changed("keep-versions") {
			return "", fmt.Errorf("%w: --keep-versions only applies to --strategy archive", errInvalidInput)
		}
		job.SyncOptions.DeleteExtra = opts.deleteExtra
	case "archive":
		if cmd.Flags().Changed("delete-extra") {
			return "", fmt.Errorf("%w: --delete-extra only applies to --strategy sync", errInvalidInput)
		}
		keep := opts.keepVersions
		job.ArchiveOptions.KeepVersions = &keep
	default:
		return "", fmt.Errorf("%w: strategy must be sync or archive (got %q)", errInvalidInput, opts.strategy)
	}
	text, err := config.RenderTemplate(config.TemplateOptions{
		IntervalMinutes: opts.intervalMinutes,
		AllowedWindows:  windows,
		Jobs:            []config.JobConfig{job},
	})
	if err != nil {
		return "", fmt.Errorf("%w: %v", errInvalidInput, err)
	}
	return text, nil
}

// writeConfigFile creates config.toml (0600) with O_EXCL unless overwrite is
// set, in which case it replaces the file atomically through a temp file so a
// failure mid-write cannot truncate the existing config.
func writeConfigFile(path, content string, overwrite bool) error {
	if !overwrite {
		file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return err
		}
		if _, err := file.WriteString(content); err != nil {
			file.Close()
			os.Remove(path)
			return fmt.Errorf("write %s: %w", path, err)
		}
		if err := file.Close(); err != nil {
			os.Remove(path)
			return fmt.Errorf("close %s: %w", path, err)
		}
		return nil
	}

	tmp, err := os.CreateTemp(filepath.Dir(path), ".config.toml.*")
	if err != nil {
		return fmt.Errorf("create temporary config for %s: %w", path, err)
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName) // harmless once the rename succeeded
	if _, err := tmp.WriteString(content); err != nil {
		tmp.Close()
		return fmt.Errorf("write %s: %w", tmpName, err)
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return fmt.Errorf("flush %s: %w", tmpName, err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close %s: %w", tmpName, err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("replace %s: %w", path, err)
	}
	return nil
}

// promptInit runs the interactive wizard. Flags supplied on the command line
// become the defaults of the corresponding questions. The caller passes the
// same prompter used for the overwrite prompt: a bufio.Reader reads ahead, so
// creating a second one would lose buffered answers.
func (a *App) promptInit(p *initPrompter, opts initOptions) (string, error) {
	if opts.intervalMinutes < 1 || opts.intervalMinutes > 10080 {
		return "", fmt.Errorf("%w: --interval-minutes must be between 1 and 10080 (got %d)", errInvalidInput, opts.intervalMinutes)
	}
	if opts.keepVersions < 0 {
		return "", fmt.Errorf("%w: --keep-versions must be >= 0 (got %d)", errInvalidInput, opts.keepVersions)
	}
	if opts.strategy != "sync" && opts.strategy != "archive" {
		return "", fmt.Errorf("%w: strategy must be sync or archive (got %q)", errInvalidInput, opts.strategy)
	}
	if opts.name != "" {
		if err := config.ValidateJobName(opts.name); err != nil {
			return "", fmt.Errorf("%w: --name: %v", errInvalidInput, err)
		}
	}
	if opts.localDir != "" && !filepath.IsAbs(opts.localDir) {
		return "", fmt.Errorf("%w: --local-dir %q must be an absolute path", errInvalidInput, opts.localDir)
	}
	if opts.remoteDir != "" && (!strings.HasPrefix(opts.remoteDir, "/") || strings.ContainsAny(opts.remoteDir, "\\\x00")) {
		return "", fmt.Errorf("%w: --remote-dir %q must start with '/' and contain no backslashes", errInvalidInput, opts.remoteDir)
	}
	for _, spec := range opts.windows {
		if _, err := config.ParseTimeWindow(spec); err != nil {
			return "", fmt.Errorf("%w: --window: %v", errInvalidInput, err)
		}
	}
	interval, err := p.askInt("Daemon polling interval in minutes (1-10080)", opts.intervalMinutes, 1, 10080)
	if err != nil {
		return "", err
	}
	windows, err := p.askWindows(
		"Allowed sync windows, comma separated HH:MM-HH:MM (empty = 24/7)",
		strings.Join(opts.windows, ","),
	)
	if err != nil {
		return "", err
	}

	jobDefaults := opts
	seen := map[string]struct{}{}
	var jobs []config.JobConfig
	for {
		job, err := p.askJob(jobDefaults, seen)
		if err != nil {
			return "", err
		}
		jobs = append(jobs, job)
		more, err := p.askYesNo("Add another job?", false)
		if err != nil {
			return "", err
		}
		if !more {
			break
		}
		// Only the first job is pre-filled from flags.
		jobDefaults = initOptions{strategy: "sync", keepVersions: 14}
	}

	text, err := config.RenderTemplate(config.TemplateOptions{
		IntervalMinutes: interval,
		AllowedWindows:  windows,
		Jobs:            jobs,
	})
	if err != nil {
		return "", fmt.Errorf("%w: %v", errInvalidInput, err)
	}
	return text, nil
}

type initPrompter struct {
	reader *bufio.Reader
	out    io.Writer
}

func newInitPrompter(app *App) *initPrompter {
	return &initPrompter{reader: bufio.NewReader(app.Stdin), out: app.stdout()}
}

// ask prints label with an optional default and returns one trimmed line. An
// empty line selects the default. EOF without any input is an input error.
func (p *initPrompter) ask(label, def string) (string, error) {
	if def != "" {
		fmt.Fprintf(p.out, "%s [%s]: ", label, def)
	} else {
		fmt.Fprintf(p.out, "%s: ", label)
	}
	line, err := p.reader.ReadString('\n')
	if err != nil {
		if errors.Is(err, io.EOF) && strings.TrimSpace(line) != "" {
			return strings.TrimSpace(line), nil
		}
		if errors.Is(err, io.EOF) {
			return "", fmt.Errorf("%w: input ended before setup completed", errInvalidInput)
		}
		return "", err
	}
	line = strings.TrimSpace(line)
	if line == "" {
		return def, nil
	}
	return line, nil
}

func (p *initPrompter) askValidated(label, def string, validate func(string) error) (string, error) {
	for {
		answer, err := p.ask(label, def)
		if err != nil {
			return "", err
		}
		if err := validate(answer); err != nil {
			fmt.Fprintf(p.out, "  %v\n", err)
			continue
		}
		return answer, nil
	}
}

func (p *initPrompter) askYesNo(label string, def bool) (bool, error) {
	hint := "y/N"
	if def {
		hint = "Y/n"
	}
	for {
		answer, err := p.ask(fmt.Sprintf("%s (%s)", label, hint), "")
		if err != nil {
			return false, err
		}
		switch strings.ToLower(answer) {
		case "":
			return def, nil
		case "y", "yes":
			return true, nil
		case "n", "no":
			return false, nil
		}
		fmt.Fprintln(p.out, "  please answer yes or no")
	}
}

func (p *initPrompter) askInt(label string, def, min, max int) (int, error) {
	value, err := p.askValidated(label, strconv.Itoa(def), func(raw string) error {
		parsed, parseErr := strconv.Atoi(raw)
		if parseErr != nil {
			return fmt.Errorf("%q is not an integer", raw)
		}
		if parsed < min || parsed > max {
			return fmt.Errorf("must be between %d and %d (got %d)", min, max, parsed)
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return strconv.Atoi(value)
}

func (p *initPrompter) askWindows(label, def string) ([]config.TimeWindow, error) {
	for {
		answer, err := p.ask(label, def)
		if err != nil {
			return nil, err
		}
		if strings.TrimSpace(answer) == "" {
			return nil, nil
		}
		var (
			windows []config.TimeWindow
			invalid bool
		)
		for _, part := range strings.Split(answer, ",") {
			part = strings.TrimSpace(part)
			if part == "" {
				continue
			}
			window, parseErr := config.ParseTimeWindow(part)
			if parseErr != nil {
				fmt.Fprintf(p.out, "  %v\n", parseErr)
				invalid = true
				break
			}
			windows = append(windows, window)
		}
		if !invalid {
			return windows, nil
		}
	}
}

func (p *initPrompter) askJob(defaults initOptions, seen map[string]struct{}) (config.JobConfig, error) {
	localDir, err := p.askValidated("Local directory to back up (absolute path)", defaults.localDir, func(v string) error {
		if v == "" {
			return fmt.Errorf("a local directory is required")
		}
		if !filepath.IsAbs(v) {
			return fmt.Errorf("%q must be an absolute path", v)
		}
		return nil
	})
	if err != nil {
		return config.JobConfig{}, err
	}
	remoteDir, err := p.askValidated("Google Drive directory (starts with /)", defaults.remoteDir, func(v string) error {
		if v == "" {
			return fmt.Errorf("a cloud directory is required")
		}
		if !strings.HasPrefix(v, "/") {
			return fmt.Errorf("%q must start with '/'", v)
		}
		if strings.ContainsAny(v, "\\\x00") {
			return fmt.Errorf("%q must use '/' separators and no NUL bytes", v)
		}
		return nil
	})
	if err != nil {
		return config.JobConfig{}, err
	}

	nameDefault := defaults.name
	if nameDefault == "" {
		nameDefault = defaultJobName(remoteDir)
	}
	name, err := p.askValidated("Job name ([A-Za-z0-9._-])", nameDefault, func(v string) error {
		if err := config.ValidateJobName(v); err != nil {
			return err
		}
		if _, dup := seen[v]; dup {
			return fmt.Errorf("job %q already exists", v)
		}
		return nil
	})
	if err != nil {
		return config.JobConfig{}, err
	}

	strategy, err := p.askValidated("Backup strategy (sync or archive)", defaults.strategy, func(v string) error {
		if v != "sync" && v != "archive" {
			return fmt.Errorf("strategy must be sync or archive (got %q)", v)
		}
		return nil
	})
	if err != nil {
		return config.JobConfig{}, err
	}

	job := config.JobConfig{
		Name:      name,
		LocalDir:  localDir,
		RemoteDir: remoteDir,
		Strategy:  strategy,
		Exclude:   defaults.exclude,
	}
	switch strategy {
	case "sync":
		job.SyncOptions.DeleteExtra, err = p.askYesNo("Mirror mode: trash cloud files missing locally?", defaults.deleteExtra)
		if err != nil {
			return config.JobConfig{}, err
		}
	case "archive":
		keep, keepErr := p.askInt("Snapshots to keep (0 = keep all)", defaults.keepVersions, 0, 1000000)
		if keepErr != nil {
			return config.JobConfig{}, keepErr
		}
		job.ArchiveOptions.KeepVersions = &keep
	}
	seen[name] = struct{}{}
	return job, nil
}

// defaultJobName derives a valid job name from the cloud directory's basename.
func defaultJobName(remoteDir string) string {
	base := path.Base(path.Clean(remoteDir))
	if base == "/" || base == "." || base == "" {
		return "backup"
	}
	var b strings.Builder
	for _, r := range base {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '_', r == '-':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	name := strings.Trim(b.String(), "-._")
	if name == "" {
		return "backup"
	}
	// Job names are capped at 64 bytes; trim on a rune boundary so a long
	// multi-byte basename never becomes invalid UTF-8.
	if len(name) > 64 {
		cut := 64
		for cut > 0 && !utf8.RuneStart(name[cut]) {
			cut--
		}
		name = name[:cut]
	}
	return name
}
