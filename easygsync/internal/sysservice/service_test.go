package sysservice

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kardianos/service"
)

// fakeService records the calls the manager makes so a test never touches the
// host service manager.
type fakeService struct {
	mu         sync.Mutex
	name       string
	installs   int
	starts     int
	stops      int
	uninstalls int
	runs       int

	// uninstallErr makes Uninstall report a missing or broken SCM service.
	uninstallErr error
	// startErr makes Start fail after a successful install.
	startErr error
	// program and runWait are handed over by the recorder so Run can emulate a
	// real platform: start the program, wait like the OS would, then stop it.
	program       service.Interface
	runWait       func()
	stopRequested chan struct{}
}

// Run emulates one kardianos/service run cycle: the platform starts the program,
// waits for its stop condition (the RunWait option on Unix, a stop control
// request on Windows) and then asks the program to stop.
func (f *fakeService) Run() error {
	f.mu.Lock()
	f.runs++
	program := f.program
	wait := f.runWait
	if f.stopRequested == nil {
		f.stopRequested = make(chan struct{})
	}
	stopSignal := f.stopRequested
	f.mu.Unlock()
	if program == nil {
		return nil
	}
	if err := program.Start(f); err != nil {
		return err
	}
	if wait != nil {
		wait()
	} else {
		select {
		case <-stopSignal:
		case <-time.After(5 * time.Second):
			return errors.New("fake service: Stop() was never requested")
		}
	}
	return program.Stop(f)
}

func (f *fakeService) Start() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.starts++
	return f.startErr
}

func (f *fakeService) Stop() error {
	f.mu.Lock()
	if f.stopRequested == nil {
		f.stopRequested = make(chan struct{})
	}
	stopSignal := f.stopRequested
	f.stops++
	f.mu.Unlock()
	select {
	case <-stopSignal:
	default:
		close(stopSignal)
	}
	return nil
}

func (f *fakeService) Restart() error { return nil }

func (f *fakeService) Install() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.installs++
	return nil
}

func (f *fakeService) Uninstall() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.uninstalls++
	return f.uninstallErr
}

func (f *fakeService) runCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.runs
}

func (f *fakeService) stopCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.stops
}

func (f *fakeService) uninstallCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.uninstalls
}

func (f *fakeService) Logger(chan<- error) (service.Logger, error) { return service.ConsoleLogger, nil }

func (f *fakeService) SystemLogger(chan<- error) (service.Logger, error) {
	return service.ConsoleLogger, nil
}

func (f *fakeService) String() string { return f.name }

func (f *fakeService) Platform() string { return "fake" }

func (f *fakeService) Status() (service.Status, error) { return service.StatusStopped, nil }

// fakeRemover records the platform pre-cleanup calls made by Install/Uninstall
// so tests never touch the host service manager.
type fakeRemover struct {
	mu      sync.Mutex
	removes int
	err     error
}

func (r *fakeRemover) Remove() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.removes++
	return r.err
}

func (r *fakeRemover) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.removes
}

// recorder captures what the manager handed to kardianos/service.
type recorder struct {
	mu     sync.Mutex
	calls  int
	config *service.Config
	fake   *fakeService
}

func (r *recorder) newService(program service.Interface, cfg *service.Config) (service.Service, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls++
	r.config = cfg
	r.fake.name = cfg.Name
	r.fake.program = program
	r.fake.runWait = nil
	if raw, ok := cfg.Option[optionRunWait]; ok {
		if wait, isFunc := raw.(func()); isFunc {
			r.fake.runWait = wait
		}
	}
	return r.fake, nil
}

func (r *recorder) callCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.calls
}

func (r *recorder) recorded() *service.Config {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.config
}

// testLayout returns an absolute ServiceConfig rooted in a temporary directory.
func testLayout(t *testing.T) ServiceConfig {
	t.Helper()
	dir := t.TempDir()
	return ServiceConfig{
		ExecPath:  filepath.Join(dir, "bin", "gsync"),
		ConfigDir: filepath.Join(dir, "config"),
		DataDir:   filepath.Join(dir, "data"),
	}
}

