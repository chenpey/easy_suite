// Package sysservice registers gsync as an OS background service and owns the
// single run entry point of "gsync daemon".
//
// macOS and Linux install a per-user service (launchd LaunchAgent /
// systemd --user). Windows deliberately refuses a silent LocalSystem
// registration: LocalSystem cannot reach the current user's %APPDATA% or the
// Windows Credential Manager, so such a service could never read the user's
// config.toml or token and would fail at startup. The refusal is deterministic
// and prints the two supported user-scoped alternatives.
package sysservice

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/kardianos/service"

	"github.com/chenpey/easy_suite/easygsync/internal/logging"
)

// ErrWindowsServiceRequiresUserAccount reports the deterministic refusal to
// register a LocalSystem service on Windows.
var ErrWindowsServiceRequiresUserAccount = errors.New("windows service install refused: LocalSystem cannot access per-user config/keyring")

const (
	serviceName        = "gsync"
	serviceDisplayName = "gsync"
	serviceDescription = "gsync one-way read-only Google Drive backup"

	// forceGrace is the grace period between the first stop signal and the
	// hard cancellation of forceCtx.
	forceGrace = 30 * time.Second

	// stopDrain bounds the wait for the daemon's final bookkeeping (RecordJobRun
	// and the state.db close) after forceCtx was cancelled. It only exists so a
	// runFunc that ignores forceCtx cannot wedge the process forever.
	stopDrain = 5 * time.Second

	goosWindows = "windows"
	goosLinux   = "linux"
)

// ServiceConfig is the absolute deployment layout the service must reuse.
type ServiceConfig struct {
	ExecPath  string // absolute path of the gsync executable
	ConfigDir string // absolute config directory (config.toml, credentials.json)
	DataDir   string // absolute data directory (state.db, sync.lock, token.enc, tmp)
}

// ServiceManager installs, removes and runs gsync as an OS service.
type ServiceManager interface {
	Install(cfg ServiceConfig) error
	Uninstall() error
	// RunInteractiveOrService is the only run entry point of "gsync daemon". It
	// derives (stopCtx, forceCtx) from rootCtx and injects them into runFunc.
	RunInteractiveOrService(rootCtx context.Context, runFunc func(stopCtx, forceCtx context.Context) error) error
}

// serviceRegistrationRemover stops and deletes an existing service registration.
// Remove must be idempotent: a service that was never installed, or whose plist
// or unit file already disappeared while the OS still has the job loaded, must
// be cleaned up without failing the caller.
type serviceRegistrationRemover interface {
	Remove() error
}

// serviceStarter is an optional platform start path used as a fallback when the
// legacy launchctl load command fails. On macOS launchctl bootstrap gives
// clearer errors and is the supported API on current releases.
type serviceStarter interface {
	Start() error
}

// KardianosManager is the kardianos/service backed ServiceManager.
//
// newService, platform and interactive are replaceable in tests so no host
// service manager is touched and the managed branch is reachable from a plain
// test binary.
type KardianosManager struct {
	goos   string
	stdout io.Writer
	stderr io.Writer
	logger *slog.Logger

	newService  func(service.Interface, *service.Config) (service.Service, error)
	platform    serviceRegistrationRemover
	interactive func() bool
}

// NewKardianosManager returns a manager for goos. stdout receives operator hints,
// stderr receives the Windows refusal guidance.
func NewKardianosManager(goos string, stdout, stderr io.Writer) *KardianosManager {
	if goos == "" {
		goos = runtime.GOOS
	}
	if stdout == nil {
		stdout = io.Discard
	}
	if stderr == nil {
		stderr = io.Discard
	}
	return &KardianosManager{
		goos:        goos,
		stdout:      stdout,
		stderr:      stderr,
		logger:      logging.NewLogger(stderr, slog.LevelInfo),
		newService:  service.New,
		platform:    newPlatformRemover(goos),
		interactive: service.Interactive,
	}
}

// removeExistingService stops and removes any previous registration before an
// install or uninstall. kardianos/service only knows how to unload a registration
// through its plist/unit file, which leaves an orphaned job behind when that file
// is already gone; the platform remover handles both cases.
func (m *KardianosManager) removeExistingService() error {
	if m.platform == nil {
		return nil
	}
	return m.platform.Remove()
}

