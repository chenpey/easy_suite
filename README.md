# Easy Suite

[简体中文](README.md) | [English](README.en.md)

Easy Suite 是一个多项目工具集，包含跨设备文件中转、自托管 Markdown 笔记、Mac 迁移清单、表格驱动测试框架、Google Drive 单向备份工具、DSH Web UI 的 EasyDSH 远程访问插件，以及共享同一远程内核、适配 CodeX 与 DSH 的 Easy Remote。各项目相互独立，拥有各自的配置与文档。

## 版本

<!-- versions:start -->
| 项目 | 当前版本 |
| --- | --- |
| [EasyDrop](easydrop/) | `1.6.1` |
| [EasyNote](easynote/) | `1.7.2` |
| [EasyMac](easymac/) | `0.4.6` |
| [EasyTest](easytest/) | `0.4.2` |
| [EasyGSync](easygsync/) | `1.2.5` |
| [EasyDSH](easydsh/) | `0.6.1` |
| [Easy Remote](easyremote/) | `0.3.0` |
<!-- versions:end -->

## 项目目录

### [EasyDrop](easydrop/)

部署在 Cloudflare Workers 上的网页文本与文件中转站，通过同一 HTTPS 地址在电脑、手机和平板间同步内容。

- **核心能力**：多用户隔离空间、管理员账号管理、分片并发与断点续传、客户端 WebP 缩略图、限时免登录文件链接、Android PWA 系统分享接收及跨设备历史同步。
- **技术栈**：JavaScript、Cloudflare Workers、D1、R2。
- **运行与部署**：本地执行 `npm ci && npm run setup && npm run dev`，生产执行 `bash deploy.sh`。

详细说明见 [EasyDrop README](easydrop/README.md)。

### [EasyNote](easynote/)

面向个人与小团队的自托管 Markdown 笔记应用，每个账号拥有独立数据空间。

- **核心能力**：CodeMirror 6 即时渲染与源码/阅读模式、自动保存、目录与手动排序、任务中心、Obsidian/Markdown 导入导出、PDF 逐页预览导出、限时只读分享（1 小时至 1 年）、私有图片与附件、全文搜索、版本历史、离线笔记库、并发冲突合并及远程 MCP 接入。
- **技术栈**：React、TypeScript、CodeMirror、pdfmake、PDF.js、Cloudflare Workers、D1、R2、Durable Object。
- **运行与部署**：本地执行 `bash dev.sh`，生产执行 `bash deploy.sh`。

详细说明见 [EasyNote README](easynote/README.md)。

### [EasyMac](easymac/)

在旧 Mac 上运行的迁移清单工具，扫描已安装软件并生成可审查、可执行的安装脚本。