// TestKardianosServiceConfigAndWindowsGuard covers AC-28: macOS and Linux install
// a UserService, Windows refuses deterministically without touching the SCM.
func TestKardianosServiceConfigAndWindowsGuard(t *testing.T) {
	for _, goos := range []string{"darwin", "linux"} {
		t.Run(goos, func(t *testing.T) {
			stdout := &bytes.Buffer{}
			stderr := &bytes.Buffer{}
			manager := NewKardianosManager(goos, stdout, stderr)
			record := &recorder{fake: &fakeService{}}
			manager.newService = record.newService
			remover := &fakeRemover{}
			manager.platform = remover
			layout := testLayout(t)

			if err := manager.Install(layout); err != nil {
				t.Fatalf("Install on %s: %v", goos, err)
			}
			cfg := record.recorded()
			if cfg == nil {
				t.Fatalf("Install on %s never reached kardianos/service", goos)
			}
			if cfg.Name != serviceName {
				t.Fatalf("service name = %q, want %q", cfg.Name, serviceName)
			}
			if len(cfg.Arguments) != 1 || cfg.Arguments[0] != "daemon" {
				t.Fatalf("service arguments = %v, want [daemon]", cfg.Arguments)
			}
			if userService, _ := cfg.Option[optionUserService].(bool); !userService {
				t.Fatalf("UserService option = %v, want true", cfg.Option[optionUserService])
			}
			if cfg.Executable != filepath.Clean(layout.ExecPath) {
				t.Fatalf("Executable = %q, want %q", cfg.Executable, filepath.Clean(layout.ExecPath))
			}
			if cfg.EnvVars["GSYNC_CONFIG_DIR"] != layout.ConfigDir || cfg.EnvVars["GSYNC_DATA_DIR"] != layout.DataDir {
				t.Fatalf("EnvVars = %v, want the resolved directories", cfg.EnvVars)
			}
			if record.fake.installs != 1 || record.fake.starts != 1 {
				t.Fatalf("installs = %d starts = %d, want 1 and 1", record.fake.installs, record.fake.starts)
			}
			if goos == "linux" && !strings.Contains(stdout.String(), "loginctl enable-linger") {
				t.Fatalf("linux install did not hint loginctl enable-linger:\n%s", stdout.String())
			}
			if got := remover.count(); got != 1 {
				t.Fatalf("platform removals during install = %d, want 1", got)
			}

			uninstallRemover := &fakeRemover{}
			manager.platform = uninstallRemover
			if err := manager.Uninstall(); err != nil {
				t.Fatalf("Uninstall on %s: %v", goos, err)
			}
			if got := uninstallRemover.count(); got != 1 {
				t.Fatalf("platform removals during uninstall = %d, want 1", got)
			}
		})
	}

	t.Run("windows", func(t *testing.T) {
		assertWindowsInstallRejected(t)
	})
}

// TestServiceManagerWindowsRejected covers the Windows isolation guard on its own
// so it can be selected directly.
func TestServiceManagerWindowsRejected(t *testing.T) {
	assertWindowsInstallRejected(t)
}

// assertWindowsInstallRejected proves the Windows path is refused without any SCM
// call and prints both supported alternatives.
func assertWindowsInstallRejected(t *testing.T) {
	t.Helper()
	stdout := &bytes.Buffer{}
	stderr := &bytes.Buffer{}
	manager := NewKardianosManager(goosWindows, stdout, stderr)
	record := &recorder{fake: &fakeService{}}
	manager.newService = record.newService
	layout := testLayout(t)

	err := manager.Install(layout)
	if !errors.Is(err, ErrWindowsServiceRequiresUserAccount) {
		t.Fatalf("Install error = %v, want ErrWindowsServiceRequiresUserAccount", err)
	}
	if calls := record.callCount(); calls != 0 {
		t.Fatalf("kardianos/service calls = %d, want 0 (no SCM registration)", calls)
	}
	guidance := stderr.String()
	for _, fragment := range []string{"LocalSystem", "schtasks /Create", "sc create", "<DOMAIN>"} {
		if !strings.Contains(guidance, fragment) {
			t.Fatalf("windows guidance does not mention %q:\n%s", fragment, guidance)
		}
	}
	if !strings.Contains(guidance, layout.ExecPath) {
		t.Fatalf("windows guidance does not use the executable path %q:\n%s", layout.ExecPath, guidance)
	}
}

