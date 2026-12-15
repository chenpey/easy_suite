# `gsync` 技术规格说明书（Technical Specification v1.2）

> 状态：v1 冻结技术规格（历史设计稿）；当前行为与运维以 [README](README.md) 和代码为准。

**定位**：一款零业务耦合、单文件部署、跨平台（macOS / Debian & Ubuntu / Windows）的 Google Drive **单向安全备份工具**。
**v1 核心原则**：**只读本地，只写云端**（本地仅做只读扫描与上传，灾难恢复直接通过 Google Drive 网页版下载解压，保障本地数据安全）。

---

## 1. 技术选型（跨平台最优解）

底层采用 **Go 1.26+** 与纯 Go（Zero-CGO）依赖栈，单台机器即可交叉编译出三端单文件可执行程序。

| 模块 | 选型方案 | 选型理由 |
| --- | --- | --- |
| **开发语言** | Go 1.26+ | 单文件静态编译，并发与流式 IO 性能优异 |
| **配置解析** | `pelletier/go-toml/v2` | 纯 Go TOML 解析库，支持 `#` 注释与 Windows 单引号免转义路径，无缩进隐患 |
| **CLI 框架** | `spf13/cobra` | 标准的子命令、参数解析与帮助文档生成 |
| **状态存储** | `modernc.org/sqlite` | 纯 Go 实现的 SQLite（免 CGO），保证状态更新事务一致性 |
| **凭证安全** | `zalando/go-keyring` | 统一封装 macOS Keychain、Windows Credential Manager、Linux Secret Service |
| **压缩引擎** | `klauspost/compress/zstd` | 纯 Go 多线程 Zstandard，针对 K 线/文本类数据压缩率高且极快 |
| **文件锁** | `gofrs/flock` | 跨平台进程级文件锁，防止定时任务重入 |
| **系统服务** | `kardianos/service` | 统一封装 `launchd`、`systemd` 与 Windows Service，实现一键开机自启 |

---

## 2. 跨平台规范与路径隔离

工具严格与业务目录物理隔离，所有配置、状态库、锁文件与排障日志均存放在操作系统标准用户目录下，绝不侵入被备份的业务目录。

### 2.1 三端标准目录映射

