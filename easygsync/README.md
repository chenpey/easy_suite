# gsync

`gsync` 是一款跨平台（macOS / Linux / Windows）的 Google Drive 单向安全备份工具。采用纯 Go（`CGO_ENABLED=0`）单文件分发，提供 `archive`（`.tar.zst` 滚动快照）与 `sync`（文件级增量上传）两种备份策略。

本目录为独立 Go 模块 `github.com/chenpey/easy_suite/easygsync`，详细架构与契约见 [`docs/design.md`](docs/design.md) 与 [`spec.md`](spec.md)（均为 v1 冻结历史设计稿，当前行为以本 README 与代码为准）。

## 核心特性

- **本地只读隔离**：所有扫描与打包流程仅以只读方式访问 `local_dir`；配置、状态库、锁文件、凭据、暂存目录与排障日志统一存放在 OS 标准用户目录。
- **云端安全防护**：支持演习模式（`--dry-run`）；云端清理统一移入 Google Drive 回收站（30 天内可随时恢复）；`sync` 镜像模式启用数量与比例双阈值熔断保护；数据恢复直接通过 Google Drive 网页版按需下载。
- **高可靠传输**：基于 Drive v3 Resumable 协议分片上传，支持断点续传、流式 MD5 端到端校验、脏读检测与指数退避重试。
- **最小权限鉴权**：仅申请 `https://www.googleapis.com/auth/drive.file` 权限，通过回环 `127.0.0.1` + PKCE `S256` 完成授权；凭证优先存入系统原生钥匙串，无头环境自动使用 Argon2id + AES-256-GCM 加密文件（`token.enc`）。
- **可观测排障日志**：结构化日志经自动脱敏后同步写入 `stderr` 与 `<数据目录>/logs/gsync.log`，按 5 MiB × 3 份自动轮转，每条记录携带 `pid=` 便于按进程检索。

## 安装

### 一键安装

**macOS（Apple Silicon）与 Linux（amd64 / arm64）**：

```sh
curl -fsSL https://github.com/chenpey/easy_suite/releases/latest/download/install.sh | sh
```

**Windows（amd64，支持 PowerShell 5.1 与 PowerShell 7）**：

```powershell
irm https://github.com/chenpey/easy_suite/releases/latest/download/install.ps1 | iex
```

一键安装脚本会完成以下操作：
1. 下载对应平台二进制并校验 `SHA256SUMS.txt`（macOS 自动移除隔离属性）。
2. 将二进制安装至 `~/.gsync/bin/gsync`（Windows 为 `%USERPROFILE%\.gsync\bin\gsync.exe`），并在同一隐藏目录下生成初始 `config.toml`。
3. 若检测到已注册的后台服务（macOS LaunchAgent / Linux `systemd --user`），自动用新二进制替换并重启该服务；尚未安装服务时保持可选，不主动注册。
4. 幂等配置用户 `PATH` 及 `GSYNC_CONFIG_DIR` / `GSYNC_DATA_DIR`（macOS/Linux 写入对应 shell profile，Windows 写入 `HKCU\Environment`），新开终端即可全局使用 `gsync`。

再次执行安装脚本可原地升级二进制并同步更新已安装的后台服务，保留已有的 `config.toml`、`credentials.json` 与 `state.db`。支持通过环境变量自定义行为：

- `GSYNC_HOME`：自定义安装与数据根目录（默认 `~/.gsync` 或 `%USERPROFILE%\.gsync`）
- `GSYNC_VERSION`：指定安装版本标签（默认 `latest`）
- `GSYNC_NO_PROFILE=1`：跳过 `PATH` 与环境变量写入

### 手动安装

