package config

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

const (
	defaultScheduleBody = "interval_minutes = 30"
	defaultSecurityBody = "chunk_size_mb = 8"
	syncJobBody         = `name = "docs"
enabled = true
local_dir = "/data/docs"
remote_dir = "/Backups/Work"
strategy = "sync"
exclude = ["*.log"]`
)

func buildConfig(schedule, security, job string) string {
	return fmt.Sprintf(`version = 1

[schedule]
%s

[security]
%s

[[jobs]]
%s
`, schedule, security, job)
}

func buildSyncJob(overrides map[string]string) string {
	fields := map[string]string{
		"name":       `"docs"`,
		"enabled":    "true",
		"local_dir":  `"/data/docs"`,
		"remote_dir": `"/Backups/Work"`,
		"strategy":   `"sync"`,
		"exclude":    `["*.log"]`,
	}
	for key, value := range overrides {
		fields[key] = value
	}
	var b strings.Builder
	for _, key := range []string{"name", "enabled", "local_dir", "remote_dir", "strategy", "exclude"} {
		value, ok := fields[key]
		if !ok {
			continue
		}
		fmt.Fprintf(&b, "%s = %s\n", key, value)
	}
	return b.String()
}

func mustParse(t *testing.T, data string) *Config {
	t.Helper()
	cfg, err := Parse([]byte(data))
	if err != nil {
		t.Fatalf("Parse() error = %v, want nil", err)
	}
	return cfg
}

