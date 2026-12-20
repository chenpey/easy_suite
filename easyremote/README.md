# Easy Remote 通用远程访问

Easy Remote 是一套共享 **Cloudflare Tunnel + Cloudflare Access** 内核的远程访问项目，目前适配两个宿主，并保留各自独立的入口：

- **CodeX 适配器**：把本机 Codex CLI 的 `app-server` 协议封装成移动端优先的 Web 应用。手机浏览器打开后可以创建和切换多个并行会话、处理审批与工具输入、查看流式输出、管理文件与终端，刷新或断线后自动重连并恢复会话状态。
- **DSH 适配器**：作为 DSH 插件，通过 Cloudflare Access JWT 把获准身份映射为 DSH `owner` 会话，并在设置页一键配置 Cloudflare 与托管本机 `cloudflared`。

> **安全提示**：通过 Easy Remote 登录的用户拥有对应宿主的完整操作能力。CodeX 适配器可读写工作区文件、执行命令、操作终端并修改配置与账户；DSH 适配器会获得 DSH owner 权限。请只允许完全信任的本人或账号通过 Cloudflare Access，并妥善保护 Cloudflare API Token、Tunnel Token 与宿主登录凭据。

> **适用边界**：CodeX 适配器服务于**非 OpenAI 官方订阅**的场景，例如自定义模型提供商、兼容 OpenAI API 的第三方服务或自建网关。如果你直接使用 OpenAI 官方订阅，应使用 OpenAI 官方的 Remote（手机客户端）；Easy Remote 的 CodeX 适配器不是官方 Remote 的替代品。

## 架构

| 层 | 位置 | 职责 |
| :--- | :--- | :--- |
| 共享内核 | `src/core/` | Cloudflare API 一键配置与 ingress 同步、Access JWT 校验与 JWKS 缓存、`cloudflared` 进程托管、主机名/身份校验、会话签名与日志 |
| CodeX 适配器 | `src/adapters/codex/`、`src/cli.js`、`bin/easyremote.js`、`web/` | Codex app-server 桥接、多会话 HTTP/SSE 网关、PTY/文件/设置 UI 与 CLI |
| DSH 适配器 | `src/adapters/dsh/` | 独立 npm 包 `dsh-easy-remote`：DSH 鉴权 Provider、`PeerStore`、设置页组件与 `cloudflared` 生命周期 |

## CodeX 适配器功能

- **会话**：新建、并行运行多个会话、搜索、重命名、归档、删除、分叉、压缩上下文、回滚、发起代码审查、查看 Diff 与轮次时间线。
- **实时交互**：SSE 推送消息增量、命令输出、文件变更、计划、用量；支持审批卡、命令/文件/额外权限审批、工具提问（单选与自由输入）、MCP elicitation 表单与 OAuth 链接；审批与任务完成可触发浏览器通知、提示音和标题闪烁。
- **输入与附件**：文本、Ctrl/Cmd+Enter 发送、运行中 steer 当前轮次、中断、排队消息（新增/编辑/前移/立即处理/删除）、图片与音频附件上传。
- **终端与文件**：持久 PTY 终端（手机宽度自适应）、常用控制键、文件浏览、快速搜索、文本编辑保存、大文件与未保存离开提示、图片预览；终端列表和环形输出缓冲保存在服务端，刷新或重连后可接回已有终端，shell 自动探测 `$SHELL` / `/bin/bash` / Windows `%COMSPEC%` 或 PowerShell。
- **代码与 Diff 阅读**：消息区代码块与 Diff 支持一键复制，代码块提供轻量语法高亮。
- **Codex 设置**：账户状态与额度、ChatGPT 浏览器/设备码登录、API Key 登录、模型与提供商、`config.toml` 常用项与任意 `keyPath` 写入、MCP 服务器、技能开关、插件安装/卸载、钩子、项目。
- **多端与断线恢复**：一个 app-server 连接复用给多个浏览器；每个会话按需订阅并缓存最近 30 个线程，后台线程有新事件时标记为过期并在切回时自动对齐；刷新页面、SSE 重连或 app-server 重启后自动同步会话、待处理审批与队列状态。
- **PWA 入口**：可添加到手机主屏幕，界面适配安全区与深浅色；Service Worker 缓存应用壳资源（缓存名按 Web 资源版本自动隔离）并在断网导航时显示离线页。

