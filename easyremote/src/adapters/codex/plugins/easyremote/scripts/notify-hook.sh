#!/bin/sh
set -eu

# Lightweight Codex Desktop Stop hook: notifies the local always-on Easy Remote
# gateway so configured webhooks can alert the user's phone when a desktop task
# pauses or completes. Fails silently if the gateway is not running.

HOME_DIR="${EASYREMOTE_HOME:-${HOME}/.easyremote}"
PID_FILE="${HOME_DIR}/easyremote.pid"
PORT="4780"

if [ -f "$PID_FILE" ]; then
  parsed_port="$(sed -n '2p' "$PID_FILE" 2>/dev/null || true)"
  case "$parsed_port" in
    ''|*[!0-9]*) ;;
    *) PORT="$parsed_port" ;;
  esac
fi

command -v curl >/dev/null 2>&1 || exit 0

THREAD_ID=""
if [ ! -t 0 ]; then
  HOOK_INPUT="$(cat 2>/dev/null || true)"
  if [ -n "$HOOK_INPUT" ]; then
    # Extract threadId / thread_id / session_id from JSON payload without requiring jq or node.
    raw_id="$(printf '%s' "$HOOK_INPUT" | sed -nE 's/.*"((threadId)|(thread_id)|(session_id))"[[:space:]]*:[[:space:]]*"([^"]+)".*/\5/p' | head -n 1 || true)"
    THREAD_ID="$(printf '%s' "$raw_id" | tr -cd 'A-Za-z0-9_.:-')"
  fi
fi

PAYLOAD="$(printf '{"title":"Codex 桌面任务已暂停或完成","body":"请打开 Easy Remote 查看进度或确认下一步操作","threadId":"%s"}' "$THREAD_ID")"

curl -fsS --max-time 3 \
  -X POST "http://127.0.0.1:${PORT}/api/hooks/notify" \
  -H "Content-Type: application/json" \
  -H "X-Requested-With: easyremote" \
  -d "$PAYLOAD" \
  >/dev/null 2>&1 || true
