// Package cli assembles the gsync command tree.
//
// Every external dependency (OS keyring, terminal passphrase source, HTTP
// client, OAuth and Drive endpoints, browser opener, service manager, clock and
// the standard streams) is injected through App, so the whole command surface is
// verifiable without a network, a real keyring or a host service manager.
package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"time"

	"github.com/spf13/cobra"
	"golang.org/x/term"

	"github.com/chenpey/easy_suite/easygsync/internal/auth"
	"github.com/chenpey/easy_suite/easygsync/internal/config"
	"github.com/chenpey/easy_suite/easygsync/internal/cred"
	"github.com/chenpey/easy_suite/easygsync/internal/drive"
	"github.com/chenpey/easy_suite/easygsync/internal/engine"
	"github.com/chenpey/easy_suite/easygsync/internal/lock"
	"github.com/chenpey/easy_suite/easygsync/internal/logging"
	"github.com/chenpey/easy_suite/easygsync/internal/paths"
	"github.com/chenpey/easy_suite/easygsync/internal/state"
	"github.com/chenpey/easy_suite/easygsync/internal/sysservice"
)

// Exit codes of the unified table (design §4.1).
const (
	exitSuccess        = 0
	exitFailure        = 1
	exitConfig         = 2
	exitCircuitBreaker = 3
	exitAuth           = 4
	exitLockBusy       = 6
	exitInterruptedINT = 130
	exitInterruptedTRM = 143
)

// errInvalidInput marks a configuration or argument validation failure, which
// is exit code 2.
var errInvalidInput = errors.New("invalid configuration or arguments")

// The signal sentinels carry the 130/143 exit codes of an interrupted `run`.
var (
	errInterruptedSIGINT  = errors.New("run interrupted by SIGINT")
	errInterruptedSIGTERM = errors.New("run interrupted by SIGTERM")
)

// defaultHTTPTimeout caps one Drive or OAuth request. Resumable uploads are
// chunked, so no single request carries a whole file.
const defaultHTTPTimeout = 5 * time.Minute

// version is the build stamp reported by `gsync status`. The release build
// injects it with
// `-ldflags -X github.com/chenpey/easy_suite/easygsync/internal/cli.version=<ver>`;
// an unstamped build keeps the development value.
var version = "development"

// App holds every dependency the command tree needs. A nil field is replaced by
// its production default (see the accessors below) so `cmd/gsync` can stay tiny
// and tests can replace exactly what they need.
type App struct {
	Dirs   paths.Dirs
	Stdout io.Writer
	Stderr io.Writer
	Stdin  *os.File // terminal used for interactive prompts (master key, init)
	// StdinIsTerminal overrides the interactive-terminal check (tests); nil
	// falls back to checking Stdin with golang.org/x/term.
	StdinIsTerminal func() bool
	Logger          *slog.Logger
	Keyring         cred.Keyring
	Passphrase      cred.PassphraseProvider
	HTTPClient      *http.Client
	Endpoints       auth.Endpoints
	APIBaseURL      string
	UploadBaseURL   string
	BrowserOpener   auth.BrowserOpener
	ServiceMgr      sysservice.ServiceManager
	Clock           func() time.Time

	logCloser io.Closer
}

