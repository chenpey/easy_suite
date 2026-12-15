package cli

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/chenpey/easy_suite/easygsync/internal/auth"
	"github.com/chenpey/easy_suite/easygsync/internal/drive"
	"github.com/chenpey/easy_suite/easygsync/internal/paths"
)

// TestNewDefaultAppWiresProductionDependencies covers the assembly the thin
// cmd/gsync entry point relies on, and the App.Execute method it calls.
func TestNewDefaultAppWiresProductionDependencies(t *testing.T) {
	root := t.TempDir()
	t.Setenv("GSYNC_CONFIG_DIR", filepath.Join(root, "config"))
	t.Setenv("GSYNC_DATA_DIR", filepath.Join(root, "data"))

	app, err := NewDefaultApp()
	if err != nil {
		t.Fatalf("NewDefaultApp: %v", err)
	}
	t.Cleanup(func() { _ = app.Close() })
	if app.Dirs.ConfigDir == "" || app.Dirs.DataDir == "" {
		t.Fatalf("Dirs = %+v, want resolved directories", app.Dirs)
	}
	if app.Stdout != os.Stdout || app.Stderr != os.Stderr || app.Stdin != os.Stdin {
		t.Fatal("the default app must bind the process standard streams")
	}
	if app.Logger == nil || app.Keyring == nil || app.HTTPClient == nil || app.Clock == nil {
		t.Fatal("the default app left a dependency nil")
	}
	if app.BrowserOpener == nil || app.ServiceMgr == nil {
		t.Fatal("the default app left the browser opener or the service manager nil")
	}
	if app.logCloser == nil {
		t.Fatal("the default app left the persistent log closer nil")
	}
	if app.Endpoints != auth.DefaultEndpoints() {
		t.Fatalf("Endpoints = %+v, want the Google defaults", app.Endpoints)
	}
	if app.APIBaseURL != drive.DefaultAPIBaseURL || app.UploadBaseURL != drive.DefaultUploadBaseURL {
		t.Fatalf("base URLs = (%q, %q), want the Drive defaults", app.APIBaseURL, app.UploadBaseURL)
	}
	if app.HTTPClient.Timeout != defaultHTTPTimeout {
		t.Fatalf("HTTPClient.Timeout = %v, want %v", app.HTTPClient.Timeout, defaultHTTPTimeout)
	}

	stderr := &bytes.Buffer{}
	app.Stderr = stderr
	app.Stdout = &bytes.Buffer{}
	if code := app.Execute(context.Background(), []string{"no-such-command"}); code != exitFailure {
		t.Fatalf("App.Execute(unknown command) = %d, want %d", code, exitFailure)
	}
	if !strings.Contains(stderr.String(), "gsync:") {
		t.Fatalf("App.Execute stderr %q does not report the failure", stderr)
	}
	if code := Execute(app, []string{"no-such-command"}); code != exitFailure {
		t.Fatalf("Execute(unknown command) = %d, want %d", code, exitFailure)
	}
	// The default app's failure log reached the persistent file.
	dirs := paths.Dirs{ConfigDir: app.Dirs.ConfigDir, DataDir: app.Dirs.DataDir}
	if content := readTestFile(t, dirs.LogFile()); !strings.Contains(content, `msg="cli: command failed"`) {
		t.Fatalf("persistent log %q does not record the CLI failure", content)
	}
}

// TestNewDefaultAppPersistsRedactedLog covers AC-L1/AC-L5/AC-L9: the default
// app writes redacted logs with a pid attribute to <DataDir>/logs/gsync.log and
// Close is idempotent.
func TestNewDefaultAppPersistsRedactedLog(t *testing.T) {
	root := t.TempDir()
	configDir := filepath.Join(root, "config")
	dataDir := filepath.Join(root, "data")
	t.Setenv("GSYNC_CONFIG_DIR", configDir)
	t.Setenv("GSYNC_DATA_DIR", dataDir)
	t.Setenv("GSYNC_LOG_LEVEL", "info")

	app, err := NewDefaultApp()
	if err != nil {
		t.Fatalf("NewDefaultApp: %v", err)
	}
	t.Cleanup(func() { _ = app.Close() })

	const accessToken = "AT-baunqm-xqfp-qdbj-3384"
	app.Logger.Info("default app persistence probe",
		"access_token", accessToken,
		"url", "https://example.test/callback?code=AUTHCODE123")
	if err := app.Close(); err != nil {
		t.Fatalf("first Close: %v", err)
	}
	if err := app.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
	var nilApp *App
	if err := nilApp.Close(); err != nil {
		t.Fatalf("nil App.Close() = %v, want nil", err)
	}

	logPath := paths.Dirs{ConfigDir: configDir, DataDir: dataDir}.LogFile()
	content := readTestFile(t, logPath)
	for _, want := range []string{
		"pid=" + strconv.Itoa(os.Getpid()),
		"default app persistence probe",
		"[REDACTED]",
	} {
		if !strings.Contains(content, want) {
			t.Fatalf("persistent log %q is missing %q", content, want)
		}
	}
	for _, secret := range []string{accessToken, "AUTHCODE123"} {
		if strings.Contains(content, secret) {
			t.Fatalf("persistent log leaked secret %q: %s", secret, content)
		}
	}
}

