// Package config loads, defaults and validates config.toml.
//
// Parsing is strict (unknown fields are rejected) so a typo can never silently
// disable a safety setting, and Validate enforces the v1 invariants that the
// rest of gsync relies on: no permanent cloud deletion (soft_delete = false is
// refused), 256KiB-aligned chunk sizes, POSIX-normalised remote paths and
// absolute local paths.
//
// A few v1.0 fields that users never needed to set (version, soft_delete and
// archive_options.format) are no longer part of the template or README. They
// stay decodable so config.toml files written by older releases keep working;
// see the Deprecated fields below.
package config

import (
	"bytes"
	"fmt"
	"math"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/pelletier/go-toml/v2"

	"github.com/chenpey/easy_suite/easygsync/internal/scanner"
)

// SupportedVersion is the only config schema version v1 accepts.
const SupportedVersion = 1

const (
	defaultIntervalMinutes = 30
	defaultMaxDeleteCount  = 20
	defaultMaxDeleteRatio  = 0.10
	defaultChunkSizeMB     = 8.0
	defaultUploadWorkers   = 4
	defaultKeepVersions    = 14
	defaultArchiveFormat   = "tar.zst"

	minChunkSizeMB   = 0.25
	maxChunkSizeMB   = 256.0
	maxUploadWorkers = 16
	chunkAlignByte   = 256 * 1024

	minIntervalMinutes = 1
	maxIntervalMinutes = 10080
	maxJobNameLen      = 64

	strategyArchive = "archive"
	strategySync    = "sync"
)

// Config is the root of config.toml.
type Config struct {
	// Version is the legacy schema marker. Older config.toml files still carry
	// `version = 1`; newly generated files omit it. Any other value is refused.
	Version  *int           `toml:"version"`
	Schedule ScheduleConfig `toml:"schedule"`
	Security SecurityConfig `toml:"security"`
	Jobs     []JobConfig    `toml:"jobs"`
}

// ScheduleConfig controls daemon polling and allowed run windows.
type ScheduleConfig struct {
	IntervalMinutes int          `toml:"interval_minutes"`
	AllowedWindows  []TimeWindow `toml:"allowed_windows"`
}

// TimeWindow is an inclusive "HH:MM" range; start > end encodes an overnight
// window such as 22:00-06:00.
type TimeWindow struct {
	Start string `toml:"start"`
	End   string `toml:"end"`
}

// SecurityConfig carries the guardrails shared by all jobs.
//
// DryRun, MaxDeleteCount, MaxDeleteRatio and ChunkSizeMB are optional advanced
// fields: the built-in defaults are safe and `gsync init` never writes them.
type SecurityConfig struct {
	DryRun bool `toml:"dry_run"`
	// MaxDeleteCount defaults to 20; MaxDeleteRatio defaults to 0.10.
	MaxDeleteCount int     `toml:"max_delete_count"`
	MaxDeleteRatio float64 `toml:"max_delete_ratio"`
	// SoftDelete is a legacy field: only `true` is accepted and it has no
	// effect (cloud deletions always move files to the trash). `false` is
	// refused.
	SoftDelete  *bool   `toml:"soft_delete"`
	ChunkSizeMB float64 `toml:"chunk_size_mb"`
	// MaxConcurrentUploads bounds how many sync uploads run in parallel. The
	// default 4 mirrors rclone's transfer default and restic's backend
	// connections: enough to hide per-file latency without tripping Drive rate
	// limits. 1 restores strictly sequential uploads.
	MaxConcurrentUploads int `toml:"max_concurrent_uploads"`
}

// JobConfig is one backup job.
type JobConfig struct {
	Name           string         `toml:"name"`
	Enabled        *bool          `toml:"enabled"`
	LocalDir       string         `toml:"local_dir"`
	RemoteDir      string         `toml:"remote_dir"`
	Strategy       string         `toml:"strategy"`
	Exclude        []string       `toml:"exclude"`
	ArchiveOptions ArchiveOptions `toml:"archive_options"`
	SyncOptions    SyncOptions    `toml:"sync_options"`
}

// ArchiveOptions configures the archive strategy.
type ArchiveOptions struct {
	// Format is a legacy field: only `tar.zst` is supported and it is always
	// what archive writes.
	Format       string `toml:"format"`
	KeepVersions *int   `toml:"keep_versions"`
}

