package sysservice

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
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

			if err := manager.Uninstall(); err != nil {
				t.Fatalf("Uninstall on %s: %v", goos, err)
			}
			if record.fake.uninstalls != 1 {
				t.Fatalf("uninstalls = %d, want 1", record.fake.uninstalls)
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

// TestInstallRollsBackWhenStartFails covers the half-installed service: a
// registration that never starts would fail on every boot, so it is undone and
// the start error is still reported.
func TestInstallRollsBackWhenStartFails(t *testing.T) {
	startErr := errors.New("launchctl bootstrap failed")
	fake := &fakeService{startErr: startErr}
	record := &recorder{fake: fake}
	manager := NewKardianosManager("darwin", &bytes.Buffer{}, &bytes.Buffer{})
	manager.newService = record.newService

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
