// Package paths resolves the per-OS configuration and data directories that
// gsync owns. Everything gsync writes (config, state database, lock, encrypted
// token, archive staging) lives below these directories and never inside the
// user's backup source directory.
package paths

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
)

const (
	// EnvConfigDir and EnvDataDir override the OS defaults for offline tests and
	// containerised deployments.
	EnvConfigDir = "GSYNC_CONFIG_DIR"
	EnvDataDir   = "GSYNC_DATA_DIR"

	appDirName = "gsync"
)

// Env is the injection seam for directory resolution so callers and tests can
// supply a target GOOS and a fake environment.
type Env struct {
	GOOS        string
	Getenv      func(string) string
	UserHomeDir func() (string, error)
}

// Dirs holds the two gsync-owned directories for the current platform.
type Dirs struct {
	ConfigDir string
	DataDir   string
}

// ResolveDefault resolves directories from the real process environment.
func ResolveDefault() (Dirs, error) {
	return Resolve(Env{
		GOOS:        runtime.GOOS,
		Getenv:      os.Getenv,
		UserHomeDir: os.UserHomeDir,
	})
}

// Resolve maps the platform to its standard config/data directories:
//
//	darwin:  both ~/Library/Application Support/gsync
//	linux:   $XDG_CONFIG_HOME/gsync and $XDG_DATA_HOME/gsync (falling back to
//	         ~/.config/gsync and ~/.local/share/gsync when unset or relative)
//	windows: %APPDATA%\gsync and %LOCALAPPDATA%\gsync (falling back to %APPDATA%)
//
// Non-empty GSYNC_CONFIG_DIR / GSYNC_DATA_DIR always win.
func Resolve(env Env) (Dirs, error) {
	getenv := env.Getenv
	if getenv == nil {
		getenv = func(string) string { return "" }
	}
	goos := env.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}

	var (
		home      string
		homeReady bool
	)
	userHome := func() (string, error) {
		if homeReady {
			return home, nil
		}
		if env.UserHomeDir == nil {
			return "", fmt.Errorf("paths: user home directory lookup is not configured")
		}
		h, err := env.UserHomeDir()
		if err != nil {
			return "", fmt.Errorf("paths: resolve user home directory: %w", err)
		}
		if h == "" {
			return "", fmt.Errorf("paths: user home directory is empty")
		}
		home, homeReady = h, true
		return home, nil
	}

	configOverride := getenv(EnvConfigDir)
	dataOverride := getenv(EnvDataDir)

	var configDir, dataDir string
	if configOverride == "" || dataOverride == "" {
		var err error
		configDir, dataDir, err = defaultDirs(goos, getenv, userHome)
		if err != nil {
			return Dirs{}, err
		}
	}
	if configOverride != "" {
		configDir = configOverride
	}
	if dataOverride != "" {
		dataDir = dataOverride
	}

	return Dirs{ConfigDir: filepath.Clean(configDir), DataDir: filepath.Clean(dataDir)}, nil
}

// ConfigFile is the absolute path of config.toml.
func (d Dirs) ConfigFile() string { return filepath.Join(d.ConfigDir, "config.toml") }

// CredentialsFile is the absolute path of the optional credentials.json.
func (d Dirs) CredentialsFile() string { return filepath.Join(d.ConfigDir, "credentials.json") }

// StateDBFile is the absolute path of state.db.
func (d Dirs) StateDBFile() string { return filepath.Join(d.DataDir, "state.db") }

// LockFile is the absolute path of the process mutex sync.lock.
func (d Dirs) LockFile() string { return filepath.Join(d.DataDir, "sync.lock") }

// TokenFile is the absolute path of the encrypted token.enc fallback.
func (d Dirs) TokenFile() string { return filepath.Join(d.DataDir, "token.enc") }

// StagingDir is the directory holding archive staging files.
func (d Dirs) StagingDir() string { return filepath.Join(d.DataDir, "tmp") }

// LogDir is the directory holding persistent rotated log files (<DataDir>/logs).
func (d Dirs) LogDir() string { return filepath.Join(d.DataDir, "logs") }

// LogFile is the active persistent log file (<DataDir>/logs/gsync.log).
func (d Dirs) LogFile() string { return filepath.Join(d.LogDir(), "gsync.log") }

// defaultDirs returns the standard per-OS directories.
func defaultDirs(goos string, getenv func(string) string, userHome func() (string, error)) (string, string, error) {
	switch goos {
	case "windows":
		appData := getenv("APPDATA")
		if appData == "" {
			return "", "", fmt.Errorf("paths: APPDATA is not set on windows")
		}
		localAppData := getenv("LOCALAPPDATA")
		if localAppData == "" {
			localAppData = appData
		}
		return filepath.Join(appData, appDirName), filepath.Join(localAppData, appDirName), nil
	case "darwin":
		h, err := userHome()
		if err != nil {
			return "", "", err
		}
		base := filepath.Join(h, "Library", "Application Support", appDirName)
		return base, base, nil
	default:
		h, err := userHome()
		if err != nil {
			return "", "", err
		}
		configDir := filepath.Join(h, ".config", appDirName)
		if xdg := getenv("XDG_CONFIG_HOME"); filepath.IsAbs(xdg) {
			configDir = filepath.Join(xdg, appDirName)
		}
		dataDir := filepath.Join(h, ".local", "share", appDirName)
		if xdg := getenv("XDG_DATA_HOME"); filepath.IsAbs(xdg) {
			dataDir = filepath.Join(xdg, appDirName)
		}
		return configDir, dataDir, nil
	}
}
