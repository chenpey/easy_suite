# Easy Remote

基于 **Cloudflare Tunnel + Cloudflare Access** 的本机远程访问工具，采用「共享内核 + 独立网关 / 插件适配器」分层架构：

- **独立网关（Coding Agent Harness）**：将本机 Coding Agent 封装为移动端优先的 PWA（支持多会话、审批与工具输入、流式输出、持久终端、文件浏览编辑与断线恢复）。当前内置 **`codex`** Harness（基于 Codex CLI `app-server`），后续可扩展其他 Harness。
- **DSH 插件适配器**：作为 DSH 插件（`dsh-easy-remote`），通过 Cloudflare Access JWT 将获准身份映射为 DSH `owner` 会话，并在设置页一键配置 Cloudflare 与托管本机 `cloudflared`。

> **安全提示**：通过 Easy Remote 登录的用户拥有对应宿主的完整权限（独立网关可读写工作区文件、执行命令与操作终端；DSH 适配器拥有 DSH owner 权限）。请仅允许完全信任的账号通过 Cloudflare Access，并妥善保管 Cloudflare Token 与宿主凭据。

> **适用边界**：内置 `codex` Harness 面向**非 OpenAI 官方订阅**场景（自定义模型提供商、第三方兼容 API 或自建网关）；使用 OpenAI 官方订阅请直接使用官方客户端。

## 架构

| 层 | 位置 | 职责 |
| :--- | :--- | :--- |
| 共享内核 | `src/core/` | Cloudflare API 一键配置与 ingress 同步、Access JWT 校验与 JWKS 缓存、文件锁、可执行文件查找、`cloudflared` 子进程环境、主机名/身份校验与错误类型 |
| 独立网关运行时 | `src/runtime/`、`bin/easyremote.js`、`web/shell/` | 通用 HTTP/SSE 网关、会话签名与鉴权、`cloudflared` 托管、凭据存储、日志、CLI，以及通用移动端外壳（终端、文件、通知、远程设置、诊断） |
| Coding Agent Harness | `src/harnesses/`、`web/codex/` | Harness 注册表与代理实现（当前内置 `codex`：app-server 桥接、会话/审批/Diff UI） |
| DSH 插件适配器 | `src/adapters/dsh/` | 独立 npm 包 `dsh-easy-remote`：DSH 鉴权 Provider、`PeerStore`、设置页与共享 `cloudflared` 生命周期 |
| Codex 插件市场 | `src/adapters/codex/` | OpenAI Codex 插件市场包（零常驻 MCP、自动拉取单文件二进制、注册开机常驻服务与可选桌面 Stop Hook） |

## 独立网关功能（`codex` Harness）

- **多会话与实时交互**：新建、并行运行、搜索、重命名、归档、删除、分叉、压缩上下文、回滚、代码审查与 Diff 查看；SSE 实时推送消息增量、命令输出、文件变更、计划与用量；支持审批卡、工具提问、MCP elicitation 与浏览器通知/提示音。
- **输入与排队**：支持 `Ctrl/Cmd+Enter` 发送、运行中引导（steer）、中断、排队消息管理（增/改/前移/立即执行/删）以及图片/音频附件上传。
- **终端与文件**：服务端持久化 PTY 终端（支持手机宽度自适应与控制键，刷新/重连可接回）；工作区文件浏览、搜索、文本编辑保存与图片预览。
- **移动端精简设置**：仅保留高频项——**远程访问**、**通知与提醒**、**关于与诊断**（重启 Harness、通道与服务状态、高级原始 RPC 调试）；低频的本机配置与插件管理留在桌面端完成。
- **断线恢复与 PWA**：单 `app-server` 连接多端复用，按需缓存最近 30 个会话，刷新、SSE 重连或 Harness 重启后自动重同步会话与待处理审批；支持添加到主屏幕与离线兜底页。

## 环境要求与启动

