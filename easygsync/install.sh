#!/bin/sh
# gsync installer.
#
#   curl -fsSL https://github.com/chenpey/easy_suite/releases/latest/download/install.sh | sh
#
# It installs the binary and every bit of gsync state into one hidden directory
# (default "$HOME/.gsync") and puts that directory first on PATH for the current
# user, so `gsync` works from any directory after opening a new shell.
#
# Knobs (environment variables):
#   GSYNC_HOME        install directory (default "$HOME/.gsync")
#   GSYNC_VERSION     release tag to install (default: the latest release)
#   GSYNC_NO_PROFILE  set to 1 to skip the shell profile edit
#
# Re-running the script upgrades the binary and keeps config.toml, credentials
# and state.db untouched. If a gsync background service is already registered,
# it is replaced and restarted against the new binary as part of the upgrade.

set -eu

repo="chenpey/easy_suite"
home_dir="${GSYNC_HOME:-$HOME/.gsync}"
bin_dir="$home_dir/bin"
bin_path="$bin_dir/gsync"
version="${GSYNC_VERSION:-}"

marker_begin="# >>> gsync >>>"
marker_end="# <<< gsync <<<"

log() { printf 'gsync-install: %s\n' "$*"; }
die() {
	printf 'gsync-install: %s\n' "$*" >&2
	exit 1
}

case "${1:-}" in
"") ;;
-h | --help | help)
	cat <<'USAGE'
usage: install.sh

Installs gsync into $GSYNC_HOME (default $HOME/.gsync) and puts it on PATH for
this user. Environment: GSYNC_HOME, GSYNC_VERSION, GSYNC_NO_PROFILE=1.
USAGE
	exit 0
	;;
*)
	die "unknown argument: $1"
	;;
esac

# --- platform -------------------------------------------------------------

os=$(uname -s)
machine=$(uname -m)
case "$os" in
Darwin)
	case "$machine" in
	arm64) asset="gsync-darwin-arm64" ;;
	x86_64) die "Intel macOS is not supported; the last Intel build was gsync v1.0.0 (releases/tag/gsync-v1.0.0)." ;;
	*) die "unsupported macOS architecture: $machine" ;;
	esac
	;;
Linux)
	case "$machine" in
	x86_64 | amd64) asset="gsync-linux-amd64" ;;
	aarch64 | arm64) asset="gsync-linux-arm64" ;;
	*) die "unsupported Linux architecture: $machine" ;;
	esac
	;;
*) die "unsupported operating system: $os (use the Windows executable from the release page)" ;;
esac

command -v curl >/dev/null 2>&1 || die "curl is required"

if command -v sha256sum >/dev/null 2>&1; then
	sha256_of() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then
	sha256_of() { shasum -a 256 "$1" | awk '{print $1}'; }
else
	die "sha256sum or shasum is required to verify the download"
fi

if [ -n "$version" ]; then
	base="https://github.com/$repo/releases/download/$version"
else
	base="https://github.com/$repo/releases/latest/download"
fi

# --- reinstall guard ------------------------------------------------------

if [ -x "$bin_path" ]; then
	log "upgrading the existing installation at $bin_path"
fi

# --- download + verify ----------------------------------------------------

tmp=$(mktemp -d "${TMPDIR:-/tmp}/gsync-install.XXXXXX")
trap 'rm -rf "$tmp"' EXIT INT TERM

log "downloading $asset"
curl -fsSL --retry 2 -o "$tmp/$asset" "$base/$asset" ||
	die "download failed: $base/$asset"
curl -fsSL --retry 2 -o "$tmp/SHA256SUMS.txt" "$base/SHA256SUMS.txt" ||
	die "download failed: $base/SHA256SUMS.txt"

expected=$(awk -v name="$asset" '$2 == name { print $1 }' "$tmp/SHA256SUMS.txt")
[ -n "$expected" ] || die "SHA256SUMS.txt has no entry for $asset"
actual=$(sha256_of "$tmp/$asset")
[ "$expected" = "$actual" ] || die "checksum mismatch for $asset (expected $expected, got $actual)"
log "checksum ok"

# --- install --------------------------------------------------------------

umask 077
mkdir -p "$bin_dir"
install -m 0755 "$tmp/$asset" "$bin_path"
if [ "$os" = "Darwin" ]; then
	# The release binary is unsigned; the quarantine bit would make Gatekeeper
	# kill it on first run.
	xattr -d com.apple.quarantine "$bin_path" 2>/dev/null || true
