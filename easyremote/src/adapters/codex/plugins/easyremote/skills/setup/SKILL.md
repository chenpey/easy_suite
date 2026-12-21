---
name: setup
description: Install and enable the always-on Easy Remote gateway service for mobile access to local Codex.
---

# Easy Remote Setup

Guide the user through enabling always-on mobile remote access for local Codex with zero manual Node.js setup.

## Steps

1. Check current environment and service status by running:
   ```sh
   /bin/sh "${PLUGIN_ROOT}/scripts/launcher.sh" doctor
   /bin/sh "${PLUGIN_ROOT}/scripts/launcher.sh" service status
   ```
2. Install and start the always-on background service (macOS LaunchAgent / Linux systemd user service) if it is not already running:
   ```sh
   /bin/sh "${PLUGIN_ROOT}/scripts/launcher.sh" service install
   ```
3. Confirm the local gateway is healthy:
   ```sh
   /bin/sh "${PLUGIN_ROOT}/scripts/launcher.sh" status
   ```
4. Share the result concisely with the user:
   - If remote access is **not yet configured**, direct the user to open `http://127.0.0.1:4780` on this computer, go to **设置 → 远程访问**, paste their Cloudflare API Token and public hostname, and click **自动配置并启用**.
   - If `cloudflared` is missing, tell them to install it (`brew install cloudflared` on macOS) before enabling public access.
   - If remote access is **already enabled**, show the ready `https://<publicHostname>` URL and note that if DSH Easy Remote is also running with the same Cloudflare Tunnel, both share a single `cloudflared` process automatically.
   - Remind the user they can optionally configure `notifications.webhookUrl` in `~/.easyremote/config.json` (or via setup API) to receive phone alerts whenever a Codex task pauses for approval or completes.
