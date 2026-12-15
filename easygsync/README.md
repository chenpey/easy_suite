# gsync

`gsync` 把本地目录单向备份到 Google Drive：`archive` 策略打包 `.tar.zst`
快照并按版本数滚动清理，`sync` 策略做文件级增量上传（受熔断保护的软删除镜像）。
纯 Go、`CGO_ENABLED=0` 单文件二进制，macOS / Linux / Windows 三端可用。

本目录是自包含 Go module `github.com/chenpey/easy_suite/easygsync`，冻结设计见
[`docs/design.md`](docs/design.md)。

## 本地绝对只读

- 引擎任何代码路径都不对 `jobs[].local_dir` 执行写、改、重命名或删除；扫描与打包
  只以只读方式打开文件。
- 配置、状态库、锁、`token.enc`、打包暂存全部位于 OS 标准用户目录，绝不落在
  `local_dir` 里。
- 云端删除只有一条路径：`PATCH /drive/v3/files/{id}` + `{"trashed": true}`（移入
  回收站，30 天内可还原）。代码中不存在 `files.delete` 调用。
- 没有 `download` / 反向同步命令：恢复一律在 Drive 网页版手动下载，从物理上杜绝
  覆盖本地数据的可能。

## 依赖与构建

需要 Go 1.26+（本机验证所用工具链为 go1.27.2）。第三方依赖只有 spec §1 批准的最小集合（cobra、go-toml/v2、
modernc.org/sqlite、go-keyring、klauspost/compress、gofrs/flock、kardianos/service、
golang.org/x/crypto、golang.org/x/term），无 CGO。

```sh
make build       # 本机产物 bin/gsync（-ldflags 注入 git describe 得到的版本号）
make build-all   # 交叉编译 dist/ 下 4 个产物
make test        # go test -race -count=1 ./...（-race 不可用时直接失败，不自动降级）
make test-norace # 无 race 支持的环境显式使用：go test -count=1 ./...
make lint        # test -z "$(gofmt -l .)" && go vet ./...
make clean       # 清理 bin/ 与 dist/
```

`make build-all` 产出：

```
dist/gsync-darwin-arm64
dist/gsync-linux-amd64
dist/gsync-linux-arm64
dist/gsync-windows-amd64.exe
```

可选把 OAuth 客户端凭据编入二进制（否则用 `credentials.json`）：

```sh
CGO_ENABLED=0 go build -trimpath \
  -ldflags "-s -w -X github.com/chenpey/easy_suite/easygsync/internal/auth.DefaultClientID=<id> \
            -X github.com/chenpey/easy_suite/easygsync/internal/auth.DefaultClientSecret=<secret>" \
  -o bin/gsync ./cmd/gsync
```

仓库根 `.github/workflows/release-gsync.yml` 在推送 `gsync-v*` 标签时执行门禁
（`gofmt` / `go vet` / `go test`）并发布 4 个产物 + `install.sh` + `SHA256SUMS.txt`。

## 安装与首次使用

### 一键安装（macOS Apple Silicon / Linux）

```sh
curl -fsSL https://github.com/chenpey/easy_suite/releases/latest/download/install.sh | sh
```

脚本只做三件事：把校验过的二进制放到 `~/.gsync/bin/gsync`（`0755`，macOS 自动去掉隔离
属性）、在同一个隐藏目录 `~/.gsync` 生成 `config.toml`、并在 shell 配置里追加一段带标记
的配置（`~/.zshrc`，bash 为 `~/.bash_profile` / `~/.bashrc`）：

```sh
export GSYNC_CONFIG_DIR="$HOME/.gsync"
export GSYNC_DATA_DIR="$HOME/.gsync"
export PATH="$HOME/.gsync/bin:$PATH"
```