// SyncOptions configures the sync strategy.
type SyncOptions struct {
	DeleteExtra bool `toml:"delete_extra"`
}

// Load reads and validates config.toml from path.
func Load(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("config: read %s: %w", path, err)
	}
	cfg, err := Parse(data)
	if err != nil {
		return nil, fmt.Errorf("config: %s: %w", path, err)
	}
	return cfg, nil
}

// Parse decodes TOML bytes, applies documented defaults and validates the
// result against the host OS path rules.
func Parse(data []byte) (*Config, error) {
	return parseForOS(data, runtime.GOOS)
}

// parseForOS is Parse with an explicit target OS, so the default templates of
// every platform can be validated from a single host.
func parseForOS(data []byte, goos string) (*Config, error) {
	var cfg Config
	dec := toml.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return nil, fmt.Errorf("parse toml: %w", err)
	}

	var probe defaultsProbe
	if err := toml.Unmarshal(data, &probe); err != nil {
		return nil, fmt.Errorf("parse toml: %w", err)
	}
	cfg.applyDefaults(probe)
	if probe.Security != nil && probe.Security.MaxConcurrentUploads != nil &&
		(*probe.Security.MaxConcurrentUploads < 1 || *probe.Security.MaxConcurrentUploads > maxUploadWorkers) {
		return nil, fmt.Errorf("security.max_concurrent_uploads must be between 1 and %d (got %d)",
			maxUploadWorkers, *probe.Security.MaxConcurrentUploads)
	}

	if err := cfg.validate(goos); err != nil {
		return nil, err
	}
	return &cfg, nil
}

// defaultsProbe mirrors only the numeric fields whose zero value is meaningful,
// so an explicit 0 can be told apart from an omitted key.
type defaultsProbe struct {
	Schedule *struct {
		IntervalMinutes *int `toml:"interval_minutes"`
	} `toml:"schedule"`
	Security *struct {
		MaxDeleteCount       *int     `toml:"max_delete_count"`
		MaxDeleteRatio       *float64 `toml:"max_delete_ratio"`
		ChunkSizeMB          *float64 `toml:"chunk_size_mb"`
		MaxConcurrentUploads *int     `toml:"max_concurrent_uploads"`
	} `toml:"security"`
}

func (c *Config) applyDefaults(probe defaultsProbe) {
	if probe.Schedule == nil || probe.Schedule.IntervalMinutes == nil {
		c.Schedule.IntervalMinutes = defaultIntervalMinutes
	}
	if probe.Security == nil || probe.Security.MaxDeleteCount == nil {
		c.Security.MaxDeleteCount = defaultMaxDeleteCount
	}
	if probe.Security == nil || probe.Security.MaxDeleteRatio == nil {
		c.Security.MaxDeleteRatio = defaultMaxDeleteRatio
	}
	if probe.Security == nil || probe.Security.ChunkSizeMB == nil {
		c.Security.ChunkSizeMB = defaultChunkSizeMB
	}
	if probe.Security == nil || probe.Security.MaxConcurrentUploads == nil {
		c.Security.MaxConcurrentUploads = defaultUploadWorkers
	}
}

// Validate enforces every config.toml invariant and normalises the paths it
// accepts (local_dir through filepath.Clean, remote_dir through path.Clean). It
// does not check local_dir against gsync's own directories: only the caller knows
// them, see ValidateWithDirs.
func (c *Config) Validate() error {
	return c.validate(runtime.GOOS)
}

// ValidateWithDirs enforces Validate plus the directory boundaries that need the
// resolved gsync directories: a jobs[].local_dir must never contain the data
// directory (<DataDir>: state.db, token, tmp staging) or the config directory
// (<ConfigDir>: config.toml, credentials.json). Backing those up would upload
// credentials and gsync's own state, and an archive job would pack the very
// staging directory it writes. Both strategies are checked, because both would
// hit the same trap.
func (c *Config) ValidateWithDirs(dataDir, configDir string) error {
	if err := c.validate(runtime.GOOS); err != nil {
		return err
	}
	return c.checkReservedDirs(dataDir, configDir)
}