// NewDefaultApp assembles the production dependency set behind an App: the
// OS-standard directories, the dual-sink logger at GSYNC_LOG_LEVEL (stderr plus
// the lazily opened rotated log file), the OS keyring, the terminal passphrase
// source, the OAuth/Drive endpoints, the system browser and the OS service
// manager. Only resolving the directory layout can fail.
func NewDefaultApp() (*App, error) {
	dirs, err := paths.ResolveDefault()
	if err != nil {
		return nil, err
	}
	fileWriter := logging.NewRotatingFileWriter(dirs.LogFile(), logging.DefaultMaxBytes, logging.DefaultMaxBackups)
	sink := logging.NewMultiSink(os.Stderr, fileWriter, dirs.LogFile())
	logger := logging.NewLogger(sink, logging.ParseLevel(os.Getenv("GSYNC_LOG_LEVEL"))).With("pid", os.Getpid())
	svcMgr := sysservice.NewKardianosManager("", os.Stdout, os.Stderr)
	svcMgr.SetLogger(logger)
	return &App{
		Dirs:          dirs,
		Stdout:        os.Stdout,
		Stderr:        os.Stderr,
		Stdin:         os.Stdin,
		Logger:        logger,
		Keyring:       cred.OSKeyring{},
		HTTPClient:    &http.Client{Timeout: defaultHTTPTimeout},
		Endpoints:     auth.DefaultEndpoints(),
		APIBaseURL:    drive.DefaultAPIBaseURL,
		UploadBaseURL: drive.DefaultUploadBaseURL,
		BrowserOpener: auth.OpenSystemBrowser,
		ServiceMgr:    svcMgr,
		Clock:         time.Now,
		logCloser:     fileWriter,
	}, nil
}

// Execute runs the command tree and returns the process exit code. Errors are
// reported once, on stderr, by this function; commands never print their own
// failure.
func Execute(app *App, args []string) int {
	return app.Execute(context.Background(), args)
}

// Execute runs the command tree under ctx and returns the process exit code.
// Every non-status failure is also written to the persistent log through the
// App logger; status stays zero-side-effect and never touches the log file.
func (a *App) Execute(ctx context.Context, args []string) int {
	if a == nil {
		fmt.Fprintln(os.Stderr, "gsync: missing application dependencies")
		return exitFailure
	}
	root := NewRootCmd(a)
	root.SetArgs(args)
	cmd, err := root.ExecuteContextC(ctx)
	code := exitCode(err)
	if err != nil {
		fmt.Fprintf(a.stderr(), "gsync: %v\n", err)
		if shouldLogCommandFailure(cmd) {
			command := "gsync"
			if cmd != nil && cmd.CommandPath() != "" {
				command = cmd.CommandPath()
			}
			a.logger().Error("cli: command failed",
				"command", command,
				"exit_code", code,
				"error", err)
		}
	}
	return code
}

// shouldLogCommandFailure keeps the read-only status command out of the
// persistent log: its errors must not create <DataDir>/logs.
func shouldLogCommandFailure(cmd *cobra.Command) bool {
	return cmd == nil || cmd.Name() != "status"
}

// Close releases resources owned by App (such as the rotating log writer).
// It is safe to call on a nil App or more than once.
func (a *App) Close() error {
	if a == nil || a.logCloser == nil {
		return nil
	}
	closer := a.logCloser
	a.logCloser = nil
	return closer.Close()
}

// exitCode maps an error onto the frozen exit code table (design §4.1/§7.2).
// The order encodes the severity aggregation 130/143 > 6 > 4 > 3 > 2 > 1, where
// the lock conflict and the configuration failure are the two outcomes that end
// a command before any job runs.
func exitCode(err error) int {
	switch {
	case err == nil:
		return exitSuccess
	case errors.Is(err, errInterruptedSIGINT):
		return exitInterruptedINT
	case errors.Is(err, errInterruptedSIGTERM):
		return exitInterruptedTRM
	case errors.Is(err, lock.ErrLocked):
		return exitLockBusy
	case engine.IsAuthExpired(err),
		errors.Is(err, drive.ErrAccessNotConfigured),
		errors.Is(err, auth.ErrMissingClientID),
		errors.Is(err, cred.ErrTokenNotFound),
		errors.Is(err, cred.ErrMasterKeyRequired),
		errors.Is(err, cred.ErrDecryptFailed),
		errors.Is(err, cred.ErrInsecurePerms):
		return exitAuth
	case errors.Is(err, engine.ErrCircuitBreakerTripped):
		return exitCircuitBreaker
	case errors.Is(err, errInvalidInput), errors.Is(err, engine.ErrJobNotFound):
		return exitConfig
	default:
		return exitFailure
	}
}