func newPlatformRemover(goos string) serviceRegistrationRemover {
	switch goos {
	case "darwin":
		return &darwinRemover{run: runServiceCommand}
	case goosLinux:
		return &linuxRemover{run: runServiceCommand}
	default:
		return nil
	}
}

func runServiceCommand(name string, args ...string) (string, error) {
	out, err := exec.Command(name, args...).CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

// darwinRemover tears down a launchd LaunchAgent by label, then removes its
// plist if it still exists. launchctl unload only accepts a plist path, so a
// loaded job whose plist disappeared can only be removed with bootout/remove.
type darwinRemover struct {
	plistPath string
	target    string
	run       func(name string, args ...string) (string, error)
}

func (r *darwinRemover) Remove() error {
	if r.loaded() {
		if out, err := r.run("launchctl", "bootout", r.domainTarget()); err != nil {
			// Legacy launchd releases reject bootout for a plist-less job; fall back
			// to the label-based remove and verify the job is really gone.
			out2, err2 := r.run("launchctl", "remove", serviceName)
			if err2 != nil && r.loaded() {
				return fmt.Errorf("sysservice: stop %s service: %w (%s; %s)", serviceName, err, out, out2)
			}
		}
		// bootout can return before launchd has dropped the label; loading a new
		// plist with the same label too early fails with status 5 (I/O error).
		if err := r.waitUnloaded(); err != nil {
			return err
		}
	}
	path, err := r.serviceFilePath()
	if err != nil {
		return err
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("sysservice: remove %s service: %w", serviceName, err)
	}
	return nil
}

func (r *darwinRemover) waitUnloaded() error {
	for attempt := 0; attempt < 50; attempt++ {
		if !r.loaded() {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return fmt.Errorf("sysservice: stop %s service: launchd did not unload it in time", serviceName)
}

// Start is the launchctl bootstrap fallback used when launchctl load fails.
func (r *darwinRemover) Start() error {
	path, err := r.serviceFilePath()
	if err != nil {
		return err
	}
	domain := fmt.Sprintf("gui/%d", os.Getuid())
	var lastOut string
	var lastErr error
	for attempt := 0; attempt < 5; attempt++ {
		out, err := r.run("launchctl", "bootstrap", domain, path)
		if err == nil || r.loaded() {
			return nil
		}
		lastOut, lastErr = out, err
		time.Sleep(200 * time.Millisecond)
	}
	return fmt.Errorf("launchctl bootstrap %s: %w (%s)", path, lastErr, lastOut)
}

func (r *darwinRemover) loaded() bool {
	_, err := r.run("launchctl", "print", r.domainTarget())
	return err == nil
}

func (r *darwinRemover) domainTarget() string {
	if r.target != "" {
		return r.target
	}
	return fmt.Sprintf("gui/%d/%s", os.Getuid(), serviceName)
}

func (r *darwinRemover) serviceFilePath() (string, error) {
	if r.plistPath != "" {
		return r.plistPath, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("sysservice: locate user home: %w", err)
	}
	return filepath.Join(home, "Library", "LaunchAgents", serviceName+".plist"), nil
}

// linuxRemover stops and disables the systemd user unit and deletes its unit
// file. Missing units and a missing file are treated as already uninstalled.
type linuxRemover struct {
	unitPath string
	run      func(name string, args ...string) (string, error)
}

func (r *linuxRemover) Remove() error {
	_, disableErr := r.run("systemctl", "--user", "disable", "--now", serviceName+".service")
	path, err := r.serviceFilePath()
	if err != nil {
		return err
	}
	removed := false
	if err := os.Remove(path); err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("sysservice: remove %s service: %w", serviceName, err)
		}
	} else {
		removed = true
	}
	if removed || disableErr == nil {
		if out, err := r.run("systemctl", "--user", "daemon-reload"); err != nil {
			return fmt.Errorf("sysservice: reload systemd user units: %w (%s)", err, out)
		}
	}
	return nil
}

func (r *linuxRemover) serviceFilePath() (string, error) {
	if r.unitPath != "" {
		return r.unitPath, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("sysservice: locate user home: %w", err)
	}
	return filepath.Join(home, ".config", "systemd", "user", serviceName+".service"), nil
}

// startService starts the freshly installed service. kardianos/service uses the
// legacy launchctl load on macOS; when that fails (for example while launchd is
// still settling a just-booted-out job) fall back to launchctl bootstrap.
func (m *KardianosManager) startService(svc service.Service) error {
	startErr := svc.Start()
	if startErr == nil {
		return nil
	}
	starter, ok := m.platform.(serviceStarter)
	if !ok {
		return startErr
	}
	if fallbackErr := starter.Start(); fallbackErr != nil {
		return errors.Join(startErr, fallbackErr)
	}
	return nil
}

// SetLogger overrides the logger used for service-managed panic diagnostics.
// Nil receiver or nil logger is ignored.
func (m *KardianosManager) SetLogger(logger *slog.Logger) {
	if m == nil || logger == nil {
		return
	}
	m.logger = logger
}

// Install registers and starts the user-level service.
func (m *KardianosManager) Install(cfg ServiceConfig) error {
	if m.goos == goosWindows {
		// No SCM call is made: a LocalSystem service cannot reach the per-user
		// configuration or the Credential Manager.
		m.printWindowsInstallGuidance(cfg)
		return ErrWindowsServiceRequiresUserAccount
	}
	if err := cfg.validate(); err != nil {
		return err
	}
	// launchd opens its stdout/stderr capture files when the job starts and does
	// not create their directory. Materialise the logs directory now so a fresh
	// install can start even when no command has written gsync.log yet.
	if err := os.MkdirAll(filepath.Join(cfg.DataDir, "logs"), 0o700); err != nil {
		return fmt.Errorf("sysservice: create log directory: %w", err)
	}
	// Installing over an existing service is the supported upgrade path: replace
	// the previous registration instead of failing with "Init already exists".
	if err := m.removeExistingService(); err != nil {
		return fmt.Errorf("sysservice: replace existing %s service: %w", serviceName, err)
	}
	svc, err := m.newService(installProgram{}, m.serviceConfig(cfg))
	if err != nil {
		return fmt.Errorf("sysservice: prepare %s service: %w", serviceName, err)
	}
	if err := svc.Install(); err != nil {
		return fmt.Errorf("sysservice: install %s service: %w", serviceName, err)
	}
	if err := m.startService(svc); err != nil {
		startErr := fmt.Errorf("sysservice: start %s service: %w", serviceName, err)
		// A registered but never started service would fail on every boot and
		// block the next install attempt; undo the registration so the operator
		// can retry from a clean state.
		if uninstallErr := svc.Uninstall(); uninstallErr != nil {
			return errors.Join(startErr, fmt.Errorf("sysservice: roll back %s service: %w", serviceName, uninstallErr))
		}
		return startErr
	}
	fmt.Fprintln(m.stdout, "note: the service is not kept alive automatically; a crashed gsync process is not restarted by the service manager")
	if m.goos == goosLinux {
		fmt.Fprintln(m.stdout, "note: for systemd self-healing add Restart=on-failure to the gsync unit")
		fmt.Fprintln(m.stdout, "note: run 'loginctl enable-linger $USER' so the user service also starts before login")
		fmt.Fprintln(m.stdout, "note: set GSYNC_MASTER_KEY in the systemd unit environment file when token.enc is used headless")
	}
	return nil
}

// Uninstall stops and removes the service. It never touches config.toml,
// state.db or the stored credentials. Uninstalling a service that is already
// gone is a no-op so the command stays usable as a repair step.
func (m *KardianosManager) Uninstall() error {
	if m.goos == goosWindows {
		// The recommended Windows deployment is a Task Scheduler entry, which the
		// SCM does not know about: print the removal hint before svc.Uninstall can
		// fail on a machine that never registered the SCM service.
		fmt.Fprintln(m.stdout, `note: a Task Scheduler entry is removed with: schtasks /Delete /TN "gsync" /F`)
		cfg := &service.Config{
			Name:        serviceName,
			DisplayName: serviceDisplayName,
			Description: serviceDescription,
			Option:      service.KeyValue{optionUserService: true},
		}
		svc, err := m.newService(installProgram{}, cfg)
		if err != nil {
			return fmt.Errorf("sysservice: prepare %s service: %w", serviceName, err)
		}
		// A stopped or absent service must not block the removal.
		if stopErr := svc.Stop(); stopErr != nil {
			m.logf("service %s was not running: %v", serviceName, stopErr)
		}
		if err := svc.Uninstall(); err != nil {
			return fmt.Errorf("sysservice: uninstall %s service: %w", serviceName, err)
		}
		return nil
	}
	if err := m.removeExistingService(); err != nil {
		return fmt.Errorf("sysservice: uninstall %s service: %w", serviceName, err)
	}
	return nil
}

// RunInteractiveOrService runs runFunc either in the foreground with the
// two-signal contract or, under an OS service manager, through the
// kardianos/service entry point that performs the SCM/launchd/systemd handshake.
func (m *KardianosManager) RunInteractiveOrService(rootCtx context.Context, runFunc func(stopCtx, forceCtx context.Context) error) error {
	if runFunc == nil {
		return errors.New("sysservice: RunInteractiveOrService requires a run function")
	}
	if m.interactive() {
		return runInteractive(rootCtx, runFunc)
	}
	return m.runUnderServiceManager(rootCtx, runFunc)
}

// serviceConfig renders the platform service definition. Both macOS and Linux
// install a per-user service so the daemon keeps the user's HOME, config
// directory and keyring access.
func (m *KardianosManager) serviceConfig(cfg ServiceConfig) *service.Config {
	return &service.Config{
		Name:        serviceName,
		DisplayName: serviceDisplayName,
		Description: serviceDescription,
		Arguments:   []string{"daemon"},
		Executable:  filepath.Clean(cfg.ExecPath),
		Option: service.KeyValue{
			optionUserService: true,
			optionRunAtLoad:   true,
			// kardianos/service defaults KeepAlive to true on launchd, which
			// relaunches a crashing daemon in a tight loop, and defaults Restart to
			// "always" on systemd, which does the same there. Non-fatal errors are
			// already retried by the daemon itself on the next interval, so a crash is
			// a bug the operator must see instead of a restart storm.
			optionKeepAlive: false,
			optionRestart:   "no",
			// On macOS a user service writes the launchd stdout/stderr capture to
			// $HOME by default, which drops gsync.out.log and gsync.err.log next to
			// the home directory. Keep that capture with the other logs instead.
			optionLogDirectory: filepath.Join(cfg.DataDir, "logs"),
		},
		EnvVars: map[string]string{
			// Pin the resolved layout: the service manager may start gsync with a
			// different working directory than the interactive shell had.
			"GSYNC_CONFIG_DIR": cfg.ConfigDir,
			"GSYNC_DATA_DIR":   cfg.DataDir,
		},
	}
}

// printWindowsInstallGuidance explains the LocalSystem isolation problem and the
// two supported user-scoped alternatives.
func (m *KardianosManager) printWindowsInstallGuidance(cfg ServiceConfig) {
	execPath := cfg.ExecPath
	if execPath == "" {
		execPath = "gsync.exe"
	}
	fmt.Fprintln(m.stderr, "gsync service install is not supported on Windows:")
	fmt.Fprintln(m.stderr, "  a service registered silently would run as LocalSystem, which cannot read the")
	fmt.Fprintln(m.stderr, "  current user's %APPDATA%\\gsync\\config.toml or the Windows Credential Manager,")
	fmt.Fprintln(m.stderr, "  so the backup would fail every time. No service was created.")
	fmt.Fprintln(m.stderr, "  Alternative 1 (recommended, no plaintext secret, runs in the user session):")
	fmt.Fprintf(m.stderr, "    schtasks /Create /TN \"gsync\" /TR \"\\\"%s\\\" daemon\" /SC ONLOGON /RL LIMITED\n", execPath)
	fmt.Fprintln(m.stderr, "  Alternative 2 (Windows SCM service under the current user account, administrator shell):")
	fmt.Fprintf(m.stderr, "    sc create gsync binPath= \"\\\"%s\\\" daemon\" obj= \"<DOMAIN>\\<User>\"\n", execPath)
	fmt.Fprintln(m.stderr, "  'gsync daemon' already performs the SCM handshake, so alternative 2 works as is.")
}

func (m *KardianosManager) logf(format string, args ...any) {
	fmt.Fprintf(m.stderr, format+"\n", args...)
}

// Service option keys used by github.com/kardianos/service.
const (
	optionUserService = "UserService"
	optionRunAtLoad   = "RunAtLoad"
	optionKeepAlive   = "KeepAlive"
	// optionLogDirectory is where kardianos/service puts the launchd stdout and
	// stderr capture of a macOS user service; without it that is $HOME.
	optionLogDirectory = "LogDirectory"
	// optionRestart is the systemd equivalent of KeepAlive. kardianos/service reads
	// it only for the systemd backend (whose default is "always") and ignores
	// KeepAlive there, so both keys have to be set to keep the daemon from being
	// relaunched in a loop on either platform.
	optionRestart = "Restart"
	optionRunWait = "RunWait"
)

// validate rejects an incomplete deployment layout before anything is installed.
func (cfg ServiceConfig) validate() error {
	for name, value := range map[string]string{
		"exec path":  cfg.ExecPath,
		"config dir": cfg.ConfigDir,
		"data dir":   cfg.DataDir,
	} {
		if value == "" {
			return fmt.Errorf("sysservice: %s must not be empty", name)
		}
		if !filepath.IsAbs(value) {
			return fmt.Errorf("sysservice: %s %q must be absolute", name, value)
		}
	}
	return nil
}

// runInteractive binds the two-signal contract and runs runFunc in the foreground:
// the first SIGINT/SIGTERM cancels stopCtx and starts the 30s grace timer, a
// second signal (or the timer) cancels forceCtx.
func runInteractive(rootCtx context.Context, runFunc func(stopCtx, forceCtx context.Context) error) error {
	stopCtx, stopCancel := context.WithCancel(rootCtx)
	forceCtx, forceCancel := context.WithCancel(rootCtx)
	defer stopCancel()
	defer forceCancel()

	signals := make(chan os.Signal, 2)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signals)

	finished := make(chan struct{})
	defer close(finished)

	go func() {
		select {
		case <-signals:
		case <-finished:
			return
		}
		stopCancel()
		grace := time.NewTimer(forceGrace)
		defer grace.Stop()
		select {
		case <-signals:
			forceCancel()
		case <-grace.C:
			forceCancel()
		case <-rootCtx.Done():
			forceCancel()
		case <-finished:
		}
	}()

	err := runFunc(stopCtx, forceCtx)
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		// A signalled shutdown is a clean stop, not a failure.
		return nil
	}
	return err
}