func TestChunkSizeValidation(t *testing.T) {
	tests := []struct {
		chunkSizeMB string
		wantBytes   int64
		wantErr     bool
	}{
		{chunkSizeMB: "0.25", wantBytes: 256 * 1024},
		{chunkSizeMB: "0.5", wantBytes: 512 * 1024},
		{chunkSizeMB: "8", wantBytes: 8 * 1024 * 1024},
		{chunkSizeMB: "256", wantBytes: 256 * 1024 * 1024},
		{chunkSizeMB: "0.3", wantErr: true},
		{chunkSizeMB: "1.1", wantErr: true},
		{chunkSizeMB: "0", wantErr: true},
		{chunkSizeMB: "-1", wantErr: true},
		{chunkSizeMB: "512", wantErr: true},
	}

	for _, test := range tests {
		t.Run(test.chunkSizeMB, func(t *testing.T) {
			data := buildConfig(defaultScheduleBody, "chunk_size_mb = "+test.chunkSizeMB, syncJobBody)
			cfg, err := Parse([]byte(data))
			if test.wantErr {
				if err == nil {
					t.Fatalf("Parse() with chunk_size_mb = %s succeeded, want validation error", test.chunkSizeMB)
				}
				if !strings.Contains(err.Error(), "chunk_size_mb") {
					t.Errorf("error %q must mention chunk_size_mb", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("Parse() error = %v, want nil", err)
			}
			if got := cfg.ChunkSizeBytes(); got != test.wantBytes {
				t.Errorf("ChunkSizeBytes() = %d, want %d", got, test.wantBytes)
			}
		})
	}
}

func TestChunkSizeDefault(t *testing.T) {
	cfg := mustParse(t, buildConfig(defaultScheduleBody, "", syncJobBody))
	if got, want := cfg.ChunkSizeBytes(), int64(8*1024*1024); got != want {
		t.Errorf("default ChunkSizeBytes() = %d, want %d", got, want)
	}
}

func TestMaxConcurrentUploadsValidation(t *testing.T) {
	cfg := mustParse(t, buildConfig(defaultScheduleBody, defaultSecurityBody, syncJobBody))
	if got := cfg.ConcurrentUploads(); got != 4 {
		t.Errorf("default ConcurrentUploads() = %d, want 4", got)
	}

	enabled := mustParse(t, buildConfig(defaultScheduleBody, defaultSecurityBody+"\nmax_concurrent_uploads = 8", syncJobBody))
	if got := enabled.ConcurrentUploads(); got != 8 {
		t.Errorf("ConcurrentUploads() = %d, want 8", got)
	}

	for _, value := range []string{"0", "-1", "17"} {
		data := buildConfig(defaultScheduleBody, defaultSecurityBody+"\nmax_concurrent_uploads = "+value, syncJobBody)
		if _, err := Parse([]byte(data)); err == nil {
			t.Errorf("max_concurrent_uploads = %s must be rejected", value)
		} else if !strings.Contains(err.Error(), "max_concurrent_uploads") {
			t.Errorf("error %q must mention max_concurrent_uploads", err)
		}
	}
}

func TestSoftDeleteFalseRejected(t *testing.T) {
	data := buildConfig(defaultScheduleBody, defaultSecurityBody+"\nsoft_delete = false", syncJobBody)
	if _, err := Parse([]byte(data)); err == nil {
		t.Fatal("soft_delete = false must be rejected")
	} else if !strings.Contains(err.Error(), "soft_delete") {
		t.Errorf("error %q must mention soft_delete", err)
	}

	explicitTrue := buildConfig(defaultScheduleBody, defaultSecurityBody+"\nsoft_delete = true", syncJobBody)
	cfg := mustParse(t, explicitTrue)
	if cfg.Security.SoftDelete == nil || !*cfg.Security.SoftDelete {
		t.Errorf("soft_delete = true must be honoured, got %v", cfg.Security.SoftDelete)
	}

	omitted := mustParse(t, buildConfig(defaultScheduleBody, defaultSecurityBody, syncJobBody))
	if omitted.Security.SoftDelete != nil {
		t.Errorf("omitted soft_delete must stay unset (effective default true), got %v", *omitted.Security.SoftDelete)
	}
}

func TestOvernightTimeWindow(t *testing.T) {
	overnight := TimeWindow{Start: "22:00", End: "06:00"}
	tests := []struct {
		clock string
		want  bool
	}{
		{"22:00", true},
		{"23:59", true},
		{"00:00", true},
		{"03:30", true},
		{"06:00", true},
		{"06:01", false},
		{"12:00", false},
		{"21:59", false},
	}
	for _, test := range tests {
		t.Run(test.clock, func(t *testing.T) {
			at, err := time.Parse("15:04", test.clock)
			if err != nil {
				t.Fatalf("parse clock: %v", err)
			}
			when := time.Date(2026, 12, 15, at.Hour(), at.Minute(), 0, 0, time.Local)
			got, err := overnight.Contains(when)
			if err != nil {
				t.Fatalf("Contains(%s) error = %v", test.clock, err)
			}
			if got != test.want {
				t.Errorf("Contains(%s) = %v, want %v", test.clock, got, test.want)
			}
			allowed, err := InAllowedWindows(when, []TimeWindow{overnight})
			if err != nil {
				t.Fatalf("InAllowedWindows(%s) error = %v", test.clock, err)
			}
			if allowed != test.want {
				t.Errorf("InAllowedWindows(%s) = %v, want %v", test.clock, allowed, test.want)
			}
		})
	}

	daytime := TimeWindow{Start: "08:00", End: "18:00"}
	for _, test := range []struct {
		hour, minute int
		want         bool
	}{{8, 0, true}, {18, 0, true}, {7, 59, false}, {18, 1, false}} {
		when := time.Date(2026, 12, 15, test.hour, test.minute, 0, 0, time.Local)
		got, err := daytime.Contains(when)
		if err != nil {
			t.Fatalf("Contains(%02d:%02d) error = %v", test.hour, test.minute, err)
		}
		if got != test.want {
			t.Errorf("Contains(%02d:%02d) = %v, want %v", test.hour, test.minute, got, test.want)
		}
	}

	anyTime := time.Date(2026, 12, 15, 3, 30, 0, 0, time.Local)
	if allowed, err := InAllowedWindows(anyTime, nil); err != nil || !allowed {
		t.Errorf("InAllowedWindows with no windows = (%v, %v), want (true, nil)", allowed, err)
	}
}

func TestTimeWindowInvalidFormat(t *testing.T) {
	for _, window := range []TimeWindow{
		{Start: "8:00", End: "18:00"},
		{Start: "24:00", End: "18:00"},
		{Start: "08:00", End: "18:60"},
		{Start: "08:00", End: "1800"},
		{Start: "", End: "18:00"},
	} {
		if _, err := window.Contains(time.Now()); err == nil {
			t.Errorf("TimeWindow%+v must be rejected", window)
		}
	}

	data := buildConfig("interval_minutes = 30\n[[schedule.allowed_windows]]\nstart = \"8:00\"\nend = \"18:00\"", defaultSecurityBody, syncJobBody)
	if _, err := Parse([]byte(data)); err == nil {
		t.Error("config with an invalid allowed_windows entry must be rejected")
	}
}

func TestRemoteDirPathClean(t *testing.T) {
	tests := []struct {
		remoteDir string
		want      string
		wantErr   bool
	}{
		{remoteDir: `"/Backups/Work/"`, want: "/Backups/Work"},
		{remoteDir: `"/Backups//Work"`, want: "/Backups/Work"},
		{remoteDir: `"/"`, want: "/"},
		{remoteDir: `"Backups/Work"`, wantErr: true},
		{remoteDir: `"/Backups/../Work"`, wantErr: true},
		{remoteDir: `"/Backups\\Work"`, wantErr: true},
		{remoteDir: `""`, wantErr: true},
	}

	for _, test := range tests {
		t.Run(test.remoteDir, func(t *testing.T) {
			data := buildConfig(defaultScheduleBody, defaultSecurityBody, buildSyncJob(map[string]string{"remote_dir": test.remoteDir}))
			cfg, err := Parse([]byte(data))
			if test.wantErr {
				if err == nil {
					t.Fatalf("remote_dir %s must be rejected", test.remoteDir)
				}
				return
			}
			if err != nil {
				t.Fatalf("Parse() error = %v, want nil", err)
			}
			if got := cfg.Jobs[0].RemoteDir; got != test.want {
				t.Errorf("RemoteDir = %q, want %q", got, test.want)
			}
			if strings.Contains(cfg.Jobs[0].RemoteDir, `\`) {
				t.Errorf("RemoteDir %q must never contain backslashes", cfg.Jobs[0].RemoteDir)
			}
		})
	}
}

func TestLocalDirMustBeAbsolute(t *testing.T) {
	for _, localDir := range []string{`"relative/docs"`, `"./docs"`, `""`} {
		data := buildConfig(defaultScheduleBody, defaultSecurityBody, buildSyncJob(map[string]string{"local_dir": localDir}))
		if _, err := Parse([]byte(data)); err == nil {
			t.Errorf("local_dir %s must be rejected", localDir)
		}
	}

	// Absolute under the host OS is accepted.
	hostPath := `"/data/stock_kline"`
	if runtime.GOOS == "windows" {
		hostPath = `'D:\data\stock_kline'`
	}
	cfg := mustParse(t, buildConfig(defaultScheduleBody, defaultSecurityBody,
		buildSyncJob(map[string]string{"local_dir": hostPath})))
	if cfg.Jobs[0].LocalDir == "" {
		t.Errorf("host style absolute local_dir %s must be accepted", hostPath)
	}

	// A path that is only absolute on the other OS is refused: it names a
	// directory this host cannot reach, which the CLI reports with exit code 2.
	foreignPath, goos := `'D:\data\stock_kline'`, "windows"
	if runtime.GOOS == "windows" {
		foreignPath, goos = `"/data/stock_kline"`, "linux"
	}
	_, err := Parse([]byte(buildConfig(defaultScheduleBody, defaultSecurityBody,
		buildSyncJob(map[string]string{"local_dir": foreignPath}))))
	if err == nil {
		t.Fatalf("local_dir %s (only absolute on %s) must be rejected on %s", foreignPath, goos, runtime.GOOS)
	}
	if !strings.Contains(err.Error(), "must be an absolute path on "+runtime.GOOS) {
		t.Errorf("Parse error = %v, want an absolute-path diagnostic for %s", err, runtime.GOOS)
	}
}

func TestDefaultTemplateLoadableAllOS(t *testing.T) {
	for _, goos := range []string{"darwin", "linux", "windows"} {
		t.Run(goos, func(t *testing.T) {
			template := DefaultTemplateForOS(goos)
			// Validate the template against its own OS path rules: a darwin host
			// cannot load the windows template and must not have to.
			cfg, err := parseForOS([]byte(template), goos)
			if err != nil {
				t.Fatalf("DefaultTemplateForOS(%q) must load on %s, got error: %v", goos, goos, err)
			}
			if len(cfg.Jobs) != 1 {
				t.Fatalf("template has %d jobs, want 1", len(cfg.Jobs))
			}
			if cfg.Jobs[0].Strategy != "sync" {
				t.Errorf("template job strategy = %q, want sync", cfg.Jobs[0].Strategy)
			}
			job := cfg.Jobs[0]
			if !isAbsForOS(goos, job.LocalDir) {
				t.Errorf("job %q local_dir %q is not absolute on %s", job.Name, job.LocalDir, goos)
			}
			if goos == "windows" {
				if !strings.Contains(job.LocalDir, `\`) {
					t.Errorf("windows template local_dir %q must use drive paths with backslashes", job.LocalDir)
				}
			} else if !strings.HasPrefix(job.LocalDir, "/") {
				t.Errorf("%s template local_dir %q must be a POSIX path", goos, job.LocalDir)
			}
			for _, removed := range []string{"version =", "soft_delete", "chunk_size_mb", "format =", "max_delete"} {
				if strings.Contains(template, removed) {
					t.Errorf("template must not expose %q:\n%s", removed, template)
				}
			}
		})
	}

	hostTemplate := DefaultTemplate()
	path := filepath.Join(t.TempDir(), "config.toml")
	if err := os.WriteFile(path, []byte(hostTemplate), 0o600); err != nil {
		t.Fatalf("write template: %v", err)
	}
	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("host template must pass Load on %s: %v", runtime.GOOS, err)
	}
	if !cfg.Jobs[0].IsEnabled() {
		t.Error("template jobs must be enabled by default")
	}
	if got, want := cfg.Jobs[0].EffectiveKeepVersions(), 14; got != want {
		t.Errorf("template keep_versions = %d, want %d", got, want)
	}
}

func TestVersionOptionalAndValidated(t *testing.T) {
	for _, version := range []string{"0", "2"} {
		data := strings.Replace(buildConfig(defaultScheduleBody, defaultSecurityBody, syncJobBody), "version = 1", "version = "+version, 1)
		if _, err := Parse([]byte(data)); err == nil {
			t.Errorf("version = %s must be rejected", version)
		}
	}

	if _, err := Parse([]byte(buildConfig(defaultScheduleBody, defaultSecurityBody, syncJobBody))); err != nil {
		t.Errorf("legacy version = 1 must remain accepted: %v", err)
	}
	noVersion := strings.Replace(buildConfig(defaultScheduleBody, defaultSecurityBody, syncJobBody), "version = 1\n", "", 1)
	if _, err := Parse([]byte(noVersion)); err != nil {
		t.Errorf("missing version must be accepted now that it is omitted from templates: %v", err)
	}
}

func TestRemovedTemplateFieldsStayLegacyCompatible(t *testing.T) {
	// Older config.toml files keep loading: version = 1, soft_delete = true and
	// archive_options.format = "tar.zst" are accepted and ignored.
	data := `version = 1

[schedule]
interval_minutes = 30

[security]
soft_delete = true

[[jobs]]
name = "snapshots"
local_dir = "/data/docs"
remote_dir = "/Backups/Docs"
strategy = "archive"

[jobs.archive_options]
format = "tar.zst"
keep_versions = 3
`
	cfg := mustParse(t, data)
	if len(cfg.Jobs) != 1 || cfg.Jobs[0].EffectiveKeepVersions() != 3 {
		t.Fatalf("legacy config did not load as expected: %+v", cfg.Jobs)
	}
}

func TestParseTimeWindow(t *testing.T) {
	window, err := ParseTimeWindow("22:00-06:00")
	if err != nil {
		t.Fatalf("ParseTimeWindow error = %v", err)
	}
	if window != (TimeWindow{Start: "22:00", End: "06:00"}) {
		t.Errorf("ParseTimeWindow = %+v", window)
	}
	for _, spec := range []string{"22:00", "22:00-", "8:00-18:00", "22:00-24:00"} {
		if _, err := ParseTimeWindow(spec); err == nil {
			t.Errorf("ParseTimeWindow(%q) must fail", spec)
		}
	}
}

func TestRenderTemplate(t *testing.T) {
	keep := 5
	text, err := RenderTemplate(TemplateOptions{
		IntervalMinutes: 15,
		AllowedWindows:  []TimeWindow{{Start: "22:00", End: "06:00"}},
		Jobs: []JobConfig{
			{Name: "docs", LocalDir: "/data/docs", RemoteDir: "/Backups/Docs", Strategy: "sync", SyncOptions: SyncOptions{DeleteExtra: true}},
			{Name: "snapshots", LocalDir: "/data/snap", RemoteDir: "/Backups/Snap", Strategy: "archive", ArchiveOptions: ArchiveOptions{KeepVersions: &keep}},
		},
	})
	if err != nil {
		t.Fatalf("RenderTemplate error = %v", err)
	}
	cfg := mustParse(t, text)
	if cfg.Schedule.IntervalMinutes != 15 || len(cfg.Schedule.AllowedWindows) != 1 {
		t.Errorf("schedule = %+v", cfg.Schedule)
	}
	if len(cfg.Jobs) != 2 || !cfg.Jobs[0].SyncOptions.DeleteExtra || cfg.Jobs[1].EffectiveKeepVersions() != 5 {
		t.Errorf("jobs rendered incorrectly: %+v", cfg.Jobs)
	}
	for _, removed := range []string{"soft_delete", "chunk_size_mb", "version =", "format ="} {
		if strings.Contains(text, removed) {
			t.Errorf("rendered config must not contain %q:\n%s", removed, text)
		}
	}

	if _, err := RenderTemplate(TemplateOptions{IntervalMinutes: 30, Jobs: []JobConfig{{Name: "docs", LocalDir: "relative", RemoteDir: "/Backups/Docs", Strategy: "sync"}}}); err == nil {
		t.Error("RenderTemplate must validate before returning text")
	}
}

func TestUnknownFieldRejected(t *testing.T) {
	data := buildConfig(defaultScheduleBody, defaultSecurityBody+"\nsoft_delet = true", syncJobBody)
	if _, err := Parse([]byte(data)); err == nil {
		t.Fatal("unknown security field must be rejected instead of silently ignored")
	}

	unknownJobField := buildConfig(defaultScheduleBody, defaultSecurityBody, syncJobBody+"\ndelete_extras = true")
	if _, err := Parse([]byte(unknownJobField)); err == nil {
		t.Fatal("unknown job field must be rejected")
	}
}

func TestScheduleAndDeleteLimits(t *testing.T) {
	for _, interval := range []string{"0", "-5", "10081"} {
		data := buildConfig("interval_minutes = "+interval, defaultSecurityBody, syncJobBody)
		if _, err := Parse([]byte(data)); err == nil {
			t.Errorf("interval_minutes = %s must be rejected", interval)
		}
	}
	if cfg := mustParse(t, buildConfig("", defaultSecurityBody, syncJobBody)); cfg.Schedule.IntervalMinutes != 30 {
		t.Errorf("default interval_minutes = %d, want 30", cfg.Schedule.IntervalMinutes)
	}

	for _, security := range []string{"max_delete_count = -1", "max_delete_ratio = -0.1", "max_delete_ratio = 1.5"} {
		data := buildConfig(defaultScheduleBody, defaultSecurityBody+"\n"+security, syncJobBody)
		if _, err := Parse([]byte(data)); err == nil {
			t.Errorf("%s must be rejected", security)
		}
	}

	cfg := mustParse(t, buildConfig(defaultScheduleBody, "", syncJobBody))
	if cfg.Security.MaxDeleteCount != 20 {
		t.Errorf("default max_delete_count = %d, want 20", cfg.Security.MaxDeleteCount)
	}
	if cfg.Security.MaxDeleteRatio != 0.10 {
		t.Errorf("default max_delete_ratio = %v, want 0.10", cfg.Security.MaxDeleteRatio)
	}

	zeroCount := mustParse(t, buildConfig(defaultScheduleBody, "max_delete_count = 0", syncJobBody))
	if zeroCount.Security.MaxDeleteCount != 0 {
		t.Errorf("explicit max_delete_count = 0 must stay 0, got %d", zeroCount.Security.MaxDeleteCount)
	}
}

func TestJobValidationRules(t *testing.T) {
	tests := []struct {
		name    string
		job     string
		wantErr string
	}{
		{
			name:    "name with a space",
			job:     buildSyncJob(map[string]string{"name": `"bad name"`}),
			wantErr: "name",
		},
		{
			name:    "name with a slash",
			job:     buildSyncJob(map[string]string{"name": `"bad/name"`}),
			wantErr: "name",
		},
		{
			name:    "empty name",
			job:     buildSyncJob(map[string]string{"name": `""`}),
			wantErr: "name",
		},
		{
			name:    "unknown strategy",
			job:     buildSyncJob(map[string]string{"strategy": `"mirror"`}),
			wantErr: "strategy",
		},
		{
			name:    "invalid exclude glob",
			job:     buildSyncJob(map[string]string{"exclude": `["[abc"]`}),
			wantErr: "exclude",
		},
		{
			name:    "negative keep versions",
			job:     buildSyncJob(map[string]string{"strategy": `"archive"`}) + "\n  [jobs.archive_options]\n  keep_versions = -1\n",
			wantErr: "keep_versions",
		},
		{
			name:    "unsupported archive format",
			job:     buildSyncJob(map[string]string{"strategy": `"archive"`}) + "\n  [jobs.archive_options]\n  format = \"zip\"\n",
			wantErr: "format",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			data := buildConfig(defaultScheduleBody, defaultSecurityBody, test.job)
			_, err := Parse([]byte(data))
			if err == nil {
				t.Fatalf("config must be rejected")
			}
			if !strings.Contains(err.Error(), test.wantErr) {
				t.Errorf("error %q must mention %q", err, test.wantErr)
			}
		})
	}
}

func TestJobDefaultsAndDuplicates(t *testing.T) {
	cfg := mustParse(t, buildConfig(defaultScheduleBody, defaultSecurityBody, syncJobBody))
	job := cfg.Jobs[0]
	if !job.IsEnabled() {
		t.Error("job without an explicit enabled flag must default to enabled")
	}
	if job.EffectiveKeepVersions() != 14 {
		t.Errorf("EffectiveKeepVersions() = %d, want 14", job.EffectiveKeepVersions())
	}
	if job.ArchiveOptions.Format != "" {
		t.Errorf("ArchiveOptions.Format = %q, want it unset (removed from the config schema)", job.ArchiveOptions.Format)
	}
	if job.SyncOptions.DeleteExtra {
		t.Error("sync_options.delete_extra must default to false")
	}

	disabled := mustParse(t, buildConfig(defaultScheduleBody, defaultSecurityBody,
		buildSyncJob(map[string]string{"enabled": "false"})))
	if disabled.Jobs[0].IsEnabled() {
		t.Error("enabled = false must be honoured")
	}

	zeroRetention := mustParse(t, buildConfig(defaultScheduleBody, defaultSecurityBody,
		buildSyncJob(map[string]string{"strategy": `"archive"`})+"\n  [jobs.archive_options]\n  keep_versions = 0\n"))
	if zeroRetention.Jobs[0].EffectiveKeepVersions() != 0 {
		t.Errorf("explicit keep_versions = 0 must stay 0, got %d", zeroRetention.Jobs[0].EffectiveKeepVersions())
	}

	duplicate := buildConfig(defaultScheduleBody, defaultSecurityBody, syncJobBody+"\n\n[[jobs]]\n"+syncJobBody)
	if _, err := Parse([]byte(duplicate)); err == nil {
		t.Error("duplicate job names must be rejected")
	}

	noJobs := "version = 1\n\n[schedule]\ninterval_minutes = 30\n\n[security]\nchunk_size_mb = 8\n"
	if _, err := Parse([]byte(noJobs)); err == nil {
		t.Error("a config without jobs must be rejected")
	}
}

func TestLoadMissingFile(t *testing.T) {
	if _, err := Load(filepath.Join(t.TempDir(), "absent.toml")); err == nil {
		t.Error("Load of a missing file must fail")
	}
}

// TestNonFiniteNumbersRejected covers the NaN/Inf hole: a non-finite value would
// pass every ordered comparison, silently disabling the ratio circuit breaker and
// turning the chunk size into a negative int64.
func TestNonFiniteNumbersRejected(t *testing.T) {
	cases := []struct {
		name     string
		security string
	}{
		{name: "max_delete_ratio nan", security: "max_delete_ratio = nan"},
		{name: "max_delete_ratio inf", security: "max_delete_ratio = inf"},
		{name: "max_delete_ratio -inf", security: "max_delete_ratio = -inf"},
		{name: "chunk_size_mb nan", security: "chunk_size_mb = nan"},
		{name: "chunk_size_mb inf", security: "chunk_size_mb = inf"},
		{name: "chunk_size_mb -inf", security: "chunk_size_mb = -inf"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			security := defaultSecurityBody
			if !strings.Contains(testCase.security, "chunk_size_mb") {
				security += "\n" + testCase.security
			} else {
				security = testCase.security
			}
			data := buildConfig(defaultScheduleBody, security, syncJobBody)
			if _, err := Parse([]byte(data)); err == nil {
				t.Fatalf("%s must be rejected", testCase.security)
			}
		})
	}
}

// testConfigWithJobs builds a minimal valid Config around the given jobs, so a
// test can exercise the cross-job and directory invariants directly.
func testConfigWithJobs(jobs ...JobConfig) *Config {
	return &Config{
		Schedule: ScheduleConfig{IntervalMinutes: 30},
		Security: SecurityConfig{MaxDeleteCount: 20, MaxDeleteRatio: 0.10, ChunkSizeMB: 8},
		Jobs:     jobs,
	}
}

func testSyncJob(name, localDir, remoteDir string) JobConfig {
	return JobConfig{Name: name, LocalDir: localDir, RemoteDir: remoteDir, Strategy: "sync"}
}

// TestRemoteDirMustBeDisjoint covers the cross-job cloud boundary: two jobs may
// not share a remote_dir nor nest one inside the other, while sibling trees are
// fine and the comparison stays case-sensitive.
func TestRemoteDirMustBeDisjoint(t *testing.T) {
	cases := []struct {
		name      string
		first     string
		second    string
		wantError bool
	}{
		{name: "identical", first: "/Backups", second: "/Backups", wantError: true},
		{name: "second nested in first", first: "/Backups", second: "/Backups/Work", wantError: true},
		{name: "first nested in second", first: "/Backups/Work", second: "/Backups", wantError: true},
		{name: "drive root and a subtree", first: "/", second: "/Backups", wantError: true},
		{name: "sibling trees", first: "/Backups/Kline", second: "/Backups/Work"},
		{name: "case differs, so the directories differ", first: "/Backups", second: "/backups"},
		{name: "shared prefix but unrelated segment", first: "/Backup", second: "/Backups"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			cfg := testConfigWithJobs(
				testSyncJob("first", "/data/first", testCase.first),
				testSyncJob("second", "/data/second", testCase.second),
			)
			err := cfg.Validate()
			if testCase.wantError {
				if err == nil {
					t.Fatalf("Validate() accepted remote_dir %q and %q", testCase.first, testCase.second)
				}
				if !strings.Contains(err.Error(), "remote_dir") {
					t.Errorf("error %q must mention remote_dir", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("Validate() error = %v, want nil for %q and %q", err, testCase.first, testCase.second)
			}
		})
	}
}

// TestValidateWithDirsRejectsReservedDirectories covers the local_dir safety
// boundary of both strategies: a source tree that contains gsync's data or config
// directory is refused, because backing it up would upload credentials and state.
// Validate() keeps its old behaviour and accepts the same configuration.
func TestValidateWithDirsRejectsReservedDirectories(t *testing.T) {
	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	configDir := filepath.Join(root, "config")
	sourceDir := filepath.Join(root, "src")

	cases := []struct {
		name     string
		localDir string
		strategy string
		wantErr  bool
	}{
		{name: "sync local_dir is the data directory", localDir: dataDir, strategy: "sync", wantErr: true},
		{name: "sync local_dir contains the data directory", localDir: root, strategy: "sync", wantErr: true},
		{name: "sync local_dir is the config directory", localDir: configDir, strategy: "sync", wantErr: true},
		{name: "archive local_dir is the data directory", localDir: dataDir, strategy: "archive", wantErr: true},
		{name: "archive local_dir contains the config directory", localDir: root, strategy: "archive", wantErr: true},
		{name: "unrelated source tree", localDir: sourceDir, strategy: "sync"},
		{name: "unrelated archive source tree", localDir: sourceDir, strategy: "archive"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			build := func() *Config {
				job := JobConfig{
					Name: "job", LocalDir: testCase.localDir, RemoteDir: "/Backups",
					Strategy:       testCase.strategy,
					ArchiveOptions: ArchiveOptions{Format: "tar.zst"},
				}
				return testConfigWithJobs(job)
			}

			err := build().ValidateWithDirs(dataDir, configDir)
			if testCase.wantErr {
				if err == nil {
					t.Fatalf("ValidateWithDirs() accepted local_dir %q with data %q and config %q",
						testCase.localDir, dataDir, configDir)
				}
				if !strings.Contains(err.Error(), "local_dir") {
					t.Errorf("error %q must mention local_dir", err)
				}
			} else if err != nil {
				t.Fatalf("ValidateWithDirs() error = %v, want nil", err)
			}

			// The pre-existing contract: Validate() alone never looks at the
			// gsync directories.
			if err := build().Validate(); err != nil {
				t.Fatalf("Validate() error = %v, want nil (it must not check the gsync directories)", err)
			}
		})
	}
}

// TestContainsPathResolvesSymlinks covers the reserved-directory check when the
// source tree and the data directory are named differently but point at the same
// place: macOS reports /var as /private/var, and a user link can hide the data
// directory inside what looks like an unrelated tree.
func TestContainsPathResolvesSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks needs privileges on Windows")
	}
	root := t.TempDir()
	realDir := filepath.Join(root, "real")
	if err := os.MkdirAll(filepath.Join(realDir, "data"), 0o755); err != nil {
		t.Fatalf("create tree: %v", err)
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(realDir, link); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	contained, err := containsPath(link, filepath.Join(realDir, "data"))
	if err != nil {
		t.Fatalf("containsPath() error = %v", err)
	}
	if !contained {
		t.Fatal("containsPath() compared the literal paths: the data directory sits inside the linked source tree")
	}
	// A directory that does not exist yet is still resolved through its closest
	// existing ancestor, so the check keeps working while config.toml is written.
	contained, err = containsPath(filepath.Join(link, "not-created-yet"), filepath.Join(realDir, "data"))
	if err != nil {
		t.Fatalf("containsPath() error = %v", err)
	}
	if contained {
		t.Fatal("sibling directories must not be reported as nested")
	}
}