新开一个终端（或 `. ~/.zshrc`）后，任意目录都能直接用 `gsync`。重跑脚本即升级二进制，
`config.toml`、`credentials.json`、`state.db` 不会被覆盖。可调变量：`GSYNC_HOME`（安装目
录）、`GSYNC_VERSION`（指定标签，默认 latest）、`GSYNC_NO_PROFILE=1`（不改 shell 配置）。

macOS 的 Intel 产物已停止发布，脚本在 `x86_64` 上会直接报错。

### 手动安装（任一平台）

从 Release 下载对应产物后自行放置；不设 `GSYNC_*` 环境变量时使用 OS 默认目录
（见下表「平台目录」）。macOS 的下载产物没有执行位且未签名：

```sh
cd ~/Downloads
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
chmod +x gsync-darwin-arm64
xattr -d com.apple.quarantine gsync-darwin-arm64 2>/dev/null || true
sudo mv gsync-darwin-arm64 /usr/local/bin/gsync
```

若终端未被授予「完全磁盘访问」或对应文件夹权限，`local_dir` 里的文件会被扫成不可读：
此时 `run` 会以退出码 `1` 结束并在日志与 `status` 中留下记录（不会删云端任何文件）。

### 首次配置

```sh
# 一键安装的目录；不设 GSYNC_* 的手动安装改成下表的配置目录
GSYNC_HOME="${GSYNC_HOME:-$HOME/.gsync}"

# 1. 放置 OAuth 桌面客户端凭据（Google Cloud Console 下载的 JSON）
cp ~/Downloads/client_secret_*.json "$GSYNC_HOME/credentials.json"

# 2. 改配置里的 local_dir / remote_dir（一键安装已生成）
"${EDITOR:-vi}" "$GSYNC_HOME/config.toml"

# 3. 授权（回环 127.0.0.1 + PKCE，浏览器点一次同意）
gsync login

# 4. 先演习，再真正备份
gsync run --dry-run
gsync run
```

一键安装的 `GSYNC_HOME` 默认是 `~/.gsync`；不设 `GSYNC_*` 的手动安装需把上面几步里的
`$GSYNC_HOME` 换成下表的配置目录。

`init` 生成的模板可直接通过 `config.Load`（Windows 模板用单引号免转义的盘符路径
如 `'D:\data\stock_kline'`）。

## 命令与退出码

| 命令 | 说明 |
| --- | --- |
| `gsync init` | 在配置目录生成带注释的 `config.toml`；**已存在则拒绝覆盖**（退出码 1） |
| `gsync login` | 回环 `127.0.0.1:0` + PKCE `S256` 授权；先打印授权 URL 再尝试拉起浏览器；令牌按「OS Keyring → `token.enc`」存盘 |
| `gsync logout` | 先向 `/revoke` 吊销 refresh token（`400 invalid_token` 视为已失效），再清除 Keyring 与 `token.enc`；网络失败时仍清本地并返回 1。**不依赖 `credentials.json`**：Google 的 `/revoke` 只需令牌本身，因此只留 `token.enc` 的机器也能正常登出 |
| `gsync run [--job <name>] [--dry-run]` | 立即跑一次（忽略 `schedule.allowed_windows`）；先非阻塞取 `sync.lock`，再做凭证预检 |
| `gsync daemon [--dry-run]` | 常驻调度：启动即评估一次时间窗，此后每 `interval_minutes` 触发；统一经 `ServiceManager.RunInteractiveOrService` 启动（终端 / Task Scheduler / launchd / systemd / Windows SCM 同一入口） |
| `gsync status` | 纯离线只读：首行为 `version: <ver>`（构建时 `-ldflags -X` 注入，未注入则为 `development`）、登录状态、目录、`sync.lock` 路径（不探测不抢占）、每个 Job 的策略/启用/最近运行/跟踪文件数/待续传会话数 |
| `gsync service install` | 先校验 `config.toml`，再注册用户级服务（macOS LaunchAgent / Linux `systemd --user`）；服务**不因崩溃自动重启**（非致命错误由 daemon 自己在下一个间隔重试，进程崩溃视为需要人工介入的 bug） |
| `gsync service uninstall` | 停止并卸载服务；**不要求** `config.toml` 存在或合法（配置丢失/损坏时仍可卸载），且**不删除** `config.toml`、`state.db` 与已保存凭证 |