| 平台 | 配置目录（`config.toml`） | 数据与状态目录（`state.db`, `sync.lock`, `logs/gsync.log`） | 钥匙串后端 |
| --- | --- | --- | --- |
| **macOS** | `~/Library/Application Support/gsync/` | `~/Library/Application Support/gsync/` | macOS Keychain |
| **Linux (Debian/Ubuntu)** | `~/.config/gsync/` | `~/.local/share/gsync/` | GNOME Keyring / Secret Service（无桌面时降级为加密文件） |
| **Windows** | `%APPDATA%\gsync\` | `%LOCALAPPDATA%\gsync\` | Windows Credential Manager |

* **持久化轮转日志**：排障与运行日志在经 `RedactingHandler` 脱敏后双写 `stderr` 与 `<数据目录>/logs/gsync.log`，单文件 5 MiB 轮转、最多保留 3 份备份（`gsync.log.1` ~ `.3`），Unix 下目录 `0700`、文件与轮转锁 `0600`；日志目录不可写时自动降级为仅输出 `stderr` 并告警一次，保障备份流程继续运行。`gsync status` 保持严格只读，输出直接打印至终端。

### 2.2 跨平台兼容性约束

* **路径归一化**：本地扫描到的路径在写入 `state.db` 或与 Google Drive 交互前，统一通过 `filepath.ToSlash()` 转为 `/` 分隔的相对路径，屏蔽 Windows `\` 差异。
* **默认忽略规则**：内置跳过 `.DS_Store`、`Thumbs.db`、`desktop.ini` 等系统垃圾文件（支持在配置中追加自定义 `exclude`）。

---

## 3. 安全与鉴权设计

### 3.1 OAuth 2.0 极简登录与权限最小化

* **权限范围（Scope）**：强制锁定为 `[https://www.googleapis.com/auth/drive.file](https://www.googleapis.com/auth/drive.file)`。工具仅能访问自己创建的文件和目录，完全隔离 Google Drive 中的其他个人数据。
* **登录流程**：采用桌面端 OAuth 2.0 + **PKCE**。执行 `gsync login` 时监听本地随机回环端口（`127.0.0.1:0`），自动拉起默认浏览器完成授权。
* **Client ID 管理**：支持编译期通过 `-ldflags` 注入私有 Desktop App 的 `ClientID`，也支持通过配置目录下的 `credentials.json` 覆盖。

### 3.2 凭证存储策略（分级降级）

1. **优先使用 OS Keyring**：将 OAuth `Refresh Token` 序列化后存入系统原生钥匙串（Service: `gsync`, User: `google-drive-token`）。
2. **无头 Linux（Headless Server）降级方案**：检测到无 D-Bus/Secret Service 时，自动切换为加密文件存储（`token.enc`，强制 `chmod 0600`）。
* 加密算法：**AES-256-GCM**。
* 密钥派生：使用 **Argon2id** 从环境变量 `GSYNC_MASTER_KEY`（或首次交互输入的主密码）派生 32 字节密钥。


3. **一键吊销**：执行 `gsync logout` 时，主动请求 `[https://oauth2.googleapis.com/revoke](https://oauth2.googleapis.com/revoke)` 使云端 Token 立即失效，并清除本地 Keyring / `token.enc`。

---

## 4. 配置文件规范（`config.toml`）

推荐通过 `gsync init` 生成配置：终端下不带参数进入交互式引导（轮询间隔、可选时间窗、任务字段）；也可用 `--local-dir` / `--remote-dir` / `--name` / `--strategy` / `--interval-minutes` / `--window` / `--exclude` / `--delete-extra` / `--keep-versions` / `--force` 非交互生成；无终端且无参数时写入最小模板。最小可用配置如下（其余字段均有安全默认值）：

```toml
[schedule]
interval_minutes = 30 # 轮询间隔（分钟），1-10080

# 可选：允许同步的时间段（24小时制，支持跨夜如 22:00-06:00；留空表示全天允许）
[[schedule.allowed_windows]]
start = "22:00"
end = "06:00"

# 任务 1：打包快照备份（适合海量碎文件，如按 code 存放的 K 线目录）
[[jobs]]
name = "kline-archive"
enabled = true
local_dir = "/data/stock_kline" # Windows 可用单引号免转义: 'D:\data\stock_kline'
remote_dir = "/Backups/Kline"
strategy = "archive"            # 策略: archive (打包快照) | sync (文件级增量)
exclude = ["*.tmp", ".git/**"]

  [jobs.archive_options]
  keep_versions = 14            # 云端滚动保留最近 14 个快照，超期移入回收站

# 任务 2：普通目录单向增量备份
[[jobs]]
name = "docs-backup"
enabled = true
local_dir = "/Users/me/Documents/Work"
remote_dir = "/Backups/Work"
strategy = "sync"
exclude = ["*.log"]

  [jobs.sync_options]
  delete_extra = false          # false = 只增不删 (Copy), true = 单向镜像 (Sync)
```

可选高级字段（默认不写入模板，一般无需配置）：`security.dry_run`、`security.max_delete_count`、`security.max_delete_ratio`、`security.chunk_size_mb`。已移出配置契约的历史字段（旧 `config.toml` 仍兼容读取）：`version`（仅接受 `1` 或省略）、`security.soft_delete`（仅接受 `true`）、`jobs[].archive_options.format`（仅接受 `tar.zst`）。云端删除始终移入回收站，不提供永久删除。

---

## 5. 核心引擎与底层设计

### 5.1 路径与 File ID 映射器（Path Resolver）

Google Drive 为基于 File ID 的扁平对象存储。引擎启动时将 `remote_dir` 按 `/` 切分，从 `root` 逐级查询或创建目录，并将 `path -> folder_id` 缓存在内存中，避免重复 API 请求。

### 5.2 SQLite 状态机（`state.db`）

仅在文件分片上传完成且远端 MD5 校验通过后提交事务，保证程序崩溃或断网后状态一致：

```sql
-- 1. 已备份文件快照表（用于 sync 策略的增量比对）
CREATE TABLE sync_state (
    job_name       TEXT NOT NULL,
    rel_path       TEXT NOT NULL,
    file_id        TEXT NOT NULL,
    synced_md5     TEXT NOT NULL,
    local_mtime    INTEGER NOT NULL,  -- Unix 纳秒时间戳
    local_size     INTEGER NOT NULL,
    updated_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (job_name, rel_path)
);

-- 2. 分片上传断点表（用于大文件断点续传与脏读检测）
CREATE TABLE upload_sessions (
    job_name       TEXT NOT NULL,
    rel_path       TEXT NOT NULL,
    session_uri    TEXT NOT NULL,
    local_mtime    INTEGER NOT NULL,
    local_size     INTEGER NOT NULL,
    created_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (job_name, rel_path)
);

```

### 5.3 高可靠传输层（Resumable Upload & Integrity）

* **分片上传协议**：使用 Google Drive `uploadType=resumable`，按分片大小（默认 8MB，必须为 256KB 的倍数；高级可选字段 `security.chunk_size_mb` 可覆盖）分片。
* **流式哈希（Streaming MD5）**：通过 `io.TeeReader` 在读取分片发送网络的同时实时计算 MD5，确保哈希值与实际发送字节完全一致。
* **脏读防护**：发送每个分片前复核源文件的 `(mtime, size)`；若上传期间本地文件被修改，立即向 `session_uri` 发送 `DELETE` 终止当前会话，并在下一周期重传。
* **Range 偏移量对齐**：每片收到 `308 Resume Incomplete` 后，强制解析响应头 `Range: bytes=0-N`，将本地文件指针 `Seek(N+1, 0)` 后再发下一片。
* **端到端落盘校验**：收到 `200 OK` 后，强制比对 `本地流式 MD5 == 远端 md5Checksum` 且 `本地发送字节数 == 远端 size`。任一不符则将云端损坏文件移入回收站并报错重试。
* **API 限流重试**：所有网络请求统一包裹**指数退避重试（Exponential Backoff + Jitter）**，针对 `403/429/5xx` 最多重试 5 次（1s → 2s → 4s → 8s → 16s）。

### 5.4 安全防线（Guardrails）

* **本地只读访问**：引擎仅以只读方式扫描与读取 `local_dir`。
* **云端软删除**：无论是 `archive` 清理超期快照，还是 `sync` 开启 `delete_extra`，云端删除统一调用 `files.update(trashed=true)` 移入回收站（保留 30 天缓冲期）。
* **熔断机制（Circuit Breaker）**：当 `sync` 策略开启 `delete_extra = true` 时，若单次计划删除数或比例达到 `max_delete_count` / `max_delete_ratio` 阈值，立即中止整个 Job 并输出告警，保护云端数据。
* **读取异常保护**：扫描遇到本地权限或 I/O 异常时保留对应云端文件，将本次 Job 记为 `failed` 并在下一周期重试。
* **完整归档校验**：`archive` 在确认源目录完整可读后才执行打包，且在新快照校验成功后滚动更新历史版本。
* **演习模式**：支持全局配置或命令行 `--dry-run`，仅输出待执行计划。

---

## 6. 调度器与防重入设计

* **进程级文件锁**：每次触发任务前尝试对 `sync.lock` 加非阻塞排他锁（`flock.TryLock()`）。若上一次任务尚未结束（例如大包仍在上传），本次调度直接跳过。
* **时间窗判断**：支持普通区间（`now >= start && now <= end`）与跨夜区间（`now >= start || now <= end`）。
* **优雅退出（Graceful Shutdown）**：捕获 `SIGINT` / `SIGTERM`，等待当前正在传输的 8MB 分片完成后保存 `upload_sessions` 断点并安全退出，下次启动无缝续传。

---

## 7. CLI 命令接口规范

```bash
gsync login                           # 启动 OAuth2 授权并将 Token 存入系统钥匙串
gsync logout                          # 吊销云端 Token 并清除本地凭证
gsync init [flags]                    # 交互式引导或按参数生成 config.toml（无终端时写入最小模板）
gsync run [--job <name>] [--dry-run]  # 立即执行一次备份（忽略时间窗限制）
gsync daemon                          # 前台常驻运行，按配置的频率与时间窗调度
gsync status                          # 查看登录状态、各 Job 最近备份时间与统计
gsync service install                 # 注册为系统后台服务（launchd / systemd / Win Service）
gsync service uninstall               # 卸载系统后台服务

```

---

## 8. 构建与分发

通过 `Makefile` 或 GitHub Actions 使用 `CGO_ENABLED=0` 一键产出三端无依赖单文件：

* **macOS**：`gsync-darwin-arm64`（Apple Silicon）
* **Linux (Debian / Ubuntu)**：`gsync-linux-amd64`、`gsync-linux-arm64`
* **Windows**：`gsync-windows-amd64.exe`
* **安装器**：`install.sh` 与 `install.ps1` 随 Release 一同发布：`curl -fsSL .../releases/latest/download/install.sh | sh`（macOS/Linux）与 `irm .../releases/latest/download/install.ps1 | iex`（Windows）即把二进制与配置按同一隐藏目录（默认 `~/.gsync` / `%USERPROFILE%\.gsync`）装好并写入 user PATH（`.github/workflows/release-gsync.yml` 构建后分别放入 `dist/`）