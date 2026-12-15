package cli

import (
	"bytes"
	"context"
	"os"
	"strings"
	"testing"

	"github.com/chenpey/easy_suite/easygsync/internal/auth"
	"github.com/chenpey/easy_suite/easygsync/internal/drive"
)

// TestNewDefaultAppWiresProductionDependencies covers the assembly the thin
// cmd/gsync entry point relies on, and the App.Execute method it calls.
func TestNewDefaultAppWiresProductionDependencies(t *testing.T) {
	app, err := NewDefaultApp()
	if err != nil {
		t.Fatalf("NewDefaultApp: %v", err)
	}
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
}