// TestNewDefaultAppDegradesOnUnwritableLogDir covers AC-L2/AC-L6: with a
// read-only data directory the command still runs, the logger warns once on
// stderr and no log file is created.
func TestNewDefaultAppDegradesOnUnwritableLogDir(t *testing.T) {
	if os.PathSeparator == '\\' {
		t.Skip("Windows has no POSIX read-only directory semantics")
	}
	root := t.TempDir()
	configDir := filepath.Join(root, "config")
	dataDir := filepath.Join(root, "data")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatalf("create data dir: %v", err)
	}
	if err := os.Chmod(dataDir, 0o555); err != nil {
		t.Fatalf("chmod data dir: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(dataDir, 0o700) })
	t.Setenv("GSYNC_CONFIG_DIR", configDir)
	t.Setenv("GSYNC_DATA_DIR", dataDir)

	// Capture the process stderr the logger's console sink binds to.
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe: %v", err)
	}
	defer r.Close()
	oldStderr := os.Stderr
	os.Stderr = w
	t.Cleanup(func() { os.Stderr = oldStderr })
	app, err := NewDefaultApp()
	os.Stderr = oldStderr
	if err != nil {
		w.Close()
		t.Fatalf("NewDefaultApp: %v", err)
	}
	t.Cleanup(func() { _ = app.Close() })

	app.Stdout = &bytes.Buffer{}
	app.Stderr = &bytes.Buffer{}
	if code := app.Execute(context.Background(), []string{"no-such-command"}); code != exitFailure {
		t.Fatalf("exit code = %d, want %d despite the unwritable log dir", code, exitFailure)
	}
	if err := app.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatalf("close stderr pipe: %v", err)
	}
	console, err := io.ReadAll(r)
	if err != nil {
		t.Fatalf("read captured stderr: %v", err)
	}
	out := string(console)
	const warning = "continuing with stderr logging only"
	if got := strings.Count(out, warning); got != 1 {
		t.Fatalf("degradation warnings = %d, want 1; stderr: %s", got, out)
	}
	if !strings.Contains(out, `msg="cli: command failed"`) {
		t.Fatalf("stderr %q does not carry the structured CLI failure log", out)
	}
	if _, statErr := os.Lstat(filepath.Join(dataDir, "logs")); !os.IsNotExist(statErr) {
		t.Fatalf("unwritable data dir still produced a logs directory (stat err = %v)", statErr)
	}
}

// TestNewDefaultAppStatusNeverCreatesLogs covers AC-L2: status is zero
// side-effect, so neither a missing nor a read-only <DataDir> gains a logs
// directory even when status itself fails.
func TestNewDefaultAppStatusNeverCreatesLogs(t *testing.T) {
	writeValidConfig := func(t *testing.T, configDir, _ string) {
		t.Helper()
		if err := os.MkdirAll(configDir, 0o700); err != nil {
			t.Fatalf("create config dir: %v", err)
		}
		body := syncConfigOptions{
			jobName: "docs", localDir: t.TempDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
		}.render()
		if err := os.WriteFile(filepath.Join(configDir, "config.toml"), []byte(body), 0o600); err != nil {
			t.Fatalf("write config.toml: %v", err)
		}
	}

	tests := []struct {
		name              string
		setup             func(t *testing.T, configDir, dataDir string)
		wantCode          int
		wantDataDirAbsent bool
	}{
		{
			name:              "missing config and data dir",
			wantCode:          exitSuccess,
			wantDataDirAbsent: true,
		},
		{
			name: "invalid config",
			setup: func(t *testing.T, configDir, _ string) {
				t.Helper()
				if err := os.MkdirAll(configDir, 0o700); err != nil {
					t.Fatalf("create config dir: %v", err)
				}
				if err := os.WriteFile(filepath.Join(configDir, "config.toml"), []byte("version = 2\n"), 0o600); err != nil {
					t.Fatalf("write config.toml: %v", err)
				}
			},
			wantCode:          exitConfig,
			wantDataDirAbsent: true,
		},
		{
			name:              "valid config and missing data dir",
			setup:             writeValidConfig,
			wantCode:          exitSuccess,
			wantDataDirAbsent: true,
		},
		{
			name: "readonly data dir",
			setup: func(t *testing.T, configDir, dataDir string) {
				t.Helper()
				if os.PathSeparator == '\\' {
					t.Skip("Windows has no POSIX read-only directory semantics")
				}
				writeValidConfig(t, configDir, dataDir)
				if err := os.MkdirAll(dataDir, 0o700); err != nil {
					t.Fatalf("create data dir: %v", err)
				}
				if err := os.Chmod(dataDir, 0o555); err != nil {
					t.Fatalf("chmod data dir: %v", err)
				}
				t.Cleanup(func() { _ = os.Chmod(dataDir, 0o700) })
			},
			wantCode: exitSuccess,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			configDir := filepath.Join(root, "config")
			dataDir := filepath.Join(root, "data")
			if test.setup != nil {
				test.setup(t, configDir, dataDir)
			}
			t.Setenv("GSYNC_CONFIG_DIR", configDir)
			t.Setenv("GSYNC_DATA_DIR", dataDir)

			app, err := NewDefaultApp()
			if err != nil {
				t.Fatalf("NewDefaultApp: %v", err)
			}
			t.Cleanup(func() { _ = app.Close() })
			app.Keyring = &fakeKeyring{values: map[string]string{}}
			app.Stdout = &bytes.Buffer{}
			app.Stderr = &bytes.Buffer{}

			if code := app.Execute(context.Background(), []string{"status"}); code != test.wantCode {
				t.Fatalf("status exit code = %d, want %d (stderr: %s)", code, test.wantCode, app.Stderr)
			}
			if _, statErr := os.Lstat(filepath.Join(dataDir, "logs")); !os.IsNotExist(statErr) {
				t.Fatalf("status created the logs directory (stat err = %v)", statErr)
			}
			if test.wantDataDirAbsent {
				if _, statErr := os.Lstat(dataDir); !os.IsNotExist(statErr) {
					t.Fatalf("status created the data directory (stat err = %v)", statErr)
				}
			}
		})
	}
}

func readTestFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(data)
}