Codex 协议的新方法可以通过桥接层原样透传；「设置 → 关于与诊断 → 高级」也提供直接调用 app-server 方法的入口。需要专门流式交互界面的实验性能力（例如实时语音）暂无专用 UI。

## 环境要求

- Node.js **≥ 22.19**
- 本机已安装可用的 **Codex CLI**（`codex app-server` 可用）
- 公网访问另需本机安装 `cloudflared`：
  - macOS：`brew install cloudflared`
  - 其他平台：从 [cloudflared Releases](https://github.com/cloudflare/cloudflared/releases) 安装

Easy Remote 会按以下顺序查找 `codex`：配置的 `codexPath` → `PATH` → `~/.local/bin` → `~/.pi/agent/bin`；`cloudflared` 还会检查 `/opt/homebrew/bin` 与 `/usr/local/bin`。也可以在设置页填写绝对路径。

## 启动（CodeX 适配器）

在项目目录执行：

```sh
node ./bin/easyremote.js start
```

默认监听 `http://127.0.0.1:4780`。常用命令：

```sh
node ./bin/easyremote.js start --port 4780
node ./bin/easyremote.js start --daemon
node ./bin/easyremote.js status
node ./bin/easyremote.js stop
node ./bin/easyremote.js doctor
node ./bin/easyremote.js version
```

状态目录默认为 `~/.easyremote`，可用 `EASYREMOTE_HOME` 覆盖；配置、会话签名密钥与上传附件都保存在这里。配置写入为原子替换，密钥与凭据文件权限为 `0600`。`status` 会显示 Tunnel 与 Bridge 的连接阶段和最近错误；日志默认按 10 MB × 3 份轮转，上传附件超过 14 天会自动清理。

## DSH 适配器

DSH 适配器是 `src/adapters/dsh/` 下的独立包 `dsh-easy-remote`，与 CodeX 适配器共用 `src/core/`，但使用 DSH 自己的插件入口：

- 在 DSH **Plugins → 添加插件** 中粘贴 `github:chenpey/easy_suite#main&path:/easyremote/src/adapters/dsh` 安装。
- 插件设置页只提供基础操作：公网主机名、Cloudflare API Token、启用/停用开关、保存/重置、清除已保存的 Token、「自动配置并启用」与「停用并清理」。`tunnelMode`、`tunnelId`、`credentialsFile`、`cloudflaredPath`、`allowedIdentities`、`clockSkewSeconds` 等高级字段不在设置页提供，请通过配置文件或后端 API 配置；`teamDomain` 与 `audience` 由一键配置写入。
- 未填写且未保存 API Token 时，页面会在本地提示先粘贴 Token，不会向服务端发送空配置请求；经 Cloudflare 或非回环地址访问设置页时仅可查看，修改仍需在本机 `localOrigin` 进行。
- 两个适配器共用同一个名为 `easyremote` 的 Tunnel（需使用同一个 Cloudflare 账号，并在同一台本机运行）；每个公网主机名仍各自拥有 Access 应用、Allow 策略与 DNS CNAME，并分别维护该 Tunnel 中自己的 ingress 规则。
- 设置页「停用并清理」默认只停用远程访问并清除本地保存的凭据、保留云端资源；只有显式勾选同时删除云端资源时，才会删除当前主机名对应的 Access 应用、DNS CNAME 与 ingress 规则（共享 Tunnel 始终保留）。
- 本地开发：`cd src/adapters/dsh && npm install && npm run build && npm test`。构建会把共享内核打进 `dist/`。

详见 [DSH 适配器 README](src/adapters/dsh/README.md)。

## 手机远程访问（CodeX 适配器）

### 1. 准备 Cloudflare

1. 将你的根域名托管到 Cloudflare，并确保 **Zero Trust → Settings → Authentication → Login methods** 至少启用一种登录方式（如 One-time PIN、Google 或 GitHub）。
2. 在 **My Profile → API Tokens → Create Custom Token** 创建 User API Token，授予以下最小权限：

| 作用域 | 权限 | 用途 |
| :--- | :--- | :--- |
| Account | Cloudflare Tunnel — Edit | 创建/复用 Tunnel、同步 ingress、读取 Tunnel Token |
| Account | Access: Apps and Policies — Edit | 创建/复用 Access 应用与 Allow 策略 |
| Account | Access: Organizations, Identity Providers, and Groups — Read | 读取 Zero Trust 团队域 |
| User | User Details — Read | 未手填允许身份时读取账号邮箱 |
| Zone | Zone — Read | 解析目标域名的 Zone |
| Zone | DNS — Edit | 创建/更新指向 Tunnel 的 CNAME |

Token 应以 `cfut_` 开头（新版 User API Token），不要粘贴 `cfat_` Account Token、`cfk_` Global API Key 或 `cfoat_` OAuth Token。

### 2. 一键配置并启用

在电脑上打开 `http://127.0.0.1:4780`，进入 **设置 → 远程访问**：

1. 粘贴 Cloudflare API Token。
2. 填写公网主机名（例如 `codex.example.com`）。
3. 可选填写允许的身份（每行一个完整邮箱、`@域名` 或 `sub:<subject>`）；留空时使用 Cloudflare 账号邮箱。
4. 点击 **自动配置并启用**。

Easy Remote 会读取 Zero Trust 团队域，查找或创建 `self_hosted` Access 应用与 Allow 策略，查找或创建名为 `easyremote` 的共享 Tunnel 并写入该主机名的本机 ingress，再创建或更新该主机名的 CNAME，最后保存配置并启动托管的本机 `cloudflared`（带 `--no-autoupdate`）。CodeX 与 DSH 适配器配置到同一个 Cloudflare 账号时复用同一个 Tunnel，但 Access 应用与 DNS 记录按公网主机名各自独立；两个适配器需要在本机分别运行自己的服务与 `cloudflared` 进程。

- 已有的同主机名 Access 应用、同名 Tunnel 与指向该 Tunnel 的 CNAME 会复用；同名 DNS 指向其他目标会报错中止，不覆盖。
- API Token 与自动生成的 Tunnel Token 保存在 macOS 钥匙串（服务名 `easyremote`）；其他平台保存为状态目录下 `0600` 的 `credentials.json`，不会写入 `config.json`，也不会出现在状态接口或日志中。
- 点击 **自动配置并启用** 成功后即已保存并启用；页面底部 **保存并应用** 用于手动修改、暂停或恢复远程访问。

完成后手机访问 `https://<公网主机名>`，经 Cloudflare Access 登录即可进入。Cloudflare 边缘会终止 TLS，只有 Access 放行的身份能访问；Easy Remote 还会校验 Access JWT 与允许身份列表，并签发 30 天有效的 `HttpOnly; Secure; SameSite=Lax` 会话 Cookie。

### 3. 日常管理

- **公网只读设置**：公网访问下 `/api/setup/*` 被拒绝，远程访问配置只能在电脑本机 `127.0.0.1` 页面修改；Codex 会话与操作在公网仍可正常使用。
- **登出与吊销**：设置页可退出当前设备（`/api/logout`）或吊销所有已登录设备（轮换 session-secret，旧 Cookie 立即失效）。会话 Cookie 绑定当前公网主机名与 Access audience，每次请求都会重新校验允许身份列表。
- **写请求防护**：`/api/*` 写接口拒绝 `Sec-Fetch-Site: cross-site`；缺少 Origin 时必须携带 `X-Requested-With: easyremote`。前端写请求均已携带该头。
- **暂停/恢复**：取消勾选「启用远程访问」并保存即可停止 `cloudflared`；重新勾选并保存恢复。
- **清除凭据**：可在远程访问页的「凭据」区域清除 API Token；Tunnel Token 需先暂停远程访问再清除。
- **端口变化**：启动时如果使用了不同的 `--port`，Easy Remote 会在启动 `cloudflared` 前用已保存的 API Token 自动同步 Tunnel ingress 到当前回环端口。运行中修改端口只保存配置、不隐式重启监听；保存设置后若端口发生变化，页面会提示需重启 Easy Remote 生效。
- **重启 Codex**：设置 → 关于与诊断中可以重启 `codex app-server`；运行中的轮次会中断，页面会自动重连并重新订阅已打开的会话。
- **文件访问边界**：`/api/file` 与 `/api/stat` 仅允许读取 `~/.easyremote/uploads/`、已登记的 Codex 工作区目录以及用户通过文件浏览器主动浏览后登记的目录（realpath 前缀校验）；图片预览以流式响应返回并带 `Cross-Origin-Resource-Policy: same-origin`。
- **上传与 SSE 限制**：附件以原始二进制流上传（`X-File-Name` 头，20 MB 上限），最多 4 个并发上传、单次上传 120 秒超时，请求期间不整包驻留内存；SSE 最多 32 个并发客户端，慢客户端写缓冲超过 256 KB 会被断开并在重连后重新同步。

## 多会话与断线恢复

- 会话列表与每个会话的时间线、审批、计划、队列和用量按会话分别缓存；切换会话不会中断其他会话。
- 页面通过 `/api/events` 订阅 SSE 事件流，浏览器会按 `retry` 自动重连；重新连上后会收到当前待处理请求与服务端状态。
- 打开会话时会调用 `thread/resume`（空会话允许失败）并读取 `thread/read` 权威快照；app-server 重启后，桥接层会重新订阅之前打开过的会话。
- 刷新页面不会丢失服务端的运行状态或审批请求；待处理审批在回答前会一直保留，回答后广播 `serverRequestResolved`。

## 开发与测试

```sh
npm test                 # CodeX 适配器：配置、会话签名、桥接审批、远程设置、网关
npm run test:dsh         # DSH 适配器单测（先在 src/adapters/dsh 安装 devDependencies）
npm run build:dsh        # 构建 DSH 插件 dist/
node ./bin/easyremote.js doctor
```

CodeX 适配器运行时无第三方依赖；DSH 适配器仅在开发/构建时需要 `@deepseek-ai/schemastery`、`esbuild` 与 `ws`。`npm test` 会校验 DSH `dist/` 与 `src/` 是否一致（未安装 DSH devDependencies 时跳过该校验），修改共享内核后请重新执行 `npm run build:dsh`。真实协议与浏览器验证可使用隔离的 `CODEX_HOME` 启动服务，避免触碰日常 Codex 数据；本机回环监听在受限沙箱中需要相应权限，网关测试在无法监听时会自动跳过，可在允许监听的环境执行 `node --test test/gateway.test.mjs` 完整验证。

## 已知边界

- 上传附件上限 20 MB、最多 4 个并发上传、单次上传 120 秒超时；图片预览上限 15 MB；文本编辑上限 1 MB。
- 不负责自动下载或升级 `cloudflared` 与 Codex CLI。
- Service Worker 只缓存应用壳资源并在断网导航时显示离线页，不缓存 API、SSE 或会话内容；断网恢复后刷新会重新同步会话。
- Service Worker 的缓存名由网关按当前版本与 `web/` 资源内容自动生成（`easyremote-<hash>`），无需手动改 `web/sw.js` 的版本号；安装与激活时会校验资源类型并清理旧版本缓存，避免跨版本混用 HTML 与脚本。
- 终端输出环形缓冲每终端保留约 2 MB，超出后较早输出会被裁剪并标记 `truncated`。
- Cloudflare 一键配置依赖你提供的有效 Token 与域名；仓库测试不会访问真实 Cloudflare API，首次使用请在真实账号上核对生成的 Access 应用、Tunnel 与 DNS 记录。
- Codex 协议的部分实验性能力没有专用 UI，可通过高级 RPC 调用；需要浏览器端持续流式订阅的实验能力不等同于完整产品化支持。

## 许可

MIT License，详见 [LICENSE](LICENSE)。非 OpenAI 或 Cloudflare 官方产品。