// TestRunInteractiveOrServiceInjectsTwoContexts covers the daemon entry point: the
// run function receives a live stopCtx and forceCtx, and a cancelled root context
// is a clean stop rather than an error.
func TestRunInteractiveOrServiceInjectsTwoContexts(t *testing.T) {
	manager := NewKardianosManager("darwin", &bytes.Buffer{}, &bytes.Buffer{})
	rootCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	type observation struct {
		stopAlive  bool
		forceAlive bool
	}
	observed := make(chan observation, 1)
	done := make(chan error, 1)
	runFunc := func(stopCtx, forceCtx context.Context) error {
		observed <- observation{stopAlive: stopCtx.Err() == nil, forceAlive: forceCtx.Err() == nil}
		<-stopCtx.Done()
		return stopCtx.Err() // context.Canceled: a clean signalled shutdown
	}

	go func() { done <- manager.RunInteractiveOrService(rootCtx, runFunc) }()

	select {
	case got := <-observed:
		if !got.stopAlive || !got.forceAlive {
			t.Fatalf("run function got stopCtx alive=%t forceCtx alive=%t, want both alive at start",
				got.stopAlive, got.forceAlive)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("run function was never invoked")
	}

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("RunInteractiveOrService error = %v, want nil for a clean stop", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("RunInteractiveOrService did not return after the stop request")
	}
}

// newManagedManager returns a manager forced onto the OS service-manager branch
// with the fake driver, plus its operator-hint buffers.
func newManagedManager(goos string) (*KardianosManager, *recorder, *bytes.Buffer, *bytes.Buffer) {
	stdout := &bytes.Buffer{}
	stderr := &bytes.Buffer{}
	manager := NewKardianosManager(goos, stdout, stderr)
	record := &recorder{fake: &fakeService{}}
	manager.newService = record.newService
	manager.interactive = func() bool { return false }
	return manager, record, stdout, stderr
}

// TestRunUnderServiceManagerExitsWithRunFuncError covers the managed mode: a
// runFunc that ends on its own (invalid config.toml, dead credential) must end
// svc.Run() and surface its error instead of leaving a service that no longer
// backs anything up.
func TestRunUnderServiceManagerExitsWithRunFuncError(t *testing.T) {
	for _, goos := range []string{"darwin", "linux", goosWindows} {
		t.Run(goos, func(t *testing.T) {
			manager, record, _, _ := newManagedManager(goos)
			wantErr := errors.New("config.toml is invalid")
			result := make(chan error, 1)
			go func() {
				result <- manager.RunInteractiveOrService(context.Background(),
					func(stopCtx, forceCtx context.Context) error {
						if stopCtx.Err() != nil || forceCtx.Err() != nil {
							return errors.New("run function received cancelled contexts")
						}
						return wantErr
					})
			}()

			select {
			case err := <-result:
				if !errors.Is(err, wantErr) {
					t.Fatalf("RunInteractiveOrService error = %v, want %v", err, wantErr)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("RunInteractiveOrService hung after the run function failed on its own")
			}
			if got := record.fake.runCount(); got != 1 {
				t.Fatalf("service run cycles = %d, want 1", got)
			}
			if _, ok := record.recorded().Option[optionRunWait].(func()); ok != (goos != goosWindows) {
				t.Fatalf("RunWait option present = %v on %s, want %v", ok, goos, goos != goosWindows)
			}
			if goos == goosWindows && record.fake.stopCount() == 0 {
				t.Fatal("the Windows service did not stop itself after the run function ended")
			}
		})
	}
}

// TestServiceProgramStopNormalPath covers the graceful stop: the daemon finishes
// as soon as stopCtx is cancelled, well inside the grace period.
func TestServiceProgramStopNormalPath(t *testing.T) {
	program := newServiceProgram("linux", context.Background(),
		func(stopCtx, forceCtx context.Context) error {
			<-stopCtx.Done()
			return stopCtx.Err() // a clean signalled shutdown
		})
	if err := program.Start(nil); err != nil {
		t.Fatalf("Start: %v", err)
	}
	start := time.Now()
	if err := program.Stop(nil); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("Stop waited %v on the graceful path, want an immediate return", elapsed)
	}
	if err := program.runError(); err != nil {
		t.Fatalf("runError() = %v, want nil for a clean stop", err)
	}
}

// TestServiceProgramStopWaitsForFinalBookkeeping covers the grace timeout: Stop
// must not return before runFunc finished RecordJobRun and the state.db close,
// otherwise the process could exit mid-write.
func TestServiceProgramStopWaitsForFinalBookkeeping(t *testing.T) {
	finished := make(chan struct{})
	program := newServiceProgram("darwin", context.Background(),
		func(stopCtx, forceCtx context.Context) error {
			<-forceCtx.Done() // this runFunc only reacts to the hard cancel
			time.Sleep(100 * time.Millisecond)
			close(finished)
			return errors.New("job failed")
		})
	program.grace = 10 * time.Millisecond
	program.drain = 5 * time.Second

	if err := program.Start(nil); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if err := program.Stop(nil); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	select {
	case <-finished:
	default:
		t.Fatal("Stop returned before runFunc finished its final bookkeeping")
	}
	if err := program.runError(); err == nil {
		t.Fatal("runError() = nil, want the run function's error")
	}
}

// TestWindowsUninstallPrintsSchtasksRemovalHint covers the Windows uninstall: the
// documented Task Scheduler alternative is invisible to the SCM, so the removal
// hint must be printed even when svc.Uninstall reports a missing service.
func TestWindowsUninstallPrintsSchtasksRemovalHint(t *testing.T) {
	cases := []struct {
		name         string
		uninstallErr error
	}{
		{name: "service present"},
		{name: "service absent", uninstallErr: errors.New("service gsync does not exist")},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			stdout := &bytes.Buffer{}
			stderr := &bytes.Buffer{}
			manager := NewKardianosManager(goosWindows, stdout, stderr)
			record := &recorder{fake: &fakeService{uninstallErr: testCase.uninstallErr}}
			manager.newService = record.newService

			err := manager.Uninstall()
			if testCase.uninstallErr == nil {
				if err != nil {
					t.Fatalf("Uninstall: %v", err)
				}
			} else if !errors.Is(err, testCase.uninstallErr) && err == nil {
				t.Fatal("Uninstall returned nil, want the SCM failure")
			}
			if !strings.Contains(stdout.String(), `schtasks /Delete /TN "gsync" /F`) {
				t.Fatalf("uninstall stdout %q lacks the Task Scheduler removal hint", stdout.String())
			}
			if got := record.fake.uninstallCount(); got != 1 {
				t.Fatalf("Uninstall calls = %d, want 1", got)
			}
		})
	}
}