退出码（实现与文档一致）：

| 退出码 | 含义 | 触发场景 |
| --- | --- | --- |
| `0` | 成功 | 命令正常完成；`status` 未登录/未解锁也返回 0；`daemon` 收到信号优雅停机；`dry-run` 无错完成 |
| `1` | 通用运行时/IO/网络/服务错误 | 上传重试耗尽、磁盘满、`state.db` 损坏、`init` 目标已存在、`logout` 云端吊销未确认、Windows 拒绝以 `LocalSystem` 装服务等 |
| `2` | 配置或参数校验失败 | `config.toml` 缺失（`status` 例外：只提示并返回 0）/语法错/`version != 1`、`chunk_size_mb` 非 256KiB 倍数、`soft_delete = false`、未知 `--job`、未知 flag、多余的位置参数 |
| `3` | 熔断触发 | `sync` + `delete_extra = true` 的计划删除数超 `max_delete_count` 或比例超 `max_delete_ratio` |
| `4` | 认证/凭证错误 | 未登录、Token 失效或被吊销、缺少 `client_id`、无头模式缺 `GSYNC_MASTER_KEY`、`token.enc` 解密失败或权限过宽 |
| `6` | 进程锁重入冲突 | `gsync run` 拿不到 `sync.lock`（另一备份进程正在运行）；锁在读取 `config.toml` 之前获取，因此配置损坏时也先报 6，且**零云端请求** |
| `130` / `143` | `gsync run` 被信号中断 | 首信号 `SIGINT`(130) / `SIGTERM`(143)：完成当前分片断点落盘后安全退出 |

多 Job 汇总优先级：`130/143` > `4` > `3` > `1` > `0`。单个 Job 失败、脏读或熔断
不阻塞后续独立 Job；凭证失效或停机信号会立即终止后续 Job。

## config.toml 全字段

`version` 必填且必须为 `1`；解析启用严格模式，未知字段直接报错。

| 字段 | 类型 | 默认值 | 校验规则 |
| --- | --- | --- | --- |
| `schedule.interval_minutes` | int | `30` | `1`–`10080` |
| `schedule.allowed_windows` | 数组 | 空（24/7） | 每项须有 `start`、`end`；允许 `start > end` 表示跨夜，两端都含 |
| `schedule.allowed_windows[].start` / `.end` | string | 必填 | 严格 `HH:MM`（`00:00`–`23:59`） |
| `security.dry_run` | bool | `false` | 与 CLI `--dry-run` 取逻辑或 |
| `security.max_delete_count` | int | `20` | `>= 0`；`0` 表示不按数量限制 |
| `security.max_delete_ratio` | float | `0.10` | `[0,1]` 的有限数（`nan`/`inf`/`-inf` 拒绝）；`0` 表示不按比例限制 |
| `security.soft_delete` | bool | `true` | 显式 `false` 会被拒绝（v1 不允许物理删除） |
| `security.chunk_size_mb` | float | `8` | `> 0` 且 `<= 256` 的有限数（`nan`/`inf`/`-inf` 拒绝），须为 256KiB 的整数倍（`0.25`/`0.5`/`8` 合法，`0.3`/`1.1`/`0` 拒绝） |
| `jobs` | 数组 | 必填 | 至少 1 个，`name` 全局唯一 |
| `jobs[].name` | string | 必填 | 1–64 字符，仅 `[A-Za-z0-9._-]` |
| `jobs[].enabled` | bool | `true` | `false` 时全量 `run`/`daemon` 跳过；显式 `--job` 指定会被拒绝 |
| `jobs[].local_dir` | string | 必填 | 绝对路径，不含 NUL：支持 POSIX 路径与 Windows 盘符/UNC 绝对路径，运行时须在当前主机可访问；只在实际执行该 Job 时检查存在性 |
| `jobs[].remote_dir` | string | 必填 | 以 `/` 开头、不含 `\` 与 `..`，`/` 表示 My Drive 根目录 |
| `jobs[].strategy` | string | 必填 | `archive` 或 `sync` |
| `jobs[].exclude` | 数组 | 空 | glob（支持 `*`、`?`、`[...]`、`**`，相对路径可带前导 `/`）；始终追加内置 `.DS_Store`、`Thumbs.db`、`desktop.ini` |
| `jobs[].archive_options.format` | string | `tar.zst` | v1 仅支持 `tar.zst` |
| `jobs[].archive_options.keep_versions` | int | `14` | `>= 0`；`0` 表示不清理历史快照 |
| `jobs[].sync_options.delete_extra` | bool | `false` | `false` 仅增不删；`true` 单向镜像（受熔断与软删除保护）；本地不可读的路径永不进入待删集合 |

环境变量（运行时覆盖）：`GSYNC_CONFIG_DIR`、`GSYNC_DATA_DIR`、`GSYNC_LOG_LEVEL`
（`debug|info|warn|error`）、`GSYNC_MASTER_KEY`。

## 安全说明

- **最小权限**：只申请 `https://www.googleapis.com/auth/drive.file`。Google 只在
  本应用创建/打开的文件上授权，看不到账号里其它内容。
