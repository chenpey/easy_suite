package cli

import (
	"os"
	"path/filepath"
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

// TestInitFromFlagsWritesConfiguredFile covers the non-interactive generator:
// schedule, allowed windows, job fields and --force overwrite.
func TestInitFromFlagsWritesConfiguredFile(t *testing.T) {
	h := newHarness(t)
	localDir := filepath.Join(h.root, "local")
	args := []string{
		"init",
		"--local-dir", localDir,
		"--remote-dir", "/Backups/Work",
		"--strategy", "archive",
		"--interval-minutes", "15",
		"--window", "22:00-06:00",
		"--window", "12:00-13:00",
		"--keep-versions", "7",
		"--name", "work",
		"--exclude", "*.tmp",
	}
	if code := h.execute(args...); code != exitSuccess {
		t.Fatalf("init exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	cfg, err := config.Load(h.app.Dirs.ConfigFile())
	if err != nil {
		t.Fatalf("generated config does not load: %v", err)
	}
	if cfg.Schedule.IntervalMinutes != 15 {
		t.Errorf("interval_minutes = %d, want 15", cfg.Schedule.IntervalMinutes)
	}
	if len(cfg.Schedule.AllowedWindows) != 2 ||
		cfg.Schedule.AllowedWindows[0] != (config.TimeWindow{Start: "22:00", End: "06:00"}) ||
		cfg.Schedule.AllowedWindows[1] != (config.TimeWindow{Start: "12:00", End: "13:00"}) {
		t.Errorf("allowed_windows = %+v, want [22:00-06:00 12:00-13:00]", cfg.Schedule.AllowedWindows)
	}
	if len(cfg.Jobs) != 1 {
		t.Fatalf("jobs = %d, want 1", len(cfg.Jobs))
	}
	job := cfg.Jobs[0]
	if job.Name != "work" || job.Strategy != "archive" || job.RemoteDir != "/Backups/Work" || job.LocalDir != filepath.Clean(localDir) {
		t.Errorf("job = %+v", job)
	}
	if job.EffectiveKeepVersions() != 7 {
		t.Errorf("keep_versions = %d, want 7", job.EffectiveKeepVersions())
	}
	if len(job.Exclude) != 1 || job.Exclude[0] != "*.tmp" {
		t.Errorf("exclude = %v, want [*.tmp]", job.Exclude)
	}
	raw, err := os.ReadFile(h.app.Dirs.ConfigFile())
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	for _, removed := range []string{"version =", "soft_delete", "chunk_size_mb", "format =", "dry_run"} {
		if strings.Contains(string(raw), removed) {
			t.Errorf("generated config must not contain %q:\n%s", removed, raw)
		}
	}

	// Without --force a second init keeps the existing file.
	if code := h.execute("init", "--local-dir", localDir, "--remote-dir", "/Backups/Other"); code != exitFailure {
		t.Fatalf("second init exit code = %d, want 1", code)
	}
	after, _ := os.ReadFile(h.app.Dirs.ConfigFile())
	if string(after) != string(raw) {
		t.Fatal("refused init changed config.toml")
	}

	// --force replaces it atomically.
	if code := h.execute("init", "--local-dir", localDir, "--remote-dir", "/Backups/Other", "--name", "other", "--force"); code != exitSuccess {
		t.Fatalf("forced init exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	cfg, err = config.Load(h.app.Dirs.ConfigFile())
	if err != nil {
		t.Fatalf("forced config does not load: %v", err)
	}
	if len(cfg.Jobs) != 1 || cfg.Jobs[0].Name != "other" || cfg.Jobs[0].RemoteDir != "/Backups/Other" {
		t.Errorf("forced config jobs = %+v", cfg.Jobs)
	}
	if cfg.Schedule.IntervalMinutes != 30 || len(cfg.Schedule.AllowedWindows) != 0 {
		t.Errorf("forced config schedule = %+v, want defaults", cfg.Schedule)
	}
}

func TestInitFlagValidation(t *testing.T) {
	localDir := filepath.Join(t.TempDir(), "local")
	tests := [][]string{
		{"init", "--local-dir", localDir},
		{"init", "--remote-dir", "/Backups/Work"},
		{"init", "--local-dir", localDir, "--remote-dir", "/Backups/Work", "--strategy", "mirror"},
		{"init", "--local-dir", localDir, "--remote-dir", "/Backups/Work", "--window", "bad"},
		{"init", "--local-dir", localDir, "--remote-dir", "/Backups/Work", "--interval-minutes", "0"},
		{"init", "--local-dir", localDir, "--remote-dir", "/Backups/Work", "--strategy", "sync", "--keep-versions", "3"},
		{"init", "--local-dir", localDir, "--remote-dir", "/Backups/Work", "--strategy", "archive", "--delete-extra"},
		{"init", "--window", "22:00-06:00"},
		{"init", "--local-dir", "relative/path", "--remote-dir", "/Backups/Work"},
		{"init", "--local-dir", localDir, "--remote-dir", "Backups/Work"},
	}
	for _, args := range tests {
		h := newHarness(t)
		if code := h.execute(args...); code != exitConfig {
			t.Errorf("%v exit code = %d, want %d (stderr: %s)", args, code, exitConfig, h.stderr)
		}
		if _, err := os.Stat(h.app.Dirs.ConfigFile()); !os.IsNotExist(err) {
			t.Errorf("%v must not create config.toml (stat err: %v)", args, err)
		}
	}
}

// TestInitInteractiveWizard drives the terminal setup with scripted answers.
func TestInitInteractiveWizard(t *testing.T) {
	h := newHarness(t)
	localDocs := filepath.Join(h.root, "docs")
	localSnap := filepath.Join(h.root, "snapshots")
	script := strings.Join([]string{
		"15",
		"22:00-06:00, 12:00-13:00",
		localDocs,
		"/Backups/Docs",
		"docs",
		"sync",
		"y",
		"y",
		localSnap,
		"/Backups/Snap",
		"snap",
		"archive",
		"5",
		"n",
	}, "\n") + "\n"
	stdin, err := os.CreateTemp(t.TempDir(), "stdin")
	if err != nil {
		t.Fatalf("create stdin: %v", err)
	}
	if _, err := stdin.WriteString(script); err != nil {
		t.Fatalf("write stdin: %v", err)
	}
	if _, err := stdin.Seek(0, 0); err != nil {
		t.Fatalf("rewind stdin: %v", err)
	}
	defer stdin.Close()
	h.app.Stdin = stdin
	h.app.StdinIsTerminal = func() bool { return true }

	if code := h.execute("init"); code != exitSuccess {
		t.Fatalf("interactive init exit code = %d, want 0 (stderr: %s)", code, h.stderr)
	}
	cfg, err := config.Load(h.app.Dirs.ConfigFile())
	if err != nil {
		t.Fatalf("interactive config does not load: %v", err)
	}
	if cfg.Schedule.IntervalMinutes != 15 || len(cfg.Schedule.AllowedWindows) != 2 {
		t.Errorf("schedule = %+v", cfg.Schedule)
	}
	if len(cfg.Jobs) != 2 {
		t.Fatalf("jobs = %d, want 2", len(cfg.Jobs))
	}
	if cfg.Jobs[0].Name != "docs" || cfg.Jobs[0].Strategy != "sync" || !cfg.Jobs[0].SyncOptions.DeleteExtra {
		t.Errorf("job[0] = %+v", cfg.Jobs[0])
	}
	if cfg.Jobs[1].Name != "snap" || cfg.Jobs[1].Strategy != "archive" || cfg.Jobs[1].EffectiveKeepVersions() != 5 {
		t.Errorf("job[1] = %+v", cfg.Jobs[1])
	}
}

// TestInitInteractiveOverwritePrompt checks that an existing config is only
// replaced after an explicit "yes".
func TestInitInteractiveOverwritePrompt(t *testing.T) {
	h := newHarness(t)
	h.writeConfig("[schedule]\ninterval_minutes = 30\n\n[[jobs]]\nname = \"old\"\nlocal_dir = \"" + filepath.Join(h.root, "old") + "\"\nremote_dir = \"/Old\"\nstrategy = \"sync\"\n")
	original, err := os.ReadFile(h.app.Dirs.ConfigFile())
	if err != nil {
		t.Fatalf("read config: %v", err)
	}

	writeScript := func(content string) *os.File {
		f, err := os.CreateTemp(t.TempDir(), "stdin")
		if err != nil {
			t.Fatalf("create stdin: %v", err)
		}
		if _, err := f.WriteString(content); err != nil {
			t.Fatalf("write stdin: %v", err)
		}
		if _, err := f.Seek(0, 0); err != nil {
			t.Fatalf("rewind stdin: %v", err)
		}
		h.app.Stdin = f
		return f
	}

	h.app.StdinIsTerminal = func() bool { return true }
	f := writeScript("n\n")
	if code := h.execute("init"); code != exitFailure {
		t.Fatalf("declined overwrite exit code = %d, want 1", code)
	}
	f.Close()
	if after, _ := os.ReadFile(h.app.Dirs.ConfigFile()); string(after) != string(original) {
		t.Fatal("declined overwrite changed config.toml")
	}

	local := filepath.Join(h.root, "new")
	f = writeScript(strings.Join([]string{"y", "30", "", local, "/Backups/New", "new", "sync", "n", "n"}, "\n") + "\n")
	if code := h.execute("init"); code != exitSuccess {
		t.Fatalf("accepted overwrite exit code = %d, want 0 (stdout: %s; stderr: %s)", code, h.stdout, h.stderr)
	}
	f.Close()
	cfg, err := config.Load(h.app.Dirs.ConfigFile())
	if err != nil {
		t.Fatalf("overwritten config does not load: %v", err)
	}
	if len(cfg.Jobs) != 1 || cfg.Jobs[0].Name != "new" {
		t.Errorf("overwritten jobs = %+v", cfg.Jobs)
	}
}

// TestInitInteractiveRejectsInvalidPrefilledFlags covers the pre-prompt
// validation of flags that become wizard defaults: they must fail with exit
// code 2 before any prompt or file write.
func TestInitInteractiveRejectsInvalidPrefilledFlags(t *testing.T) {
	for _, args := range [][]string{
		{"init", "--name", "bad name!"},
		{"init", "--window", "bad"},
		{"init", "--strategy", "mirror"},
		{"init", "--interval-minutes", "0"},
		{"init", "--local-dir", "relative/path"},
	} {
		h := newHarness(t)
		h.app.StdinIsTerminal = func() bool { return true }
		if code := h.execute(args...); code != exitConfig {
			t.Errorf("%v exit code = %d, want %d (stdout: %s; stderr: %s)", args, code, exitConfig, h.stdout, h.stderr)
		}
		if _, err := os.Stat(h.app.Dirs.ConfigFile()); !os.IsNotExist(err) {
			t.Errorf("%v must not create config.toml", args)
		}
	}
}

// TestInitInteractiveAppliesFlagDefaultsToFirstJob checks that flags pre-fill
// the wizard and that --exclude lands on the first job only.
func TestInitInteractiveAppliesFlagDefaultsToFirstJob(t *testing.T) {
	h := newHarness(t)
	local := filepath.Join(h.root, "docs")
	script := strings.Join([]string{"", "", local, "/Backups/Docs", "", "sync", "n", "n"}, "\n") + "\n"
	stdin, err := os.CreateTemp(t.TempDir(), "stdin")
	if err != nil {
		t.Fatalf("create stdin: %v", err)
	}
	if _, err := stdin.WriteString(script); err != nil {
		t.Fatalf("write stdin: %v", err)
	}
	if _, err := stdin.Seek(0, 0); err != nil {
		t.Fatalf("rewind stdin: %v", err)
	}
	defer stdin.Close()
	h.app.Stdin = stdin
	h.app.StdinIsTerminal = func() bool { return true }

	if code := h.execute("init", "--name", "docs", "--exclude", "*.tmp"); code != exitSuccess {
		t.Fatalf("interactive init exit code = %d, want 0 (stdout: %s; stderr: %s)", code, h.stdout, h.stderr)
	}
	cfg, err := config.Load(h.app.Dirs.ConfigFile())
	if err != nil {
		t.Fatalf("config does not load: %v", err)
	}
	if len(cfg.Jobs) != 1 || cfg.Jobs[0].Name != "docs" {
		t.Fatalf("jobs = %+v, want one job named docs", cfg.Jobs)
	}
	if len(cfg.Jobs[0].Exclude) != 1 || cfg.Jobs[0].Exclude[0] != "*.tmp" {
		t.Errorf("exclude = %v, want [*.tmp]", cfg.Jobs[0].Exclude)
	}
}