// runUnderServiceManager hands control to kardianos/service, which completes the
// SCM/launchd/systemd start handshake before Start returns and calls Stop on a
// service stop request.
//
// svc.Run() only returns when the platform saw a stop: Unix waits for
// SIGTERM/SIGINT (or the RunWait option), the Windows SCM for a stop control
// request. Both are driven by serviceProgram so a runFunc that ends on its own
// cannot leave a service that no longer backs anything up.
func (m *KardianosManager) runUnderServiceManager(rootCtx context.Context, runFunc func(stopCtx, forceCtx context.Context) error) error {
	program := newServiceProgram(m.goos, rootCtx, runFunc)
	program.logger = m.logger
	cfg := &service.Config{
		Name:        serviceName,
		DisplayName: serviceDisplayName,
		Description: serviceDescription,
	}
	if m.goos != goosWindows {
		// launchd and systemd leave Run() only on a signal or when RunWait
		// returns; waiting for both keeps the process alive exactly as long as a
		// backup is still running.
		cfg.Option = service.KeyValue{optionRunWait: program.waitForStop}
	}
	svc, err := m.newService(program, cfg)
	if err != nil {
		return fmt.Errorf("sysservice: prepare %s service: %w", serviceName, err)
	}
	program.service = svc
	if err := svc.Run(); err != nil {
		return fmt.Errorf("sysservice: run %s service: %w", serviceName, err)
	}
	// Never report before runFunc finished recording its outcome; the drain bound
	// only protects against a runFunc that ignores forceCtx.
	drain := time.NewTimer(program.drain)
	defer drain.Stop()
	select {
	case <-program.done:
	case <-drain.C:
	}
	return program.runError()
}

