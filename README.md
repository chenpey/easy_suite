# Easy Suite

[简体中文](README.md) | [English](README.en.md)

Easy Suite 是一个多项目工具集，包含跨设备文件中转、自托管 Markdown 笔记、表格驱动测试框架、Google Drive 单向备份工具，以及面向 DeepSeek Harness 的 Cloudflare 远程访问插件。各项目相互独立，拥有各自的配置与文档。

## 版本

<!-- versions:start -->
| 项目 | 当前版本 |
| --- | --- |
| [EasyDrop](easydrop/) | `1.6.1` |
| [EasyNote](easynote/) | `1.7.2` |
| [EasyTest](easytest/) | `0.4.2` |
| [EasyGSync](easygsync/) | `1.2.6` |
| [EasyDSH](easydsh/) | `0.10.1` |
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

独立的 DeepSeek Harness（DSH）远程访问插件，通过 Cloudflare Tunnel + Access 将 DSH Web UI 发布到固定 HTTPS 域名，并在 Host 进程内把 Access 身份校验为 DSH owner 会话。

- **核心能力**：Cloudflare Tunnel/Access/DNS 一键配置、共享 Tunnel ingress 端口自动同步、Access JWT/JWKS 身份校验与 owner 会话、身份允许列表、专属设置页、DSH Credentials 安全存储、精确云端清理，以及 `dsh plugin` 安装/更新/卸载命令封装（`easydsh-update`、`easydsh-uninstall`）。
- **技术栈**：Node.js 22.19+、DSH `^0.3.0-rc.4`、Cloudflare Tunnel + Access API、本地 `cloudflared`、esbuild 预构建产物。
- **安装与运行**：使用 `dsh plugin --profile desktop add "github:chenpey/easy_suite#main&path:/easydsh"` 安装，再用 `dsh plugin --profile desktop exec easydsh-update`、`dsh plugin --profile desktop exec easydsh-uninstall --apply` 完成更新与完全卸载（含 Cloudflare 云端资源、profile 配置与 DSH Credentials 清理）；在 `easydsh` 目录运行 `npm ci --ignore-scripts && npm run check:dist && npm test` 验证。

详细说明见 [EasyDSH README](easydsh/README.md)。

## 运行环境

各项目命令在对应项目目录内执行：

- **EasyDrop / EasyNote**：Node.js 22+
- **EasyTest**：Python 3.12 / 3.13，推荐使用 `uv`
- **EasyGSync**：支持直接下载预编译单文件运行，源码构建需要 Go 1.26+
- **EasyDSH**：Node.js 22.19+、DSH `0.3.0-rc.4` 或兼容版本，远程运行时另需本机 `cloudflared`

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
