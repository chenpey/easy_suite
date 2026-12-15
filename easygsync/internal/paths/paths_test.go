package paths

import (
	"errors"
	"path/filepath"
	"testing"
)

func fakeEnv(goos string, values map[string]string) Env {
	return Env{
		GOOS:        goos,
		Getenv:      func(key string) string { return values[key] },
		UserHomeDir: func() (string, error) { return values["HOME"], nil },
	}
}

func TestResolvePerOSDefaults(t *testing.T) {
	const home = "/home/me"

	tests := []struct {
		name       string
		env        Env
		wantConfig string
		wantData   string
	}{
		{
			name:       "darwin shares one application support directory",
			env:        fakeEnv("darwin", map[string]string{"HOME": home}),
			wantConfig: "/home/me/Library/Application Support/gsync",
			wantData:   "/home/me/Library/Application Support/gsync",
		},
		{
			name:       "linux falls back to dotfile directories without XDG",
			env:        fakeEnv("linux", map[string]string{"HOME": home}),
			wantConfig: "/home/me/.config/gsync",
			wantData:   "/home/me/.local/share/gsync",
		},
		{
			name: "linux honours absolute XDG variables",
			env: fakeEnv("linux", map[string]string{
				"HOME":            home,
				"XDG_CONFIG_HOME": "/xdg/config",
				"XDG_DATA_HOME":   "/xdg/data",
			}),
			wantConfig: "/xdg/config/gsync",
			wantData:   "/xdg/data/gsync",
		},
		{
			name: "linux ignores relative XDG variables",
			env: fakeEnv("linux", map[string]string{
				"HOME":            home,
				"XDG_CONFIG_HOME": "relative/config",
				"XDG_DATA_HOME":   "relative/data",
			}),
			wantConfig: "/home/me/.config/gsync",
			wantData:   "/home/me/.local/share/gsync",
		},
		{
			name: "windows uses appdata and localappdata",
			env: fakeEnv("windows", map[string]string{
				"APPDATA":      `C:\Users\me\AppData\Roaming`,
				"LOCALAPPDATA": `C:\Users\me\AppData\Local`,
			}),
			wantConfig: filepath.Join(`C:\Users\me\AppData\Roaming`, "gsync"),
			wantData:   filepath.Join(`C:\Users\me\AppData\Local`, "gsync"),
		},
		{
			name: "windows falls back to appdata when localappdata is missing",
			env: fakeEnv("windows", map[string]string{
				"APPDATA": `C:\Users\me\AppData\Roaming`,
			}),
			wantConfig: filepath.Join(`C:\Users\me\AppData\Roaming`, "gsync"),
			wantData:   filepath.Join(`C:\Users\me\AppData\Roaming`, "gsync"),
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			dirs, err := Resolve(test.env)
			if err != nil {
				t.Fatalf("Resolve() error = %v, want nil", err)
			}
			if dirs.ConfigDir != test.wantConfig {
				t.Errorf("ConfigDir = %q, want %q", dirs.ConfigDir, test.wantConfig)
			}
			if dirs.DataDir != test.wantData {
				t.Errorf("DataDir = %q, want %q", dirs.DataDir, test.wantData)
			}
		})
	}
}

func TestResolveEnvOverrides(t *testing.T) {
	env := fakeEnv("darwin", map[string]string{
		"HOME":       "/home/me",
		EnvConfigDir: "/tmp/gsync-config/",
		EnvDataDir:   "/tmp/gsync-data",
	})

	dirs, err := Resolve(env)
	if err != nil {
		t.Fatalf("Resolve() error = %v, want nil", err)
	}
	if want := "/tmp/gsync-config"; dirs.ConfigDir != want {
		t.Errorf("ConfigDir = %q, want %q", dirs.ConfigDir, want)
	}
	if want := "/tmp/gsync-data"; dirs.DataDir != want {
		t.Errorf("DataDir = %q, want %q", dirs.DataDir, want)
	}
}

func TestResolveOverridesSkipHomeLookup(t *testing.T) {
	env := Env{
		GOOS:        "linux",
		Getenv:      func(key string) string { return map[string]string{EnvConfigDir: "/c", EnvDataDir: "/d"}[key] },
		UserHomeDir: func() (string, error) { return "", errors.New("home must not be needed") },
	}

	dirs, err := Resolve(env)
	if err != nil {
		t.Fatalf("Resolve() error = %v, want nil", err)
	}
	if dirs.ConfigDir != "/c" || dirs.DataDir != "/d" {
		t.Errorf("Dirs = %+v, want config /c and data /d", dirs)
	}
}

func TestResolveErrors(t *testing.T) {
	homeErr := errors.New("no home")
	tests := []struct {
		name string
		env  Env
	}{
		{
			name: "home lookup failure",
			env: Env{
				GOOS:        "linux",
				Getenv:      func(string) string { return "" },
				UserHomeDir: func() (string, error) { return "", homeErr },
			},
		},
		{
			name: "empty home directory",
			env: Env{
				GOOS:        "darwin",
				Getenv:      func(string) string { return "" },
				UserHomeDir: func() (string, error) { return "", nil },
			},
		},
		{
			name: "windows without appdata",
			env: Env{
				GOOS:        "windows",
				Getenv:      func(string) string { return "" },
				UserHomeDir: func() (string, error) { return "/home/me", nil },
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if _, err := Resolve(test.env); err == nil {
				t.Fatal("Resolve() error = nil, want an error")
			}
		})
	}
}

func TestDirsAccessors(t *testing.T) {
	dirs := Dirs{ConfigDir: "/conf", DataDir: "/data"}

	tests := map[string]struct {
		got  string
		want string
	}{
		"config file":      {dirs.ConfigFile(), filepath.Join("/conf", "config.toml")},
		"credentials file": {dirs.CredentialsFile(), filepath.Join("/conf", "credentials.json")},
		"state db":         {dirs.StateDBFile(), filepath.Join("/data", "state.db")},
		"lock file":        {dirs.LockFile(), filepath.Join("/data", "sync.lock")},
		"token file":       {dirs.TokenFile(), filepath.Join("/data", "token.enc")},
		"staging dir":      {dirs.StagingDir(), filepath.Join("/data", "tmp")},
		"log dir":          {dirs.LogDir(), filepath.Join("/data", "logs")},
		"log file":         {dirs.LogFile(), filepath.Join("/data", "logs", "gsync.log")},
	}
	for name, test := range tests {
		if test.got != test.want {
			t.Errorf("%s = %q, want %q", name, test.got, test.want)
		}
	}
}