// TestServiceConfigDoesNotKeepAlive covers the restart-storm guard: launchd
// defaults KeepAlive to true, so a crashing daemon would be relaunched in a tight
// loop.
// The config must override it and the install output must say so.
// kardianos/service defaults KeepAlive to true on launchd and Restart to
// "always" on systemd, so both keys have to be set.
func TestServiceConfigDoesNotKeepAlive(t *testing.T) {
	for _, goos := range []string{"darwin", "linux"} {
		t.Run(goos, func(t *testing.T) {
			stdout := &bytes.Buffer{}
			manager := NewKardianosManager(goos, stdout, &bytes.Buffer{})
			record := &recorder{fake: &fakeService{}}
			manager.newService = record.newService
			manager.platform = &fakeRemover{}

			if err := manager.Install(testLayout(t)); err != nil {
				t.Fatalf("Install on %s: %v", goos, err)
			}
			option, present := record.recorded().Option[optionKeepAlive]
			if !present {
				t.Fatal("KeepAlive is not set: kardianos/service would fall back to its true default")
			}
			if keepAlive, ok := option.(bool); !ok || keepAlive {
				t.Fatalf("KeepAlive = %v (%T), want an explicit false", option, option)
			}
			// systemd ignores KeepAlive and reads Restart, whose default is "always".
			if restart, ok := record.recorded().Option[optionRestart].(string); !ok || restart != "no" {
				t.Fatalf("Restart = %v, want \"no\" so systemd does not restart a crashed daemon",
					record.recorded().Option[optionRestart])
			}
			if !strings.Contains(stdout.String(), "not kept alive automatically") {
				t.Fatalf("install stdout %q does not explain that a crash is not restarted", stdout.String())
			}
			if goos == "linux" && !strings.Contains(stdout.String(), "Restart=on-failure") {
				t.Fatalf("linux install stdout %q does not suggest Restart=on-failure", stdout.String())
			}
		})
	}
}