// NewRootCmd builds the command tree: the eight leaf commands of spec §7 and no
// other public command.
func NewRootCmd(app *App) *cobra.Command {
	root := &cobra.Command{
		Use:   "gsync",
		Short: "One-way read-only backup of local directories to Google Drive",
		Long: "gsync uploads local directories to Google Drive as archive snapshots or\n" +
			"incremental copies. The local directory is only ever read; every cloud\n" +
			"deletion moves files into the Drive trash.",
		SilenceUsage:  true,
		SilenceErrors: true,
	}
	root.SetOut(app.stdout())
	root.SetErr(app.stderr())
	root.CompletionOptions.DisableDefaultCmd = true
	root.SetFlagErrorFunc(func(_ *cobra.Command, err error) error {
		return fmt.Errorf("%w: %v", errInvalidInput, err)
	})

	root.AddCommand(
		newLoginCmd(app),
		newLogoutCmd(app),
		newInitCmd(app),
		newRunCmd(app),
		newDaemonCmd(app),
		newStatusCmd(app),
		newServiceCmd(app),
	)
	return root
}

// noArgs rejects positional arguments as an input error, so a typo maps onto
// exit code 2 instead of the generic failure code.
func noArgs(cmd *cobra.Command, args []string) error {
	if len(args) > 0 {
		return fmt.Errorf("%w: %s takes no arguments: %v", errInvalidInput, cmd.CommandPath(), args)
	}
	return nil
}

func (a *App) stdout() io.Writer {
	if a.Stdout == nil {
		return os.Stdout
	}
	return a.Stdout
}

// stdinIsTerminal reports whether an interactive command may prompt: a flag or
// the injected terminal decides, never the output buffers used by tests.
func (a *App) stdinIsTerminal() bool {
	if a.StdinIsTerminal != nil {
		return a.StdinIsTerminal()
	}
	return a.Stdin != nil && term.IsTerminal(int(a.Stdin.Fd()))
}

func (a *App) stderr() io.Writer {
	if a.Stderr == nil {
		return os.Stderr
	}
	return a.Stderr
}