// validate is Validate against an explicit OS: local_dir must be absolute under
// that OS's path rules, so a template written for another platform is refused.
func (c *Config) validate(goos string) error {
	if c.Version != nil && *c.Version != SupportedVersion {
		return fmt.Errorf("version must be %d (got %d); v1 refuses unknown schema versions", SupportedVersion, *c.Version)
	}

	if err := c.Schedule.validate(); err != nil {
		return err
	}
	if err := c.Security.validate(); err != nil {
		return err
	}

	if len(c.Jobs) == 0 {
		return fmt.Errorf("jobs: at least one job is required")
	}
	seen := make(map[string]struct{}, len(c.Jobs))
	for i := range c.Jobs {
		job := &c.Jobs[i]
		if err := job.validate(goos); err != nil {
			return fmt.Errorf("jobs[%d] (%s): %w", i, job.Name, err)
		}
		if _, dup := seen[job.Name]; dup {
			return fmt.Errorf("jobs[%d]: duplicate job name %q", i, job.Name)
		}
		seen[job.Name] = struct{}{}
	}
	return validateRemoteDirDisjoint(c.Jobs)
}

// validateRemoteDirDisjoint refuses two jobs that share a cloud directory or nest
// one inside the other: they would overwrite and soft delete each other's cloud
// objects (an archive job's snapsnots are files a sync job with delete_extra would
// happily trash). Comparison is case-sensitive and runs on the normalised
// remote_dir values.
func validateRemoteDirDisjoint(jobs []JobConfig) error {
	for i := range jobs {
		for j := i + 1; j < len(jobs); j++ {
			equal, nested := remoteDirRelation(jobs[i].RemoteDir, jobs[j].RemoteDir)
			switch {
			case equal:
				return fmt.Errorf("jobs[%d] (%s) and jobs[%d] (%s) share remote_dir %s; each job needs its own cloud directory tree",
					i, jobs[i].Name, j, jobs[j].Name, jobs[i].RemoteDir)
			case nested:
				return fmt.Errorf("jobs[%d] (%s) remote_dir %s and jobs[%d] (%s) remote_dir %s overlap (one is inside the other); each job needs its own cloud directory tree",
					i, jobs[i].Name, jobs[i].RemoteDir, j, jobs[j].Name, jobs[j].RemoteDir)
			}
		}
	}
	return nil
}