// TestServiceConfigKeepsServiceLogsInDataDir covers the launchd log capture
// directory: kardianos/service defaults a macOS UserService to $HOME, which
// scatters gsync.out.log and gsync.err.log into the home directory. The config
// must point it at <DataDir>/logs instead and make sure that directory exists
// before launchd opens its capture files.
func TestServiceConfigKeepsServiceLogsInDataDir(t *testing.T) {
	for _, goos := range []string{"darwin", "linux"} {
		t.Run(goos, func(t *testing.T) {
			layout := testLayout(t)
			manager := NewKardianosManager(goos, &bytes.Buffer{}, &bytes.Buffer{})
			record := &recorder{fake: &fakeService{}}
			manager.newService = record.newService
			manager.platform = &fakeRemover{}

			if err := manager.Install(layout); err != nil {
				t.Fatalf("Install on %s: %v", goos, err)
			}
			want := filepath.Join(layout.DataDir, "logs")
			if got := record.recorded().Option[optionLogDirectory]; got != want {
				t.Fatalf("LogDirectory = %v, want %s", got, want)
			}
			info, err := os.Stat(want)
			if err != nil {
				t.Fatalf("log directory: %v", err)
			}
			if !info.IsDir() {
				t.Fatalf("%s is not a directory", want)
			}
		})
	}
}

// TestInstallFailsBeforeRegisteringWhenLogDirIsUnavailable covers the same
// boundary: a path that cannot hold <DataDir>/logs must stop Install before it
// touches the existing service registration.
func TestInstallFailsBeforeRegisteringWhenLogDirIsUnavailable(t *testing.T) {
	layout := testLayout(t)
	if err := os.MkdirAll(layout.DataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(layout.DataDir, "logs"), []byte("not a directory"), 0o600); err != nil {
		t.Fatal(err)
	}
	fake := &fakeService{}
	record := &recorder{fake: fake}
	manager := NewKardianosManager("darwin", &bytes.Buffer{}, &bytes.Buffer{})
	manager.newService = record.newService
	manager.platform = &fakeRemover{}

	if err := manager.Install(layout); err == nil {
		t.Fatal("Install succeeded with a file where the log directory belongs")
	}
	if fake.installs != 0 {
		t.Fatalf("installs = %d, want 0 when the log directory is unavailable", fake.installs)
	}
}

// TestInstallRollsBackWhenStartFails covers the half-installed service: a
// registration that never starts would fail on every boot, so it is undone and
// the start error is still reported.
func TestInstallRollsBackWhenStartFails(t *testing.T) {
	startErr := errors.New("launchctl bootstrap failed")
	fake := &fakeService{startErr: startErr}
	record := &recorder{fake: fake}
	manager := NewKardianosManager("darwin", &bytes.Buffer{}, &bytes.Buffer{})
	manager.newService = record.newService
	manager.platform = &fakeRemover{}

	err := manager.Install(testLayout(t))
	if !errors.Is(err, startErr) {
		t.Fatalf("Install error = %v, want the start failure", err)
	}
	if fake.installs != 1 || fake.starts != 1 {
		t.Fatalf("installs = %d starts = %d, want 1 and 1", fake.installs, fake.starts)
	}
	if got := fake.uninstallCount(); got != 1 {
		t.Fatalf("rollback uninstall calls = %d, want 1", got)
	}
}

// TestInstallReportsRollbackFailure covers the rollback that itself fails: both
// the start failure and the failed rollback must reach the operator.
func TestInstallReportsRollbackFailure(t *testing.T) {
	startErr := errors.New("systemctl start failed")
	uninstallErr := errors.New("systemctl disable failed")
	fake := &fakeService{startErr: startErr, uninstallErr: uninstallErr}
	record := &recorder{fake: fake}
	manager := NewKardianosManager("linux", &bytes.Buffer{}, &bytes.Buffer{})
	manager.newService = record.newService
	manager.platform = &fakeRemover{}

	err := manager.Install(testLayout(t))
	if !errors.Is(err, startErr) || !errors.Is(err, uninstallErr) {
		t.Fatalf("Install error = %v, want both the start and the rollback failure", err)
	}
}