func (a *App) logger() *slog.Logger {
	if a.Logger == nil {
		return slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return a.Logger
}

func (a *App) clock() time.Time {
	if a.Clock == nil {
		return time.Now()
	}
	return a.Clock()
}

func (a *App) keyring() cred.Keyring {
	if a.Keyring == nil {
		return cred.OSKeyring{}
	}
	return a.Keyring
}

// passphrase falls back to the environment-or-terminal provider. Without a
// terminal and without GSYNC_MASTER_KEY it reports ErrMasterKeyRequired instead
// of blocking.
func (a *App) passphrase() cred.PassphraseProvider {
	if a.Passphrase != nil {
		return a.Passphrase
	}
	return &cred.EnvOrTTYPassphrase{Stdin: a.Stdin, Stderr: a.stderr()}
}

func (a *App) httpClient() *http.Client {
	if a.HTTPClient == nil {
		return &http.Client{Timeout: defaultHTTPTimeout}
	}
	return a.HTTPClient
}

func (a *App) endpoints() auth.Endpoints {
	if a.Endpoints == (auth.Endpoints{}) {
		return auth.DefaultEndpoints()
	}
	return a.Endpoints
}

func (a *App) apiBaseURL() string {
	if a.APIBaseURL == "" {
		return drive.DefaultAPIBaseURL
	}
	return a.APIBaseURL
}

func (a *App) uploadBaseURL() string {
	if a.UploadBaseURL == "" {
		return drive.DefaultUploadBaseURL
	}
	return a.UploadBaseURL
}

func (a *App) openBrowser() auth.BrowserOpener {
	if a.BrowserOpener == nil {
		return auth.OpenSystemBrowser
	}
	return a.BrowserOpener
}

func (a *App) serviceManager() sysservice.ServiceManager {
	if a.ServiceMgr == nil {
		mgr := sysservice.NewKardianosManager("", a.stdout(), a.stderr())
		mgr.SetLogger(a.logger())
		return mgr
	}
	return a.ServiceMgr
}

// credentialManager wires the keyring/token.enc tier with the passphrase source
// and the OS-standard token path.
func (a *App) credentialManager() *cred.Manager {
	return cred.NewManager(a.keyring(), a.Dirs.TokenFile(), a.passphrase(), a.logger())
}

// oauthClient resolves the OAuth client configuration (credentials.json first,
// then the -ldflags defaults) and returns a client for the injected endpoints.
func (a *App) oauthClient() (*auth.OAuthClient, error) {
	cfg, err := auth.LoadClientConfig(a.Dirs.CredentialsFile())
	if err != nil {
		return nil, err
	}
	cfg.Endpoints = a.endpoints()
	return auth.NewOAuthClient(*cfg, a.httpClient(), a.openBrowser(), a.stdout(), a.logger()), nil
}

// revokeClient returns an OAuth client that can only revoke. Google's /revoke
// endpoint takes the token alone, so `logout` must work on a host where
// credentials.json (and the compiled-in client_id) is already gone; asking for a
// client_id here would leave the user unable to revoke at all.
func (a *App) revokeClient() *auth.OAuthClient {
	cfg := auth.ClientConfig{Endpoints: a.endpoints()}
	return auth.NewOAuthClient(cfg, a.httpClient(), a.openBrowser(), a.stdout(), a.logger())
}

// loadConfig reads config.toml, applies the directory boundaries that need the
// resolved gsync directories and tags every failure as exit code 2.
func (a *App) loadConfig() (*config.Config, error) {
	cfg, err := config.Load(a.Dirs.ConfigFile())
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errInvalidInput, err)
	}
	if err := cfg.ValidateWithDirs(a.Dirs.DataDir, a.Dirs.ConfigDir); err != nil {
		return nil, fmt.Errorf("%w: config: %v", errInvalidInput, err)
	}
	return cfg, nil
}

// runtime is the assembled execution context shared by `run` and `daemon`.
type runtime struct {
	cfg    *config.Config
	store  *state.Store
	engine *engine.Engine
}

// openRuntime validates the stored credential and assembles state.db, the Drive
// client and the engine. The credential check happens before any cloud request:
// an unusable credential is exit code 4 without touching the network.
func (a *App) openRuntime(cfg *config.Config) (*runtime, error) {
	manager := a.credentialManager()
	oauth, err := a.oauthClient()
	if err != nil {
		return nil, err
	}
	provider, err := auth.NewManagedTokenProvider(oauth, manager, func() time.Time { return a.clock() })
	if err != nil {
		if errors.Is(err, cred.ErrTokenNotFound) {
			return nil, fmt.Errorf("not logged in: %w", err)
		}
		return nil, err
	}

	store, err := state.Open(a.Dirs.StateDBFile())
	if err != nil {
		return nil, err
	}
	drv := drive.NewClient(drive.ClientConfig{
		APIBaseURL:    a.apiBaseURL(),
		UploadBaseURL: a.uploadBaseURL(),
		HTTPClient:    a.httpClient(),
		Tokens:        provider,
		Retry:         drive.DefaultRetryPolicy(),
		Logger:        a.logger(),
	})
	eng := engine.New(cfg, store, drv, a.Dirs.StagingDir(), func() time.Time { return a.clock() },
		a.logger(), a.stdout())
	return &runtime{cfg: cfg, store: store, engine: eng}, nil
}

// closeRuntime releases state.db. A close failure is a warning: the run itself
// already succeeded or failed on its own terms.
func (a *App) closeRuntime(rt *runtime) {
	if rt == nil || rt.store == nil {
		return
	}
	if err := rt.store.Close(); err != nil {
		a.logger().Warn("cli: close state.db failed", "path", a.Dirs.StateDBFile(), "error", err)
	}
}