// remoteDirRelation reports whether two normalised remote_dir values are equal or
// whether one contains the other.
func remoteDirRelation(a, b string) (equal, nested bool) {
	if a == b {
		return true, false
	}
	if a == "/" || b == "/" {
		// The My Drive root contains every other remote_dir.
		return false, true
	}
	return false, strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

func (s *ScheduleConfig) validate() error {
	if s.IntervalMinutes < minIntervalMinutes || s.IntervalMinutes > maxIntervalMinutes {
		return fmt.Errorf("schedule.interval_minutes must be between %d and %d (got %d)", minIntervalMinutes, maxIntervalMinutes, s.IntervalMinutes)
	}
	for i, window := range s.AllowedWindows {
		if _, err := parseHHMM(window.Start); err != nil {
			return fmt.Errorf("schedule.allowed_windows[%d].start: %w", i, err)
		}
		if _, err := parseHHMM(window.End); err != nil {
			return fmt.Errorf("schedule.allowed_windows[%d].end: %w", i, err)
		}
	}
	return nil
}

func (s *SecurityConfig) validate() error {
	if s.SoftDelete != nil && !*s.SoftDelete {
		return fmt.Errorf("security.soft_delete = false is not supported: gsync only ever trashes cloud files (30 day recovery window)")
	}
	if s.MaxDeleteCount < 0 {
		return fmt.Errorf("security.max_delete_count must be >= 0 (got %d)", s.MaxDeleteCount)
	}
	// Both bounds are written as a positive interval test: every comparison with
	// NaN is false, so `x < 0 || x > 1` would silently accept a NaN that disables
	// the ratio circuit breaker and turns into math.MinInt64 as a chunk size. The
	// explicit NaN/Inf checks keep the diagnostics precise.
	if math.IsNaN(s.MaxDeleteRatio) || math.IsInf(s.MaxDeleteRatio, 0) ||
		!(s.MaxDeleteRatio >= 0 && s.MaxDeleteRatio <= 1) {
		return fmt.Errorf("security.max_delete_ratio must be a finite number within [0.0, 1.0] (got %v)", s.MaxDeleteRatio)
	}
	if math.IsNaN(s.ChunkSizeMB) || math.IsInf(s.ChunkSizeMB, 0) ||
		!(s.ChunkSizeMB > 0 && s.ChunkSizeMB <= maxChunkSizeMB) {
		return fmt.Errorf("security.chunk_size_mb must be a finite number > 0 and <= %v (got %v)", maxChunkSizeMB, s.ChunkSizeMB)
	}
	quarters := s.ChunkSizeMB * 4
	if math.Abs(quarters-math.Round(quarters)) > 1e-9 {
		return fmt.Errorf("security.chunk_size_mb must be a multiple of %v MiB (got %v)", minChunkSizeMB, s.ChunkSizeMB)
	}
	if bytes := chunkSizeBytes(s.ChunkSizeMB); bytes%chunkAlignByte != 0 {
		return fmt.Errorf("security.chunk_size_mb must produce a multiple of 256KiB (got %v MiB = %d bytes)", s.ChunkSizeMB, bytes)
	}
	if s.MaxConcurrentUploads == 0 {
		// Structs built directly (outside Parse) leave the field unset.
		s.MaxConcurrentUploads = defaultUploadWorkers
	}
	if s.MaxConcurrentUploads < 1 || s.MaxConcurrentUploads > maxUploadWorkers {
		return fmt.Errorf("security.max_concurrent_uploads must be between 1 and %d (got %d)", maxUploadWorkers, s.MaxConcurrentUploads)
	}
	return nil
}

func (j *JobConfig) validate(goos string) error {
	if err := ValidateJobName(j.Name); err != nil {
		return err
	}
	if err := validateLocalDir(&j.LocalDir, goos); err != nil {
		return err
	}
	if err := validateRemoteDir(&j.RemoteDir); err != nil {
		return err
	}
	switch j.Strategy {
	case strategyArchive, strategySync:
	default:
		return fmt.Errorf("strategy must be %q or %q (got %q)", strategyArchive, strategySync, j.Strategy)
	}
	if _, err := scanner.NewFilter(j.Exclude); err != nil {
		return fmt.Errorf("exclude: %w", err)
	}
	if j.Strategy == strategyArchive && j.ArchiveOptions.Format != "" && j.ArchiveOptions.Format != defaultArchiveFormat {
		return fmt.Errorf("archive_options.format %q is not supported; gsync only writes %q", j.ArchiveOptions.Format, defaultArchiveFormat)
	}
	if j.ArchiveOptions.KeepVersions != nil && *j.ArchiveOptions.KeepVersions < 0 {
		return fmt.Errorf("archive_options.keep_versions must be >= 0 (got %d)", *j.ArchiveOptions.KeepVersions)
	}
	return nil
}

// ValidateJobName enforces the job naming rule: 1-64 bytes of [A-Za-z0-9._-].
func ValidateJobName(name string) error {
	if name == "" {
		return fmt.Errorf("name must not be empty")
	}
	if len(name) > maxJobNameLen {
		return fmt.Errorf("name must be at most %d bytes (got %d)", maxJobNameLen, len(name))
	}
	for _, r := range name {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
		case r == '.' || r == '_' || r == '-':
		default:
			return fmt.Errorf("name %q may only contain [A-Za-z0-9._-]", name)
		}
	}
	return nil
}

func validateLocalDir(localDir *string, goos string) error {
	if *localDir == "" {
		return fmt.Errorf("local_dir must not be empty")
	}
	if strings.ContainsRune(*localDir, 0) {
		return fmt.Errorf("local_dir must not contain NUL bytes")
	}
	if !isAbsForOS(goos, *localDir) {
		return fmt.Errorf("local_dir %q must be an absolute path on %s", *localDir, goos)
	}
	*localDir = filepath.Clean(*localDir)
	return nil
}

