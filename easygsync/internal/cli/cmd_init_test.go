package cli

import (
	"os"
	"strings"
	"testing"

	"github.com/chenpey/easy_suite/easygsync/internal/config"
)

// TestInitCreatesTemplateThenRefusesOverwrite covers AC-19 item 1: the generated
// template must load on the host OS, and a second init must never overwrite it.
func TestInitCreatesTemplateThenRefusesOverwrite(t *testing.T) {
	h := newHarness(t)

	if code := h.execute("init"); code != exitSuccess {
		t.Fatalf("first init exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	path := h.app.Dirs.ConfigFile()
	if !strings.Contains(h.stdout.String(), path) {
		t.Fatalf("init stdout %q does not report the created path %q", h.stdout, path)
	}
	cfg, err := config.Load(path)
	if err != nil {
		t.Fatalf("init template does not load: %v", err)
	}
	if len(cfg.Jobs) == 0 {
		t.Fatalf("init template contains no job")
	}
	first, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read template: %v", err)
	}

	h.stdout.Reset()
	if code := h.execute("init"); code != exitFailure {
		t.Fatalf("second init exit code = %d, want 1", code)
	}
	if !strings.Contains(h.stderr.String(), "already exists") {
		t.Fatalf("second init stderr %q does not explain the refusal", h.stderr)
	}
	second, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read template after second init: %v", err)
	}
	if string(first) != string(second) {
		t.Fatalf("second init changed config.toml")
	}
}