// TestServiceProgramRecoversPanic covers the daemon panic guard: a panic in the
// run function is logged at ERROR and surfaces as the service error instead of
// taking the process down with no trace.
func TestServiceProgramRecoversPanic(t *testing.T) {
	manager, _, _, stderr := newManagedManager("darwin")

	result := make(chan error, 1)
	go func() {
		result <- manager.RunInteractiveOrService(context.Background(),
			func(stopCtx, forceCtx context.Context) error {
				panic("nil pointer in the uploader")
			})
	}()

	select {
	case err := <-result:
		if err == nil || !strings.Contains(err.Error(), "panicked") {
			t.Fatalf("RunInteractiveOrService error = %v, want a panic-derived error", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("RunInteractiveOrService hung after the run function panicked")
	}
	if !strings.Contains(stderr.String(), "level=ERROR") || !strings.Contains(stderr.String(), "panicked") {
		t.Fatalf("stderr %q does not log the panic at ERROR", stderr.String())
	}
}

// TestKardianosManagerSetLoggerRoutesServicePanic covers AC-L8 item 4: the
// logger injected through SetLogger receives the managed panic record instead
// of the default stderr logger.
func TestKardianosManagerSetLoggerRoutesServicePanic(t *testing.T) {
	manager, _, _, stderr := newManagedManager("darwin")
	logs := &bytes.Buffer{}
	manager.SetLogger(slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelInfo})))

	result := make(chan error, 1)
	go func() {
		result <- manager.RunInteractiveOrService(context.Background(),
			func(stopCtx, forceCtx context.Context) error {
				panic("nil pointer in the uploader")
			})
	}()

	select {
	case err := <-result:
		if err == nil || !strings.Contains(err.Error(), "panicked") {
			t.Fatalf("RunInteractiveOrService error = %v, want a panic-derived error", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("RunInteractiveOrService hung after the run function panicked")
	}
	if !strings.Contains(logs.String(), "level=ERROR") || !strings.Contains(logs.String(), "panicked") {
		t.Fatalf("injected logger output %q does not log the panic at ERROR", logs.String())
	}
	if strings.Contains(stderr.String(), "panicked") {
		t.Fatalf("panic still reached the default stderr logger: %q", stderr.String())
	}
}

// TestKardianosManagerSetLoggerIgnoresNil pins the nil-safety contract.
func TestKardianosManagerSetLoggerIgnoresNil(t *testing.T) {
	var nilManager *KardianosManager
	nilManager.SetLogger(slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)))

	manager := NewKardianosManager("darwin", &bytes.Buffer{}, &bytes.Buffer{})
	before := manager.logger
	manager.SetLogger(nil)
	if manager.logger != before {
		t.Fatal("SetLogger(nil) replaced the default logger")
	}
}

// TestInstallReplacesExistingRegistration covers the upgrade path: installing
// over an already-registered service must clean up the previous registration
// first instead of failing with "Init already exists".
func TestInstallReplacesExistingRegistration(t *testing.T) {
	fake := &fakeService{}
	record := &recorder{fake: fake}
	remover := &fakeRemover{}
	manager := NewKardianosManager("darwin", &bytes.Buffer{}, &bytes.Buffer{})
	manager.newService = record.newService
	manager.platform = remover

	if err := manager.Install(testLayout(t)); err != nil {
		t.Fatalf("Install: %v", err)
	}
	if got := remover.count(); got != 1 {
		t.Fatalf("platform removals = %d, want 1 before reinstall", got)
	}
	if fake.installs != 1 || fake.starts != 1 {
		t.Fatalf("installs = %d starts = %d, want 1 and 1", fake.installs, fake.starts)
	}
}

// TestInstallReportsRemovalFailure stops the install when the previous
// registration could not be removed, so a stale daemon is never left behind.
func TestInstallReportsRemovalFailure(t *testing.T) {
	removeErr := errors.New("launchctl bootout failed")
	fake := &fakeService{}
	record := &recorder{fake: fake}
	manager := NewKardianosManager("darwin", &bytes.Buffer{}, &bytes.Buffer{})
	manager.newService = record.newService
	manager.platform = &fakeRemover{err: removeErr}

	err := manager.Install(testLayout(t))
	if !errors.Is(err, removeErr) {
		t.Fatalf("Install error = %v, want the removal failure", err)
	}
	if fake.installs != 0 || fake.starts != 0 {
		t.Fatalf("installs = %d starts = %d, want no attempt after a failed cleanup", fake.installs, fake.starts)
	}
}

// fakeLaunchctl emulates launchd's label-based print/bootout/remove commands.
type fakeLaunchctl struct {
	loaded            bool
	calls             []string
	bootoutErr        error
	removeErr         error
	bootstrapFailures int
	bootstrapErr      error
}