func validateRemoteDir(remoteDir *string) error {
	if *remoteDir == "" {
		return fmt.Errorf("remote_dir must not be empty")
	}
	if strings.ContainsRune(*remoteDir, 0) {
		return fmt.Errorf("remote_dir must not contain NUL bytes")
	}
	if strings.ContainsRune(*remoteDir, '\\') {
		return fmt.Errorf("remote_dir %q must use '/' separators; '\\' is not allowed", *remoteDir)
	}
	if !strings.HasPrefix(*remoteDir, "/") {
		return fmt.Errorf("remote_dir %q must start with '/'", *remoteDir)
	}
	if hasParentSegment(*remoteDir) {
		return fmt.Errorf("remote_dir %q must not contain '..' segments", *remoteDir)
	}
	cleaned := path.Clean(*remoteDir)
	if hasParentSegment(cleaned) {
		return fmt.Errorf("remote_dir %q must not contain '..' segments", *remoteDir)
	}
	*remoteDir = cleaned
	return nil
}

func hasParentSegment(p string) bool {
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

// isAbsForOS reports whether p is an absolute path under goos's path rules.
// A path written for another platform is not rewritten or accepted: an
// unreachable local_dir would only fail later, in the background.
func isAbsForOS(goos, p string) bool {
	if goos == "windows" {
		return isAbsWindows(p)
	}
	return strings.HasPrefix(p, "/")
}

// isAbsWindows accepts a drive path (D:\dir, D:/dir) or a UNC share
// (\\server\share).
func isAbsWindows(p string) bool {
	if len(p) >= 3 && isASCIILetter(p[0]) && p[1] == ':' && (p[2] == '\\' || p[2] == '/') {
		return true
	}
	if len(p) > 2 && (strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, "//")) {
		rest := p[2:]
		slash := strings.IndexAny(rest, `\/`)
		return slash > 0 && slash < len(rest)-1
	}
	return false
}

func isASCIILetter(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

// checkReservedDirs refuses a local_dir that contains one of gsync's own
// directories.
func (c *Config) checkReservedDirs(dataDir, configDir string) error {
	reserved := []struct {
		kind string
		dir  string
	}{
		{kind: "data directory", dir: strings.TrimSpace(dataDir)},
		{kind: "config directory", dir: strings.TrimSpace(configDir)},
	}
	for i := range c.Jobs {
		job := &c.Jobs[i]
		for _, entry := range reserved {
			if entry.dir == "" {
				continue
			}
			contained, err := containsPath(job.LocalDir, entry.dir)
			if err != nil {
				return fmt.Errorf("jobs[%d] (%s): compare local_dir %s with the %s %s: %w",
					i, job.Name, job.LocalDir, entry.kind, entry.dir, err)
			}
			if contained {
				return fmt.Errorf("jobs[%d] (%s): local_dir %s must not contain gsync's %s %s",
					i, job.Name, job.LocalDir, entry.kind, entry.dir)
			}
		}
	}
	return nil
}

// containsPath reports whether target is base itself or nested inside it. Both
// sides are resolved through their symlinks first: a local_dir that reaches the
// data directory through a link (macOS /var -> /private/var, a user-created link)
// would otherwise pass the reserved-directory check. Windows drive and directory
// names are case-insensitive, so the comparison folds case there.
func containsPath(base, target string) (bool, error) {
	absBase, err := comparablePath(base)
	if err != nil {
		return false, err
	}
	absTarget, err := comparablePath(target)
	if err != nil {
		return false, err
	}
	if runtime.GOOS == "windows" {
		absBase = strings.ToLower(absBase)
		absTarget = strings.ToLower(absTarget)
	}
	rel, err := filepath.Rel(absBase, absTarget)
	if err != nil {
		return false, err
	}
	if rel == "." {
		return true, nil
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator)), nil
}

// comparablePath makes p absolute and follows its symlinks. A path that does not
// exist yet (the data directory while config.toml is written for the first time)
// is resolved through its closest existing ancestor so both sides of a comparison
// still describe the same root: /tmp and /private/tmp are one directory.
func comparablePath(p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	if resolved, resolveErr := filepath.EvalSymlinks(abs); resolveErr == nil {
		return resolved, nil
	}
	var missing []string
	current := abs
	for {
		parent := filepath.Dir(current)
		if parent == current {
			return abs, nil
		}
		missing = append([]string{filepath.Base(current)}, missing...)
		if resolved, resolveErr := filepath.EvalSymlinks(parent); resolveErr == nil {
			return filepath.Join(append([]string{resolved}, missing...)...), nil
		}
		current = parent
	}
}