- **凭证存储**：优先 OS 钥匙串（macOS Keychain / Windows Credential Manager /
  Linux Secret Service）；不可用时降级为 Argon2id + AES-256-GCM 的
  `<数据目录>/token.enc`（`0600`，原子写）。无头环境通过 `GSYNC_MASTER_KEY` 提供
  主密码；既无 Keyring 又无 `GSYNC_MASTER_KEY` 且非终端时直接报错（退出码 4），
  **绝不挂起等输入**。`gsync status` 永不触发主密码输入。
- **软删除与熔断**：所有云端删除都是 `trashed=true`；`sync` 的 `delete_extra`
  在 Plan 阶段先过熔断（数量与比例双阈值），超阈值整 Job 中止、零云端写入。
  扫描时读不到的本地目录或文件（权限、`EIO`）既不上传也不参与删除：其下云端
  文件保留、本次 Job 记为 `failed` 并在下一轮重试，避免把不可读目录误判成
  「本地已删除」。`archive` 的 `keep_versions` 滚动属于显式保留策略，不受熔断
  限制，但有「空源或不完整源树拒打包 + 新包校验成功后才清理旧包」两道防线。
- **日志脱敏**：日志走 stderr 并经 `RedactingHandler`，令牌、`client_secret`、
  主密码等敏感键一律替换为 `[REDACTED]`，URL 查询参数中的 `code`/`token` 被擦除。

## 平台目录

| 平台 | 配置目录（`config.toml`、`credentials.json`） | 数据目录（`state.db`、`sync.lock`、`token.enc`、`tmp/`） |
| --- | --- | --- |
| macOS | `~/Library/Application Support/gsync` | 同左 |
| Linux | `$XDG_CONFIG_HOME/gsync`（回退 `~/.config/gsync`） | `$XDG_DATA_HOME/gsync`（回退 `~/.local/share/gsync`） |
| Windows | `%APPDATA%\gsync` | `%LOCALAPPDATA%\gsync`（回退 `%APPDATA%\gsync`） |

`GSYNC_CONFIG_DIR` / `GSYNC_DATA_DIR` 非空时优先使用；一键安装脚本把两者都指向
`~/.gsync`（二进制在 `~/.gsync/bin/`）。