func (f *fakeLaunchctl) run(name string, args ...string) (string, error) {
	call := name + " " + strings.Join(args, " ")
	f.calls = append(f.calls, call)
	if len(args) == 0 {
		return "", nil
	}
	switch args[0] {
	case "print":
		if f.loaded {
			return "state = running", nil
		}
		return "Could not find service", errors.New("exit status 113")
	case "bootout":
		if f.bootoutErr != nil {
			return "Boot-out failed", f.bootoutErr
		}
		f.loaded = false
		return "", nil
	case "remove":
		if f.removeErr != nil {
			return "Remove failed", f.removeErr
		}
		f.loaded = false
		return "", nil
	case "bootstrap":
		if f.bootstrapFailures > 0 {
			f.bootstrapFailures--
			if f.bootstrapErr != nil {
				return "Bootstrap failed", f.bootstrapErr
			}
			return "Bootstrap failed", errors.New("exit status 5")
		}
		f.loaded = true
		return "", nil
	}
	return "", nil
}

func (f *fakeLaunchctl) hasCall(want string) bool {
	for _, call := range f.calls {
		if call == want {
			return true
		}
	}
	return false
}

// TestDarwinRemoverCleansOrphanedLaunchdJob covers the stuck state where launchd
// still has gsync loaded but its plist is already gone.
func TestDarwinRemoverCleansOrphanedLaunchdJob(t *testing.T) {
	const target = "gui/501/gsync"

	t.Run("loaded job with missing plist", func(t *testing.T) {
		fake := &fakeLaunchctl{loaded: true}
		remover := &darwinRemover{
			plistPath: filepath.Join(t.TempDir(), "gsync.plist"),
			target:    target,
			run:       fake.run,
		}
		if err := remover.Remove(); err != nil {
			t.Fatalf("Remove: %v", err)
		}
		if fake.loaded {
			t.Fatal("launchd job is still loaded after Remove")
		}
		if !fake.hasCall("launchctl bootout " + target) {
			t.Fatalf("calls = %v, want bootout by label", fake.calls)
		}
	})

	t.Run("plist exists but job is not loaded", func(t *testing.T) {
		plist := filepath.Join(t.TempDir(), "gsync.plist")
		if err := os.WriteFile(plist, []byte("plist"), 0o600); err != nil {
			t.Fatal(err)
		}
		fake := &fakeLaunchctl{}
		remover := &darwinRemover{plistPath: plist, target: target, run: fake.run}
		if err := remover.Remove(); err != nil {
			t.Fatalf("Remove: %v", err)
		}
		if _, err := os.Stat(plist); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("plist still exists after Remove (stat err = %v)", err)
		}
		if fake.hasCall("launchctl bootout " + target) {
			t.Fatalf("calls = %v, must not bootout an unloaded job", fake.calls)
		}
	})

	t.Run("bootout fails then label remove succeeds", func(t *testing.T) {
		fake := &fakeLaunchctl{loaded: true, bootoutErr: errors.New("exit status 5")}
		remover := &darwinRemover{
			plistPath: filepath.Join(t.TempDir(), "gsync.plist"),
			target:    target,
			run:       fake.run,
		}
		if err := remover.Remove(); err != nil {
			t.Fatalf("Remove: %v", err)
		}
		if !fake.hasCall("launchctl remove gsync") {
			t.Fatalf("calls = %v, want fallback to launchctl remove gsync", fake.calls)
		}
	})

	t.Run("both stop commands fail while job stays loaded", func(t *testing.T) {
		fake := &fakeLaunchctl{
			loaded:     true,
			bootoutErr: errors.New("exit status 5"),
			removeErr:  errors.New("exit status 3"),
		}
		remover := &darwinRemover{
			plistPath: filepath.Join(t.TempDir(), "gsync.plist"),
			target:    target,
			run:       fake.run,
		}
		if err := remover.Remove(); err == nil {
			t.Fatal("Remove returned nil, want the stop failure")
		}
	})

	t.Run("nothing installed is a no-op", func(t *testing.T) {
		fake := &fakeLaunchctl{}
		remover := &darwinRemover{
			plistPath: filepath.Join(t.TempDir(), "gsync.plist"),
			target:    target,
			run:       fake.run,
		}
		if err := remover.Remove(); err != nil {
			t.Fatalf("Remove: %v", err)
		}
	})
}