fi
log "installed $bin_path"

# One hidden directory holds the binary and everything gsync persists, so the
# config never depends on the OS default location.
if [ -f "$home_dir/config.toml" ]; then
	log "kept the existing $home_dir/config.toml"
elif ! GSYNC_CONFIG_DIR="$home_dir" GSYNC_DATA_DIR="$home_dir" "$bin_path" init </dev/null >/dev/null 2>&1; then
	log "warning: '$bin_path init' failed; run it manually to create $home_dir/config.toml"
fi

# --- refresh an existing background service ------------------------------

service_installed() {
	if [ "$os" = "Darwin" ]; then
		if [ -f "$HOME/Library/LaunchAgents/gsync.plist" ]; then return 0; fi
		# A loaded launchd job whose plist was deleted still counts: the refreshed
		# binary must repair that orphaned registration instead of ignoring it.
		if command -v launchctl >/dev/null 2>&1 &&
			launchctl print "gui/$(id -u)/gsync" >/dev/null 2>&1; then
			return 0
		fi
		return 1
	fi
	if [ -f "$HOME/.config/systemd/user/gsync.service" ]; then return 0; fi
	if command -v systemctl >/dev/null 2>&1 &&
		systemctl --user is-active --quiet gsync.service >/dev/null 2>&1; then
		return 0
	fi
	return 1
}

if service_installed; then
	log "updating the existing background service"
	GSYNC_CONFIG_DIR="$home_dir" GSYNC_DATA_DIR="$home_dir" "$bin_path" service install ||
		die "failed to update the gsync service; run '$bin_path service install' manually"
else
	log "no background service detected; run 'gsync service install' to enable automatic backups"
fi

# --- PATH + configuration directory --------------------------------------

profile=""
case "$(basename "${SHELL:-sh}")" in
zsh) profile="$HOME/.zshrc" ;;
bash)
	if [ "$os" = "Darwin" ]; then profile="$HOME/.bash_profile"; else profile="$HOME/.bashrc"; fi
	;;
*) profile="$HOME/.profile" ;;
esac

if [ "${GSYNC_NO_PROFILE:-0}" = "1" ]; then
	log "skipped the shell profile edit (GSYNC_NO_PROFILE=1)"
else
	if [ -f "$profile" ] && grep -qF "$marker_begin" "$profile"; then
		log "PATH and GSYNC_* already configured in $profile"
	else
		{
			printf '\n%s\n' "$marker_begin"
			printf 'export GSYNC_CONFIG_DIR="%s"\n' "$home_dir"
			printf 'export GSYNC_DATA_DIR="%s"\n' "$home_dir"
			printf 'export PATH="%s:$PATH"\n' "$bin_dir"
			printf '%s\n' "$marker_end"
		} >>"$profile"
		log "added PATH and GSYNC_* to $profile"
	fi
fi

# --- summary --------------------------------------------------------------

cat <<EOF

gsync installed.

  binary   : $bin_path
  config   : $home_dir/config.toml
  oauth    : embedded in the binary, or override with $home_dir/credentials.json
  state    : $home_dir/state.db, token.enc, sync.lock, tmp/
  logs     : $home_dir/logs/gsync.log

Open a new terminal (or run: . "$profile"), then:

  gsync status                 # version + directories + job counters
  gsync login                  # browser consent, token goes to the OS keychain
  gsync run --dry-run          # rehearsal: plan only, zero cloud writes
  gsync run                    # real backup
  gsync service install        # optional: run the daemon as a user service
EOF

if service_installed; then
	log "the existing background service was updated to the new binary"
fi

if [ ! -f "$home_dir/credentials.json" ]; then
	log "note: if this build has no embedded OAuth client, put the Google Cloud"
	log "      \"Desktop app\" JSON at $home_dir/credentials.json"
	log "next: run 'gsync init' (interactive) or edit $home_dir/config.toml (local_dir / remote_dir)"
fi

if command -v gsync >/dev/null 2>&1; then
	existing=$(command -v gsync)
	if [ "$existing" != "$bin_path" ]; then
		log "warning: 'gsync' currently resolves to $existing; a new shell picks up $bin_path"
	fi
fi
