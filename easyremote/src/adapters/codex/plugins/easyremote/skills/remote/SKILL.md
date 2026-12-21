---
name: remote
description: Check Easy Remote status, start or stop the always-on service, or diagnose tunnel and Codex connectivity.
---

# Easy Remote Control

Use `${PLUGIN_ROOT}/scripts/launcher.sh` to inspect or manage the local Easy Remote always-on gateway without running a persistent MCP server.

## Common Commands

- Check gateway, Tunnel, and Codex status:
  ```sh
  /bin/sh "${PLUGIN_ROOT}/scripts/launcher.sh" status
  ```
- Run environment diagnostics:
  ```sh
  /bin/sh "${PLUGIN_ROOT}/scripts/launcher.sh" doctor
  ```
- Install or restart the always-on user service (launchd / systemd):
  ```sh
  /bin/sh "${PLUGIN_ROOT}/scripts/launcher.sh" service install
  ```
- Uninstall the always-on user service:
  ```sh
  /bin/sh "${PLUGIN_ROOT}/scripts/launcher.sh" service uninstall
  ```
- Stop the always-on service or a manually started daemon:
  ```sh
  /bin/sh "${PLUGIN_ROOT}/scripts/launcher.sh" stop
  ```

Always report the local address (`http://127.0.0.1:<port>`), public HTTPS URL (when enabled), Tunnel phase (`connected` or `shared`), and any actionable error clearly and concisely.