从 [GitHub Releases](https://github.com/chenpey/easy_suite/releases) 下载对应平台产物与 `SHA256SUMS.txt` 校验后放入 `PATH` 目录即可。macOS 示例：

```sh
cd ~/Downloads
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
chmod +x gsync-darwin-arm64
xattr -d com.apple.quarantine gsync-darwin-arm64 2>/dev/null || true
sudo mv gsync-darwin-arm64 /usr/local/bin/gsync
```

## 快速开始

```sh
# 一键安装默认使用 ~/.gsync；手动安装请替换为对应平台的配置目录
GSYNC_HOME="${GSYNC_HOME:-$HOME/.gsync}"

# 1. 可选：官方发布包已内置 OAuth 客户端凭据，可直接登录；
#    如需使用自己的 Google Cloud Console 桌面应用凭据，则覆盖为对应 JSON
cp ~/Downloads/client_secret_*.json "$GSYNC_HOME/credentials.json"

# 2. 配置备份任务：在终端执行交互式引导（已有占位配置时会先询问是否覆盖），
#    或直接用参数生成；也可手动编辑 "$GSYNC_HOME/config.toml"
gsync init
# 例：gsync init --local-dir "$HOME/Documents/Work" --remote-dir /Backups/Work --strategy sync

# 3. 浏览器完成一次 OAuth2 授权
gsync login

# 4. 先演习确认计划，再执行正式备份
gsync run --dry-run
gsync run
```

## 命令与退出码

### 常用命令

| 命令 | 说明 |
| --- | --- |
| `gsync init [flags]` | 交互式引导或按参数生成 `config.toml`（无终端时写入最小模板）；支持 `--local-dir`、`--remote-dir`、`--name`、`--strategy`、`--interval-minutes`、`--window`、`--exclude`、`--delete-extra`、`--keep-versions`、`--force` |
| `gsync login` | 启动本地回环 + PKCE `S256` 授权，打印授权 URL 并打开浏览器，保存凭证 |
| `gsync logout` | 向 Google `/revoke` 吊销云端刷新令牌，并清理本地钥匙串与 `token.enc` |
| `gsync run [--job <name>] [--dry-run]` | 立即执行一次备份任务（可按名称筛选单个 Job 或开启演习模式） |
| `gsync daemon [--dry-run]` | 按配置周期与时间窗常驻调度，统一适配交互终端与各平台系统服务 |
| `gsync status` | 离线只读查看版本号、登录状态、配置/数据/日志/锁路径及各 Job 统计 |
| `gsync service install` | 校验配置后注册并启动用户级后台服务（macOS LaunchAgent / Linux `systemd --user`）；若服务已存在则先停止并替换旧注册，可直接用于升级服务 |
| `gsync service uninstall` | 停止并卸载系统后台服务（幂等：已卸载或 plist/unit 丢失但任务仍加载时也会按 label 清理），保留配置文件、状态库与凭证 |

### 退出码

| 退出码 | 含义 | 说明 |
| --- | --- | --- |
| `0` | 成功 | 命令正常完成；`daemon` 收到信号优雅退出；`dry-run` 正常完成 |
| `1` | 运行时错误 | 网络/IO 重试耗尽、状态库异常或服务操作失败 |
| `2` | 配置或参数错误 | `config.toml` 校验未通过、未知 `--job` 或无效参数 |
| `3` | 熔断触发 | `sync` 计划删除数或比例达到安全阈值，中止写入保护云端数据 |
| `4` | 认证或凭证错误 | 未登录、令牌失效、无头环境缺少 `GSYNC_MASTER_KEY`，或 OAuth 客户端所在 Google Cloud 项目未启用 Google Drive API（`403 accessNotConfigured`） |
| `6` | 进程锁冲突 | 已有另一个 `gsync` 备份进程正在运行，本次安全跳过 |
| `130` / `143` | 信号中断 | 收到 `SIGINT`(130) / `SIGTERM`(143)，完成当前分片断点落盘后安全退出 |

多 Job 并行汇总优先级为 `130/143` > `4` > `3` > `1` > `0`。

## 配置说明（`config.toml`）

推荐用 `gsync init` 生成配置：在终端不带参数运行时进入交互式引导，依次询问轮询间隔、可选时间窗和每个备份任务；也可以直接用参数生成，无需手写 TOML：

```sh
gsync init --local-dir ~/Documents/Work --remote-dir /Backups/Work --strategy sync
gsync init --local-dir /data/kline --remote-dir /Backups/Kline --strategy archive \
  --window 22:00-06:00 --keep-versions 14
```

`--window` 可重复（`HH:MM-HH:MM`，留空表示全天允许）；`--strategy` 为 `sync`（默认）或 `archive`。已存在 `config.toml` 时默认拒绝覆盖，交互模式会先询问确认，非交互场景需显式加 `--force`；无终端且不带参数（一键安装脚本）时写入一份最小模板。

最小可用配置如下，其余字段全部有安全默认值，无需填写：

```toml
[schedule]
interval_minutes = 30

[[jobs]]
name = "docs-backup"
local_dir = "/Users/me/Documents/Work"
remote_dir = "/Backups/Work"
strategy = "sync"
exclude = ["*.log"]
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `schedule.interval_minutes` | int | `30` | 轮询间隔（`1`–`10080` 分钟） |
| `schedule.allowed_windows` | 数组 | 空（全天允许） | 允许同步的时间段，支持跨夜区间（`start > end`），两端包含；可由 `gsync init --window` 配置 |
| `schedule.allowed_windows[].start` / `.end` | string | 必填 | 24 小时制 `HH:MM`（`00:00`–`23:59`） |
| `jobs` | 数组 | 必填 | 至少配置 1 个 Job，`name` 全局唯一 |
| `jobs[].name` | string | 必填 | 1–64 字符，允许 `[A-Za-z0-9._-]` |
| `jobs[].enabled` | bool | `true` | 是否启用该任务 |
| `jobs[].local_dir` | string | 必填 | 本地绝对路径（支持 POSIX 与 Windows 盘符/UNC 路径） |
| `jobs[].remote_dir` | string | 必填 | 云端路径，以 `/` 开头（`/` 表示 My Drive 根目录） |
| `jobs[].strategy` | string | 必填 | `archive`（打包快照）或 `sync`（文件级增量） |
| `jobs[].exclude` | 数组 | 空 | Glob 忽略规则（支持 `*`、`?`、`[...]`、`**`），内置忽略 `.DS_Store`、`Thumbs.db`、`desktop.ini` |
| `jobs[].archive_options.keep_versions` | int | `14` | 云端滚动保留版本数（`0` 表示全部保留） |
| `jobs[].sync_options.delete_extra` | bool | `false` | `false` 仅增不删，`true` 开启受熔断保护的单向镜像 |

以下可选高级字段一般无需设置（`gsync init` 不会生成，省略即使用默认值）：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `security.dry_run` | bool | `false` | 全局演习模式开关，与 `--dry-run` 取逻辑或 |
| `security.max_delete_count` | int | `20` | 单次最大删除文件数阈值（`0` 表示按比例控制） |
| `security.max_delete_ratio` | float | `0.10` | 单次最大删除比例阈值（`[0, 1]`） |
| `security.chunk_size_mb` | float | `8` | 分片大小（`(0, 256]` 且为 256KiB 整数倍） |
| `security.max_concurrent_uploads` | int | `4` | `sync` 策略的跨文件并发上传数（`1`–`16`），默认与 rclone `--transfers 4`、restic 5 连接相当；`1` 恢复串行，多文件场景可提升吞吐，单文件仍按分片顺序上传并保留断点续传与 MD5 校验 |

> 云端删除始终移入回收站（30 天可恢复），不支持永久删除。旧版本生成的 `version`、`security.soft_delete`、`jobs[].archive_options.format` 字段已从配置契约中移除，但旧文件仍可读取（仅接受历史上的合法值 `1` / `true` / `tar.zst`），新模板与文档不再出现。

### 环境变量

- `GSYNC_CONFIG_DIR`：覆盖配置目录路径
- `GSYNC_DATA_DIR`：覆盖数据与日志目录路径
- `GSYNC_LOG_LEVEL`：日志级别（`debug` / `info` / `warn` / `error`，默认 `info`）
- `GSYNC_MASTER_KEY`：无头环境下加解密 `token.enc` 的主密码

## 平台目录与后台运行

### 标准目录映射

| 平台 | 配置目录（`config.toml`、`credentials.json`） | 数据目录（`state.db`、`sync.lock`、`token.enc`、`tmp/`、`logs/gsync.log`） |
| --- | --- | --- |
| macOS | `~/Library/Application Support/gsync` | 同左 |
| Linux | `$XDG_CONFIG_HOME/gsync`（默认 `~/.config/gsync`） | `$XDG_DATA_HOME/gsync`（默认 `~/.local/share/gsync`） |
| Windows | `%APPDATA%\gsync` | `%LOCALAPPDATA%\gsync` |

设置 `GSYNC_CONFIG_DIR` / `GSYNC_DATA_DIR` 时优先使用环境变量指定路径；一键安装默认统一指向 `~/.gsync`（Windows 为 `%USERPROFILE%\.gsync`）。

### 后台自启

- **macOS**：执行 `gsync service install` 注册为当前用户的 LaunchAgent。升级二进制后可重新执行 `gsync service install`（或重跑一键安装脚本）原子替换并重启服务；即使 plist 已丢失但 launchd 任务仍加载，也会按 label 清理后重新注册。
- **Linux**：执行 `gsync service install` 注册为 `systemd --user` 服务；如需开机未登录时自启，执行 `loginctl enable-linger $USER`，无头环境可在 systemd unit 环境文件中配置 `GSYNC_MASTER_KEY`。如需崩溃自愈，可在 unit 中添加 `Restart=on-failure`。升级二进制后同样可重跑 `gsync service install` 或一键安装脚本刷新服务。
- **Windows**：推荐使用任务计划程序以当前用户会话登录自启（可正常访问用户配置与 Credential Manager）：
  ```powershell
  schtasks /Create /TN "gsync" /TR "\"%USERPROFILE%\.gsync\bin\gsync.exe\" daemon" /SC ONLOGON /RL LIMITED
  ```
  也可在管理员终端以当前用户账户注册 Windows 服务：`sc create gsync binPath= "\"<path>\" daemon" obj= "<DOMAIN>\<User>"`。
- **手动后台运行**：将标准输出与错误重定向至日志文件或 `/dev/null`，例如：
  ```sh
  gsync daemon </dev/null >>"$HOME/.gsync/daemon.out" 2>&1 &
  ```

## 日志与排障

- 运行与错误日志自动脱敏后同步输出到 `stderr` 与 `<数据目录>/logs/gsync.log`（可通过 `gsync status` 的 `log file:` 行查看精确路径）。
- 日志采用纯文本格式，支持直接 `tail -f` / `grep` 查看；单文件达到 5 MiB 自动轮转为 `gsync.log.1` ~ `gsync.log.3`（总上限约 20 MiB），Unix 下目录权限 `0700`、日志文件与轮转锁权限 `0600`。
- macOS 后台服务的 launchd `stdout` / `stderr` 捕获文件也位于 `<数据目录>/logs/`（`gsync.out.log`、`gsync.err.log`），不参与 `gsync.log` 的轮转；清理日志时请删除文件并保留 `logs/` 目录，launchd 启动服务时需要它存在。
- 需要详细排障信息时，设置 `GSYNC_LOG_LEVEL=debug` 运行即可；清理历史日志只需删除 `<数据目录>/logs/` 下的日志文件。
- 若报 `HTTP 403 (accessNotConfigured)`，说明当前 `credentials.json`（或内置凭据）所在的 Google Cloud 项目未启用 **Google Drive API**：按报错消息中的链接在 Cloud Console 启用后等待几分钟重试即可。
- 仅申请 `drive.file` 权限时，Drive 会以 `404` 拒绝 `GET /files/root`，gsync 会自动回退到 `root` 别名作为 My Drive 根目录锚点（仅能识别由本应用创建的目录与文件）。

## 从源码构建

需要 Go 1.26+（无 CGO 依赖）：

```sh
make build       # 编译本机产物 bin/gsync（自动注入版本信息）
make build-all   # 交叉编译 dist/ 下全部 4 个平台产物
make test        # 运行带竞态检测的测试（go test -race -count=1 ./...）
make test-norace # 在无 race 支持的环境中运行单元测试
make lint        # 运行 gofmt 与 go vet 检查
make clean       # 清理 bin/ 与 dist/
```

`make build-all` 产出以下平台二进制：

- `dist/gsync-darwin-arm64`
- `dist/gsync-linux-amd64`
- `dist/gsync-linux-arm64`
- `dist/gsync-windows-amd64.exe`

如需在编译期内置 OAuth 客户端凭据（`make build` 与 `make build-all` 均支持，通过环境变量传入）：

```sh
GSYNC_CLIENT_ID=<id> GSYNC_CLIENT_SECRET=<secret> make build
```

推送 `gsync-v*` 标签后，GitHub Actions（`.github/workflows/release-gsync.yml`）会自动完成格式检查、测试、交叉编译，并发布 4 个平台产物、`install.sh`、`install.ps1` 与 `SHA256SUMS.txt`。仓库 Secrets 必须配置 `GSYNC_CLIENT_ID` 与 `GSYNC_CLIENT_SECRET`，否则发布构建会直接失败。