// ChunkSizeBytes converts chunk_size_mb into the byte size used for resumable
// upload chunks.
func (c *Config) ChunkSizeBytes() int64 {
	return chunkSizeBytes(c.Security.ChunkSizeMB)
}

func chunkSizeBytes(chunkSizeMB float64) int64 {
	return int64(math.Round(chunkSizeMB * 1024 * 1024))
}

// ConcurrentUploads returns how many sync uploads may run at once. Configs
// built directly in tests may leave the field at zero, which means the default.
func (c *Config) ConcurrentUploads() int {
	if c.Security.MaxConcurrentUploads < 1 {
		return defaultUploadWorkers
	}
	return c.Security.MaxConcurrentUploads
}

// IsEnabled reports whether the job runs during a full run/daemon cycle.
func (j JobConfig) IsEnabled() bool {
	return j.Enabled == nil || *j.Enabled
}

// EffectiveKeepVersions returns archive_options.keep_versions, defaulting to 14.
func (j JobConfig) EffectiveKeepVersions() int {
	if j.ArchiveOptions.KeepVersions == nil {
		return defaultKeepVersions
	}
	return *j.ArchiveOptions.KeepVersions
}

// Contains reports whether t (local wall clock) falls inside the window. Both
// bounds are inclusive; start > end naturally covers overnight windows.
func (w TimeWindow) Contains(t time.Time) (bool, error) {
	startMin, err := parseHHMM(w.Start)
	if err != nil {
		return false, fmt.Errorf("start: %w", err)
	}
	endMin, err := parseHHMM(w.End)
	if err != nil {
		return false, fmt.Errorf("end: %w", err)
	}
	nowMin := t.Hour()*60 + t.Minute()
	if startMin <= endMin {
		return nowMin >= startMin && nowMin <= endMin, nil
	}
	return nowMin >= startMin || nowMin <= endMin, nil
}

// InAllowedWindows reports whether t is inside any window; an empty window list
// allows every time of day.
func InAllowedWindows(t time.Time, windows []TimeWindow) (bool, error) {
	if len(windows) == 0 {
		return true, nil
	}
	for _, window := range windows {
		ok, err := window.Contains(t)
		if err != nil {
			return false, fmt.Errorf("%s-%s: %w", window.Start, window.End, err)
		}
		if ok {
			return true, nil
		}
	}
	return false, nil
}

// ParseTimeWindow parses the "HH:MM-HH:MM" spelling used by `gsync init
// --window` into a TimeWindow (start > end expresses an overnight window).
func ParseTimeWindow(spec string) (TimeWindow, error) {
	start, end, ok := strings.Cut(spec, "-")
	if !ok {
		return TimeWindow{}, fmt.Errorf("window %q must be HH:MM-HH:MM", spec)
	}
	window := TimeWindow{Start: strings.TrimSpace(start), End: strings.TrimSpace(end)}
	if _, err := parseHHMM(window.Start); err != nil {
		return TimeWindow{}, fmt.Errorf("window %q start: %w", spec, err)
	}
	if _, err := parseHHMM(window.End); err != nil {
		return TimeWindow{}, fmt.Errorf("window %q end: %w", spec, err)
	}
	return window, nil
}

func parseHHMM(value string) (int, error) {
	if len(value) != 5 || value[2] != ':' {
		return 0, fmt.Errorf("%q must be HH:MM", value)
	}
	for i, r := range value {
		if i == 2 {
			continue
		}
		if r < '0' || r > '9' {
			return 0, fmt.Errorf("%q must be HH:MM", value)
		}
	}
	hour := int(value[0]-'0')*10 + int(value[1]-'0')
	minute := int(value[3]-'0')*10 + int(value[4]-'0')
	if hour > 23 {
		return 0, fmt.Errorf("%q hour must be 00-23", value)
	}
	if minute > 59 {
		return 0, fmt.Errorf("%q minute must be 00-59", value)
	}
	return hour*60 + minute, nil
}