// serviceProgram adapts runFunc to kardianos/service.Interface. Start must return
// quickly (the SCM handshake waits for it) and Stop asks the daemon to wind down
// within the grace period.
type serviceProgram struct {
	goos    string
	rootCtx context.Context
	runFunc func(stopCtx, forceCtx context.Context) error
	service service.Service
	grace   time.Duration
	drain   time.Duration
	done    chan struct{}
	logger  *slog.Logger

	mu          sync.Mutex
	stopCancel  context.CancelFunc
	forceCancel context.CancelFunc
	runErr      error
}

// newServiceProgram returns a program bound to the platform stop mechanism of
// goos. Start and Stop are called from the service manager goroutines.
func newServiceProgram(goos string, rootCtx context.Context, runFunc func(stopCtx, forceCtx context.Context) error) *serviceProgram {
	return &serviceProgram{
		goos:    goos,
		rootCtx: rootCtx,
		runFunc: runFunc,
		grace:   forceGrace,
		drain:   stopDrain,
		done:    make(chan struct{}),
		logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
}

// Start launches runFunc and returns immediately so the service manager can
// complete its handshake.
func (p *serviceProgram) Start(service.Service) error {
	stopCtx, stopCancel := context.WithCancel(p.rootCtx)
	forceCtx, forceCancel := context.WithCancel(p.rootCtx)
	p.mu.Lock()
	p.stopCancel = stopCancel
	p.forceCancel = forceCancel
	p.mu.Unlock()
	go func() {
		defer close(p.done)
		defer forceCancel()
		// runFunc can return on its own (a fatal configuration or credential
		// error) without anything calling Stop, so stopCtx must not stay alive
		// until rootCtx is cancelled.
		defer stopCancel()
		err := p.runSafely(stopCtx, forceCtx)
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			err = nil
		}
		p.mu.Lock()
		p.runErr = err
		p.mu.Unlock()
		p.wakeServiceManager()
	}()
	return nil
}