// TestDarwinRemoverStartUsesBootstrap covers the launchctl load fallback: it
// bootstraps the freshly written plist and retries transient launchd failures.
func TestDarwinRemoverStartUsesBootstrap(t *testing.T) {
	const target = "gui/501/gsync"

	t.Run("success", func(t *testing.T) {
		plist := filepath.Join(t.TempDir(), "gsync.plist")
		fake := &fakeLaunchctl{}
		remover := &darwinRemover{plistPath: plist, target: target, run: fake.run}
		if err := remover.Start(); err != nil {
			t.Fatalf("Start: %v", err)
		}
		if !fake.loaded {
			t.Fatal("job is not loaded after Start")
		}
		wantCall := fmt.Sprintf("launchctl bootstrap gui/%d %s", os.Getuid(), plist)
		if !fake.hasCall(wantCall) {
			t.Fatalf("calls = %v, want %s", fake.calls, wantCall)
		}
	})

	t.Run("retries a transient bootstrap failure", func(t *testing.T) {
		plist := filepath.Join(t.TempDir(), "gsync.plist")
		fake := &fakeLaunchctl{bootstrapFailures: 1}
		remover := &darwinRemover{plistPath: plist, target: target, run: fake.run}
		if err := remover.Start(); err != nil {
			t.Fatalf("Start: %v", err)
		}
		attempts := 0
		for _, call := range fake.calls {
			if strings.HasPrefix(call, "launchctl bootstrap ") {
				attempts++
			}
		}
		if attempts != 2 {
			t.Fatalf("bootstrap attempts = %d, want 2 (calls: %v)", attempts, fake.calls)
		}
	})
}

// fakeStarterRemover is a platform fake that also provides the bootstrap start
// fallback so the manager's platform fallback path is exercised.
type fakeStarterRemover struct {
	fakeRemover
	starts   int
	startErr error
}

func (r *fakeStarterRemover) Start() error {
	r.starts++
	return r.startErr
}

// TestInstallFallsBackToPlatformStarter covers the macOS start fallback when
// kardianos/service's legacy launchctl load fails.
func TestInstallFallsBackToPlatformStarter(t *testing.T) {
	fake := &fakeService{startErr: errors.New("Load failed: 5: Input/output error")}
	record := &recorder{fake: fake}
	platform := &fakeStarterRemover{}
	manager := NewKardianosManager("darwin", &bytes.Buffer{}, &bytes.Buffer{})
	manager.newService = record.newService
	manager.platform = platform

	if err := manager.Install(testLayout(t)); err != nil {
		t.Fatalf("Install: %v", err)
	}
	if platform.starts != 1 {
		t.Fatalf("platform Start calls = %d, want 1", platform.starts)
	}
	if fake.uninstalls != 0 {
		t.Fatalf("rollback uninstalls = %d, want 0 after the fallback succeeded", fake.uninstalls)
	}
}

// fakeSystemctl emulates the systemd --user commands used by linuxRemover.
type fakeSystemctl struct {
	calls      []string
	disableErr error
	reloadErr  error
}

func (f *fakeSystemctl) run(name string, args ...string) (string, error) {
	call := name + " " + strings.Join(args, " ")
	f.calls = append(f.calls, call)
	switch {
	case strings.Contains(call, "disable"):
		return "", f.disableErr
	case strings.Contains(call, "daemon-reload"):
		return "", f.reloadErr
	}
	return "", nil
}

// TestLinuxRemoverIsIdempotent covers the missing-unit path and the normal
// cleanup path for systemd user units.
func TestLinuxRemoverIsIdempotent(t *testing.T) {
	t.Run("nothing installed", func(t *testing.T) {
		fake := &fakeSystemctl{disableErr: errors.New("Unit gsync.service not loaded")}
		remover := &linuxRemover{
			unitPath: filepath.Join(t.TempDir(), "gsync.service"),
			run:      fake.run,
		}
		if err := remover.Remove(); err != nil {
			t.Fatalf("Remove: %v", err)
		}
		for _, call := range fake.calls {
			if strings.Contains(call, "daemon-reload") {
				t.Fatalf("calls = %v, must not reload without a unit", fake.calls)
			}
		}
	})

	t.Run("existing unit is removed and reloaded", func(t *testing.T) {
		unit := filepath.Join(t.TempDir(), "gsync.service")
		if err := os.WriteFile(unit, []byte("unit"), 0o600); err != nil {
			t.Fatal(err)
		}
		fake := &fakeSystemctl{}
		remover := &linuxRemover{unitPath: unit, run: fake.run}
		if err := remover.Remove(); err != nil {
			t.Fatalf("Remove: %v", err)
		}
		if _, err := os.Stat(unit); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("unit file still exists after Remove (stat err = %v)", err)
		}
		if !strings.Contains(strings.Join(fake.calls, "\n"), "daemon-reload") {
			t.Fatalf("calls = %v, want daemon-reload", fake.calls)
		}
	})
}