- **核心能力**：扫描 Homebrew（Cask 与 Formula）、Mac App Store 与普通应用及网页应用，支持搜索、筛选、导出及新机安装脚本生成。全程本机运行，通过轻量本地启动器与本地网页交互。
- **下载**：[EasyMac Latest](https://github.com/chenpey/easy_suite/releases/tag/easymac-latest)
- **技术栈**：AppleScript、Zsh、HTML、CSS、JavaScript。

详细说明见 [EasyMac README](easymac/README.md)。

### [EasyTest](easytest/)

面向接口与业务流程的 Excel 表格驱动 Python 测试框架，将 XLSX 编译为确定性 JSON 并通过 CLI、pytest 或 Notebook 执行。

- **核心能力**：HTTP、RPC、Database、UI 与业务场景编排，共享数据集驱动、静态预检、离线 Mock、文件与 SQLite 快照、外置截图、并发基线保护及自包含 HTML/PDF 报告。
- **技术栈**：Python 3.12/3.13、pytest、openpyxl、SQLite。
- **快速开始**：执行 `uv sync && uv run pytest`，或 `uv run easytest init ../my-tests` 创建新项目。

详细说明见 [EasyTest README](easytest/README.md)。

### [EasyGSync](easygsync/)

跨平台（macOS / Linux / Windows）单文件 Google Drive 单向只读备份工具，支持快照归档与文件级增量同步。

- **核心能力**：`archive` 多线程 `.tar.zst` 打包快照与滚动保留、`sync` 文件级增量镜像、回收站软删除与双阈值熔断保护、Resumable 分片断点续传与流式 MD5 校验、OAuth 2.0（`drive.file` + PKCE）与系统钥匙串/加密文件凭证存储、时间窗守护调度及自动脱敏轮转日志。
- **技术栈**：Go 1.26+（`CGO_ENABLED=0` 零依赖单文件）、SQLite、Zstandard。
- **安装与运行**：提供 macOS/Linux（`install.sh`）与 Windows（`install.ps1`）一键安装脚本，或通过 `make build` 本地编译。

详细说明见 [EasyGSync README](easygsync/README.md)。

### [EasyDSH](easydsh/)

DSH（DeepSeek Harness）插件，通过 Cloudflare Tunnel + Cloudflare Access 将本机 DSH Web UI 发布到固定公网域名。

- **核心能力**：设置页一键配置 Cloudflare（Access 应用与 Allow 策略、Tunnel 及 ingress、DNS CNAME）、在 DSH 进程内校验 Access JWT 并签发 `owner` 会话、托管本机 `cloudflared`、凭据存入 DSH Credentials 不落盘明文配置、公网访问设置页只读保护。
- **技术栈**：JavaScript（Node.js ≥ 22.19）、DSH 0.3.x 插件、Cloudflare Tunnel、Cloudflare Access、esbuild。
- **安装与运行**：在 DSH **Plugins → 添加插件** 中粘贴 `github:chenpey/easy_suite#main&path:/easydsh` 安装并完成配置（重装前先卸载旧版）；本地开发执行 `pnpm install && pnpm build && pnpm test`。

详细说明见 [EasyDSH README](easydsh/README.md)。

### [Easy Remote](easyremote/)

共享 Cloudflare Tunnel + Access 内核的通用远程访问项目，提供 CodeX 独立网关与插件市场、DSH 插件两个适配器，以及支持 launchd / systemd 的开机常驻服务与单文件二进制发布。

- **适用边界**：CodeX 适配器面向非 OpenAI 官方订阅的场景（自定义模型提供商、兼容 OpenAI API 的第三方服务或自建网关）；直接使用 OpenAI 官方订阅时应使用官方的 Remote（手机客户端）。
- **核心能力**：CodeX 适配器支持多会话并行与 SSE 实时流、审批与工具输入、会话分叉/压缩/回滚/审查、附件、PTY 终端、文件浏览编辑、模型与配置管理、账号登录及断线恢复；DSH 适配器一键配置 Cloudflare、校验 Access JWT 并签发 owner 会话、托管本机 `cloudflared`。Codex 插件市场入口免装 Node.js，自动拉取并校验单文件二进制、注册开机自启常驻服务，并支持审批/完成/桌面任务 Webhook 通知。两个适配器共用一个 `easyremote` Tunnel 与唯一 `cloudflared` 进程，Access 应用与 DNS 记录按公网主机名各自一条。
- **技术栈**：JavaScript（Node.js ≥ 22.19）、Codex app-server JSON-RPC、DSH 0.3.x 插件、Cloudflare Tunnel、Cloudflare Access。
- **安装与运行**：CodeX 入口在 Codex Desktop 插件市场添加 `chenpey/easy_suite`（稀疏路径 `easyremote/src/adapters/codex`），或执行 `node ./bin/easyremote.js start` / `easyremote service install`，本机打开 `http://127.0.0.1:4780` 完成一键配置；DSH 入口在 DSH 插件页粘贴 `github:chenpey/easy_suite#main&path:/easyremote/src/adapters/dsh` 安装。`npm run build:binary` 构建四平台单文件二进制（优先 Bun，回退 Node SEA）。根测试执行 `npm test`，DSH 适配器在 `src/adapters/dsh` 下执行 `npm test`。

详细说明见 [Easy Remote README](easyremote/README.md)。

## 运行环境

各项目命令在对应项目目录内执行：

- **EasyDrop / EasyNote**：Node.js 22+
- **EasyMac**：macOS 13+（解压发布包后按 `首次使用.txt` 在终端完成首次授权，之后直接双击 `EasyMac.app`）
- **EasyTest**：Python 3.12 / 3.13，推荐使用 `uv`
- **EasyGSync**：支持直接下载预编译单文件运行，源码构建需要 Go 1.26+
- **EasyDSH**：Node.js 22.19+、pnpm 与 DSH 0.3.x；公网访问另需本机安装 `cloudflared`
- **Easy Remote**：Node.js 22.19+；CodeX 适配器需要 Codex CLI，DSH 适配器需要 DSH 0.3.x；公网访问另需本机安装 `cloudflared`

## 版本管理

各项目通过 `<project>/version.config.json` 声明版本真源与同步目标，根目录 [`versions.json`](versions.json) 与版本表由脚本自动维护。发布更新时在仓库根目录执行：

```bash
node scripts/version.mjs bump <project> patch   # 或 minor / major
node scripts/version.mjs check
```

## 清空重建

在对应项目目录执行清理脚本：

```bash
cd easynote && bash reset.sh --local    # 清空本地状态（保留 .dev.vars）
cd easynote && bash reset.sh --remote   # 重置远端 Worker、D1 与 R2
cd easydrop && bash reset.sh --local
cd easydrop && bash reset.sh --remote
```

完成后在项目目录执行 `bash deploy.sh` 即可重新部署。