- Node.js **≥ 22.19**
- 已安装对应 Harness 二进制（如 Codex CLI，确保 `codex app-server` 可用）
- 公网访问需安装 `cloudflared`（macOS：`brew install cloudflared`；其他平台见 [cloudflared Releases](https://github.com/cloudflare/cloudflared/releases)）

二进制查找顺序：`harness.binaryPath`（旧配置 `codexPath` 读取时自动迁移）→ `PATH` → `~/.local/bin` → `~/.pi/agent/bin`；`cloudflared` 额外检查 `/opt/homebrew/bin` 与 `/usr/local/bin`。

```sh
node ./bin/easyremote.js start                         # 前台启动（默认 127.0.0.1:4780，harness=codex）
node ./bin/easyremote.js start --port 4780 --harness codex --daemon
node ./bin/easyremote.js service install               # 注册并启动开机自启常驻服务（launchd / systemd）
node ./bin/easyremote.js service status                # 查看常驻服务状态
node ./bin/easyremote.js service uninstall             # 卸载常驻服务
node ./bin/easyremote.js status                        # 查看服务、Tunnel 与 Harness 状态
node ./bin/easyremote.js stop                          # 停止后台服务
node ./bin/easyremote.js doctor                        # 检查环境、配置与依赖
node ./bin/easyremote.js version
```

状态目录默认为 `~/.easyremote`（可用 `EASYREMOTE_HOME` 覆盖），存放配置、会话密钥与上传附件；配置原子写入，密钥与凭据文件权限 `0600`，日志按 10 MB × 3 轮转，上传附件 14 天后自动清理。

## 手机远程访问配置

### 1. 准备 Cloudflare

1. 将域名托管到 Cloudflare，并在 **Zero Trust → Settings → Authentication → Login methods** 至少启用一种登录方式。
2. 在 **My Profile → API Tokens → Create Custom Token** 创建新版 User API Token（`cfut_` 开头），授予最小权限：

| 作用域 | 权限 | 用途 |
| :--- | :--- | :--- |
| Account | Cloudflare Tunnel — Edit | 创建/复用 Tunnel、同步 ingress、读取 Tunnel Token |
| Account | Access: Apps and Policies — Edit | 创建/复用 Access 应用与 Allow 策略 |
| Account | Access: Organizations, Identity Providers, and Groups — Read | 读取 Zero Trust 团队域 |
| User | User Details — Read | 未手填允许身份时读取账号邮箱 |
| Zone | Zone — Read | 解析目标域名的 Zone |
| Zone | DNS — Edit | 创建/更新指向 Tunnel 的 CNAME |

### 2. 一键配置并启用

在本机打开 `http://127.0.0.1:4780` → **设置 → 远程访问**：

1. 粘贴 Cloudflare API Token，填写公网主机名（如 `codex.example.com`）与可选允许身份（邮箱、`@域名` 或 `sub:<subject>`，留空默认账号邮箱）。
2. 点击 **自动配置并启用**。系统会自动创建/复用名为 `easyremote` 的共享 Tunnel、Access 应用、DNS CNAME 并启动托管的 `cloudflared`（已有同名 DNS 指向其他目标时会报错中止，不覆盖）。
3. 手机访问 `https://<公网主机名>`，经 Cloudflare Access 登录即可使用。

### 3. 安全与日常管理

- **凭据存储**：API Token 与 Tunnel Token 保存在 macOS 钥匙串（服务名 `easyremote`），其他平台保存在 `0600` 的 `credentials.json`，不入 `config.json` 与日志。
- **公网只读设置**：公网下 `/api/setup/*` 不可写，远程访问配置仅允许在本机 `127.0.0.1` 修改；设置页支持退出当前设备或吊销全部已登录设备。
- **端口与 Harness 变更**：启动时传入不同 `--port` 会自动同步 Tunnel ingress；运行中修改端口或切换 Harness 仅保存配置，重启服务后生效。可在 **设置 → 关于与诊断** 中重启当前 Harness。
- **访问与资源上限**：文件接口仅允许访问上传目录、已登记工作区与用户浏览过的目录；上传上限 20 MB（最多 4 并发、120 秒超时），图片预览上限 15 MB，文本编辑上限 1 MB，终端缓冲每实例约 2 MB，SSE 最多 32 并发。

## 插件适配器（DSH & Codex）

DSH 插件与 Codex 插件并列在 `src/adapters/` 下，共用 `src/core/` 与同一个名为 `easyremote` 的 Cloudflare Tunnel；同机同时运行时通过 `src/core/cloudflared-lease.js` 协调，**仅启动唯一一个 `cloudflared` 进程**（主进程退出时另一端自动接管）。

- **DSH 插件**：在 DSH **Plugins → 添加插件** 中粘贴 `github:chenpey/easy_suite#main&path:/easyremote/src/adapters/dsh`（详见 [DSH 适配器 README](src/adapters/dsh/README.md)）。
- **Codex 插件**：在 Codex Desktop **设置 → 插件 → 添加插件市场** 中填来源 `chenpey/easy_suite`、Git 引用 `main`、稀疏路径 `easyremote/src/adapters/codex`（详见 [Codex 插件 README](src/adapters/codex/README.md)）。

## 开发与测试

```sh
npm test                 # 独立网关与核心单测（含 DSH dist 一致性校验）
npm run build:dsh        # 构建 DSH 插件 dist/（修改 src/core/ 后需重新执行）
npm run build:binary     # 构建免 Node.js 单文件二进制（自动优先 Bun，回退 Node SEA）
npm run test:dsh         # DSH 插件单测（需先在 src/adapters/dsh 安装 devDependencies）
```

独立网关运行时零第三方依赖；修改 `src/core/` 后需重新执行 `npm run build:dsh` 同步插件产物。

发布时先在仓库根目录执行 `node scripts/version.mjs bump easyremote minor`（或 `patch` / `major`），推送 `easyremote-v<版本>` 标签后由父仓库 `.github/workflows/easyremote-release.yml` 构建四平台单文件二进制与 `.sha256` 并发布 GitHub Release。

## 许可

MIT License，详见 [LICENSE](LICENSE)。非 OpenAI 或 Cloudflare 官方产品。