Linux 用户级服务需额外执行 `loginctl enable-linger $USER` 才能在未登录时自启，并把
`GSYNC_MASTER_KEY` 写进 unit 的环境文件。`gsync service install` 注册的服务**不做
`KeepAlive`**：daemon 对可重试的失败（网络、限流、锁冲突、时间窗）自己在下一个
`interval_minutes` 重试，进程崩溃则视为需要人工介入的 bug，因此不会出现崩溃后反复
拉起的重启风暴。需要 systemd 自愈时给 unit 加 `Restart=on-failure`（launchd 对应
`KeepAlive` 同理，自行按需开启）。Windows 下 `gsync service install`
**确定性拒绝**以 `LocalSystem` 注册（该账户读不到用户 `%APPDATA%` 与 Credential
Manager），stderr 会给出两条可行替代方案：`schtasks /Create /TN "gsync" ... /SC ONLOGON`
或管理员用当前用户账户 `sc create gsync binPath= "\"<path>\" daemon" obj= "<DOMAIN>\<User>"`。

## 已知限制（v1）

- **文件名归一化**：macOS 的 HFS+/APFS 以 NFD 形式返回文件名，gsync v1 **不做 NFC
  归一化**（不引入 `golang.org/x/text`，保持最小依赖阶梯）。因此在同一份数据上
  macOS 与 Linux 观察到的 `é`（NFD vs NFC）是两个不同名字，跨平台接力备份时会出现
  重复上传/重复跟踪；同一台机器上重复运行不受影响。需要跨平台一致时请统一文件名
  形式后再备份。
- **`status` 版本行**只在 `make build`/`make build-all` 或自行带 `-ldflags -X
  ...internal/cli.version=<ver>` 构建时才有真实版本号，`go run`/`go build` 直接产物
  显示 `development`。v1 不提供 `version` 子命令或 `--version` flag。

## 未在离线验证中覆盖的 5 项

以下 5 项在开发环境无凭据/无实机，**未经验证**，上线前需按下表最小步骤人工确认。

| # | 未验证项 | 最小确认步骤 |
| --- | --- | --- |
| 1 | 真实 Google OAuth2 + PKCE 授权与吊销 | 放测试账号 `credentials.json` → `gsync login` → 检查 Google 账号安全页只授予 `drive.file` → `gsync logout` → 再 `gsync run` 应得退出码 4 |
| 2 | 真实 Drive v3 resumable 分片、`308 Range` 续传、MD5 校验与回收站软删除 | 20MB 测试文件跨 3 个 8MB 分片 → `gsync run` 中途 `Ctrl-C` → 再 `gsync run` 确认续传成功且网页版文件完整 → 删除本地文件并开 `delete_extra=true` 重跑，确认云端进回收站而非永久消失 |
| 3 | Linux Secret Service 与 Windows Credential Manager 原生钥匙串 | Ubuntu Desktop / Windows 11 各执行 `gsync login` + `gsync status`，确认 `backend: keyring`；无桌面 Ubuntu Server 设 `GSYNC_MASTER_KEY` 后 `login`，确认降级生成 `0600` 的 `token.enc` |
| 4 | 真实系统服务注册、开机自启与 Windows 实机 | macOS/Linux：`gsync service install` → `launchctl list` / `systemctl --user status gsync` → `gsync service uninstall`；Windows：`gsync.exe service install` 须退出码 1 且 `sc query gsync` 不存在，再按 stderr 指引验证 `schtasks` 登录自启可读到 `%APPDATA%\gsync\config.toml` 与 Credential Manager |
| 5 | Linux / Windows 实机二进制冒烟 | 把 `make build-all` 产物拷到目标平台执行 `gsync init`（重点确认 Windows 生成的绝对路径能直接通过 `config.Load`）与 `gsync status`（确认 `file:///C:/...?_pragma=...` 打开 SQLite 无 `invalid uri authority`），退出码均为 0 且无动态库依赖报错 |

这三端的真实 Drive 协议细节（0 字节文件上传、`403` reason 枚举、`308` 省略
`Range`、会话 `404/410`）同样只有离线 Fake 覆盖，实网第一次运行请先用
`gsync run --dry-run` 与一个小目录验证。
