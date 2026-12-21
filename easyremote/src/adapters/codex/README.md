# Easy Remote · Codex 插件市场

面向 OpenAI Codex Desktop / CLI 的轻量插件包：无需手装 Node.js，不挂常驻 MCP 进程，安装后一键注册系统常驻服务（macOS `launchd` / Linux `systemd --user`），并与 DSH 插件自动共享同一条 `cloudflared` 隧道进程。

## 在 Codex 中添加插件市场

在 Codex Desktop 打开 **设置 → 插件 → 添加插件市场**：

- **来源**：`chenpey/easy_suite`
- **Git 引用**：`main`
- **稀疏路径**：`easyremote/src/adapters/codex`

或使用 Codex CLI：

```sh
codex plugin marketplace add chenpey/easy_suite --ref main --sparse easyremote/src/adapters/codex
```

添加后安装 **Easy Remote**，Codex 会自动触发安装引导（`setup` Skill）：

1. `launcher.sh` 首次运行会自动从 GitHub Releases 拉取对应平台的单文件二进制并校验 SHA-256，缓存到 `~/.easyremote/bin/`。
2. 注册开机自启常驻服务（`easyremote service install`）。
3. 本机打开 `http://127.0.0.1:4780` → **设置 → 远程访问** 完成 Cloudflare 一键配置；后续手机随时通过 `https://<公网主机名>` 查看在跑的任务、处理审批和发起新任务。

## 可选：桌面端任务提醒 Hook

插件附带了可选的 `hooks/hooks.json`（仅在用户在 Codex 桌面端审核信任后生效）。当桌面端任务暂停或完成时，会通过 `scripts/notify-hook.sh` 通知本机常驻网关，并转发到已配置的 `notifications.webhookUrl`。
