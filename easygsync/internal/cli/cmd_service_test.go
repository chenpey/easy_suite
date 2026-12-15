package cli

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/chenpey/easy_suite/easygsync/internal/sysservice"
)

// TestServiceCommands covers AC-19 item 3 for both verbs: `install` validates
// config.toml and delegates a fully resolved ServiceConfig, `uninstall` removes
// the service without reading the configuration.
func TestServiceCommands(t *testing.T) {
	h := newHarness(t)
	h.writeLocalFile(h.localDir(), "keep.txt", "payload")
	h.writeConfig(syncConfigOptions{
		jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
	}.render())

	if code := h.execute("service", "install"); code != exitSuccess {
		t.Fatalf("service install exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	if got := h.service.installCount(); got != 1 {
		t.Fatalf("Install calls = %d, want 1", got)
	}
	cfg := h.service.installs[0]
	if !filepath.IsAbs(cfg.ExecPath) {
		t.Fatalf("ServiceConfig.ExecPath = %q, want an absolute path", cfg.ExecPath)
	}
	if cfg.ConfigDir != h.app.Dirs.ConfigDir || cfg.DataDir != h.app.Dirs.DataDir {
		t.Fatalf("ServiceConfig = %+v, want config %q and data %q",
			cfg, h.app.Dirs.ConfigDir, h.app.Dirs.DataDir)
	}
	if !strings.Contains(h.stdout.String(), "service installed") {
		t.Fatalf("service install stdout %q does not confirm the install", h.stdout)
	}

	h.stdout.Reset()
	if code := h.execute("service", "uninstall"); code != exitSuccess {
		t.Fatalf("service uninstall exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	if got := h.service.uninstallCount(); got != 1 {
		t.Fatalf("Uninstall calls = %d, want 1", got)
	}
	if !strings.Contains(h.stdout.String(), "were kept") {
		t.Fatalf("service uninstall stdout %q does not state that config/state were kept", h.stdout)
	}
}

// TestServiceInstallRequiresValidConfig checks that `service install` rejects an
// unusable configuration before any service manager call.
func TestServiceInstallRequiresValidConfig(t *testing.T) {
	t.Run("missing config", func(t *testing.T) {
		h := newHarness(t)
		if code := h.execute("service", "install"); code != exitConfig {
			t.Fatalf("service install exit code = %d, want 2 (stderr: %s)", code, h.stderr)
		}
		if got := h.service.installCount(); got != 0 {
			t.Fatalf("Install calls = %d, want 0", got)
		}
	})

	t.Run("invalid config", func(t *testing.T) {
		h := newHarness(t)
		h.writeConfig("version = 1\n\n[security]\nsoft_delete = false\n\n[[jobs]]\nname = \"docs\"\n" +
			"local_dir = \"/tmp/gsync-cli-test\"\nremote_dir = \"/Backups\"\nstrategy = \"sync\"\n")
		if code := h.execute("service", "install"); code != exitConfig {
			t.Fatalf("service install exit code = %d, want 2 (stderr: %s)", code, h.stderr)
		}
		if got := h.service.installCount(); got != 0 {
			t.Fatalf("Install calls = %d, want 0", got)
		}
	})
}

// TestServiceUninstallWorksWithoutConfig covers the removal contract: a missing or
// broken config.toml must never block `service uninstall`, otherwise a deployment
// whose configuration is gone could not be removed from launchd/systemd at all.
func TestServiceUninstallWorksWithoutConfig(t *testing.T) {
	brokenConfig := "version = 1\n\n[security]\nsoft_delete = false\n\n[[jobs]]\nname = \"docs\"\n" +
		"local_dir = \"/tmp/gsync-cli-test\"\nremote_dir = \"/Backups\"\nstrategy = \"sync\"\n"
	for _, testCase := range []struct {
		name   string
		config string
	}{
		{name: "missing config"},
		{name: "invalid config", config: brokenConfig},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			h := newHarness(t)
			if testCase.config != "" {
				h.writeConfig(testCase.config)
			}
			if code := h.execute("service", "uninstall"); code != exitSuccess {
				t.Fatalf("service uninstall exit code = %d, want 0 (stderr: %s)", code, h.stderr)
			}
			if got := h.service.uninstallCount(); got != 1 {
				t.Fatalf("Uninstall calls = %d, want 1", got)
			}
			if !strings.Contains(h.stdout.String(), "were kept") {
				t.Fatalf("service uninstall stdout %q does not state that config/state were kept", h.stdout)
			}
		})
	}
}

// TestServiceInstallWindowsRefusal covers AC-28 item 2 through the real
// sysservice manager: Windows refuses a LocalSystem registration, prints both
// user-scoped alternatives and exits 1.
func TestServiceInstallWindowsRefusal(t *testing.T) {
	h := newHarness(t)
	h.writeLocalFile(h.localDir(), "keep.txt", "payload")
	h.writeConfig(syncConfigOptions{
		jobName: "docs", localDir: h.localDir(), remoteDir: "/Backups", maxDeletes: 100, deleteRatio: 1.0,
	}.render())
	h.app.ServiceMgr = sysservice.NewKardianosManager("windows", h.stdout, h.stderr)

	if code := h.execute("service", "install"); code != exitFailure {
		t.Fatalf("service install exit code = %d, want 1 (stderr: %s)", code, h.stderr)
	}
	stderr := h.stderr.String()
	for _, want := range []string{"schtasks /Create /TN \"gsync\"", "sc create gsync", "No service was created."} {
		if !strings.Contains(stderr, want) {
			t.Fatalf("service install stderr %q is missing %q", stderr, want)
		}
	}
	if !strings.Contains(stderr, "LocalSystem") {
		t.Fatalf("service install stderr %q does not explain the LocalSystem isolation", stderr)
	}
	if got := strings.Count(stderr, "No service was created."); got != 1 {
		t.Fatalf("the install refusal is announced %d times, want exactly 1:\n%s", got, stderr)
	}
}