// runSafely turns a panic inside the daemon into an error. A panic must not tear
// the process down silently (the service manager would just see a crashed
// process and, without KeepAlive, leave the backup dead) and must not swallow the
// stop: the error ends svc.Run the same way a returned error does.
func (p *serviceProgram) runSafely(stopCtx, forceCtx context.Context) (err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			p.logger.Error("sysservice: gsync daemon panicked; stopping the service", "panic", recovered)
			err = fmt.Errorf("sysservice: gsync daemon panicked: %v", recovered)
		}
	}()
	return p.runFunc(stopCtx, forceCtx)
}

// wakeServiceManager makes svc.Run() return when runFunc finished on its own: a
// fatal configuration or credential error must end the process instead of leaving
// a service that no longer backs anything up. Launchd and systemd are woken by
// the RunWait option; the Windows SCM only reacts to a stop control request, so
// the service is stopped explicitly there.
func (p *serviceProgram) wakeServiceManager() {
	if p.goos != goosWindows || p.service == nil {
		return
	}
	// A failing stop request only means the SCM is already gone; the run error
	// stays the reported outcome.
	_ = p.service.Stop()
}

// waitForStop is the Unix RunWait callback: svc.Run() returns on the first
// SIGTERM/SIGINT or as soon as runFunc finished on its own.
func (p *serviceProgram) waitForStop() {
	signals := make(chan os.Signal, 2)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signals)
	select {
	case <-signals:
	case <-p.done:
	}
}

// Stop asks the daemon to finish the in-flight work, waiting at most the grace
// period before cancelling forceCtx, and then waits for the daemon's final
// bookkeeping so the process never exits while state.db is still being written.
func (p *serviceProgram) Stop(service.Service) error {
	p.mu.Lock()
	stopCancel := p.stopCancel
	forceCancel := p.forceCancel
	grace := p.grace
	drain := p.drain
	p.mu.Unlock()
	if stopCancel != nil {
		stopCancel()
	}
	graceTimer := time.NewTimer(grace)
	defer graceTimer.Stop()
	select {
	case <-p.done:
		return nil
	case <-graceTimer.C:
	}
	if forceCancel != nil {
		forceCancel()
	}
	drainTimer := time.NewTimer(drain)
	defer drainTimer.Stop()
	select {
	case <-p.done:
	case <-drainTimer.C:
	}
	return nil
}

func (p *serviceProgram) runError() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.runErr
}

// installProgram satisfies service.Interface for install/uninstall calls, which
// never invoke Start or Stop.
type installProgram struct{}

func (installProgram) Start(service.Service) error { return nil }

func (installProgram) Stop(service.Service) error { return nil }
