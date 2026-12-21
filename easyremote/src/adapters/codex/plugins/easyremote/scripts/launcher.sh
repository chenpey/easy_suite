#!/bin/sh
set -eu

# Zero-dependency launcher for the Easy Remote Codex plugin.
# Resolution order:
#   1. Explicit EASYREMOTE_BIN override
#   2. Cached OS/arch-specific single-file binary verified against its SHA-256 sidecar
#   3. Auto-downloaded single-file binary from GitHub Releases (fail-closed SHA-256)
#   4. Existing `easyremote` in PATH
#   5. Local source checkout fallback (`node <repo>/bin/easyremote.js`)

VERSION="${EASYREMOTE_VERSION:-0.3.0}"
REPO="${EASYREMOTE_RELEASE_REPO:-chenpey/easy_suite}"
TAG="${EASYREMOTE_RELEASE_TAG:-easyremote-v${VERSION}}"
HOME_DIR="${EASYREMOTE_HOME:-${HOME}/.easyremote}"
BIN_DIR="${HOME_DIR}/bin"

detect_target() {
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch="$(uname -m)"
  case "$os" in
    darwin) os="darwin" ;;
    linux) os="linux" ;;
    *) echo "unsupported" && return ;;
  esac
  case "$arch" in
    arm64|aarch64) arch="arm64" ;;
    x86_64|amd64) arch="x64" ;;
    *) echo "unsupported" && return ;;
  esac
  echo "${os}-${arch}"
}

is_valid_sha256() {
  case "$1" in
    [0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]) return 0 ;;
    *) return 1 ;;
  esac
}

verify_sha256() {
  file="$1"
  expected="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')"
  is_valid_sha256 "$expected" || return 1
  if command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file" | awk '{print tolower($1)}')"
  elif command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{print tolower($1)}')"
  else
    echo "easyremote: 缺少 shasum / sha256sum 工具，拒绝执行未校验的二进制文件" >&2
    return 1
  fi
  [ "$actual" = "$expected" ]
}

verify_cached_binary() {
  bin_file="$1"
  sha_file="${bin_file}.sha256"
  [ -x "$bin_file" ] && [ -r "$sha_file" ] || return 1
  expected="$(awk '{print $1}' "$sha_file" 2>/dev/null || true)"
  verify_sha256 "$bin_file" "$expected"
}

download_binary() {
  target="$1"
  dest="$2"
  sha_dest="${dest}.sha256"
  command -v curl >/dev/null 2>&1 || return 1
  base_url="https://github.com/${REPO}/releases/download/${TAG}"
  asset="easyremote-${target}"
  mkdir -p "$BIN_DIR"
  tmp_bin="${dest}.tmp.$$"
  tmp_sha="${sha_dest}.tmp.$$"
  trap 'rm -f "$tmp_bin" "$tmp_sha"' EXIT HUP INT TERM
  if ! curl -fsSL --connect-timeout 10 --max-time 120 "${base_url}/${asset}" -o "$tmp_bin"; then
    rm -f "$tmp_bin" "$tmp_sha"
    trap - EXIT HUP INT TERM
    return 1
  fi
  if ! curl -fsSL --connect-timeout 10 --max-time 30 "${base_url}/${asset}.sha256" -o "$tmp_sha"; then
    echo "easyremote: 无法下载 SHA-256 校验文件（${asset}.sha256），已中止安装" >&2
    rm -f "$tmp_bin" "$tmp_sha"
    trap - EXIT HUP INT TERM
    return 1
  fi
  expected="$(awk '{print $1}' "$tmp_sha" 2>/dev/null || true)"
  if ! verify_sha256 "$tmp_bin" "$expected"; then
    echo "easyremote: 下载的二进制 SHA-256 校验失败，已中止" >&2
    rm -f "$tmp_bin" "$tmp_sha"
    trap - EXIT HUP INT TERM
    return 1
  fi
  chmod 755 "$tmp_bin"
  chmod 600 "$tmp_sha"
  mv "$tmp_bin" "$dest"
  mv "$tmp_sha" "$sha_dest"
  trap - EXIT HUP INT TERM
  return 0
}

resolve_local_repo_entry() {
  script_dir="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
  candidate="${script_dir}/../../../../../../bin/easyremote.js"
  if [ -f "$candidate" ]; then
    echo "$candidate"
  fi
}

if [ -n "${EASYREMOTE_BIN:-}" ] && [ -x "${EASYREMOTE_BIN}" ]; then
  exec "${EASYREMOTE_BIN}" "$@"
fi

target="$(detect_target)"
if [ "$target" != "unsupported" ]; then
  cached="${BIN_DIR}/easyremote-${VERSION}-${target}"
  if verify_cached_binary "$cached"; then
    exec "$cached" "$@"
  fi
  # Remove any corrupted or unverified cache before attempting a fresh download.
  rm -f "$cached" "${cached}.sha256"
  if [ "${EASYREMOTE_NO_DOWNLOAD:-0}" != "1" ] && download_binary "$target" "$cached"; then
    exec "$cached" "$@"
  fi
fi

if command -v easyremote >/dev/null 2>&1; then
  exec easyremote "$@"
fi

repo_entry="$(resolve_local_repo_entry)"
if [ -n "$repo_entry" ] && command -v node >/dev/null 2>&1; then
  exec node "$repo_entry" "$@"
fi

echo "easyremote: 无法自动下载并校验单文件二进制（${REPO} ${TAG}），且本机未找到 easyremote 或 Node.js。" >&2
echo "请确认网络可访问 GitHub Releases，或先通过 npm run build:binary 本地构建后设置 EASYREMOTE_BIN。" >&2
exit 1
