版本: v4｜冻结时间: 2026-12-15T03:22:55Z

# `gsync` v1 架构与详细设计文档

---

## 1. 摘要、目标与非目标

### 1.1 一句话摘要
`gsync` 是一款基于 Go 1.26+（Zero-CGO、单文件静态编译）的跨平台（macOS / Linux / Windows）Google Drive 单向只读本地备份工具，通过最小权限 `drive.file` OAuth2 + PKCE 鉴权、SQLite 事务状态机、可断点续传分片上传与端到端 MD5 校验、`archive`/`sync` 双策略以及软删除熔断防线，保证本地数据绝对只读、云端数据可恢复且崩溃后状态一致。

### 1.2 目标（Goals）
1. **单向绝对只读本地**：引擎任何代码路径均不对 `local_dir` 执行写、改、重命名或删除操作，且所有配置/状态/锁/临时打包文件完全隔离在 OS 标准用户目录中。
2. **双备份策略**：
   - `archive`：将 `local_dir` 打包为多线程 Zstd 压缩的 `.tar.zst` 快照并按 `keep_versions` 滚动清理超期云端快照（移入回收站）。
   - `sync`：基于 `state.db` 做文件级增量上传，支持 `delete_extra = false`（仅增不删 Copy）与 `delete_extra = true`（单向镜像，受熔断与软删除保护）。
3. **高可靠传输与崩溃恢复**：基于 Google Drive `uploadType=resumable` 分片上传、`io.TeeReader` 实时流式 MD5、分片前 `(mtime, size)` 脏读检测与会话终止、`308` `Range` 偏移对齐、端到端 `(MD5, size)` 落盘校验、SQLite 事务提交，以及 `SIGINT`/`SIGTERM` 分片边界优雅退出与跨重启续传。
4. **最小权限与分级凭证安全**：锁定 `https://www.googleapis.com/auth/drive.file` Scope；优先 OS Keyring，无桌面 Linux 自动降级为 Argon2id + AES-256-GCM 加密的 `token.enc`（`0600` 原子写）；支持 `logout` 远端吊销 + 本地清除。
5. **调度与运维完备**：支持 `gsync run`（单次手动执行）、`gsync daemon`（经 `ServiceManager` 运行入口启动，支持时间窗含跨夜 + 周期调度 + `flock` 非阻塞防重入 + Windows SCM 握手）、`gsync status`（纯离线只读无锁状态观测）、`gsync service install/uninstall`（macOS `launchd` / Linux `systemd --user`；Windows 显式防护 `LocalSystem` 隔离并给出 `schtasks`/用户账户 SCM 替代路径）。
6. **纯离线可测与三端零依赖构建**：所有外部 HTTP/Keyring/Clock/Browser/ServiceManager 均通过接口或参数注入，`go test ./...` 完全离线通过；`CGO_ENABLED=0` 交叉编译产齐 macOS/Linux/Windows 四个二进制产物（darwin arm64、linux amd64、linux arm64、windows amd64）。

### 1.3 非目标（Non-Goals）
1. **不做 `download` / 恢复命令**：灾难恢复通过 Google Drive 网页版手动下载解压，从物理层面杜绝反向覆盖本地数据的可能。
2. **不做双向同步（Bidirectional Sync）**：不拉取云端修改、不做冲突解决（conflict resolution）。
3. **不做文件级增量差量传输（File-level Delta / rsync rolling checksum）**：单文件变更后通过 resumable 分片重传整文件（大文件依赖分片续传而非块级 diff）。
4. **不做本地重命名/移动检测（Move/Rename Detection）**：v1 不追踪 inode 或内容指纹配对，本地改名在 `sync` 中按「上传新路径 +（当 `delete_extra=true` 时）软删除旧路径」处理。
5. **不做多云盘后端 / 多账号并发 / GUI / Web 控制台 / 端到端文件内容加密**：v1 聚焦单一 Google Drive 账号的单向安全备份（仅 OAuth token 在 headless 降级文件 `token.enc` 中加密）。
6. **不新增 spec 之外的 public CLI 子命令**。

### 1.4 冻结的编排级约束映射
- **Go Module**：自包含于 `easygsync/`，module path 固定为 `github.com/chenpey/easy_suite/easygsync`，不引入仓库其它 JS/TS 项目依赖。
- **离线测试**：`go test ./...` 零真实外网请求；Google API、OAuth 端点与 `*http.Client` 均可注入，默认指向生产地址。
- **只读本地不变量**：`local_dir` 下零写/删系统调用，通过单元测试（目录指纹比对 + Unix `0555` 只读目录测试）与静态 AST 检查双重核对。
- **零物理删除云端不变量**：代码库中**不存在** `DELETE /drive/v3/files/{fileId}`（`files.delete`）调用路径，一切云端删除统一走 `PATCH /drive/v3/files/{fileId}`（`{"trashed": true}`）；`DELETE` 仅用于中止脏读的 resumable `session_uri`。
- **仓库检查入口**：`gofmt -l .`（空）、`go vet ./...`、`go build ./...`、`go test ./...`；提供 `Makefile` 与 `.github/workflows/release-gsync.yml`。

---

## 2. 复用清单与依赖策略

遵循依赖阶梯：**不做 → 复用既有 → Go 标准库/OS 平台能力 → spec §1 已批准依赖 → 直接必需最小增量**。

### 2.1 Go 标准库承担职责
| 标准库包 | 承担职责 |
| --- | --- |
| `net/http`, `net/url`, `net` | Google Drive REST API v3 客户端、Resumable Upload 分片传输、OAuth2 授权/换票/刷新/吊销 HTTP 客户端、`127.0.0.1:0` 本地回调监听服务 |
| `crypto/aes`, `crypto/cipher`, `crypto/rand`, `crypto/sha256`, `crypto/md5`, `crypto/subtle` | `token.enc` AES-256-GCM 认证加密、随机 salt/nonce/PKCE verifier/state 生成、PKCE `S256` 摘要、流式 MD5 与 `encoding.BinaryMarshaler` 状态快照、常量时间 `state` 校验 |
| `archive/tar` | `archive` 策略 tar 归档流写入（配合 `klauspost/compress/zstd` 产出 `.tar.zst`） |
| `database/sql` | 连接 `modernc.org/sqlite` 驱动，管理 `state.db` 事务与 `PRAGMA user_version` |
| `log/slog` | 结构化日志与自定义 `RedactingHandler` 凭证脱敏包装 |
| `os`, `os/signal`, `syscall`, `path`, `path/filepath`, `io`, `time`, `context`, `sync`, `encoding/json`, `encoding/base64`, `errors`, `fmt`, `strings`, `sort`, `math` | 路径归一化（本地 `filepath.ToSlash`、云端 `path.Clean`）、只读扫描、`io.TeeReader`、信号优雅退出、配置/API 编解码与并发控制 |
| `testing`, `net/http/httptest`, `go/ast`, `go/parser`, `go/token` | 全离线单元测试、Fake Google Drive/OAuth HTTP 服务、只读本地与禁 `files.delete` 静态检查测试 |

### 2.2 Spec §1 批准的第三方依赖
| 模块 | 用途与封装边界 |
| --- | --- |
| `github.com/pelletier/go-toml/v2` | 解析与校验 `config.toml`（仅由 `internal/config` 导入） |
| `github.com/spf13/cobra` | 构建 8 个 CLI 子命令与参数解析（仅由 `internal/cli` 导入） |
| `modernc.org/sqlite` | 纯 Go Zero-CGO SQLite 驱动（仅由 `internal/state` 注册 `_ "modernc.org/sqlite"`） |
| `github.com/zalando/go-keyring` | 跨平台系统钥匙串读写（仅由 `internal/cred` 封装在 `Keyring` 接口之后） |
| `github.com/klauspost/compress` | 使用子包 `github.com/klauspost/compress/zstd` 提供纯 Go 多线程 Zstandard 压缩（仅由 `internal/archiver` 导入） |
| `github.com/gofrs/flock` | 跨平台排他文件锁：业务防重入锁 `sync.lock`（由 `internal/lock` 封装）与日志轮转锁 `gsync.log.lock`（由 `internal/logging` 封装，`TryLockContext` 200ms 超时降级不阻塞备份） |
| `github.com/kardianos/service` | 注册/卸载 `launchd` / `systemd` 与提供交互/系统服务运行入口含 Windows SCM 握手（仅由 `internal/sysservice` 封装在 `ServiceManager` 接口之后） |

### 2.3 新增直接必需依赖（单列理由）
| 模块 | 引入理由（对应 spec 强需求） |
| --- | --- |
| `golang.org/x/crypto` | 仅使用 `golang.org/x/crypto/argon2`：spec §3.2 明确要求无头 Linux `token.enc` 使用 **Argon2id** 派生 32 字节密钥；Go 标准库不包含 Argon2 实现。 |
| `golang.org/x/term` | 仅使用 `term.IsTerminal` 与 `term.ReadPassword`：spec §3.2 明确要求无头 Linux 在未设 `GSYNC_MASTER_KEY` 时支持「首次交互输入的主密码」；标准库无法跨平台关闭终端回显（`x/term` 为极轻量官方扩展包）。 |

### 2.4 被明确排除的扩展项与外部依赖（及理由）
| 排除项 | 排除理由 |
| --- | --- |
| `google.golang.org/api`（`drive/v3`） | 1) 传递依赖极重（gRPC/protobuf/googleapis）；2) 内置 `googleapi.Media` 上传器无法暴露 `session_uri` 给 SQLite 持久化、不支持分片前 `(mtime, size)` 脏读检测与 `DELETE session_uri` 中止、不支持 `SIGINT` 分片边界安全停机；3) `gsync` 仅需 7 个标准 Drive REST v3 端点，直接基于 `net/http` 实现约 420 行即可获得完全可控的 `308`/`Range`/重试/端点注入与物理杜绝 `files.delete` 的保证。 |
| `golang.org/x/oauth2` | 仅需 3 个标准 OAuth2 表单端点（`/o/oauth2/v2/auth`、`/token`、`/revoke`），且 `x/oauth2` 本身不含 `revoke` 端点与自定义持久化回调；用标准库 `net/http` + `net/url` 实现约 150 行即可原生支持 PKCE `S256`、`state`、三端点注入与 `httptest` 离线测试。 |
| `bbolt` / 其他 KV 存储 | spec §1 与 §5.2 冻结使用 `modernc.org/sqlite` 关系表与 SQL 事务。 |
| `bmatcuk/doublestar` 等第三方 glob 库 | `exclude` 仅需支持 `*`、`?`、`[...]` 与 `**` 递归段匹配；在 `internal/scanner/filter.go` 中用标准库实现约 70 行段匹配器即可完全覆盖 `*.tmp`、`.git/**`、`**/foo/*.log` 且零新增依赖。 |
| `stretchr/testify` / mock 生成框架 | 全部接口均为小而精的 Go 接口（3–6 方法），手写清晰 fake + 标准库 `testing` 更易读、零构建复杂度。 |
| `OOB` 授权流 / Device Authorization Grant | Google 已全面弃用 OOB（`urn:ietf:wg:oauth:2.0:oob`）；Google OAuth Device Flow 官方**不支持** `drive.file` Scope；无头服务器采用回环端口 + 打印 URL + SSH 端口转发（`ssh -L`）方案。 |
| 本地 inode 跟踪 / 重命名检测 / 并发多文件上传池 | v1 刻意简化：单线程按文件顺序上传（单文件内部 Zstd 多线程压缩 + 8MB 分片顺序传输），避免并发多文件争抢 Google Drive 写配额（Drive API 对同一目录高频并发写易触发 `403 userRateLimitExceeded`）与 SQLite 锁竞争，同时让分片级优雅退出语义确定且简单。 |

---

## 3. 包与文件清单（施工拆分契约）

### 3.1 仓库与构建目录布局
```text
easy_suite/
├── .github/workflows/release-gsync.yml   # GitHub Actions 三端 CGO_ENABLED=0 交叉编译（见 §10 路径确认项）
└── easygsync/                            # 自包含 Go module: github.com/chenpey/easy_suite/easygsync
    ├── go.mod
    ├── go.sum
    ├── Makefile                          # build / test / lint / clean / build-all
    ├── cmd/gsync/main.go
    └── internal/
        ├── paths/
        ├── logging/
        ├── config/
        ├── lock/
        ├── state/
        ├── cred/
        ├── auth/
        ├── scanner/
        ├── archiver/
        ├── drive/
        ├── engine/
        ├── scheduler/
        ├── sysservice/
        └── cli/
```

### 3.2 包依赖关系（严格无环 DAG）
- **Layer 0（零内部依赖）**：`paths`、`logging`、`config`、`lock`、`state`、`scanner`、`sysservice`
- **Layer 1（单跳内部依赖）**：`cred`（→ `logging`）、`archiver`（→ `scanner`）
- **Layer 2（认证与传输）**：`auth`（→ `cred`, `logging`）、`drive`（→ `logging`；**零依赖 `state`/`auth`**，通过最小接口 `TokenSource` 与 `SessionStore` 及自有 `drive.UploadSession` DTO 完全解耦）
- **Layer 3（核心编排）**：`engine`（→ `config`, `state`, `scanner`, `archiver`, `drive`, `logging`；内部通过 `stateSessionAdapter` 将 `*state.Store` 适配为 `drive.SessionStore`）
- **Layer 4（调度与入口）**：`scheduler`（→ `config`, `engine`, `lock`, `logging`）、`cli`（装配全部包）、`cmd/gsync/main.go`

### 3.3 各包文件与主要导出符号清单（Go 签名契约）

#### `cmd/gsync`
- **`cmd/gsync/main.go`**：极薄入口，装配默认生产依赖（`cli.NewDefaultApp()`），执行 `app.Execute(context.Background(), os.Args[1:])`，在 `os.Exit` 前显式调用 `app.Close()` 释放日志写入器等资源，再按返回退出码退出。

#### `internal/paths`（跨平台目录解析）
- **`paths.go`**：
  ```go
  type Env struct {
      GOOS        string
      Getenv      func(string) string
      UserHomeDir func() (string, error)
  }
  type Dirs struct {
      ConfigDir string
      DataDir   string
  }
  func Resolve(env Env) (Dirs, error)
  func ResolveDefault() (Dirs, error)
  func (d Dirs) ConfigFile() string      // <ConfigDir>/config.toml
  func (d Dirs) CredentialsFile() string // <ConfigDir>/credentials.json
  func (d Dirs) StateDBFile() string     // <DataDir>/state.db
  func (d Dirs) LockFile() string        // <DataDir>/sync.lock
  func (d Dirs) TokenFile() string       // <DataDir>/token.enc
  func (d Dirs) StagingDir() string      // <DataDir>/tmp
  func (d Dirs) LogDir() string          // <DataDir>/logs
  func (d Dirs) LogFile() string         // <DataDir>/logs/gsync.log
  ```

#### `internal/logging`（结构化日志与凭证脱敏）
- **`logger.go`**：
  ```go
  type RedactingHandler struct { /* wraps slog.Handler */ }
  func NewRedactingHandler(next slog.Handler) *RedactingHandler
  func NewLogger(w io.Writer, level slog.Level) *slog.Logger
  func ParseLevel(s string) slog.Level
  func SanitizeURL(raw string) string // 擦除 code/token/access_token/refresh_token/upload_id 查询参数
  ```
- **`rotate.go`**：
  ```go
  const (
      DefaultMaxBytes   int64 = 5 * 1024 * 1024 // 单文件 5 MiB
      DefaultMaxBackups       = 3               // gsync.log.1 .. gsync.log.3
  )
  // 惰性打开（首次 Write 才触碰 <DataDir>/logs）；0700 目录 / 0600 文件与锁；
  // Lstat 拦截符号链接与非普通文件；gofrs/flock 负责跨进程轮转（200ms 超时降级）；
  // 每次 Write 后立即关闭句柄；maxBytes<=0 回退默认，maxBackups<0 钳位 0。
  type RotatingFileWriter struct { /* mu, path, maxBytes, maxBackups, closed */ }
  func NewRotatingFileWriter(path string, maxBytes int64, maxBackups int) *RotatingFileWriter
  func (w *RotatingFileWriter) Path() string
  func (w *RotatingFileWriter) Write(p []byte) (int, error)
  func (w *RotatingFileWriter) Close() error

  // 双路独立容错：任一 writer 失败不阻止另一路写入，也永不向 slog 返回错误；
  // 文件失败时向 console 仅告警一次，恢复可写后重置告警状态。
  type MultiSink struct { /* mu, console, file, filePath, fileWarned */ }
  func NewMultiSink(console, file io.Writer, filePath string) *MultiSink
  func (s *MultiSink) Write(p []byte) (int, error)
  ```

#### `internal/config`（TOML 配置加载与校验）
- **`config.go`**：
  ```go
  type Config struct {
      Version  *int           `toml:"version"` // 旧配置兼容字段：可省略，仅接受 1；新模板不再写入
      Schedule ScheduleConfig `toml:"schedule"`
      Security SecurityConfig `toml:"security"`
      Jobs     []JobConfig    `toml:"jobs"`
  }
  type ScheduleConfig struct {
      IntervalMinutes int           `toml:"interval_minutes"`
      AllowedWindows  []TimeWindow  `toml:"allowed_windows"`
  }
  type TimeWindow struct {
      Start string `toml:"start"` // "HH:MM" 24h
      End   string `toml:"end"`   // "HH:MM" 24h
  }
  type SecurityConfig struct {
      DryRun         bool    `toml:"dry_run"`         // 可选高级，缺省 false
      MaxDeleteCount int     `toml:"max_delete_count"` // 可选高级，缺省 20
      MaxDeleteRatio float64 `toml:"max_delete_ratio"` // 可选高级，缺省 0.10
      SoftDelete     *bool   `toml:"soft_delete"`      // 旧配置兼容字段：仅接受 true（忽略），false 拒绝
      ChunkSizeMB    float64 `toml:"chunk_size_mb"`    // 可选高级，缺省 8；须为 0.25 MiB (256KiB) 正整数倍，上限 256
  }
  type JobConfig struct {
      Name           string         `toml:"name"`
      Enabled        *bool          `toml:"enabled"` // 缺省 true
      LocalDir       string         `toml:"local_dir"`
      RemoteDir      string         `toml:"remote_dir"`
      Strategy       string         `toml:"strategy"` // "archive" | "sync"
      Exclude        []string       `toml:"exclude"`
      ArchiveOptions ArchiveOptions `toml:"archive_options"`
      SyncOptions    SyncOptions    `toml:"sync_options"`
  }
  type ArchiveOptions struct {
      Format       string `toml:"format"`        // 旧配置兼容字段：仅接受 "tar.zst"（忽略）；归档固定 tar.zst
      KeepVersions *int   `toml:"keep_versions"` // 缺省 14；0 表示无限保留；<0 拒绝
  }
  type SyncOptions struct {
      DeleteExtra bool `toml:"delete_extra"` // 缺省 false
  }

  func Load(path string) (*Config, error)
  func Parse(data []byte) (*Config, error)
  func (c *Config) Validate() error
  func (c *Config) ChunkSizeBytes() int64
  func ValidateJobName(name string) error
  func ParseTimeWindow(spec string) (TimeWindow, error) // 解析 "HH:MM-HH:MM"（gsync init --window / 交互引导）
  func (j JobConfig) IsEnabled() bool
  func (j JobConfig) EffectiveKeepVersions() int
  func (w TimeWindow) Contains(t time.Time) (bool, error)
  func InAllowedWindows(t time.Time, windows []TimeWindow) (bool, error)
  ```
- **`template.go`**：
  ```go
  type TemplateOptions struct {
      IntervalMinutes int
      AllowedWindows  []TimeWindow
      Jobs            []JobConfig
  }
  func RenderTemplate(opts TemplateOptions) (string, error) // 渲染最小 config.toml 并经 Parse 校验后才返回，保证 gsync init 不会写出不可加载的文件
  func DefaultTemplate() string                 // 等价于 DefaultTemplateForOS(runtime.GOOS)
  func DefaultTemplateForOS(goos string) string // 按目标 GOOS 生成最小默认模板：仅 interval_minutes 与 1 个 sync 示例任务，Windows 用单引号驱动器绝对路径（如 'C:\Users\me\Documents\Work'），不写入 version/soft_delete/chunk_size_mb/format 等旧字段，确保在目标 OS 上直接通过 config.Load
  ```

#### `internal/lock`（跨平台进程文件锁）
- **`lock.go`**：
  ```go
  var ErrLocked = errors.New("sync lock already held by another process")

  type Locker interface {
      TryLock() (bool, error)
      Unlock() error
  }
  type FileLock struct { /* wraps *flock.Flock */ }
  func NewFileLock(path string) *FileLock
  func (l *FileLock) TryLock() (bool, error)
  func (l *FileLock) Unlock() error
  ```

#### `internal/state`（SQLite 状态机）
- **`store.go`**：
  ```go
  var ErrNotFound = errors.New("state record not found")

  type SyncRecord struct {
      JobName    string
      RelPath    string
      FileID     string
      SyncedMD5  string
      LocalMtime int64
      LocalSize  int64
      UpdatedAt  time.Time
  }
  type UploadSession struct { // state 层持久化记录；engine 层通过 stateSessionAdapter 与 drive.UploadSession 双向转换，使 drive 零依赖 state
      JobName    string
      RelPath    string
      SessionURI string
      LocalMtime int64
      LocalSize  int64
      CreatedAt  time.Time
  }
  type JobRun struct {
      ID            int64
      JobName       string
      Strategy      string
      StartedAt     time.Time
      FinishedAt    time.Time
      Status        string // "success"|"failed"|"dry_run"|"aborted_circuit_breaker"|"interrupted"|"skipped"
      FilesUploaded int
      FilesSkipped  int
      FilesTrashed  int
      BytesUploaded int64
      ArtifactName  string
      ErrorMessage  string
  }
  type JobStats struct {
      TrackedFiles   int
      TrackedBytes   int64
      PendingResumes int
      LastRun        *JobRun
  }

  type Store struct { /* wraps *sql.DB */ }
  // BuildSQLiteDSN 将已由 filepath.ToSlash(absDBPath) 转换后的 slash 路径构造为跨平台 SQLite file: URI DSN：
  // - 若不以 '/' 开头（如 Windows 盘符路径 "C:/..." 或 "c:/..."），补单个前导 '/'，产出 "file:///C:/...?_pragma=..."；
  // - 若已以 '/' 开头（POSIX "/..." 或 UNC "//server/..."），不重复补前导 '/'；
  // - 经 net/url.URL 构造，自动转义路径中的空格/?/#/% 并附加连接级 _pragma= 查询串。
  func BuildSQLiteDSN(slashPath string) string
  func Open(dbPath string) (*Store, error) // 自动建目录 → filepath.Abs + filepath.ToSlash → BuildSQLiteDSN → sql.Open("sqlite", dsn) → SetMaxOpenConns(1) → Ping 校验 PRAGMA 生效与执行迁移
  func (s *Store) Close() error
  // 以下持久化/查询方法在 run/daemon 链路统一传入 forceCtx 保障原子提交与落盘不被首信号中断；纯只读 status 命令传入命令根 cmdCtx
  func (s *Store) IntegrityCheck(forceCtx context.Context) error
  func (s *Store) GetSyncRecord(forceCtx context.Context, jobName, relPath string) (*SyncRecord, error)
  func (s *Store) ListSyncRecords(forceCtx context.Context, jobName string) (map[string]SyncRecord, error)
  func (s *Store) CommitUploadSuccess(forceCtx context.Context, rec SyncRecord, clearSession bool) error // 单事务写 sync_state 并清 upload_sessions
  func (s *Store) UpdateSyncMtime(forceCtx context.Context, jobName, relPath string, mtime int64) error
  func (s *Store) DeleteSyncRecord(forceCtx context.Context, jobName, relPath string) error
  func (s *Store) GetUploadSession(forceCtx context.Context, jobName, relPath string) (*UploadSession, error)
  func (s *Store) ListUploadSessions(forceCtx context.Context, jobName string) ([]UploadSession, error)
  func (s *Store) UpsertUploadSession(forceCtx context.Context, sess UploadSession) error
  func (s *Store) DeleteUploadSession(forceCtx context.Context, jobName, relPath string) error
  func (s *Store) RecordJobRun(forceCtx context.Context, run JobRun) error
  func (s *Store) GetJobStats(forceCtx context.Context, jobName string) (*JobStats, error)
  func (s *Store) GetJobRemoteDir(forceCtx context.Context, jobName string) (string, bool, error)
  func (s *Store) ResetJobForRemoteDir(forceCtx context.Context, jobName, newRemoteDir string) ([]UploadSession, error) // 单事务清空旧 sync_state/upload_sessions 并更新 job_meta
  ```
- **`migrate.go`**：`PRAGMA user_version` 版本检查与幂等 DDL 迁移（`v0 -> v1`）。

#### `internal/cred`（凭证分级存储与 `token.enc` 加密）
- **`types.go`**：
  ```go
  const (
      KeyringService = "gsync"
      KeyringUser    = "google-drive-token"
  )
  var (
      ErrTokenNotFound      = errors.New("token not found")
      ErrKeyringUnavailable = errors.New("os keyring unavailable")
      ErrMasterKeyRequired  = errors.New("master key required for encrypted token file")
      ErrDecryptFailed      = errors.New("failed to decrypt token file")
      ErrInsecurePerms      = errors.New("token file permissions too open; require 0600")
  )
  type Token struct {
      AccessToken  string    `json:"access_token"`
      RefreshToken string    `json:"refresh_token"`
      TokenType    string    `json:"token_type"`
      Expiry       time.Time `json:"expiry"`
      Scope        string    `json:"scope"`
  }
  type BackendKind string // "keyring" | "file" | "none"
  type StatusInfo struct {
      LoggedIn bool
      Backend  BackendKind
      Locked   bool // token.enc 存在但未设 GSYNC_MASTER_KEY（Status 绝不触发 TTY 交互）
  }
  type Keyring interface {
      Get(service, user string) (string, error)
      Set(service, user, secret string) error
      Delete(service, user string) error
  }
  type PassphraseProvider interface {
      GetPassphrase(confirm bool) (string, error)
  }
  ```
- **`crypto.go`**：
  ```go
  // 生产固定内部默认 Argon2id 参数（Time=3, Memory=65536 KiB, Threads=4），不导出参数配置结构；
  // 仅允许包内未导出变量在 internal/cred 单元测试中覆写以加速加密用例。
  func EncryptTokenBlob(plaintext []byte, passphrase string) ([]byte, error)
  func DecryptTokenBlob(blob []byte, passphrase string) ([]byte, error)
  ```
- **`store.go`**：
  ```go
  type OSKeyring struct{} // 封装 zalando/go-keyring，映射 keyring.ErrNotFound -> ErrTokenNotFound
  type EnvOrTTYPassphrase struct {
      Getenv func(string) string
      Stdin  *os.File
      Stderr io.Writer
  }
  type Manager struct { /* keyring, tokenFilePath, passProvider, mu sync.Mutex, cachedPassphrase string, logger */ }
  func NewManager(kr Keyring, tokenFile string, pp PassphraseProvider, logger *slog.Logger) *Manager
  func (m *Manager) Load() (*Token, BackendKind, error) // token.enc 解密成功后在内存缓存本次派生口令供同进程后续 Save（如 daemon 刷新 Token）复用
  func (m *Manager) Save(tok *Token) (BackendKind, error) // 优先复用内存缓存口令或 GSYNC_MASTER_KEY，避免后台 Token 刷新阻塞等待 TTY
  func (m *Manager) Delete() error // 清除 Keyring、token.enc 并清零内存缓存口令
  func (m *Manager) Status() StatusInfo // 纯只读零交互：绝不调用 PassphraseProvider；token.enc 存在且未设 GSYNC_MASTER_KEY（且未内存解锁）时返回 Locked: true
  ```

#### `internal/auth`（OAuth2 + PKCE 鉴权与吊销）
- **`client_config.go`**：
  ```go
  const DriveFileScope = "https://www.googleapis.com/auth/drive.file"

  var (
      DefaultClientID     string // 可通过 -ldflags 注入
      DefaultClientSecret string // 可通过 -ldflags 注入（Google Desktop App OAuth 需要）
  )
  type Endpoints struct {
      AuthURL   string // 默认 https://accounts.google.com/o/oauth2/v2/auth
      TokenURL  string // 默认 https://oauth2.googleapis.com/token
      RevokeURL string // 默认 https://oauth2.googleapis.com/revoke
  }
  type ClientConfig struct {
      ClientID     string
      ClientSecret string
      Endpoints    Endpoints
  }
  func DefaultEndpoints() Endpoints
  func LoadClientConfig(credentialsPath string) (*ClientConfig, error)
  ```
- **`oauth.go`**：
  ```go
  var (
      ErrMissingClientID = errors.New("oauth client_id not configured")
      ErrAuthExpired     = errors.New("oauth token expired or revoked; run 'gsync login'")
      ErrStateMismatch   = errors.New("oauth callback state mismatch")
  )
  type BrowserOpener func(url string) error
  type TokenProvider interface {
      AccessToken(forceCtx context.Context) (string, error)
      ForceRefresh(forceCtx context.Context) (string, error)
  }
  type OAuthClient struct { /* cfg, httpClient, clock, openBrowser, out, logger */ }
  func NewOAuthClient(cfg ClientConfig, httpClient *http.Client, openBrowser BrowserOpener, out io.Writer, logger *slog.Logger) *OAuthClient
  func (c *OAuthClient) Login(cmdCtx context.Context) (*cred.Token, error)
  func (c *OAuthClient) Refresh(forceCtx context.Context, refreshToken string) (*cred.Token, error)
  func (c *OAuthClient) Revoke(cmdCtx context.Context, token string) error
  func GeneratePKCE() (verifier, challenge string, err error)
  func OpenSystemBrowser(rawURL string) error
  ```
- **`provider.go`**：
  ```go
  type ManagedTokenProvider struct { /* mutex-protected access token cache + auto-refresh + persist rotated refresh token */ }
  func NewManagedTokenProvider(oauth *OAuthClient, store *cred.Manager, clock func() time.Time) (*ManagedTokenProvider, error)
  func (p *ManagedTokenProvider) AccessToken(forceCtx context.Context) (string, error)
  func (p *ManagedTokenProvider) ForceRefresh(forceCtx context.Context) (string, error)
  ```

#### `internal/scanner`（本地只读扫描与过滤）
- **`filter.go`**：
  ```go
  var BuiltinExcludedNames = []string{".DS_Store", "Thumbs.db", "desktop.ini"}

  type Filter struct { /* compiled patterns; 严格使用 path.Match 逐段匹配 '/' 归一化路径，严禁使用 filepath.Match */ }
  func NewFilter(excludePatterns []string) (*Filter, error)
  func (f *Filter) ShouldExclude(relSlashPath string, isDir bool) bool
  func NormalizeRelPath(rootDir, absPath string) (string, error) // filepath.Rel + filepath.ToSlash（本地路径转 '/' 相对路径）
  ```
- **`scanner.go`**：
  ```go
  type LocalFile struct {
      RelPath string // '/' 分隔相对路径
      AbsPath string
      Size    int64
      MtimeNS int64  // Unix 纳秒时间戳
  }
  // UnreadableEntry 是本次扫描的盲区：读不到的目录或文件，以及它占的子树
  type UnreadableEntry struct {
      RelPath string // '/' 分隔相对路径
      IsDir   bool   // true 表示整个子树都未被扫描到
      Err     error
  }
  func ScanDir(stopCtx context.Context, localDir string, filter *Filter, logger *slog.Logger) ([]LocalFile, []UnreadableEntry, error) // 目录/文件遍历边界监听 stopCtx
  func StatFile(absPath string) (size int64, mtimeNS int64, err error)
  // ComputeFileMD5 流式读取校验；读取块边界响应传入 Context：
  // sync Plan（mtime 变更比对）与 404/410 采纳前传入 stopCtx；200/201 已落盘恢复收敛校验传入 forceCtx（见 §5.5(4) 表）
  func ComputeFileMD5(readCtx context.Context, absPath string) (md5Hex string, size int64, err error)
  ```
  > 强不变量：`internal/scanner` 内严禁任何写/改/删文件系统调用。

#### `internal/archiver`（多线程 Zstd tar 打包器）
- **`archiver.go`**：
  ```go
  var ErrSourceModified = errors.New("source file changed during archive packing")

  type PackResult struct {
      ArchivePath string // <stagingDir>/<archiveName>
      ArchiveName string
      Size        int64
      MtimeNS     int64
      FileCount   int
  }
  func FormatArchiveName(jobName string, utcNow time.Time, seq int) string
  func IsJobArchiveName(jobName, fileName string) bool
  func PackTarZst(stopCtx context.Context, localDir string, files []scanner.LocalFile, stagingDir, archiveName string) (*PackResult, error) // 文件与拷贝块边界监听 stopCtx，取消时立即清理 .part
  ```
  > 强不变量：仅在 `stagingDir`（`<DataDir>/tmp`）创建 `.part` 临时文件并原子重命名；对 `localDir` 绝对只读；tar 头内路径统一写入 `/` 归一化的 `LocalFile.RelPath`。

#### `internal/drive`（Google Drive REST v3 客户端、路径映射与断点续传；**零依赖 `internal/state`**）
- **`retry.go`**：
  ```go
  type RetryPolicy struct {
      MaxRetries int           // 默认 5
      BaseDelay  time.Duration // 默认 1s
      MaxDelay   time.Duration // 默认 60s
      Sleep      func(waitCtx context.Context, d time.Duration) error // 由 Client 统一传入同时响应 stopCtx 与 forceCtx 的 waitCtx
      Jitter     func(time.Duration) time.Duration
  }
  func DefaultRetryPolicy() RetryPolicy
  func ParseRetryAfter(val string, now time.Time) (time.Duration, bool)
  func IsRateLimit403(body []byte) bool
  ```
- **`client.go`**：
  ```go
  const (
      DefaultAPIBaseURL    = "https://www.googleapis.com"
      DefaultUploadBaseURL = "https://www.googleapis.com"
      FolderMimeType       = "application/vnd.google-apps.folder"
  )
  var ErrOperationInterrupted = errors.New("drive operation interrupted by stop signal")

  type TokenSource interface {
      AccessToken(forceCtx context.Context) (string, error)
      ForceRefresh(forceCtx context.Context) (string, error)
  }
  type ClientConfig struct {
      APIBaseURL    string
      UploadBaseURL string
      HTTPClient    *http.Client
      Tokens        TokenSource
      Retry         RetryPolicy
      Logger        *slog.Logger
  }
  type RemoteFile struct {
      ID          string    `json:"id"`
      Name        string    `json:"name"`
      MimeType    string    `json:"mimeType"`
      Size        int64     `json:"size,string"` // Google Drive v3 以 JSON 字符串编码 int64（如 "8388608"）；目录缺省该字段时保持 0
      MD5Checksum string    `json:"md5Checksum"`
      CreatedTime time.Time `json:"createdTime"`
      Parents     []string  `json:"parents"`
      Trashed     bool      `json:"trashed"`
  }
  type Client struct { /* 统一经 doWithRetry(stopCtx, forceCtx, ...) 执行可重试调用：单次在途 HTTP 绑定 forceCtx，请求前/翻页前/RetryPolicy.Sleep 监听 stopCtx */ }
  func NewClient(cfg ClientConfig) *Client
  func (c *Client) GetFile(stopCtx, forceCtx context.Context, fileID string) (*RemoteFile, error) // GET /drive/v3/files/{fileId}（支持 fileID="root" 解析规范根 ID）；404 返回 nil, nil；重试退避响应 stopCtx
  func (c *Client) ListChildren(stopCtx, forceCtx context.Context, parentID string) ([]RemoteFile, error) // 每页请求前与重试退避均监听 stopCtx，首信号后仅完成当前在途页即返回 ErrOperationInterrupted
  func (c *Client) FindChildByName(stopCtx, forceCtx context.Context, parentID, name string, wantFolder bool) (*RemoteFile, error) // 请求前与重试退避监听 stopCtx
  func (c *Client) CreateFolder(stopCtx, forceCtx context.Context, parentID, name string) (string, error) // 请求前与重试退避监听 stopCtx
  func (c *Client) TrashFile(forceCtx context.Context, fileID string) error // 唯一删除路径：PATCH {"trashed": true}；严格绑定 forceCtx 保障损坏文件清理与收尾不被首信号中断
  func (c *Client) AbortUploadSession(forceCtx context.Context, sessionURI string) error // DELETE session_uri；严格绑定 forceCtx（尽力而为清理脏读/废弃会话）
  ```
- **`resolver.go`**：
  ```go
  // FolderClient 为目录解析所需最小接口；*drive.Client 与 engine.DriveAPI 均原生满足该接口（零签名扩展）
  type FolderClient interface {
      GetFile(stopCtx, forceCtx context.Context, fileID string) (*RemoteFile, error)
      FindChildByName(stopCtx, forceCtx context.Context, parentID, name string, wantFolder bool) (*RemoteFile, error)
      CreateFolder(stopCtx, forceCtx context.Context, parentID, name string) (string, error)
  }
  type PathResolver struct { /* client FolderClient + mutex + map[string]string cache（含 "/" -> 真实规范 root.ID）；云端路径严格使用 path.Clean / path.Dir（严禁 filepath） */ }
  func NewPathResolver(client FolderClient) *PathResolver
  // ResolveDir 遇 "/" 先检查 stopCtx 并经 client.GetFile(stopCtx, forceCtx, "root") 解析且缓存 My Drive 真实规范 root.ID（绝不返回字面量 "root"；缺失/空 ID 报错）；子路径从已缓存规范 root.ID 出发逐段解析，每段边界监听 stopCtx 并透传 (stopCtx, forceCtx)
  func (r *PathResolver) ResolveDir(stopCtx, forceCtx context.Context, remoteDir string, createMissing bool) (folderID string, found bool, err error)
  // EnsureParentDirs 接收 ResolveDir 返回的规范 rootFolderID（非 "root" 别名），path.Dir(relSlashPath)=="." 直接返回 rootFolderID；逐段边界监听 stopCtx 并透传 (stopCtx, forceCtx)
  func (r *PathResolver) EnsureParentDirs(stopCtx, forceCtx context.Context, rootFolderID, relSlashPath string, createMissing bool) (parentID string, found bool, err error)
  func (r *PathResolver) Reset()
  ```
- **`uploader.go`**：
  ```go
  var (
      ErrDirtyRead          = errors.New("local file modified during upload; session aborted")
      ErrIntegrityMismatch  = errors.New("remote md5 or size mismatch; remote file trashed")
      ErrInterruptedAtChunk = errors.New("upload paused cleanly at chunk boundary")
      ErrSessionExpired     = errors.New("resumable upload session expired")
      ErrInvalidRangeOffset = errors.New("server returned out-of-bounds range offset")
      ErrUploadNoProgress   = errors.New("resumable upload made no forward progress after max retries")
  )
  // UploadSession 为 drive 层自有会话 DTO，彻底消除 drive -> state 依赖（由 engine.stateSessionAdapter 适配 *state.Store）
  type UploadSession struct {
      JobName    string
      RelPath    string
      SessionURI string
      LocalMtime int64
      LocalSize  int64
      CreatedAt  time.Time
  }
  type SessionStore interface {
      Get(forceCtx context.Context, jobName, relPath string) (*UploadSession, error) // 未找到返回 nil, nil
      Upsert(forceCtx context.Context, sess UploadSession) error
      Delete(forceCtx context.Context, jobName, relPath string) error
  }
  type UploadRequest struct {
      JobName        string
      RelPath        string // sync 为 '/' 归一化相对路径；archive 为归档文件名
      LocalAbsPath   string
      ParentFolderID string // 须为 PathResolver 解析出的规范文件夹 ID（remote_dir="/" 时为真实 root.ID，非字面量 "root"）
      RemoteName     string // 云端文件名（sync 取 path.Base(relSlashPath)）
      ExistingFileID string // 非空时走 PATCH 更新既有 file_id（固定发 {"name":"<name>"}），否则 POST 创建
      ChunkSizeBytes int64  // 必须 >0 且为 256KiB 整数倍
  }
  type UploadResult struct {
      FileID      string
      MD5Checksum string
      Size        int64
      LocalMtime  int64
  }
  // 双 Context 绑定（stopCtx 覆盖全重试/边界，forceCtx 仅绑定单次在途 HTTP、清理与 SessionStore）详见 §5.5(4) 契约表
  func (c *Client) UploadResumable(stopCtx, forceCtx context.Context, req UploadRequest, sessions SessionStore) (*UploadResult, error)
  func ParseRangeHeader(h string) (lastByte int64, ok bool) // 解析 "bytes=0-N"
  ```

#### `internal/engine`（备份核心引擎与安全防线）
- **`engine.go`**：
  ```go
  var (
      ErrCircuitBreakerTripped = errors.New("circuit breaker tripped: planned deletions exceed threshold")
      ErrEmptySourceDir        = errors.New("archive source directory contains no eligible files")
      ErrJobNotFound           = errors.New("configured job not found")
  )
  // DriveAPI 包含 drive.FolderClient 全部方法，Engine 可直接调用 drive.NewPathResolver(e.drive)
  type DriveAPI interface {
      GetFile(stopCtx, forceCtx context.Context, fileID string) (*drive.RemoteFile, error)
      ListChildren(stopCtx, forceCtx context.Context, parentID string) ([]drive.RemoteFile, error)
      FindChildByName(stopCtx, forceCtx context.Context, parentID, name string, wantFolder bool) (*drive.RemoteFile, error)
      CreateFolder(stopCtx, forceCtx context.Context, parentID, name string) (string, error)
      TrashFile(forceCtx context.Context, fileID string) error
      AbortUploadSession(forceCtx context.Context, sessionURI string) error
      UploadResumable(stopCtx, forceCtx context.Context, req drive.UploadRequest, sessions drive.SessionStore) (*drive.UploadResult, error)
  }
  // stateSessionAdapter（包内未导出）：将 *state.Store 适配为 drive.SessionStore，
  // 负责 state.ErrNotFound -> (nil, nil) 与 state.UploadSession <-> drive.UploadSession 字段映射。
  type RunOptions struct {
      JobFilter string // 空则执行全部 enabled=true 任务
      DryRun    bool   // 与 config.Security.DryRun 取逻辑 OR
  }
  type JobSummary struct {
      JobName       string
      Strategy      string
      Status        string
      FilesUploaded int
      FilesSkipped  int
      FilesTrashed  int
      BytesUploaded int64
      ArtifactName  string
      Err           error
  }
  type RunSummary struct {
      Jobs []JobSummary
  }
  type Engine struct { /* cfg, store, drive, stagingDir, clock, logger, out */ }
  func New(cfg *config.Config, store *state.Store, drv DriveAPI, stagingDir string, clock func() time.Time, logger *slog.Logger, out io.Writer) *Engine
  // stopCtx 覆盖 Job/文件/目录/分页/分片边界与全部 RetryPolicy.Sleep；forceCtx 仅绑定单次在途 HTTP、TrashFile、SQLite 提交与 RecordJobRun（见 §5.5(4) 表）
  func (e *Engine) Run(stopCtx, forceCtx context.Context, opts RunOptions) (*RunSummary, error)
  ```
- **`sync.go`**：`runSyncJob`（Plan 扫描+远端枚举并标注 `exclude` 命中待删项 → 熔断判定 → Apply 增量上传 + 软删除 + `sync_state` 事务收敛；云端路径拆分统一使用 `path.Dir`/`path.Base`）。
- **`archive.go`**：`runArchiveJob`（检查未完成 staging 会话续传或打包新 `.tar.zst` → 分片上传含 `404/410` 归属校验幂等采纳 → 成功后删除本地 staging 文件 → `keep_versions` 滚动软删除）。
- **`guard.go`**：`CheckCircuitBreaker(plannedDeletes, remoteTotal int, maxCount int, maxRatio float64) error`。

#### `internal/scheduler`（常驻调度器）
- **`daemon.go`**：
  ```go
  type Runner interface {
      Run(stopCtx, forceCtx context.Context, opts engine.RunOptions) (*engine.RunSummary, error)
  }
  type Daemon struct { /* cfg, runner, locker, clock, newTicker, logger */ }
  func NewDaemon(cfg *config.Config, runner Runner, locker lock.Locker, clock func() time.Time, logger *slog.Logger) *Daemon
  func (d *Daemon) Run(stopCtx, forceCtx context.Context, cliDryRun bool) error
  ```

#### `internal/sysservice`（系统后台服务封装）
- **`service.go`**：
  ```go
  var ErrWindowsServiceRequiresUserAccount = errors.New("windows service install refused: LocalSystem cannot access per-user config/keyring")

  type ServiceConfig struct {
      ExecPath  string // gsync 可执行文件绝对路径（filepath.Clean）
      ConfigDir string // 解析后的配置目录绝对路径（filepath.Clean）
      DataDir   string // 解析后的状态目录绝对路径（filepath.Clean）
  }
  type ServiceManager interface {
      Install(cfg ServiceConfig) error
      Uninstall() error
      // RunInteractiveOrService 为 daemon 唯一运行入口，从根生命周期 rootCtx 派生 (stopCtx, forceCtx) 注入 runFunc：
      // - 交互会话（含终端与 Windows Task Scheduler）：绑定双信号（首信号取消 stopCtx + 30s 宽限后取消 forceCtx；二次信号立即取消 forceCtx）直接执行 runFunc
      // - 系统服务会话（含 Windows SCM / launchd / systemd）：经 kardianos/service 完成 SCM SERVICE_RUNNING 握手，并在 Stop 回调中取消 stopCtx（30s 后取消 forceCtx）等待当前在途请求与分片优雅收尾
      RunInteractiveOrService(rootCtx context.Context, runFunc func(stopCtx, forceCtx context.Context) error) error
  }
  type KardianosManager struct { /* GOOS, stdout, stderr, logger */ }
  func NewKardianosManager(goos string, stdout, stderr io.Writer) *KardianosManager
  // SetLogger 覆盖服务托管模式下 daemon panic 诊断日志的目标；nil receiver/logger 忽略
  func (m *KardianosManager) SetLogger(logger *slog.Logger)
  func (m *KardianosManager) Install(cfg ServiceConfig) error
  func (m *KardianosManager) Uninstall() error
  func (m *KardianosManager) RunInteractiveOrService(rootCtx context.Context, runFunc func(stopCtx, forceCtx context.Context) error) error
  ```

#### `internal/cli`（Cobra CLI 装配）
- **`app.go`**：`App` 依赖注入容器（`Dirs`, `Stdout`, `Stderr`, `Stdin`, `StdinIsTerminal`（测试可覆盖的终端判定）, `Logger`, `Keyring`, `Passphrase`, `HTTPClient`, `Endpoints`, `APIBaseURL`, `UploadBaseURL`, `BrowserOpener`, `ServiceMgr`, `Clock`、未导出 `logCloser`）、`NewRootCmd(app *App) *cobra.Command`、`Execute(...) int` 与错误到退出码映射；`NewDefaultApp()` 以 `MultiSink` 装配带 `pid` 的持久化日志并把 `RotatingFileWriter` 交给 `Close()`（幂等、nil 安全）；`Execute` 对非 `status` 命令失败记录 `cli: command failed`（`command`/`exit_code`/`error`），`status` 路径保持零副作用。
- **`cmd_auth.go`**：`login`、`logout`。
- **`cmd_init.go`**：`init` 三种模式：`--local-dir` + `--remote-dir` 等参数非交互生成（`RenderTemplate` 校验后才落盘，错误退出码 `2`）；终端下无参数时进入交互式引导（轮询间隔、可选 `allowed_windows`、可添加多个任务及策略选项）；无终端且无参数时写入 `config.DefaultTemplate()`（供安装脚本使用）。支持 `--window`（可重复）、`--exclude`（可重复）、`--delete-extra`、`--keep-versions`、`--force`；已存在 `config.toml` 时默认拒绝覆盖（交互模式询问确认，`--force` 经临时文件原子替换）。
- **`cmd_run.go`**：`run [--job <name>] [--dry-run]`（双信号 `stopCtx`/`forceCtx` 直接驱动 `Engine.Run`）、`daemon [--dry-run]`（**统一经 `app.ServiceMgr.RunInteractiveOrService` 启动**，兼容交互终端、Task Scheduler 与 Windows SCM 握手）。
- **`cmd_status.go`**：`status`（纯只读无锁、绝不探测 `sync.lock`、绝不触发 TTY 交互）。
- **`cmd_service.go`**：`service install`（校验配置后传入 `sysservice.ServiceConfig` 委派 `app.ServiceMgr.Install`）、`service uninstall`。

### 3.4 构建与发布文件
- **`easygsync/Makefile`**：
  - `build`：本机 `CGO_ENABLED=0 go build -trimpath -ldflags "..." -o bin/gsync ./cmd/gsync`；传入环境变量 `GSYNC_CLIENT_ID` / `GSYNC_CLIENT_SECRET` 时自动追加 OAuth 默认凭据 `-X` 注入（`build-all` 同样适用）
  - `test`：`go test -race -count=1 ./...`（或在无 race 平台回退 `go test -count=1 ./...`）
  - `lint`：检查 `gofmt -l .` 为空 + `go vet ./...`
  - `clean`：清理 `bin/` 与 `dist/`
  - `build-all`：`CGO_ENABLED=0` 依次交叉编译产齐 4 个目标至 `dist/`（Apple Silicon 以外的 darwin 架构不再分发）：
    - `gsync-darwin-arm64`
    - `gsync-linux-amd64`
    - `gsync-linux-arm64`
    - `gsync-windows-amd64.exe`
- **`.github/workflows/release-gsync.yml`**（位于 monorepo 根目录，与现有 `release-easymac.yml` 同级）：
  - 触发：`push.tags: ["gsync-v*"]` 与 `workflow_dispatch`
  - `defaults.run.working-directory: easygsync`
  - 步骤：检出 → 安装 Go 1.26+ → `gofmt -l .` + `go vet ./...` + `go test ./...` → `CGO_ENABLED=0` 编译 4 个产物（必须注入 secrets `GSYNC_CLIENT_ID` / `GSYNC_CLIENT_SECRET`，缺失时构建直接失败，避免发布无法登录的二进制）→ `sh -n install.sh` 与 `pwsh` 解析检查 `install.ps1`，并把 `install.sh`（`0755`）、`install.ps1`（`0644`）一并放入 `dist/` → 生成 `SHA256SUMS.txt`（只含二进制）→ 上传 Release 资产。
- **`easygsync/install.sh`**（随 Release 发布的一键安装器，POSIX sh）：
  - 平台探测：`Darwin` 仅 `arm64`（Intel 直接报错退出），`Linux` 支持 `amd64`/`arm64`；其他 OS 指向 Release 页面的 Windows 产物（Windows 改用 `install.ps1`）。
  - 下载 `gsync-<os>-<arch>` 与 `SHA256SUMS.txt`（默认 `releases/latest/download`，`GSYNC_VERSION` 可指定标签）→ 用 `sha256sum`/`shasum` 校验 → `install -m 0755` 到 `$GSYNC_HOME/bin/gsync`（默认 `~/.gsync`），macOS 去掉 `com.apple.quarantine`。
  - 以 `GSYNC_CONFIG_DIR=GSYNC_DATA_DIR=$GSYNC_HOME` 执行一次 `gsync init` 生成 `config.toml`（已存在则保留），因此二进制、配置、`state.db`、`token.enc` 全在同一隐藏目录。
  - 向 `~/.zshrc`（bash 为 `~/.bash_profile`/`~/.bashrc`，其他为 `~/.profile`）追加带 `# >>> gsync >>>` 标记的 `GSYNC_CONFIG_DIR`/`GSYNC_DATA_DIR`/`PATH` 三行，幂等；`GSYNC_NO_PROFILE=1` 可跳过。
  - 重跑即升级：保留配置、凭证与 `state.db`；结束时打印二进制/配置/凭证位置与下一步命令。
- **`easygsync/install.ps1`**（与 `install.sh` 等价的 Windows 一键安装器，纯 ASCII、兼容 Windows PowerShell 5.1 与 PowerShell 7）：
  - 调用方式：`irm https://github.com/chenpey/easy_suite/releases/latest/download/install.ps1 | iex`；全程用 `throw` 报错而非 `exit`，避免 `| iex` 时关掉调用方 shell。环境变量同 `install.sh`：`GSYNC_HOME`/`GSYNC_VERSION`/`GSYNC_NO_PROFILE=1`。
  - 平台探测：仅 `AMD64`（`gsync-windows-amd64.exe`）；`ARM64`/x86 直接报错；32 位 PowerShell 用 `PROCESSOR_ARCHITEW6432` 识别真实架构；PS 5.1 下补开 TLS 1.2。
  - 下载 `gsync-windows-amd64.exe` 与 `SHA256SUMS.txt`（3 次尝试）→ `Get-FileHash -Algorithm SHA256` 校验 → `Copy-Item -Force` 到 `$GSYNC_HOME\bin\gsync.exe`（默认 `%USERPROFILE%\.gsync\bin\gsync.exe`；目标被运行中的进程锁定时报错而非半写）。
  - 以 `GSYNC_CONFIG_DIR=GSYNC_DATA_DIR=$GSYNC_HOME` 执行一次 `gsync.exe init`（已存在 `config.toml` 则保留）。
  - Windows 无 shell profile：改用户环境块（`HKCU\Environment`）——向用户 `Path` 幂等追加 `$GSYNC_HOME\bin`（直接走注册表读写，保留原 `REG_EXPAND_SZ` 类型与 `%USERPROFILE%\...` 未展开项），并用 `SetEnvironmentVariable` 设置用户级 `GSYNC_CONFIG_DIR`/`GSYNC_DATA_DIR`（同时广播 `WM_SETTINGCHANGE` 让新终端生效）；同步更新当前会话 `PATH`；`GSYNC_NO_PROFILE=1` 可跳过。
  - 结束时打印位置与下一步命令，自启给出 `schtasks /Create /TN "gsync" /TR "\"<exe>\" daemon" /SC ONLOGON /RL LIMITED`（与 `gsync service install` 在 Windows 上的拒绝指引一致）。

---

## 4. 契约表

### 4.1 CLI 子命令、参数与退出码契约
严格限定为 spec §7 规定的 8 个叶子命令，**不新增任何 spec 之外的 public CLI 命令**；`--dry-run` 仅允许出现在 `run` 与 `daemon` 上。

| 命令 | 参数 / 标志 | 行为契约 |
| --- | --- | --- |
| `gsync login` | 无 | 加载 `ClientConfig`（`credentials.json` > `-ldflags`），监听 `127.0.0.1:0`，生成 PKCE `S256` 与 `state`，**先向 stdout 打印授权 URL**，再尝试拉起系统默认浏览器（失败不报错，提示手动打开或 `ssh -L` 端口转发）；收到回调验证 `state` 并换取 Token；按「OS Keyring → `token.enc`」存盘。 |
| `gsync logout` | 无 | 读取本地 Token（若存在），向 `RevokeURL` 发起 `POST` 吊销 `refresh_token`（若无则吊销 `access_token`）；随后清除 OS Keyring 与 `token.enc`（远端吊销返回 `400 invalid_token` 视为已失效，仍清除本地凭证；若网络失败则先清除本地凭证并向 stderr 提示云端吊销未确认，返回退出码 `1`）。 |
| `gsync init` | `--local-dir` / `--remote-dir` / `--name` / `--strategy` / `--interval-minutes` / `--window`（可重复）/ `--exclude`（可重复）/ `--delete-extra` / `--keep-versions` / `--force` | 生成当前平台可直接通过 `config.Load` 的 `config.toml`：`--local-dir` 与 `--remote-dir` 同时给出则非交互生成（`--window` 为 `HH:MM-HH:MM`，格式/取值非法的参数错误退出码 `2`，策略专属参数混用同样退出码 `2`）；终端下无参数进入交互式引导（schedule、`allowed_windows`、逐个 Job）；无终端且无参数写入 `config.DefaultTemplate()` 最小模板。`config.toml` 已存在时默认**拒绝覆盖**并返回退出码 `1`（交互模式先询问是否覆盖，`--force` 直接原子替换）。 |
| `gsync run` | `--job <name>`（可选）<br>`--dry-run`（可选 bool） | 立即执行一次备份（**忽略 `schedule.allowed_windows` 限制**）。先非阻塞获取 `sync.lock`（冲突则记录日志并跳过，退出码 `6`）；验证配置与登录凭证；若指定 `--job` 且不存在则报退出码 `2`；`--dry-run` 与 `config.security.dry_run` 取逻辑 OR。 |
| `gsync daemon` | `--dry-run`（可选 bool） | **统一经 `ServiceManager.RunInteractiveOrService` 启动**（兼容终端交互、Windows Task Scheduler、launchd、systemd 及 Windows SCM 握手）：启动时先校验配置与登录凭证（使用 `token.enc` 时无 TTY 须设 `GSYNC_MASTER_KEY`；若交互前台启动已解锁则在内存缓存本次口令供后续 Token 刷新回写复用，绝不阻塞等 TTY），随后立即做一次时间窗检查，此后每 `interval_minutes` 触发一次；在时间窗内尝试非阻塞加锁执行所有 `enabled=true` 任务，锁冲突记 `WARN` 并跳过；捕获 `SIGINT`/`SIGTERM` 或服务 `Stop` 回调后取消 `stopCtx`，等待当前分片完成并落盘断点后优雅退出（退出码 `0`）。 |
| `gsync status` | 无 | **纯离线只读查询（绝不探测或抢占 `sync.lock`，绝不调用 `PassphraseProvider` 触发 TTY 交互，不创建 `<DataDir>`/`<DataDir>/logs`、不写持久日志）**：输出登录状态与凭证后端（未登录显示 `not logged in`；`token.enc` 存在且未设 `GSYNC_MASTER_KEY` 时直接显示 `locked`，均正常退出 `0`）、配置与数据目录路径、`log file:    <DataDir>/logs/gsync.log` 日志文件路径、每个配置 Job 的策略/启用状态/最近运行时间与结果/跟踪文件数/待续传会话数。 |
| `gsync service install` | 无 | 先校验 `config.toml` 存在且合法；按平台执行：<br>• **macOS**：经 `kardianos/service` 注册 `UserService=true` 至 `~/Library/LaunchAgents/`（参数 `["daemon"]`）并启动；<br>• **Linux**：经 `kardianos/service` 注册 `UserService=true` 至 `~/.config/systemd/user/`（参数 `["daemon"]`）并启动，stdout 提示 `loginctl enable-linger $USER` 及 headless `GSYNC_MASTER_KEY` 环境文件配置；<br>• **Windows**：**确定性拒绝静默以 `LocalSystem` 注册**（不向 SCM 写入任何服务，返回 `ErrWindowsServiceRequiresUserAccount`，退出码 `1`），因 `LocalSystem` 与当前用户 `%APPDATA%`/`%LOCALAPPDATA%` 及 Windows Credential Manager 强隔离；stderr 输出明确根因与两条确定替代路径：① 推荐用户态登录自启命令 `schtasks /Create /TN "gsync" /TR "\"<execPath>\" daemon" /SC ONLOGON /RL LIMITED`（原生复用用户配置与 Credential Manager，零明文密钥）；② 若确需 Windows SCM 服务，指引管理员显式指定当前用户账户运行 `sc create gsync binPath= "\"<execPath>\" daemon" obj= "<DOMAIN>\<User>"`（`daemon` 已通过 `RunInteractiveOrService` 原生支持 SCM 握手与停机）。 |
| `gsync service uninstall` | 无 | 停止（若运行中）并卸载 `gsync` 系统后台服务（macOS/Linux 卸载用户级服务；Windows 若用户曾手动配置 SCM 服务亦可经其停止并卸载，使用 `schtasks` 则提示 `schtasks /Delete /TN "gsync" /F`）；不删除 `config.toml`、`state.db` 或已保存凭证。 |

**统一退出码表**：

| 退出码 | 含义 | 触发场景 |
| --- | --- | --- |
| `0` | 成功 | 命令正常完成；`status` 未登录正常输出；`daemon` 收到 `SIGINT`/`SIGTERM` 优雅停机；`dry-run` 演习无错完成 |
| `1` | 通用运行时/IO/网络/服务错误 | 上传失败（重试耗尽）、磁盘满、DB 损坏、文件权限异常、`init` 目标已存在、`service` 权限不足等 |
| `2` | 配置或参数校验失败 | `config.toml` 缺失/语法错/旧字段非法值（`version!=1`、`soft_delete=false`、`format!="tar.zst"`）/`chunk_size_mb` 非 256KiB 倍数/`gsync init` 无效参数/未知 `--job` |
| `3` | 熔断触发（Circuit Breaker） | `sync` + `delete_extra=true` 计划删除数超过 `max_delete_count` 或 `max_delete_ratio` |
| `4` | 认证或凭证错误 | 未登录、Token 失效/被吊销（`invalid_grant`）、缺失 `client_id`、无头模式缺失 `GSYNC_MASTER_KEY`、`token.enc` 解密/篡改校验失败 |
| `6` | 进程锁重入冲突 | `gsync run` 获取 `sync.lock` 失败（已有另一备份进程运行中） |
| `130` / `143` | `gsync run` 被信号中断 | `gsync run` 收到 `SIGINT`（`130`）或 `SIGTERM`（`143`），已完成当前分片断点落盘后安全退出 |

### 4.2 `config.toml` 全字段契约表
所有字段以 spec §4 为准（未新增额外必填配置字段）。解析使用 `pelletier/go-toml/v2` 的 `DisallowUnknownFields()` 严格模式，防止拼写错误静默失效。

| 字段路径 | 类型 | 默认值（缺省行为） | 校验规则 |
| --- | --- | --- | --- |
| `version`（旧配置兼容） | `*int` | 可省略 | 仅接受 `1`；新模板与文档不再写入；其它值拒绝（退出码 `2`） |
| `schedule.interval_minutes` | `int` | `30` | 须 `>= 1`（`<= 10080`，7 天）；仅 `daemon` 使用，但始终校验 |
| `schedule.allowed_windows` | `[]TimeWindow` | `[]`（空数组表示 **24/7 全天候允许**） | 每项必填 `start` 与 `end` |
| `schedule.allowed_windows[].start` | `string` | 必填 | 严格 `HH:MM`（`00:00`–`23:59`），长度 5 |
| `schedule.allowed_windows[].end` | `string` | 必填 | 严格 `HH:MM`（`00:00`–`23:59`）；允许 `start > end` 表示跨夜区间（如 `22:00`–`06:00`），两边界均包含 |
| `security.dry_run`（可选高级） | `bool` | `false` | 与 CLI `--dry-run` 取逻辑 OR；模板默认不写入 |
| `security.max_delete_count`（可选高级） | `int` | `20` | 须 `>= 0`；`0` 表示不按绝对数量限制；`> 0` 时计划删除数 `D > max_delete_count` 触发熔断；模板默认不写入 |
| `security.max_delete_ratio`（可选高级） | `float64` | `0.10` | 须在 `[0.0, 1.0]`；`0` 表示不按比例限制；`> 0` 且远端总数 `R > 0` 时 `float64(D)/float64(R) > max_delete_ratio` 触发熔断；模板默认不写入 |
| `security.soft_delete`（旧配置兼容） | `*bool` | `true` | 仅接受 `true`（忽略，删除始终走回收站）；**显式设为 `false` 仍拒绝**（v1 物理禁止永久删除）；新模板与文档不再写入 |
| `security.chunk_size_mb`（可选高级） | `float64` | `8` | 须 `> 0` 且 `<= 256`；换算为字节 `chunkBytes = int64(math.Round(chunk_size_mb * 1024 * 1024))`，必须满足 `math.Abs(chunk_size_mb*4 - math.Round(chunk_size_mb*4)) < 1e-9` 且 `chunkBytes % (256*1024) == 0`（如 `8`、`1`、`0.5`、`0.25` 合法，`0.3`、`1.1`、`0`、`-1` 拒绝）；模板默认不写入 |
| `jobs` | `[]JobConfig` | 必填（`len >= 1`） | 至少配置 1 个 job；`jobs[].name` 全局唯一 |
| `jobs[].name` | `string` | 必填 | 非空，仅允许 `[A-Za-z0-9._-]`（避免 archive 文件名与路径注入），长度 1–64 |
| `jobs[].enabled` | `*bool` | `true` | `false` 时在全量 `run`/`daemon` 中跳过；显式 `--job <name>` 指定已禁用 job 时返回错误提示 |
| `jobs[].local_dir` | `string` | 必填 | 非空且须为当前 OS 绝对路径（`filepath.IsAbs` 并经 `filepath.Clean` 归一化，自动剥离尾随分隔符并保留盘符大小写及 UNC `\\server\share` 前缀；`DefaultTemplateForOS` 按 GOOS 生成对应合法示例：Windows 为 `'C:\Users\me\Documents\Work'`，POSIX 为 `"/Users/me/Documents/Work"`），不允许包含 NUL 字节；实际存在性在执行该 Job 时检查（`init`/`status` 不强求挂载） |
| `jobs[].remote_dir` | `string` | 必填 | 非空，须以 `/` 开头、不含 `\` 与 NUL 字节，**必须使用标准库 `path.Clean`（严禁使用 `filepath.Clean`，避免 Windows 将 `/` 转为 `\`）** 归一化（自动去除非根尾随 `/`），且清理前后均不得包含 `..` 段（如 `/Backups/Work`）；`/` 表示 My Drive 根目录（运行时由 `PathResolver.ResolveDir` 经 `GetFile(..., "root")` 解析并缓存为真实规范根 ID，后续目录操作与采纳校验一律使用真实 ID，不使用字面量 `"root"`） |
| `jobs[].strategy` | `string` | 必填 | 仅允许 `"archive"` 或 `"sync"` |
| `jobs[].exclude` | `[]string` | `[]` | 每项须通过 `scanner.NewFilter` 语法检查（有效 glob，支持 `*`、`?`、`[...]`、`**`），自动追加内置排除 `.DS_Store`、`Thumbs.db`、`desktop.ini` |
| `jobs[].archive_options.format`（旧配置兼容） | `string` | 可省略 | 当 `strategy=="archive"` 时仅接受 `"tar.zst"`（忽略），归档固定写 `tar.zst`；新模板与文档不再写入 |
| `jobs[].archive_options.keep_versions` | `*int` | `14` | 须 `>= 0`；`0` 表示不清理历史快照；`> 0` 表示仅保留最新 N 个快照 |
| `jobs[].sync_options.delete_extra` | `bool` | `false` | `false`=仅增不删（Copy）；`true`=单向镜像（受熔断与软删除保护） |

> 注：`config.toml` 新增字段为零，移除 `version`/`security.soft_delete`/`jobs[].archive_options.format` 三个死字段并把 `security.dry_run`/`max_delete_count`/`max_delete_ratio`/`chunk_size_mb` 降级为模板不写入的可选高级字段；旧配置文件因保留旧字段兼容解析而无需迁移。可选环境变量 `GSYNC_CONFIG_DIR`、`GSYNC_DATA_DIR`、`GSYNC_LOG_LEVEL`、`GSYNC_MASTER_KEY` 仅作运行时/部署覆盖，详见 §4.4–§4.7。

### 4.3 `state.db` DDL 与状态迁移契约
打开与连接池契约（`modernc.org/sqlite`，驱动名 `"sqlite"`）：
- **通过标准 RFC 3986 `file:` URI + `_pragma=` 查询串注入连接级 PRAGMA**（`modernc.org/sqlite` 在每条新建连接上按顺序执行全部 `_pragma` 查询参数，避免 `database/sql` 连接池重连导致 PRAGMA 丢失）：
  1. `Open(dbPath)` 先调用 `absDBPath, err := filepath.Abs(dbPath)`（同时清理尾随分隔符并解析 Windows 盘符相对路径如 `C:state.db`），再转为斜杠路径 `slashPath := filepath.ToSlash(absDBPath)`。
  2. 调用 `state.BuildSQLiteDSN(slashPath)` 构造标准 URI DSN：
     - **Windows 盘符前导 `/` 补齐（防 `invalid uri authority: C:`）**：若 `slashPath` 不以 `/` 开头（如 Windows 盘符路径 `C:/Users/me/AppData/Local/gsync/state.db` 或小写 `c:/...`），**必须补一个前导 `/`** 成为 `/C:/...`，再经 `url.URL{Scheme: "file", Path: slashPath, RawQuery: "_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=foreign_keys(ON)"}.String()` 产出合法三斜杠空 authority URI：
       ```text
       file:///C:/Users/me/AppData/Local/gsync/state.db?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=foreign_keys(ON)
       ```
       （严禁直接将未补 `/` 的 `C:/...` 传入 `url.URL.Path`，否则 `net/url` 会产出非法双斜杠 `file://C:/...`，导致 SQLite 将 `C:` 解析为 URI authority 并报错失败。）
     - **POSIX 与 UNC 不重复补 `/`**：POSIX 绝对路径 `/var/lib/gsync/state.db` 与 Windows UNC 路径 `//server/share/gsync/state.db` 已以 `/` 开头，**不重复补前导 `/`**（分别产出 `file:///var/lib/gsync/state.db?_pragma=...` 与 `file:////server/share/gsync/state.db?_pragma=...`）；`url.URL` 自动安全转义路径中的空格、`?`、`#`、`%` 并保留盘符大小写原样。（注：若用户在 Windows 上将 `GSYNC_DATA_DIR` 指向未映射盘符的 UNC 网络共享，部分 SQLite 构建未开启 `SQLITE_ALLOW_URI_AUTHORITY` 时可能拒绝 UNC `file:` URI，见 §10.1 `R-05` 建议映射盘符或使用本地 `%LOCALAPPDATA%`。）
- **单连接上限与即时激活**：`sql.Open("sqlite", dsn)` 后立即调用 `db.SetMaxOpenConns(1)`（单进程内串行化访问消除连接池竞争；跨进程并发如 `daemon` 写入与 `status` 只读由每连接生效的 `busy_timeout(5000)` + `WAL` 保障无 `SQLITE_BUSY`），并立即执行 `db.Ping()` 触发建连以第一时间暴露 URI/权限错误。
- **启动核验**：`Open()` 实查 `PRAGMA busy_timeout == 5000`、`PRAGMA journal_mode == "wal"`、`PRAGMA synchronous == 2`（`FULL`）、`PRAGMA foreign_keys == 1`、`PRAGMA quick_check == "ok"`，随后按 `PRAGMA user_version`（v1 = `1`）执行幂等建表迁移。

```sql
-- Schema version: PRAGMA user_version = 1

-- 1. 已备份文件快照表（仅 sync 策略写入；与 spec §5.2 完全一致）
CREATE TABLE IF NOT EXISTS sync_state (
    job_name       TEXT NOT NULL,
    rel_path       TEXT NOT NULL,
    file_id        TEXT NOT NULL,
    synced_md5     TEXT NOT NULL,
    local_mtime    INTEGER NOT NULL,  -- Unix 纳秒时间戳
    local_size     INTEGER NOT NULL,
    updated_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (job_name, rel_path)
);

-- 2. 分片上传断点表（sync 与 archive 共用；与 spec §5.2 完全一致）
CREATE TABLE IF NOT EXISTS upload_sessions (
    job_name       TEXT NOT NULL,
    rel_path       TEXT NOT NULL,     -- sync: 归一化相对路径; archive: 归档文件名
    session_uri    TEXT NOT NULL,
    local_mtime    INTEGER NOT NULL,
    local_size     INTEGER NOT NULL,
    created_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (job_name, rel_path)
);

-- 3. 任务运行记录表（支撑 gsync status 对 archive 与 sync 的最近备份时间与统计查询）
CREATE TABLE IF NOT EXISTS job_runs (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    job_name       TEXT NOT NULL,
    strategy       TEXT NOT NULL,
    started_at     INTEGER NOT NULL,  -- Unix 纳秒 UTC
    finished_at    INTEGER NOT NULL,  -- Unix 纳秒 UTC
    status         TEXT NOT NULL,     -- success|failed|dry_run|aborted_circuit_breaker|interrupted|skipped
    files_uploaded INTEGER NOT NULL DEFAULT 0,
    files_skipped  INTEGER NOT NULL DEFAULT 0,
    files_trashed  INTEGER NOT NULL DEFAULT 0,
    bytes_uploaded INTEGER NOT NULL DEFAULT 0,
    artifact_name  TEXT NOT NULL DEFAULT '',
    error_message  TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_job_runs_job_finished
    ON job_runs(job_name, finished_at DESC);

-- 4. Job 元数据表（检测 remote_dir 变更，避免 sync_state 陈旧 file_id 串写旧目录，见 §8.3）
CREATE TABLE IF NOT EXISTS job_meta (
    job_name       TEXT PRIMARY KEY,
    remote_dir     TEXT NOT NULL,
    updated_at     DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

**状态迁移规则**：
- `sync` 文件上传前：发起 resumable 会话成功后立即 `UPSERT upload_sessions`；每个分片收到 `308` 后保留该行（`local_mtime`/`local_size` 不变）。
- `sync` 文件上传成功且远端 `(md5Checksum, size)` 校验通过：在**单个 SQLite 事务**内 `INSERT OR REPLACE INTO sync_state` 并 `DELETE FROM upload_sessions WHERE job_name=? AND rel_path=?`。
- `sync` 文件脏读终止 / 会话过期重建：向 `session_uri` 发 `DELETE`（脏读时），删除 `upload_sessions` 行，**不修改** `sync_state`。
- `sync` `delete_extra` 软删除远端文件成功：删除 `sync_state` 对应行（以及可能残留的 `upload_sessions` 行）。
- `archive` 不写 `sync_state`；上传前写 `upload_sessions(job_name, archive_name, session_uri, mtime, size)`，上传与 MD5/size 校验通过后删除 `upload_sessions` 行并删除 `<DataDir>/tmp/<archive_name>`，最后写 `job_runs`。

### 4.4 `token.enc` 字节格式、加密参数与分级降级契约

#### 4.4.1 Keyring 可用性探测与降级顺序
1. **探测**：调用注入的 `Keyring.Get("gsync", "google-drive-token")`。
   - 返回 `nil` → OS Keyring 可用且已登录。
   - 返回 `ErrTokenNotFound`（映射 `zalando/go-keyring` 的 `keyring.ErrNotFound`）→ OS Keyring **可用**但未登录。
   - 返回其它任意错误（如 Linux 无 D-Bus / 无 Secret Service 守护进程）→ 判定为 `ErrKeyringUnavailable`，自动降级到加密文件 `<DataDir>/token.enc`。
2. **写入（`Save`）**：优先尝试 `Keyring.Set`；成功则删除可能遗留的 `token.enc`（保持单一事实源）。若返回非空错误且判定为不可用，记录 `WARN` 日志并写入 `token.enc`。
3. **读取（`Load`）**：先查 Keyring；若可用且找到直接返回；若 Keyring 返回 `ErrTokenNotFound` 则再检查是否存在 `token.enc`（兼容桌面环境切换后读取旧文件）；若 Keyring 不可用则直接读取 `token.enc`。
4. **删除（`Delete`）**：同时尝试 `Keyring.Delete`（忽略未找到/不可用错误）与 `os.Remove(token.enc)`（忽略 `ErrNotExist`）。

#### 4.4.2 Headless 主密码来源与非交互边界
1. 优先读取环境变量 `GSYNC_MASTER_KEY`（非空即用），其次复用 `cred.Manager` 当前进程内存缓存的已解锁口令（见第 4 条）。
2. 若上述均为空：检测 `stdin` 是否交互终端（`term.IsTerminal`）。
   - 是 TTY：写入 `token.enc` 时通过 `term.ReadPassword` 无回显提示输入并二次确认（拒绝空密码）；读取时提示输入一次。
   - 非 TTY（如 `systemd` 服务/管道）：直接返回 `ErrMasterKeyRequired`（退出码 `4`），提示设置 `GSYNC_MASTER_KEY`。
3. **`Status()` 零交互原则**：`cred.Manager.Status()` **绝不调用 `PassphraseProvider`、绝不触发 TTY 密码提示**；当 Keyring 不可用（或未存凭证）且 `<DataDir>/token.enc` 存在时，仅检查 `GSYNC_MASTER_KEY` 是否非空或内存是否已缓存口令——未提供时直接返回 `StatusInfo{LoggedIn: true, Backend: "file", Locked: true}`。
4. **会话级内存口令缓存（防 `daemon` 刷新阻塞）**：`cred.Manager` 在成功通过 `token.enc` 完成 `Load()` 或 `Save()` 后，在受 `sync.Mutex` 保护的内存字段中保留本次主密码（并在 `Delete()` 时清零）。因此 `gsync daemon` 在无 Keyring 环境下若以 TTY 前台解锁启动，后续 1 小时后 `ManagedTokenProvider` 刷新 Access/Refresh Token 回写 `token.enc` 时将直接复用内存口令，绝不会阻塞等待 TTY 输入（若以非交互后台服务启动，则由环境变量 `GSYNC_MASTER_KEY` 供给）。

#### 4.4.3 `token.enc` 二进制格式与安全参数
- **权限与原子写**：父目录 `<DataDir>` 在 Unix 强制 `0700`；写入同目录临时文件 `.token.enc.tmp.<16hex>`（`O_WRONLY|O_CREATE|O_EXCL`, perm `0600`）→ 显式 `Chmod(0600)` → `Write` → `Sync` → `Close` → `os.Rename` 覆盖 `token.enc`。Unix 下读取前检查 `fi.Mode().Perm() & 0077 == 0`，若组/其他用户有权限则拒绝读取并返回 `ErrInsecurePerms`。
- **字节布局（大端序，总头长固定 45 字节）**：

| 偏移 | 长度 | 字段 | 说明 / 固定默认值 |
| --- | --- | --- | --- |
| `0` | 4 B | Magic | ASCII `"GSYK"`（`0x47 0x53 0x59 0x4B`） |
| `4` | 1 B | Version | `0x01`（非 `0x01` 拒绝解密） |
| `5` | 1 B | KDF ID | `0x01` = Argon2id |
| `6` | 4 B | `time` | `uint32` BE，默认 `3`（校验范围 `1..100`） |
| `10` | 4 B | `memory` | `uint32` BE，单位 KiB，默认 `65536`（64 MiB；校验范围 `8192..1048576`） |
| `14` | 1 B | `threads` | `uint8`，默认 `4`（校验范围 `1..64`） |
| `15` | 1 B | `salt_len` | `uint8`，固定 `16` |
| `16` | 16 B | `salt` | `crypto/rand` 随机盐 |
| `32` | 1 B | `nonce_len` | `uint8`，固定 `12`（AES-256-GCM 标准 nonce） |
| `33` | 12 B | `nonce` | `crypto/rand` 随机 nonce |
| `45` | `N+16` B | `ciphertext \|\| tag` | AES-256-GCM 密文与 16 字节认证标签；**AAD = 完整 45 字节头 `blob[0:45]`**（篡改任意头部或密文字节均触发 `ErrDecryptFailed`） |

- **密钥派生**：`key := argon2.IDKey([]byte(passphrase), salt, time, memory, threads, 32)`，使用后清零内存切片。
- **明文内容**：`cred.Token` 的 JSON 序列化字节。

### 4.5 平台目录解析与 `credentials.json` 优先级
| 平台 (`GOOS`) | 配置目录（`config.toml`, `credentials.json`） | 数据与状态目录（`state.db`, `sync.lock`, `token.enc`, `tmp/`, `logs/gsync.log`） |
| --- | --- | --- |
| `darwin` | `~/Library/Application Support/gsync` | `~/Library/Application Support/gsync` |
| `linux` | `$XDG_CONFIG_HOME/gsync`（空或非绝对路径则 `~/.config/gsync`） | `$XDG_DATA_HOME/gsync`（空或非绝对路径则 `~/.local/share/gsync`） |
| `windows` | `%APPDATA%\gsync` | `%LOCALAPPDATA%\gsync`（空则回退 `%APPDATA%\gsync`） |

- **测试/部署覆盖环境变量**：若设置非空 `GSYNC_CONFIG_DIR` / `GSYNC_DATA_DIR`，优先使用该路径（便于离线测试与容器隔离）。
- **持久化排障日志**：`<DataDir>/logs/gsync.log`（目录 `0700`、文件与 `gsync.log.lock` `0600`，Unix；Windows 依赖用户私有 `%LOCALAPPDATA%` ACL），按单文件 5 MiB 轮转、最多保留 `gsync.log.1` ~ `.3` 三份；位于 `<DataDir>` 内，受 `config.ValidateWithDirs` 保护，绝不落入 `local_dir` 且不被备份上传。macOS 后台服务的 launchd `stdout`/`stderr` 捕获（`gsync.out.log`、`gsync.err.log`）通过 `LogDirectory` 固定在 `<DataDir>/logs/`，不参与 `gsync.log` 轮转；`service install` 会预先创建该目录供 launchd 启动时打开捕获文件。
- **`ClientID` / `ClientSecret` 读取优先级**（文件名统一遵循 spec §3.1 为复数 `credentials.json`）：
  1. `<ConfigDir>/credentials.json` 存在时最高优先：支持 Google Cloud Console 下载的标准格式 `{"installed":{"client_id":"...","client_secret":"...","auth_uri":"...","token_uri":"..."}}`，并兼容扁平 JSON `{"client_id":"...","client_secret":"..."}`。
  2. 回退到编译期 `-ldflags` 注入的 `auth.DefaultClientID` / `auth.DefaultClientSecret`。
  3. 若仍无非空 `client_id`，返回包装后的 `ErrMissingClientID`（退出码 `4`，错误信息包含应放置的 `credentials.json` 路径或缺失字段说明）。

### 4.6 Google API 端点与协议要点
所有 Base URL 均可通过 `ClientConfig` / `Endpoints` 注入（测试指向 `httptest.NewServer`），默认值为以下 Google 生产地址：

#### A. OAuth 2.0 端点
| 操作 | 方法与默认 URL | 关键请求/响应契约 |
| --- | --- | --- |
| 浏览器授权 | `GET https://accounts.google.com/o/oauth2/v2/auth` | Query：`client_id`、`redirect_uri=http://127.0.0.1:<port>/callback`、`response_type=code`、`scope=https://www.googleapis.com/auth/drive.file`、`access_type=offline`、`prompt=consent`、`state=<32B base64url>`、`code_challenge=<S256>`、`code_challenge_method=S256` |
| 授权码换票 | `POST https://oauth2.googleapis.com/token` | `application/x-www-form-urlencoded`：`grant_type=authorization_code`、`code`、`redirect_uri`、`client_id`、可选 `client_secret`、`code_verifier`；解析 `access_token`, `refresh_token`, `expires_in`, `token_type`, `scope` |
| 刷新 Access Token | `POST https://oauth2.googleapis.com/token` | `grant_type=refresh_token`、`refresh_token`、`client_id`、可选 `client_secret`；提前 60s 主动刷新；若响应含新 `refresh_token` 则回写持久化，否则保留原 `refresh_token` |
| 吊销 Token | `POST https://oauth2.googleapis.com/revoke` | `application/x-www-form-urlencoded`：`token=<refresh_token 或 access_token>`；`200 OK` 成功，`400` 且 `error=="invalid_token"` 视同已吊销 |

#### B. Google Drive REST API v3 端点（零 `files.delete`）
所有请求携带 `Authorization: Bearer <access_token>`。
> **JSON 数值字符串契约**：Google Drive REST API v3 将 `int64` 类型的 `size` 字段编码为 **JSON 字符串**（例如 `"size": "8388608"`、0 字节文件 `"size": "0"`；文件夹对象省略 `size` 字段）。`drive.RemoteFile.Size` 必须标注 `json:"size,string"`，且离线 `httptest` Fake Server 必须严格以 JSON 字符串返回 `size`（目录省略 `size`）。
> **根目录 `"root"` 别名规范 ID 契约**：Google Drive v3 在请求中接受 `"root"` 别名，但 `GET /drive/v3/files/root` 的 `id` 与根目录对象的 `parents` 数组**始终返回 My Drive 根目录的真实规范 ID**（如 `"0AI..."`），绝不返回 `"root"`。离线 `httptest` Fake Drive v3 必须将 `"root"` 别名映射为独立规范 ID（如 `"drive-root-id"`），并在 `GET /drive/v3/files/root` 及根目录文件/文件夹的 `parents` 中返回 `"drive-root-id"`（绝不返回 `"root"`）。

| 操作 | 方法与路径（相对 BaseURL） | 关键请求/响应契约 |
| --- | --- | --- |
| 查询单文件元数据 | `GET /drive/v3/files/{fileId}` | Query：`fields=id,name,mimeType,size,md5Checksum,createdTime,parents,trashed`（`size` 为 JSON 字符串）；用于① `PathResolver.ResolveDir` 以 `fileId="root"` 解析并缓存真实规范根 ID；② `UploadResumable` 遇 `404`/`410` 后按 §5.2 `matchesExpectedRemote` 校验 `ExistingFileID` 幂等采纳；`404` 返回 `nil, nil` |
| 列出子项 / 按名查找 | `GET /drive/v3/files` | Query：`q="'<parentID>' in parents and trashed = false"`（按名查询追加 `and name = '<escaped>'` 与 `mimeType` 过滤，名称内单引号 `'` 与反斜杠 `\` 须转义）、`spaces=drive`、`pageSize=1000`、`pageToken`、`fields=nextPageToken,files(id,name,mimeType,size,md5Checksum,createdTime,parents,trashed)`（`size` 为 JSON 字符串）；完整翻页直至 `nextPageToken==""`，每页前与重试退避监听 `stopCtx` |
| 创建目录 | `POST /drive/v3/files?fields=id` | JSON Body：`{"name":"<seg>","mimeType":"application/vnd.google-apps.folder","parents":["<parentID>"]}`；返回 `id` |
| 启动新建 Resumable 会话 | `POST /upload/drive/v3/files?uploadType=resumable&fields=id,name,size,md5Checksum,mimeType,parents,trashed` | Headers：`Content-Type: application/json; charset=UTF-8`、`X-Upload-Content-Type: application/octet-stream`、`X-Upload-Content-Length: <total>`；Body：`{"name":"<name>","parents":["<parentID>"]}`；从 `200 OK` 响应头读取 `Location` 作为 `session_uri` |
| 启动更新 Resumable 会话 | `PATCH /upload/drive/v3/files/{fileId}?uploadType=resumable&fields=id,name,size,md5Checksum,mimeType,parents,trashed` | Headers 同上；**Body 固定发送 `{"name":"<name>"}`**（禁止发送 `{}`，确保即使用户曾在云端手工改名也会同步还原期望文件名，避免 `delete_extra=true` 误删或漏备份）；保留原 `fileId` 与云端版本历史；若返回 `404` 则清零 `ExistingFileID` 并回退到 `POST` 新建 |
| 上传分片 | `PUT <session_uri>` | Headers：`Content-Length: <chunkLen>`、`Content-Range: bytes <start>-<end>/<total>`（注：0 字节空文件特例：`Content-Length: 0`，不带非法 `0--1/0` 范围头，直接 `PUT` 完成上传）；响应 `308`：无 `Range` 头视为 `nextOffset=0`，有 `Range: bytes=0-N` 则 `nextOffset=N+1`；`nextOffset > total` 立即报 `ErrInvalidRangeOffset`；`nextOffset <= offset` 计入连续无进展上限（`MaxRetries=5`）后报 `ErrUploadNoProgress`；响应 `200`/`201` 解析 JSON `RemoteFile`（`size` 为字符串）并强制比对 `localMD5 == remote.md5Checksum && localSize == remote.size` |
| 查询断点偏移 | `PUT <session_uri>` | Headers：`Content-Length: 0`、`Content-Range: bytes */<total>`；`308` 无 `Range` 头 → `offset=0`；有 `Range: bytes=0-N` → `offset=N+1`（`N+1 > total` 报 `ErrInvalidRangeOffset`）；`200`/`201` → 已落盘完成；`404`/`410` → 会话已过期/已清理，须先执行 §5.2(1) 幂等采纳查验后再决定是否重建 |
| 中止脏读会话 | `DELETE <session_uri>` | 仅对 resumable `session_uri` 发起（绝非 `/drive/v3/files/{id}`），期望 `499`/`200`/`204`/`404` |
| 软删除（唯一删除路径） | `PATCH /drive/v3/files/{fileId}?fields=id,trashed` | JSON Body：`{"trashed": true}`；校验响应 `200 OK` |

### 4.7 日志与脱敏契约
- **双写持久化**：使用 `log/slog`，默认 `INFO` 级经唯一 `RedactingHandler` 单次脱敏、单次格式化后，由 `logging.MultiSink` 独立写入 `stderr` 与 `<DataDir>/logs/gsync.log`（`stdout` 保留给 `status`/`init`/`login` 授权 URL 等命令输出）；通过 `GSYNC_LOG_LEVEL=debug|info|warn|error` 调整级别。生产装配为 `NewLogger(sink, level).With("pid", os.Getpid())`；`App.Execute` 对非 `status` 命令失败记录 `cli: command failed`（`command`/`exit_code`/`error`）；Engine 记录 `engine: job started` 与 `engine: job finished` / `engine: job interrupted` / `engine: job finished with error`（计数、耗时、错误）；Daemon 记录 `scheduler: daemon started` 与 `scheduler: daemon stopped` / `scheduler: daemon stopped with error`，不再重复输出 per-job 汇总；`sysservice` 服务托管 panic 经 `SetLogger` 写入同一日志。
- **轮转与安全**：`RotatingFileWriter` 惰性打开（`gsync status` 与 `--help` 绝不创建 `<DataDir>/logs`），单文件 5 MiB 轮转、最多保留 3 份备份（`gsync.log.1` ~ `.3`；`maxBackups=0` 直接替换不留备份）。Unix 下目录 `0700`、日志文件/备份/`gsync.log.lock` `0600`；`Lstat` 拒绝符号链接或非普通文件，`gofrs/flock`（200ms 超时后降级为无锁 `O_APPEND`，不阻塞备份）串行化跨进程轮转，每次写入后立即关闭句柄。
- **故障降级边界**：文件创建/打开/轮转/写入失败（只读目录、磁盘满、权限异常、符号链接）时 `MultiSink` 向 `stderr` 输出**一次**降级告警，日志持续输出到 `stderr`，业务备份与退出码不受影响，目录恢复可写后自动恢复落盘；注入 writer 的 `stderr` 写错误 / `EBADF` 类失败不阻断 `gsync.log` 落盘。**平台事实**：POSIX 下 `stderr` 为真实管道且读端已退出时，`write(fd 2)` 随 `EPIPE` 触发 `SIGPIPE`，Go 运行时按默认处置终止进程，本设计不承诺该场景（`gsync` 既有行为，非本次回归）；daemon / service 的 `stderr` 应重定向到文件或 `/dev/null`，不要接可能提前退出的管道。
- **只读取舍**：`gsync status` 保持零副作用（不创建 `<DataDir>`、`logs/`，不碰 `sync.lock`/`state.db` 写路径），因此 `status` 返回非 0 时错误仅上 `stderr`、不进入持久日志（README 排障说明已明示）。
- `RedactingHandler` 包装底层 `slog.Handler`：对所有属性键做大小写不敏感子串匹配（`token`、`refresh_token`、`access_token`、`client_secret`、`authorization`、`master_key`、`passphrase`、`password`、`secret`），命中一律替换为 `"[REDACTED]"`；URL 经 `SanitizeURL` 擦除敏感查询参数（`code`/`token`/`access_token`/`refresh_token`/`upload_id`）；业务代码严禁将凭证明文直接拼入日志消息或属性。

---

## 5. 数据与状态归属及收敛规则

### 5.1 事实源归属矩阵
| 数据/事实 | 归属位置 | 读写权限 | 说明 |
| --- | --- | --- | --- |
| 业务源文件内容与元数据 | `local_dir`（本地文件系统） | **只读**（绝对禁止写/改/删） | 唯一业务源真相；扫描时使用 `filepath.ToSlash` 归一化为相对路径，忽略符号链接（记 `WARN`）与内置/自定义 `exclude` |
| OAuth 凭证 | OS Keyring 或 `<DataDir>/token.enc` | `gsync` 独占读写 | 永不写入 `local_dir` 或日志 |
| 增量快照状态 (`sync_state`) | `<DataDir>/state.db`（本地 SQLite） | `gsync` 事务读写 | 仅 `sync` 策略写入；记录 `(job_name, rel_path) -> (file_id, synced_md5, local_mtime, local_size)`，用作快速跳过判断与更新 `file_id` 索引 |
| 分片断点会话 (`upload_sessions`) | `<DataDir>/state.db`（本地 SQLite） | `gsync` 读写 | `sync` 与 `archive` 共用；记录未完成 resumable `session_uri` 与发起时的 `(local_mtime, local_size)` |
| 运行历史统计 (`job_runs`) | `<DataDir>/state.db`（本地 SQLite） | `gsync` 追加写 | 供 `gsync status` 纯离线展示各 Job 最近执行时间、状态、字节数与错误 |
| 归档暂存包 | `<DataDir>/tmp/<archive>.tar.zst[.part]` | `gsync` 读写与清理 | 严禁落在 `local_dir`；上传成功落盘后立即删除，分片优雅停机时保留以供下次续传 |
| 进程互斥锁 | `<DataDir>/sync.lock` | `gsync` 非阻塞排他锁 | 防止定时任务与手动 `run` 重入 |
| 持久化排障日志 | `<DataDir>/logs/gsync.log`（`.1` ~ `.3` 备份 + `gsync.log.lock`） | `gsync` 本机独占写（目录 `0700`、文件/锁 `0600`） | 经 `RedactingHandler` 脱敏后的结构化文本；仅本机留存，绝不落入 `local_dir`、不被备份上传；`gsync status` 只读零副作用不创建/写入 |
| 云端目录树、文件实体、回收站 | Google Drive（`drive.file` 隔离空间） | `gsync` 仅创建/更新/移入回收站 | 云端存在性真相（`delete_extra` 与 `keep_versions` 清理以实时列出的云端非回收站对象为准，而非盲信本地表） |
| 路径→FolderID 映射 | 进程内存 `PathResolver` | 仅单次运行内存缓存 | 每次 `run`/每轮 `daemon` 独立解析（含 `"/" -> 真实规范 root.ID` 缓存），不跨进程持久化（避免云端目录被用户手工移入回收站导致陈旧缓存） |

### 5.2 分片上传、流式 MD5 与断点收敛规则
> **统一幂等采纳谓词 `matchesExpectedRemote(remote, req, localSize, localMD5)`（单处规范定义，其余章节均引用本定义）**：`sync`、`archive`、`200/201` 恢复、`404/410` 重建前查验与 `remote_dir` 变更后重建基线全部共用同一归属（前 4 项）+完整性（后 2 项）条件；其中 `req.ParentFolderID` 始终为 `PathResolver` 解析得到的规范文件夹 ID（`remote_dir = "/"` 时为经 `GetFile(..., "root")` 解析缓存的真实 `root.ID`，绝非字面量 `"root"`）：
> ```go
> remote != nil &&
>     !remote.Trashed &&
>     remote.MimeType != FolderMimeType &&
>     remote.Name == req.RemoteName &&
>     slices.Contains(remote.Parents, req.ParentFolderID) &&
>     remote.Size == localSize &&
>     strings.EqualFold(remote.MD5Checksum, localMD5)
> ```

1. **会话启动、恢复与 `404`/`410` 重建前归属校验幂等采纳**：
   - 进入 `UploadResumable` 前先检查 `if stopCtx.Err() != nil { return nil, ErrInterruptedAtChunk }`；随后查询 `sessions.Get(forceCtx, req.JobName, req.RelPath)`：
     - 若存在记录且本地文件当前 `(mtime, size)` 与会话记录一致：经 `doWithRetry(stopCtx, forceCtx, ...)` 向 `session_uri` 发 `PUT Content-Range: bytes */<total>`（单次在途 HTTP 绑定 `forceCtx`，请求前与 `RetryPolicy.Sleep` 监听 `stopCtx`；若在退避期间 `stopCtx` 取消则保留 `upload_sessions` 并立即返回 `ErrInterruptedAtChunk`）查询服务端已接收偏移 `offset`。
       - `308`：无 `Range` 头 → `offset = 0`；有 `Range: bytes=0-N` → `offset = N + 1`（若 `offset > totalSize` 立即返回 `ErrInvalidRangeOffset`）。先校验本地 `(mtime, size)` 未变，顺序读取本地 `[0..offset)` 喂入 `md5.New()` 恢复完整前缀哈希（块边界检查 `stopCtx`），再 `Seek(offset, io.SeekStart)` 继续分片上传。
       - `200`/`201`：服务端此前已落盘完成但本机在提交 SQLite 前崩溃！此时计算本地完整 MD5（`ComputeFileMD5(forceCtx, ...)`）并核对 `matchesExpectedRemote`：
         - 全部一致 → 直接返回 `UploadResult` 进入事务提交收敛；
         - 归属不匹配（不满足 `matchesExpectedRemote` 前 4 项归属条件）→ 清理 `upload_sessions`（`forceCtx`），清零 `req.ExistingFileID = ""` 后以 `POST` 在目标目录重建；
         - 归属匹配但 `(md5Checksum, size)` 不一致 → 软删除云端损坏文件（`TrashFile(forceCtx, remote.ID)`）并清理 `upload_sessions` 后返回 `ErrIntegrityMismatch`。
       - **`404`/`410`（会话已过期或已完成被服务端清理 — 重建前必须先执行幂等采纳查验，严禁盲目 `offset=0` 重建）**：
         1. 先检查 `if stopCtx.Err() != nil { return nil, ErrInterruptedAtChunk }`；随后重新 `os.Stat` 获取 `(localMtime, localSize)` 并流式计算完整 `localMD5`（`ComputeFileMD5(stopCtx, ...)`，若期间 `stopCtx` 取消则保留 `upload_sessions` 返回 `ErrInterruptedAtChunk`；若本地 `(mtime, size)` 变化则判定脏读/变更，清理旧会话后返回 `ErrDirtyRead`）。
         2. 按路径查远端是否已落盘（透传 `(stopCtx, forceCtx)`，双 Context 行为见 §5.5(4)）：
            - 若 `req.ExistingFileID != ""`（`sync` 更新既有远端文件）：调用 `c.GetFile(stopCtx, forceCtx, req.ExistingFileID)` 查询该 `file_id` 元数据；
            - 若 `req.ExistingFileID == ""`（覆盖 **`archive` 快照** 与 **`sync` 新文件** 两条路径）：调用 `c.FindChildByName(stopCtx, forceCtx, req.ParentFolderID, req.RemoteName, false)` 查询目标目录下同名非回收站文件。
         3. **归属+完整性采纳判定**：若满足 `matchesExpectedRemote(remote, req, localSize, localMD5)`：**直接采纳**——调用 `sessions.Delete(forceCtx, req.JobName, req.RelPath)` 清理过期 `upload_sessions` 行，记录 `INFO` 采纳日志，直接返回 `&UploadResult{FileID: remote.ID, MD5Checksum: localMD5, Size: localSize, LocalMtime: localMtime}`（不重传任何字节；`archive` 随后删除暂存包并进入 `keep_versions` 清理，`sync` 随后执行幂等 `CommitUploadSuccess` 提交 `sync_state`）。
         4. **不匹配处置与 `ExistingFileID` 清零规则**：
            - 若 `req.ExistingFileID != ""` 且 `GetFile` 返回对象不满足 `matchesExpectedRemote` 归属条件（含 `nil`/回收站/目录类型/云端改名/移出 `req.ParentFolderID`）：删除旧 `upload_sessions` 行，**强制清零 `req.ExistingFileID = ""`**，随后检查 `stopCtx.Err() != nil` 再以 `POST` 在 `req.ParentFolderID` 下以 `req.RemoteName` 从 `offset = 0` 重建新会话（单文件单次运行最多重建 1 次）。
            - 若归属全部匹配但 `(size, md5Checksum)` 与本地不一致（说明原会话确未完成）：删除旧 `upload_sessions` 行，检查 `stopCtx.Err() != nil` 后保持既有 `req.ExistingFileID`（`PATCH` 固定发 `{"name":"<name>"}`）或 `req.ExistingFileID == ""`（`POST`）从 `offset = 0` 新建会话（单文件单次运行最多重建 1 次）。
     - 若存在记录但本地 `(mtime, size)` 已变化（上次中断后本地被修改）：先尽力 `AbortUploadSession(forceCtx, sess.SessionURI)` 清理远端废会话，删除 `upload_sessions` 行（`forceCtx`），再按新文件从 `offset = 0` 发起新会话。
     - 若无记录：经 `doWithRetry(stopCtx, forceCtx, ...)` 发起 `POST`（新建，Body `{"name":"<name>","parents":["<parentID>"]}`）或 `PATCH`（已有 `file_id` 更新，**Body 固定发送 `{"name":"<name>"}`**）`uploadType=resumable`（重试退避遇 `stopCtx` 取消立即唤醒返回 `ErrInterruptedAtChunk` 且不写残缺 `upload_sessions`，详见 §5.5(4)），取得 `Location` 后立即 `sessions.Upsert(forceCtx, ...)`。
2. **单分片循环、脏读防护、`308` 边界与退避响应 `stopCtx`**：
   - 每次发送下一个分片 `[offset, end]` **之前**：
     - 先检查 `if stopCtx.Err() != nil { return nil, ErrInterruptedAtChunk }`（保留 `upload_sessions` 安全退出）；
     - 重新 `os.Stat(localAbsPath)` 核对 `(mtime, size)`：任一不等 → **判定脏读**：立即调用 `AbortUploadSession(forceCtx, sessionURI)` 终止远端会话，删除 `upload_sessions` 行（`forceCtx`），**不写 `sync_state`**，返回 `ErrDirtyRead`（本文件本周期放弃，记 `WARN`，不中断其它文件，下周期重传）。
   - 分片前通过 `hasher.(encoding.BinaryMarshaler).MarshalBinary()` 拍下当前 `offset` 处的 MD5 内部状态**不透明二进制快照**（Go 标准库 `crypto/md5` 实际为 92 字节；实现必须将其作为不透明 `[]byte` 处理，**不得硬编码快照长度常量**），发送分片（单次在途 HTTP `PUT` 绑定 `forceCtx`）时用 `io.TeeReader(io.LimitReader(file, chunkLen), hasher)` 边读边发边算 MD5：
     - **收到 `308` 时的严格边界处理**：
       - 无 `Range` 响应头 → 统一视为 `nextOffset = 0`（服务端尚未持久化任何字节）；有 `Range: bytes=0-N` → `nextOffset = N + 1`（无法解析的畸形 `Range` 头立即报错）。
       - **`nextOffset > totalSize`**：立即中止并返回 **`ErrInvalidRangeOffset`**（0 次重试，绝不越界 `Seek`）。
       - **`nextOffset <= offset`（零进度或偏移回退）**：递增连续无进展重试计数（受 `RetryPolicy.MaxRetries` 默认 5 次上限约束）；若已超上限立即返回 **`ErrUploadNoProgress`**（杜绝无限重发死循环）；否则先检查 `stopCtx.Err() != nil`（命中即返回 `ErrInterruptedAtChunk`），经退避休眠（同时监听 `stopCtx`/`forceCtx`）后用快照恢复或从头补算 `[0..nextOffset)` 的 MD5 并 `Seek(nextOffset, 0)` 对齐 `offset = nextOffset`。
       - **`nextOffset > offset`（正向进展）**：重置连续无进展计数为 `0`；若 `nextOffset == offset + chunkLen`（正常全片接收）直接保留流式 `hasher` 并 `Seek(nextOffset, 0)`；若 `offset < nextOffset < offset + chunkLen`（部分接收）用快照恢复并补读 `[offset..nextOffset)` 喂入 `hasher`，再强制 `file.Seek(nextOffset, 0)` 对齐 `offset = nextOffset`。
     - **发生 `408`/`429`/`5xx`/限流 `403`/网络中断时**：进入退避前检查 `stopCtx` 并通过联动 `waitCtx`（基于 `context.AfterFunc`，详见 §5.5(4)）在 `stopCtx` 取消时立即唤醒返回 `ErrInterruptedAtChunk`；休眠完成且 `stopCtx.Err() == nil` 后，经 `doWithRetry(stopCtx, forceCtx, ...)` 发 `Content-Range: bytes */<total>` 查询真实偏移并按上条 `308`（或 `404`/`410` 幂等采纳）规则对齐再重发，绝不盲目重发同一偏移导致错位。
   - **分片边界优雅退出**：每片收到 `308` 且对齐完成后立即检查 `stopCtx.Err() != nil`：若已收到 `SIGINT`/`SIGTERM`，保留 `upload_sessions`（与 `archive` 暂存包）并返回 `ErrInterruptedAtChunk`，安全收尾退出，下次无缝续传。
3. **端到端落盘校验与事务提交（绑定 `forceCtx`）**：
   - 收到 `200`/`201` 后解析 `RemoteFile`（`size` 按 `json:"size,string"` 解码），校验 `hex.EncodeToString(hasher.Sum(nil)) == strings.ToLower(remote.MD5Checksum)` 且 `totalSize == remote.Size`。
   - **任一不符**：立即调用 `TrashFile(forceCtx, remote.ID)`（`PATCH trashed=true`）将云端损坏文件移入回收站，删除 `upload_sessions` 行（绑定 `forceCtx`），**绝不写 `sync_state`**，返回 `ErrIntegrityMismatch`。
   - **校验通过**：
     - `sync`：单 SQLite 事务 `CommitUploadSuccess(forceCtx, rec, true)`（`UPSERT sync_state` + `DELETE upload_sessions`；即便首信号在末片在途期间已取消 `stopCtx`，仍由未取消的 `forceCtx` 保证状态可靠落盘）。
     - `archive`：`DeleteUploadSession(forceCtx, ...)` + 删除 `<DataDir>/tmp/<archive_name>`。
4. **崩溃恢复收敛证明**：
   - 崩溃在分片中 → 重启由 `upload_sessions` 查 `308` 续传，零数据丢失。
   - 崩溃在 `200 OK` 后、SQLite 提交/暂存包清理前 → 重启查询 `session_uri`：无论返回 `200` 还是会话已清理返回 `404`/`410`，均按 §5.2(1) 统一经 `matchesExpectedRemote`（`ParentFolderID` 为规范 ID，含已解析的 `root.ID`）执行幂等采纳并清理 `upload_sessions`（及 `archive` 暂存包），**`archive` 与 `sync` 均零重复文件、零冗余重传**；归属不匹配则清零 `ExistingFileID` 并以 `POST` 重建。
   - 崩溃在 `TrashFile` 后、删 `sync_state` 前 → 下次扫描本地已无该文件、远端也已无该文件，孤立 `sync_state` 行在下一次 `sync` 清理阶段一并回收。

### 5.3 `archive` 策略详细规则
1. **快照命名**：`<job_name>-<YYYYMMDD-HHMMSSZ>.tar.zst`（UTC，如 `kline-archive-20261215-023000Z.tar.zst`）。先经 `PathResolver.ResolveDir(stopCtx, forceCtx, remoteDir, !dryRun)` 取得规范 `rootFolderID`（`remote_dir = "/"` 时为经 `GetFile(..., "root")` 缓存的真实 `root.ID`），上传前经 `ListChildren(stopCtx, forceCtx, rootFolderID)` 列出 `remote_dir` 现有快照，若同秒同名冲突则顺延 `-001`..`-999` 后缀，绝不覆盖历史快照。
2. **空源与不完整源保护**：若 `local_dir` 不存在/不可读，或经内置+自定义 `exclude` 过滤后有效文件数为 `0`，立即失败返回 `ErrEmptySourceDir`；若扫描时有目录或文件读不到（权限、`EIO`），立即失败返回 `ErrIncompleteSourceTree`（两者均写 `job_runs.status="failed"`），**不打包、不上传、不触发 `keep_versions` 清理**（防止未挂载磁盘或权限故障导致历史快照被残缺快照顶掉）。
3. **打包、源文件变更复核与断点续传复用**：
   - 先检查 `upload_sessions`（`forceCtx`）中是否存在该 `archive` job 的未完成会话，且对应 `<DataDir>/tmp/<rel_path>` 仍存在且 `(mtime, size)` 与记录一致：
     - 是 → 直接复用该暂存包并调用 `UploadResumable(stopCtx, forceCtx, ...)` 续传，避免重复压缩数 GB 数据（若此前在 `200 OK` 后崩溃且会话已返回 `404`/`410`，通过 §5.2(1) `FindChildByName` 归属+完整性幂等采纳直接收敛，清理 `upload_sessions` 与暂存包后进入 `keep_versions`，不产生同名重复快照）。
     - 否 → 清理残留过期会话与 `<DataDir>/tmp/` 下该 job 的孤立暂存文件，然后只读扫描 `local_dir`（`ScanDir(stopCtx, ...)`）并用 `PackTarZst(stopCtx, ...)`（`archive/tar` + `klauspost/compress/zstd` 多线程编码器）流式写入 `<DataDir>/tmp/<name>.part`：
       - 对每个源文件，以只读打开句柄 `f` → 先核对 `f.Stat()` 的 `(mtime, size)` 与扫描值一致 → 写入 tar 头（`Name: file.RelPath`（`/` 归一化）、`Size: file.Size`）→ `io.CopyN(tw, f, file.Size)`（检测文件**变小/截断**，拷贝块边界响应 `stopCtx`）→ **`io.CopyN` 完成后再次对同一已打开句柄调用 `f.Stat()` 复核 `(mtime, size)` 仍与扫描值完全一致**（检测打包期间源文件被追加写入**变大**或原地修改）；
       - 上述任一步发现不一致（变小、变大或 `mtime` 变更），立即关闭句柄、删除 `<DataDir>/tmp/<name>.part` 并返回 **`ErrSourceModified`**；
       - 关闭 `tar.Writer` → 关闭 `zstd.Encoder` → `file.Sync()` 成功后原子 `Rename` 为 `<DataDir>/tmp/<name>`，随后按 §5.2 分片上传。
4. **`keep_versions` 清理顺序与熔断关系**：
   - 仅在新快照上传（或幂等采纳）、MD5/size 校验通过并清理暂存包后执行。
   - 经 `ListChildren(stopCtx, forceCtx, rootFolderID)` 仅匹配 `remote_dir` 根下（不递归子目录）严格符合 `^<job_name>-\d{8}-\d{6}Z(-\d{3})?\.tar\.zst$` 且 `MimeType != FolderMimeType` 的非回收站文件，不触碰用户其它文件。
   - 按文件名内时间戳降序排列（同秒按 `CreatedTime` 降序、`ID` 降序），保留前 `keep_versions` 个，其余在每次调用前检查 `stopCtx.Err() != nil` 后依次调用 `TrashFile(forceCtx, id)`（`PATCH trashed=true`）。`keep_versions == 0` 时不清理。
   - **与熔断的关系**：`archive` 的 `keep_versions` 滚动属于显式保留策略，**不受 `max_delete_count`/`max_delete_ratio` 熔断限制**（熔断仅作用于 `sync` 的 `delete_extra`；`archive` 的防误清空防线由「空源拒打包 + 新包校验成功后才清理旧包 + 全部移入回收站」保证）。
5. **不写 `sync_state`**：`archive` 绝不向 `sync_state` 写入任何行（避免海量碎文件膨胀 DB），统计写入 `job_runs`（绑定 `forceCtx`，含 `artifact_name`、`bytes_uploaded`、`files_trashed`）。

### 5.4 `sync` 策略详细规则
采用严格的两阶段 **Plan → Guard → Apply**：
1. **Plan（只读扫描与差异计算）**：
   - 校验 `local_dir` 存在且为目录（否则直接失败，**绝不**将缺失目录当空目录同步）。
   - 只读递归扫描 `local_dir`（`ScanDir(stopCtx, ...)`），产出 `localMap[relSlashPath]LocalFile`；读取 `sync_state` 中该 job 全部行 `stateMap`（`ListSyncRecords(forceCtx, ...)`）。
   - 判定每个本地文件（循环边界检查 `stopCtx.Err() != nil`）：
     - `stateMap` 存在且 `LocalMtime == row.LocalMtime && LocalSize == row.LocalSize` → `Skip`。
     - `stateMap` 存在且 `LocalSize == row.LocalSize`（仅 mtime 变更）→ 计算本地 MD5（`ComputeFileMD5(stopCtx, ...)`）：若与 `row.SyncedMD5` 一致 → 仅 `UpdateSyncMtime(forceCtx, ...)`（非 dry-run），计 `Skip`；否则 → `Upload(update existing file_id)`。
     - 其余（新文件或大小变更）→ `Upload`。
   - 当 `sync_options.delete_extra == true`：
     - **远端枚举范围**：经 `PathResolver.ResolveDir(stopCtx, forceCtx, remoteDir, false)`（`remote_dir = "/"` 时解析并缓存真实规范 `root.ID`）与递归 `ListChildren(stopCtx, forceCtx, folderID)`（每层目录与每页边界均监听 `stopCtx`）列出 `remote_dir` 对应规范 `rootFolderID` 下所有非回收站文件（排除 `application/vnd.google-apps.folder` 本身，以 `/` 拼接每个文件的相对路径 `relSlashPath` 与 `fileID`；若 `remote_dir` 尚不存在则远端集合为空 `R=0`）。
     - **待删集合 `toDelete` 与 `exclude` 显式标注**：远端存在但不在 `localMap` 中的文件均纳入 `toDelete`。对 `toDelete` 中每一项调用 `filter.ShouldExclude(relSlashPath, false)` 区分原因：`excluded_by_rule`（因 `exclude` 规则被排除但云端已有旧备份）与 `missing_locally`（本地已删除）。当存在 `excluded_by_rule` 待删项时，计划日志与 `--dry-run` 输出必须显式标注（如 `[DELETE (excluded)] <rel_path>`）并输出 `WARN` 汇总提醒（注明新增 `exclude` 叠加 `delete_extra=true` 将软删除云端对应文件）。
     - **不可读路径保护**：`ScanDir` 返回的 `[]UnreadableEntry`（读不到的目录或文件，相对 `local_dir` 的路径）是本次扫描的盲区。凡 `relSlashPath` 等于某个不可读条目、或位于某个不可读目录之下的远端文件，**一律不进入 `toDelete`**，且这些路径对应的 `sync_state` 行不被孤儿清理删除：其本地孪生文件可能仍存在，只是这一轮读不到。同时把本次 Job 记为 `failed`（`recordFileFailure`）并 `WARN` 输出不可读清单，避免永久性权限故障在 `status` 里无声无息。
2. **Guard（熔断判定，早于一切云端写入）**：
   - 设 `R = len(remoteFiles)`（本次运行前 `remote_dir` 下非回收站远端文件总数），`D = len(toDelete)`：
     - 若 `(max_delete_count > 0 && D > max_delete_count)` **OR** `(max_delete_ratio > 0 && R > 0 && float64(D)/float64(R) > max_delete_ratio)`：
       - **立即中止整个 Job**（不上传、不删任何文件），记录 `ERROR` 告警日志（同时列出其中命中 `exclude` 的待删数）与 `job_runs(status="aborted_circuit_breaker")`（绑定 `forceCtx`），返回 `ErrCircuitBreakerTripped`（退出码 `3`）。
   - **设计注记**：对于小目录（如 `R=5`，`max_delete_ratio=0.10`），删除 1 个文件比例为 `20% > 10%` 亦会保守触发熔断；此行为符合 spec §4 的 10% 严格红线，用户可通过 `--dry-run` 演习确认或按需调高 `max_delete_ratio`。
3. **Dry-Run 短路**：
   - 若 `dryRun == true`：向 `stdout` 输出完整计划（待上传文件清单、待跳过数、待软删除清单——其中命中 `exclude` 规则的远端文件必须显式标为 `[DELETE (excluded)] <rel_path>`——及估算字节数），**零云端写/建目录/上传/软删除调用**，不改 `sync_state`/`upload_sessions`，写 `job_runs(status="dry_run")`（绑定 `forceCtx`）并返回成功。
4. **Apply（执行上传与软删除）**：
   - 上传阶段：对每个待上传文件，先检查 `stopCtx.Err() != nil`（已取消则中止后续文件并进入优雅收尾）；经 `drive.NewPathResolver(e.drive)`（透传 `(stopCtx, forceCtx)`）解析规范 `rootFolderID`（含 `remote_dir="/"` -> 真实 `root.ID`）与 `EnsureParentDirs` 确保远端父目录存在并得到规范 `parentFolderID`（云端文件名取 `path.Base(relSlashPath)`、父目录路径取 `path.Dir(relSlashPath)`）；若 `sync_state` 无 `file_id`，先调 `FindChildByName(stopCtx, forceCtx, parentFolderID, remoteName, false)` 查目标父目录是否已有同名非回收站文件——若存在且满足 §5.2 `matchesExpectedRemote`，则直接采纳并通过 `CommitUploadSuccess(forceCtx, rec, true)` 写入 `sync_state` 跳过上传；若归属一致但 `(Size, MD5)` 不同，则用该 `remote.ID` 走 `PATCH` 覆盖（固定发送 `{"name":"<name>"}`，避免 Drive 同目录产生同名重复文件）。若此前有未完成 `upload_sessions` 且在 `200 OK` 后崩溃，则通过 §5.2(1) 幂等采纳直接收敛不重传。
   - 删除阶段（仅 `delete_extra == true`）：
     - **文件级软删除**：逐个检查 `stopCtx.Err() != nil`，调用 `TrashFile(forceCtx, remote.ID)`（`PATCH {"trashed": true}`）；仅在软删除 API 返回 `200 OK` 后，从 `sync_state` 与 `upload_sessions` 删除对应 `(job_name, rel_path)` 行（绑定 `forceCtx`）。
     - **不做目录级删除**：绝不对文件夹调用 `TrashFile`（防止因分页/并发误差误删整棵子树）；空子目录保留（零 Drive 存储配额占用）。
   - **本地文件改名行为**：v1 不做 move/rename 检测；本地 `a.txt -> b.txt` 表现为 `b.txt` 作为新文件上传；`delete_extra=false` 时 `a.txt` 保留在云端；`delete_extra=true` 时 `a.txt` 被软删除并移出 `sync_state`（批量改名触发超阈值时由熔断拦截保护）。
5. **孤立 `sync_state` 清理**：当 `delete_extra == true` 且远端枚举已确认某 `sync_state` 行在本地与远端均不存在时，清理该孤立行（`DeleteSyncRecord(forceCtx, ...)`）；`delete_extra == false` 时保留既有 `sync_state` 行。

### 5.5 调度器（`daemon`）与优雅退出规则
1. **启动检查**：经 `ServiceManager.RunInteractiveOrService` 启动后，先加载校验 `config.toml`，验证已存在有效凭证（未登录直接失败退出 `4`，避免静默空转；若使用 `token.enc` 且交互解锁成功，内存保留口令供后续 Token 刷新复用），再立即执行一次时间窗判定与任务触发（不必苦等首个 `interval_minutes`）。
2. **周期循环与时间窗**：
   - `time.NewTicker(time.Duration(interval_minutes) * time.Minute)`。
   - 时间窗按本机时区（`clock.Now()`）的「当天分钟数 `h*60+m`」判定：
     - `allowed_windows` 为空 → 恒允许。
     - 普通区间（`start <= end`）：`nowMin >= startMin && nowMin <= endMin`。
     - 跨夜区间（`start > end`，如 `22:00`–`06:00`）：`nowMin >= startMin || nowMin <= endMin`。
   - 时间窗仅门控周期启动；已启动的任务跨过窗口右边界时允许自然完成。
3. **非阻塞防重入**：每次触发前调用 `locker.TryLock()`；若已被占用则记录 `WARN("previous sync still running, skipping tick")`，**不报错误、不退出**。
4. **双 Context 语义收敛与双信号优雅退出（函数级硬契约）**：
   - 全链路**仅存在两个运行时 Context**（由 `cli`/`sysservice.RunInteractiveOrService` 从根 `rootCtx` 派生注入）：
     - **`stopCtx`**：首个 `SIGINT`/`SIGTERM`（或系统服务 `Stop` 回调）触发取消；**覆盖全部循环边界与全部 `RetryPolicy.Sleep` 重试退避**——首信号到达后，**仅允许当前正在执行的单次在途 HTTP 请求及随后的落盘收尾完成**，绝不开启新的重试休眠、下一页翻页、下一目录段、下一分片、下一文件或下一 Job，绝不空睡直至 30s `forceCtx` 到期。
     - **`forceCtx`**：第二个 `SIGINT`/`SIGTERM` 或自首信号起 `30s` 宽限计时器到期后触发取消；**仅绑定单次在途 HTTP 请求、`TrashFile`、`AbortUploadSession`、Token 刷新（服务在途请求）、SQLite 提交与 `RecordJobRun`**，确保首信号后在途末片提交、`TrashFile` 清理损坏文件及 `job_runs(status="interrupted")` 落盘不被误中断，同时兜底强杀卡死的单次网络 I/O。
   - **函数级 Context 绑定硬契约表**：

| 包 / 函数（签名） | 绑定 `stopCtx` 的部分（首信号立即响应） | 绑定 `forceCtx` 的部分（首信号不中断，受 30s/二次信号兜底） | 首信号取消 `stopCtx` 后的确定行为 |
| --- | --- | --- | --- |
| `drive.Client.GetFile(stopCtx, forceCtx, fileID)` | 请求发起前检查、所有 `RetryPolicy.Sleep` 退避与下次重试前检查 | 单次在途 `http.NewRequestWithContext(forceCtx, ...)` 与对应 `Tokens.AccessToken(forceCtx)` | 完成当前在途请求后若需重试则立即唤醒，返回 `ErrOperationInterrupted`（不进入 1+2+4+8+16s 退避） |
| `drive.Client.ListChildren(stopCtx, forceCtx, parentID)` | 每页 `pageToken` 翻页循环边界、所有 `RetryPolicy.Sleep` 退避与重试前检查 | 单次在途页 HTTP 请求与对应 Token 获取 | 完成当前在途页后立即停止翻页与重试，返回 `ErrOperationInterrupted` |
| `drive.Client.FindChildByName(stopCtx, forceCtx, parentID, name, wantFolder)` | 请求前、翻页边界、所有 `RetryPolicy.Sleep` 退避与重试前检查 | 单次在途 HTTP 请求与对应 Token 获取 | 完成当前在途请求后立即停止重试，返回 `ErrOperationInterrupted` |
| `drive.Client.CreateFolder(stopCtx, forceCtx, parentID, name)` | 请求前、所有 `RetryPolicy.Sleep` 退避与重试前检查 | 单次在途 HTTP 请求与对应 Token 获取 | 完成当前在途请求后立即停止重试，返回 `ErrOperationInterrupted` |
| `drive.PathResolver.ResolveDir(stopCtx, forceCtx, ...)` / `EnsureParentDirs(stopCtx, forceCtx, ...)` | 解析 `"/"` 根目录前与逐级目录段循环边界（每段进入前检查 `stopCtx.Err()`），并向 `FolderClient`（含 `GetFile(..., "root")`）透传 `(stopCtx, forceCtx)` | 仅底层单次在途 `GetFile("root")` / 目录查询 / 创建 HTTP 请求 | 完成当前在途请求后立即返回 `ErrOperationInterrupted`，不继续后续目录段 |
| `drive.Client.UploadResumable(stopCtx, forceCtx, req, sessions)` | 函数入口、建会话 `POST`/`PATCH` 发起前与 `RetryPolicy.Sleep`、断点查询 `PUT bytes */total` 重试前与 `Sleep`、`404/410` 采纳查验（`ComputeFileMD5`/`GetFile`/`FindChildByName`）与重建前、每分片发送前与 `308` 对齐后边界、分片与零进展重试前与全部 `RetryPolicy.Sleep` | 单次在途 HTTP 请求（`POST`/`PATCH`/`PUT`/`PUT bytes */total`）、`SessionStore`（`Get`/`Upsert`/`Delete`）、`200/201` 恢复收敛 MD5 校验、`AbortUploadSession`（脏读清理）、`TrashFile`（MD5/size 不符清理） | 1) 建会话或分片遇 `503`/`429` 退避时立即唤醒返回 `ErrInterruptedAtChunk`（建会话未落盘不写残缺 `upload_sessions`）；2) 若末片在途恰好返回 `200 OK`，完成 MD5 校验后由 `forceCtx` 正常提交 `CommitUploadSuccess`；3) 若分片返回 `308`，保留 `upload_sessions`（与暂存包）返回 `ErrInterruptedAtChunk` |
| `drive.Client.TrashFile(forceCtx, fileID)` / `AbortUploadSession(forceCtx, sessionURI)` | 无（由上层循环在每次调用前检查 `stopCtx`） | 全部单次/收尾请求绑定 `forceCtx` | 已开始的损坏文件 `TrashFile` 或脏读 `DELETE session_uri` 不被首信号中断；上层 `delete_extra` / `keep_versions` 循环不再发起下一文件的 `TrashFile` |
| `drive.RetryPolicy.Sleep(waitCtx, d)` | `Client` 构造联动 `waitCtx`（任一取消 `stopCtx` 或 `forceCtx` 即刻唤醒） | 同时受 `forceCtx` 兜底取消 | 首信号取消 `stopCtx` 后毫秒级返回，绝不空睡 |
| `scanner.ScanDir(stopCtx, ...)` / `archiver.PackTarZst(stopCtx, ...)` | 全部目录遍历、文件与拷贝块循环边界绑定 `stopCtx` | 无（`PackTarZst` 取消时同步清理本地 `.part` 文件） | 首信号立即中止本地扫描/打包并清理 `.part`，返回 `stopCtx.Err()` |
| `scanner.ComputeFileMD5(readCtx, absPath)` | `sync` Plan（mtime 变更比对）与 `404/410` 采纳前传入 `stopCtx` | `200/201` 恢复收敛校验传入 `forceCtx` | 计划/重建前大文件哈希即时响应 `stopCtx`；已落盘 `200/201` 校验不受首信号中断 |
| `state.Store.*(forceCtx, ...)`（含 `CommitUploadSuccess`、`UpsertUploadSession`、`DeleteUploadSession`、`UpdateSyncMtime`、`DeleteSyncRecord`、`RecordJobRun`、`ResetJobForRemoteDir` 等） | 无 | 全部 SQLite 读写与事务提交统一绑定 `forceCtx`（`status` 只读命令传 `cmdCtx`） | 确保在途末片 `200 OK` 提交、断点保存与 `RecordJobRun(status="interrupted")` 可靠落盘后再关闭 DB |
| `auth.ManagedTokenProvider.AccessToken(forceCtx)` / `ForceRefresh(forceCtx)` / `OAuthClient.Refresh(forceCtx, ...)` | 无（是否发起新请求由上层 `Client` 的 `stopCtx` 门控决定） | 服务单次在途请求或 `TrashFile` 时绑定 `forceCtx` | 不因首信号打断在途请求鉴权；在途请求遇 `401` 且 `stopCtx` 已取消时 `Client` 不再发起 `ForceRefresh` 重试 |
| `engine.Engine.Run(stopCtx, forceCtx, opts)` / `scheduler.Daemon.Run(stopCtx, forceCtx, cliDryRun)` | Job 间、文件间、远端递归列举目录间、`delete_extra`/`keep_versions` 逐文件删除前、ticker 等待边界均检查 `stopCtx` | `RecordJobRun(forceCtx, ...)` 及向下层持久化/在途调用透传 `forceCtx` | 收尾写入 `job_runs(status="interrupted")`，释放 `sync.lock`，关闭 `state.db`（`daemon` 退出码 `0`，`run` 退出码 `130`/`143`） |
| `sysservice.ServiceManager.RunInteractiveOrService(rootCtx, runFunc)` | 从 `rootCtx` + 首信号/服务 `Stop` 派生 `stopCtx` | 从 `rootCtx` + 二次信号/30s 宽限定时器派生 `forceCtx` | 统一驱动 `daemon` 交互与系统服务（含 Windows SCM）的双 Context 生命周期 |
| `auth.OAuthClient.Login(cmdCtx)` / `Revoke(cmdCtx, ...)` | 单命令交互生命周期 `cmdCtx`（无分片双 Context 需求） | — | `Ctrl-C` 立即中止登录回调监听或撤销请求 |

---

## 6. 可观察验收清单

所有验收项均为**全离线可执行、可断言**的命令或自动化测试断言（均在 `easygsync/` 目录下执行）。

| 编号 | 验收项 | 执行命令 / 触发条件 | 预期输出 / 退出码 / 可观察副作用 |
| --- | --- | --- | --- |
| **AC-01** | `chunk_size_mb`（可选高级）非 256KiB 倍数拒绝 | `go test ./internal/config -run TestChunkSizeValidation` + 集成执行 `gsync run`（配置 `chunk_size_mb = 0.3`、`1.1`、`0`、`-1`） | 校验返回错误；`gsync run` 退出码 `2`；`chunk_size_mb = 0.25`、`0.5`、`8` 通过；模板/`init` 输出不含该字段 |
| **AC-02** | `soft_delete = false`（旧字段）拒绝 | `go test ./internal/config -run TestSoftDeleteFalseRejected` | 显式 `soft_delete = false` 仍被拒绝（退出码 `2`）；`soft_delete = true` 与省略等价（默认始终软删除）；模板/`init` 输出不含该字段 |
| **AC-03** | 熔断 — `max_delete_count` | `go test ./internal/engine -run TestSyncCircuitBreakerCount`（`delete_extra=true`, `max_delete_count=2`, `max_delete_ratio=1.0`, 远端多余 3 个文件） | 返回 `ErrCircuitBreakerTripped`（CLI 退出码 `3`）；Fake Drive 收到 **0 次**上传/软删除写请求；`job_runs.status == "aborted_circuit_breaker"` |
| **AC-04** | 熔断 — `max_delete_ratio` | `go test ./internal/engine -run TestSyncCircuitBreakerRatio`（`delete_extra=true`, `max_delete_count=100`, `max_delete_ratio=0.10`, 远端 10 个文件、计划删 2 个即 20%） | 返回 `ErrCircuitBreakerTripped`（CLI 退出码 `3`）；Fake Drive 收到 **0 次**写请求；`job_runs.status == "aborted_circuit_breaker"` |
| **AC-05** | 跨夜时间窗判断 | `go test ./internal/config -run TestOvernightTimeWindow`（窗口 `22:00`–`06:00`） | `22:00`、`23:59`、`00:00`、`03:30`、`06:00` 返回 `true`；`06:01`、`12:00`、`21:59` 返回 `false`；空 `allowed_windows` 对任意时刻返回 `true` |
| **AC-06** | 软删除与零 `files.delete` 不变量 | `go test ./internal/drive ./internal/engine -run 'TestSoftDelete\|TestNoFilesDeleteStatic'` | 1) `sync delete_extra` 与 `archive keep_versions` 仅发出 `PATCH /drive/v3/files/{id}` 且 body 含 `{"trashed":true}`；Fake Drive 断言从未收到 `/drive/v3/files/` 路径的 `DELETE` 请求；2) AST 静态测试遍历全仓非测试 `.go` 文件确认无 `files.delete` 路径 |
| **AC-07** | `dry-run` 零云端写入与 `exclude` 待删显式标注 | `go test ./internal/engine ./internal/cli -run TestDryRunZeroCloudWrites`（分别测 `--dry-run` 与 `config.security.dry_run=true`，覆盖 `sync` 与 `archive`，并包含 `delete_extra=true` 下命中 `exclude` 规则的云端文件） | 退出码 `0`；stdout 与计划日志输出待上传/待删除计划并**显式标注**命中 `exclude` 的待删云端文件（`[DELETE (excluded)]` + `WARN` 计数）；Fake Drive 写操作计数器（`POST`/`PATCH`/`PUT`/`DELETE`）严格等于 `0`；`sync_state` 与 `upload_sessions` 行数无变化；`job_runs.status == "dry_run"` |
| **AC-08** | 脏读检测与终止会话 | `go test ./internal/drive -run TestUploadDirtyReadAbortsSession`（2 片文件，第 1 片返回 `308` 后测试修改本地文件内容/mtime） | 第 2 片发送前复核发现 `(mtime, size)` 变化 → 向 `session_uri` 发 `DELETE`、删除 `upload_sessions` 行、返回 `ErrDirtyRead`、`sync_state` 未写入 |
| **AC-09** | `Range` 偏移对齐 | `go test ./internal/drive -run TestUploadRangeOffsetAlignment`（Fake Server 对 512KiB 分片仅确认前 300KiB 并回 `308 Range: bytes=0-307199`） | 客户端下一片强制 `Seek(307200, 0)` 发送 `Content-Range: bytes 307200-...`，服务端拼装字节与源文件 100% 相同，端到端 MD5 与 size 校验通过 |
| **AC-10** | MD5 / size 端到端校验失败处置 | `go test ./internal/drive -run TestUploadIntegrityMismatchTrashesRemote`（两子用例：Fake Server 返回错误 `md5Checksum`；返回错误 `size`） | 收到 `200 OK` 后立即对返回的 `file_id` 发起 `PATCH {"trashed": true}`，删除 `upload_sessions` 行，返回 `ErrIntegrityMismatch`，`sync_state` **不提交** |
| **AC-11** | 路径归一化与过滤规则 | `go test ./internal/scanner -run TestPathNormalizationAndExclude` | 含 Windows `\` 风格路径经 `filepath.ToSlash` 统一为 `/`；默认自动跳过 `.DS_Store`/`Thumbs.db`/`desktop.ini`；自定义 `*.tmp` 与 `.git/**` 正确过滤；符号链接被跳过并记 `WARN` |
| **AC-12** | 并发重入跳过 | `go test ./internal/lock ./internal/scheduler ./internal/cli -run TestReentrantLockSkip`（预先持锁 `sync.lock`） | 1) `gsync run` 立即跳过、退出码 `6`、零云端请求；2) `daemon` 记录 `WARN` 跳过本次 tick 且不退出、锁释放后下一 tick 正常执行 |
| **AC-13** | AES-GCM 解密、篡改检测、`0600` 校验、`Status()` 零交互与内存口令复用 | `go test ./internal/cred -run 'TestTokenEncCryptoAndPerms\|TestCredStatusNoTTYAndDaemonPassphraseCache'` | 1) 正确主密钥解密还原完整 `Token`；2) 错误主密钥返回 `ErrDecryptFailed`；3) 翻转 `token.enc` 头部（Magic/Version/Argon2参数/Salt/Nonce）或密文/Tag 任意 1 bit 均返回 `ErrDecryptFailed`；4) Unix 下将文件改 `0644` 时 `Load` 拒绝并返回 `ErrInsecurePerms`；5) `Manager.Status()` 在未设 `GSYNC_MASTER_KEY` 且存在 `token.enc` 时返回 `Locked: true` 且**调用 `PassphraseProvider` 次数严格为 `0`**；6) 首次 `Load()` 解锁 `token.enc` 后，后续 `Save()`（模拟 `daemon` 1 小时后刷新回写）直接复用内存缓存口令、不再触发 `PassphraseProvider` |
| **AC-14** | 本地目录绝对只读不变量 | `go test ./internal/scanner ./internal/archiver ./internal/engine -run TestLocalDirStrictlyReadOnly` | 1) Unix 下将 `local_dir` 设为 `chmod 0555`（文件 `0444`），分别运行 `sync` 与 `archive` 均成功，前后递归快照（路径/大小/mtime/SHA256）完全一致；2) AST 静态测试确认 `internal/scanner` 内零写/删 OS 调用、`internal/archiver` 仅写 `stagingDir` |
| **AC-15** | `archive` 打包、空源保护、断点续传与 `keep_versions` | `go test ./internal/engine -run TestArchiveLifecycleAndRetention` | 1) 空目录返回 `ErrEmptySourceDir` 且不清理旧快照；2) 正常打包 `.tar.zst` 可被 `zstd`+`tar` 完整解压还原，不写 `sync_state`，写入 `job_runs`；3) 上传第 1 片后取消 `stopCtx` → `upload_sessions` 与暂存包保留 → 重跑直接从第 2 片续传并删除暂存包；4) 超过 `keep_versions` 的最旧快照按时间序被 `PATCH trashed=true` 且不触碰同目录其它非本 job 文件 |
| **AC-16** | `sync` 增量比对与同名远端采纳 | `go test ./internal/engine -run TestSyncIncrementalAndAdopt` | 1) 未修改文件零上传；2) 仅 `mtime` 变更但 MD5 一致 → 更新 `sync_state.local_mtime` 且零上传；3) 删除 `state.db` 后重跑 → 发现远端同名同 MD5 文件直接采纳，不同则 `PATCH` 更新原 `file_id`，不产生重复文件 |
| **AC-17** | 重试退避、`Retry-After`、`401` 刷新与 `404/410` 重建 | `go test ./internal/drive -run TestRetryBackoffAndSessionRebuild` | 1) `429`/`503`/`408`/限流 `403` 按指数退避重试最多 5 次并尊重 `Retry-After`；非限流 `403`（`storageQuotaExceeded`）立即失败不重试；2) `401` 仅触发 1 次强制刷新后重试成功；3) 续传遇 `410 Gone` 且远端无匹配已完成文件时，自动删旧会话从 `offset=0` 重建上传成功 |
| **AC-18** | OAuth2 PKCE `login`、`logout`、无浏览器降级与日志脱敏 | `go test ./internal/auth ./internal/logging ./internal/cli -run 'TestLoginPKCE\|TestLogoutRevoke\|TestLogRedaction'` | 1) `login` 校验 `code_challenge_method=S256`、`scope=drive.file`、错误 `state` 回 HTTP `400`；`BrowserOpener` 返回错误时 stdout 已打印 URL 且回环回调仍成功完成登录；2) `logout` 调用 `/revoke` 并清除 Keyring 与 `token.enc`；3) 全程经 `RedactingHandler` + `SanitizeURL` 脱敏后的日志输出不含 `access_token`/`refresh_token`/`client_secret`/`GSYNC_MASTER_KEY` 原文 |
| **AC-19** | `init`、`status`（纯只读无锁零交互）、`service install/uninstall` | `go test ./internal/cli -run 'TestInit\|TestStatus\|TestServiceCommands'` | 1) `init` 首次写入可被当前 OS `config.Load` 通过的最小模板，二次执行拒绝覆盖退出码 `1`；`init --local-dir ... --remote-dir ...` 等参数生成含 schedule/`allowed_windows`/策略选项的配置，非法参数退出码 `2`，`--force` 原子覆盖；终端下交互引导按输入生成多 Job 配置；2) `status` 纯只读不抢 `sync.lock`（即使 `sync.lock` 已被占用也不受阻塞或干扰并发 `run`）、不触发 TTY 密码提示，未登录输出 `not logged in`、未解锁 `token.enc` 输出 `locked`，均退出码 `0`；有历史记录时正确展示各 Job 统计；3) `service install/uninstall` 校验配置并准确委派给注入的 `ServiceManager`（含传入 `ServiceConfig`） |
| **AC-20** | 仓库门禁、接口对齐、零耦合依赖与三端零 CGO 构建 | `gofmt -l .`、`go vet ./...`、`go build ./...`、`go test ./...`、`make build-all` | `gofmt -l .` 输出为空；`vet`/`build`/`test` 全部退出码 `0`（同时静态验证 `engine` 对注入的 `DriveAPI` 直接构造 `drive.NewPathResolver`，且 `internal/drive` 零导入 `internal/state`）；`dist/` 产齐 4 个目标二进制（darwin arm64、linux amd64/arm64、windows amd64.exe） |
| **AC-21** | `RemoteFile.Size` JSON 字符串契约与 Fake Server 对齐 | `go test ./internal/drive -run TestRemoteFileJSONStringSize` | Fake Drive v3 所有文件响应均以 JSON 字符串返回 `size`（如 `"size": "8388608"`、0B 文件 `"size": "0"`、目录省略 `size`），`ListChildren`/`GetFile`/`UploadResumable`（`200 OK`）均正确反序列化；非法非字符串或损坏数字报错 |
| **AC-22** | 三端 `init` 默认模板与 `remote_dir` `path.Clean` 归一化 | `go test ./internal/config -run 'TestDefaultTemplateLoadableAllOS\|TestRemoteDirPathClean'` | 1) `DefaultTemplateForOS("darwin")`/`"linux"`/`"windows"` 均通过严格 TOML 解析与对应 OS 绝对路径校验（Windows 模板使用单引号驱动器绝对路径，在 Windows 上被 `filepath.IsAbs` 判真），模板仅含 1 个 sync 示例 Job 且不含 `version`/`soft_delete`/`chunk_size_mb`/`format`，宿主 OS `DefaultTemplate()` 落盘后直接通过 `config.Load`；2) `remote_dir` 使用 `path.Clean` 归一化，拒绝 `..` 与 `\` 且不出现反斜杠污染 |
| **AC-23** | `200 OK` 后崩溃且会话失效（`404/410`）归属校验幂等采纳与 `PATCH` 固定体 | `go test ./internal/drive ./internal/engine -run 'TestCrashAfter200SessionGoneConverges\|TestAdoptRejectsRenamedOrMovedFileID'` | 覆盖 5 条子路径：1) `archive` 末片 `200 OK` 后未清 `upload_sessions`/暂存包即崩溃，重启查 `session_uri` 返回 `410` → 经 `FindChildByName` + §5.2 `matchesExpectedRemote` 直接采纳、清 `upload_sessions` 与暂存包、云端零重复快照并正常执行 `keep_versions`；2) `sync` 新文件（`ExistingFileID==""`）同场景经 `FindChildByName` 采纳并提交 `sync_state`、零重传；3) `sync` 更新既有文件（`ExistingFileID!=""`）同场景经 `GetFile` + `matchesExpectedRemote` 采纳并提交 `sync_state`、零重传；4) 云端缺失或 MD5 不符时正常删会话从 `offset=0` 重建；5) `TestAdoptRejectsRenamedOrMovedFileID`：当 `GetFile` 返回云端已改名、已移出目标目录或目录类型时不满足 `matchesExpectedRemote` 归属条件 → **拒绝采纳、清零 `ExistingFileID` 并以 `POST` 在目标目录重建**，且断言所有 `PATCH` 建会话请求 Body 固定发送 `{"name":"<name>"}`（绝不发送 `{}`） |
| **AC-24** | 双 Context 语义收敛：全链路重试/翻页响应 `stopCtx` 与末片 `200 OK` 事务提交 | `go test ./internal/drive ./internal/engine -run 'TestStopCtxDuringChunkRetryExitsCleanly\|TestStopCtxDuringSessionInitAndListChildren503\|TestStopCtxFinalChunk200CommitsState'` | 1) 分片 `PUT` 遇 `503` 进入 `RetryPolicy.Sleep` 时取消 `stopCtx`（`forceCtx` 未取消），休眠**立即唤醒**不空睡至 30s 超时，保留 `upload_sessions` 并返回 `ErrInterruptedAtChunk`；2) **`UploadResumable` 建会话 `POST`/`PATCH` 与 `ListChildren` 遇 `503` 进入 `RetryPolicy.Sleep`（及 `ListChildren`/`PathResolver` 多页/多级目录循环边界）时取消 `stopCtx`**，均在完成当前在途 HTTP 后**立即唤醒**返回 `ErrInterruptedAtChunk` / `ErrOperationInterrupted`（不写残缺 `upload_sessions`，绝不拖满 30s `forceCtx`，确保后续 `RecordJobRun(forceCtx, status="interrupted")` 成功落盘）；3) 末片在途期间取消 `stopCtx`（`forceCtx` 未取消），随后服务端返回 `200 OK`，在途 `PUT`、`CommitUploadSuccess`（`forceCtx`）与 `RecordJobRun`（`forceCtx`）均完整成功提交 |
| **AC-25** | SQLite 跨平台 URI DSN（含 Windows 盘符）、`_pragma=` 生效与并发无 `SQLITE_BUSY` | `go test ./internal/state -run 'TestBuildSQLiteDSNWindowsDrivePath\|TestConcurrentOpenBusyTimeout'` | 1) `TestBuildSQLiteDSNWindowsDrivePath` 离线断言 `BuildSQLiteDSN`：`C:/Users/me/AppData/Local/gsync/state.db` 与小写 `c:/...` 生成 `file:///C:/Users/me/AppData/Local/gsync/state.db?_pragma=...`（标准三斜杠空 authority，绝不生成非法 `file://C:/...`），含空格/`?`/`#`/`%` 正确转义，UNC `//server/share/gsync/state.db` 不重复补前导 `/`（生成 `file:////server/share/gsync/state.db?_pragma=...`），POSIX `/var/lib/gsync/state.db` 生成 `file:///var/lib/gsync/state.db?_pragma=...`；2) `Open()` 后实查 `PRAGMA busy_timeout == 5000`、`PRAGMA journal_mode == "wal"`、`PRAGMA synchronous == 2`、`PRAGMA foreign_keys == 1` 且 `MaxOpenConns == 1`；3) 两个独立 `*Store` 实例并发交替写入与查询（模拟 `daemon` + `status`），全部成功且零 `SQLITE_BUSY` |
| **AC-26** | `308` 缺失 `Range`、越界偏移与零进度上限 | `go test ./internal/drive -run TestUpload308ZeroProgressBounds` | 1) `308` 无 `Range` 头视为 `nextOffset=0`，连续无进展达 `MaxRetries`（5 次）返回 `ErrUploadNoProgress`；2) `308` 连续返回 `nextOffset <= offset` 达 `MaxRetries` 后报错退出而非无限循环；3) `308` 返回 `N+1 > totalSize` 立即返回 `ErrInvalidRangeOffset`（0 次重试、无越界 `Seek`） |
| **AC-27** | `PackTarZst` 检测打包期间源文件变大/变小并清理 `.part` | `go test ./internal/archiver -run TestPackDetectsGrowingSourceFile` | 分别模拟打包读取期间源文件被追加写入（变大）、截断（变小）与修改 `mtime`，`PackTarZst` 通过拷贝后 `f.Stat()` 复核全部返回 `ErrSourceModified` 且 `<DataDir>/tmp/*.part` 清理干净无残留 |
| **AC-28** | `sysservice` 三端配置、Windows 隔离拒装与 `daemon` 入口接线 | `go test ./internal/sysservice ./internal/cli -run 'TestKardianosServiceConfigAndWindowsGuard\|TestDaemonUsesServiceManagerRun'` | 1) macOS/Linux 生成 `UserService=true` 服务配置；2) Windows（注入 `GOOS="windows"`）调用 `Install` 确定性返回 `ErrWindowsServiceRequiresUserAccount`（CLI 退出码 `1`）、零 SCM 注册调用，且 stderr 明确给出 `schtasks` 与用户账户 SCM 替代路径；3) `gsync daemon` 必经 `ServiceManager.RunInteractiveOrService` 启动并正确透传 `stopCtx`/`forceCtx` |
| **AC-29** | `remote_dir = "/"` 规范根 ID 解析、根目录幂等采纳与不重复建档 | `go test ./internal/drive ./internal/engine -run 'TestPathResolverRootCanonicalID\|TestRootDirAdoptNoDuplicate'` | 1) Fake Drive 将 `"root"` 别名映射为独立规范 ID（如 `"drive-root-id"`）并在 `File.parents` 返回 `["drive-root-id"]`（绝不回 `"root"`）；2) `PathResolver.ResolveDir(..., "/", ...)` 经 `FolderClient.GetFile(..., "root")` 返回并缓存 `"drive-root-id"`（二次命中缓存 0 请求），`EnsureParentDirs(..., "drive-root-id", "a.txt", ...)` 直接返回 `"drive-root-id"`；3) `remote_dir = "/"` 下 `sync`（无 `state.db` 采纳、`200/201` 恢复、`404/410` 过期采纳）与 `archive`（`404/410` 过期采纳）均以 `"drive-root-id"` 通过 §5.2 `matchesExpectedRemote` 的 `Parents` 校验并直接采纳，断言 `POST /upload/...` 计数为 `0`、根目录同名文件仅 1 份（不重复建档） |

---

## 7. 失败路径与恢复

### 7.1 全量错误分类、退避重试与恢复矩阵

| 错误类型 / 场景 | 分类 | 退避与重试上限 | 恢复与清理动作 | 最终用户可见行为与退出码 |
| --- | --- | --- | --- | --- |
| **HTTP `401 Unauthorized`** | 鉴权过期 | 不做指数退避；单请求最多触发 **1 次** `ForceRefresh` 后立即重试 | 刷新成功则更新内存及持久化 Token 继续；若刷新报 `invalid_grant` 或重试仍 `401`，转「Token 失效」 | `ERROR` 提示 `token expired or revoked, run 'gsync login'`；`run` 退出码 **`4`**；`daemon` 记录 `ERROR`、保留断点，不退出进程（待用户重新登录后恢复，或下轮失败告警） |
| **HTTP `403`（限流类：`rateLimitExceeded` / `userRateLimitExceeded` / `sharingRateLimitExceeded` / `backendError`）** | 瞬态限流 | 指数退避 + `±25%` 抖动，最多 **5 次**（`1s→2s→4s→8s→16s`）；若带 `Retry-After` 取 `max(backoff, Retry-After)` 上限 `60s`；全部 `Client` 与 `UploadResumable` 重试休眠均响应 `stopCtx` 立即唤醒 | 分片 `PUT` 重试前先发 `Content-Range: bytes */<total>` 查询服务端偏移并 `Seek` 对齐；首信号取消 `stopCtx` 时立即返回 `ErrOperationInterrupted` / `ErrInterruptedAtChunk` | 重试成功无感知；5 次耗尽后保留 `upload_sessions` 断点供下周期续传，`job_runs` 记 `failed`；`run` 退出码 **`1`**，`daemon` 等下轮 |
| **HTTP `403`（非限流类：`storageQuotaExceeded` / `insufficientPermissions` 等）** | 永久/配额错误 | **0 次重试**（立即失败） | 不删除 `sync_state`；若在上传中保留或清理当前失败会话（配额满时保留以便扩容后重传，若为 `403` 会话拒绝则删除） | `ERROR` 输出 Google 原始 `reason` 与明确处置建议（如云端容量已满）；`run` 退出码 **`1`** |
| **HTTP `429 Too Many Requests`** | 瞬态限流 | 同限流 `403`（最多 **5 次**，优先尊重 `Retry-After` 秒数或 HTTP-Date，上限 `60s`；全部 `Client`/`UploadResumable` 退避休眠监听 `stopCtx`） | 分片 `PUT` 先查 `bytes */<total>` 对齐偏移再续传；首信号取消 `stopCtx` 时立即唤醒返回中断错误 | 重试耗尽保留断点，记 `job_runs=failed`；`run` 退出码 **`1`** |
| **HTTP `408 Request Timeout`** | 瞬态超时 | 指数退避 + 抖动，最多 **5 次**（`1s..16s`）；全部 `Client` 与 `UploadResumable` 休眠及重试前检查 `stopCtx`，首信号立即以 `ErrOperationInterrupted` / `ErrInterruptedAtChunk` 退出不空睡 | 分片 `PUT` 先查 `bytes */<total>`（在途请求 `forceCtx`，重试退避 `stopCtx`）对齐偏移再续传（避免重发已接收字节引发偏移错乱） | 重试耗尽保留断点；`run` 退出码 **`1`** |
| **HTTP `5xx`（`500/502/503/504`）** | 瞬态服务端故障 | 指数退避 + 抖动，最多 **5 次**（`1s..16s`，尊重 `Retry-After`）；全部 `Client`（含 `ListChildren`/`GetFile`/`FindChildByName`/`CreateFolder`）与 `UploadResumable`（含建会话 `POST`/`PATCH` 与分片 `PUT`）休眠及重试前均监听 `stopCtx`，首信号立即唤醒退出 | 分片 `PUT` 先查 `bytes */<total>` 对齐偏移再续传；建会话与只读列举遇 `stopCtx` 取消直接退出不拖满 30s `forceCtx` | 重试耗尽保留断点；`run` 退出码 **`1`** |
| **HTTP `308` 异常偏移 / 连续零进度** | 传输协议异常 / 服务端无进展 | `nextOffset > totalSize`：**0 次重试**立即报 `ErrInvalidRangeOffset`；无 `Range`（视 `0`）或 `nextOffset <= offset`：计入连续无进展上限（最多 **5 次**退避且响应 `stopCtx`）后报 `ErrUploadNoProgress` | 绝不越界 `Seek` 或无限循环重发；保留 `upload_sessions` 以便排查或下周期重试 | `ERROR` 打印期望偏移、服务端返回 `Range` 与文件总大小；`job_runs=failed`，`run` 退出码 **`1`** |
| **HTTP `404`/`410`（Resumable `session_uri` 过期/已清理）** | 会话过期或 `200 OK` 后崩溃窗口 | 先执行 **1 次**幂等采纳查验（透传 `(stopCtx, forceCtx)`）；仅当远端未完成/不匹配时最多重建 **1 次**新会话（从 `offset=0` 重新上传） | 按 `ExistingFileID` 调 `GetFile` 或按规范 `ParentFolderID`（含已解析 `root.ID`）调 `FindChildByName`，统一按 §5.2 `matchesExpectedRemote` 判定：全部一致则直接采纳并清 `upload_sessions`（`archive` 同步删暂存包，`sync` 提交 `sync_state`）；归属不匹配则删旧会话、**清零 `ExistingFileID`** 并以 `POST` 重建；归属一致但 MD5/size 不符则删旧会话并重建 | 幂等采纳或单次重建成功无感知且零重复文件/零漏备份；再失败则 `job_runs=failed`，`run` 退出码 **`1`** |
| **HTTP `404`（`PATCH` 更新已有 `file_id` 失踪）** | 远端漂移 | 立即清零 `ExistingFileID` 并回退 **1 次** `POST` 新建会话 | 远端文件已被用户从云端彻底清空，重建新 `file_id` 并在校验成功后覆盖 `sync_state` | `WARN` 提示远端旧 `file_id` 缺失已重新上传；成功则退出码 **`0`** |
| **网络中断 / TCP Reset / DNS 瞬时失败 / `io.ErrUnexpectedEOF`** | 瞬态网络故障 | 指数退避 + 抖动，最多 **5 次**（`1s..16s`）；若由 `forceCtx` 取消则 **0 次重试**；全部 `Client` 与 `UploadResumable` 休眠及每次重试前检查 `stopCtx` 命中即以 `ErrOperationInterrupted` / `ErrInterruptedAtChunk` 退出 | 分片 `PUT` 退避后先查 `bytes */<total>` 对齐；若全程断网则保留 `upload_sessions` 与 `archive` 暂存包 | `ERROR` 输出脱敏网络错误；`run` 退出码 **`1`**，`daemon` 待下轮自动续传 |
| **本地文件被修改（上传中脏读 / 打包中变大或变小）** | 源文件竞争 | 本周期 **0 次重试**（交由下一调度周期重传） | 上传脏读：向 `session_uri` 发 `DELETE`（尽力）、删除 `upload_sessions`、不改 `sync_state`；打包变更（打开前校验、`io.CopyN` 变小检测及拷贝后 `f.Stat()` 变大/`mtime` 变更复核）：立即删除 `<DataDir>/tmp/*.part` 并返回 `ErrSourceModified` | `WARN` 记录被修改文件路径；`sync` 跳过该文件继续其余文件（全部完成后该 Job 记 `failed` 提示有文件待下轮重传，退出码 **`1`**）；`archive` 中止本次打包（`run` 退出码 **`1`**），下轮重打 |
| **MD5 / Size 端到端校验失败或响应 JSON 解码异常** | 数据完整性/协议破坏 | 不静默忽略；单文件本周期不无限重试（可由下轮重传；记失败） | 校验不符时立即对云端返回 `file_id` 调用 `TrashFile`（`PATCH trashed=true`），删除 `upload_sessions`，**绝不写 `sync_state`**；响应 JSON 非法（如非法 `size` 字符串）同样绝不提交 `sync_state` | `ERROR` 输出本地与远端期望/实际 MD5 及 size 对比（或解码错误），说明已将云端损坏文件移入回收站；`run` 退出码 **`1`** |
| **本地磁盘满（`ENOSPC`）** | 本地资源耗尽 | **0 次重试** | `archive` 打包阶段立即关闭并删除 `<DataDir>/tmp/*.part` 释放空间；SQLite 写入失败自动回滚事务，不损坏既有 `state.db` | `ERROR` 明确提示 `<DataDir>` 磁盘空间不足；`run` 退出码 **`1`** |
| **SQLite `state.db` 损坏、Schema 不兼容或锁等待超时（`SQLITE_BUSY`）** | 本地状态异常 | **0 次应用层重试**（跨进程锁竞争由 DSN `_pragma=busy_timeout(5000)` 自动等待 5s） | 启动 `Open()` 校验 DSN PRAGMA、`PRAGMA quick_check` 与 `PRAGMA user_version`；不自动删除用户 DB；`SQLITE_BUSY` 超 5s 时事务回滚不损坏数据 | `ERROR` 输出 `state.db` 路径与人工恢复指引（备份旧库后移除，重跑 `sync` 将通过远端同名 MD5 比对安全重建 `sync_state`）；退出码 **`1`** |
| **Token 失效 / 吊销 / `token.enc` 解密失败 / 缺失 `GSYNC_MASTER_KEY`** | 凭证不可用 | **0 次重试** | 不覆盖现有 `token.enc` 或 Keyring（避免破坏用户凭证，仅提示修复）；`daemon` 交互解锁后内存中保留口令供刷新复用，非交互未设 `GSYNC_MASTER_KEY` 立即报 `ErrMasterKeyRequired` 绝不挂起等 TTY | `ERROR` 给出具体动作（设置 `GSYNC_MASTER_KEY` / 检查权限 `chmod 0600` / 重新执行 `gsync login`）；退出码 **`4`** |
| **Windows `gsync service install` 用户会话隔离拒绝** | 平台安全约束 | **0 次重试** | 不向 Windows SCM 注册任何 `LocalSystem` 服务（零副作用），返回 `ErrWindowsServiceRequiresUserAccount` | `stderr` 明确说明 `LocalSystem` 与 `%APPDATA%`/Windows Credential Manager 隔离原因，并给出 `schtasks` 用户态自启命令与用户账户 SCM 手动配置指引；退出码 **`1`** |
| **熔断触发（`delete_extra` 超 `count`/`ratio`）** | 安全防线阻断 | **0 次重试** | 在 Plan 阶段即中止整个 Job，**零云端写/删**，写入 `job_runs(status="aborted_circuit_breaker")` | `ERROR` 打印计划删除数（含命中 `exclude` 数）、远端总数、删除比例与配置阈值；`run` 退出码 **`3`**，`daemon` 跳过该 Job 继续其它独立 Job |
| **进程锁重入（`sync.lock` 被占用）** | 并发防重入 | **0 次等待/重试**（`flock.TryLock` 非阻塞） | 不触碰 `state.db` 与云端 | `gsync run` 输出提示并退出码 **`6`**；`gsync daemon` 记 `WARN` 跳过本次 tick 并继续运行 |
| **`SIGINT` / `SIGTERM` / 服务 `Stop` 优雅停机** | 外部中断 | 无重试（全链路 `RetryPolicy.Sleep` 与分页/目录循环遇 `stopCtx` 立即唤醒退出，绝不空睡至 30s） | 首信号取消 `stopCtx`，仅当前单次在途 HTTP 请求、`TrashFile`、SQLite 提交与 `RecordJobRun` 继续绑定 `forceCtx`（上限 `30s` 宽限，二次信号立即取消 `forceCtx`）→ 保留 `upload_sessions` 与 `archive` 暂存包 → 记 `job_runs(status="interrupted")` → 释放锁、关 DB | `daemon` 退出码 **`0`**；`run` 退出码 **`130`**（SIGINT）/ **`143`**（SIGTERM） |

### 7.2 多 Job 隔离原则
- `gsync run`（未指定 `--job`）与 `gsync daemon` 按配置顺序依次执行所有 `enabled=true` 的 Job。
- 单个 Job 发生普通错误、脏读或熔断时，**记录该 Job 的失败结果后继续执行后续独立 Job**（除非遇到全局性凭证失效 `ErrAuthExpired` 或 `SIGINT`/`SIGTERM` 停机信号，此时立即终止剩余 Job）。
- `gsync run` 最终退出码按最严重优先级汇总：`130/143`（中断） > `4`（认证） > `3`（熔断） > `1`（通用失败） > `0`（全部成功）。

---

## 8. 兼容、迁移与回滚

### 8.1 配置文件演进策略
- **v1 强约束**：`config.toml` 解析启用 `DisallowUnknownFields()`，遇到未知字段立即报退出码 `2` 并给出清晰提示，杜绝拼写错误静默降级。
- **已移除字段的兼容层**：`version`（可省略或 `1`）、`security.soft_delete`（仅 `true`）、`jobs[].archive_options.format`（仅 `tar.zst`）不再出现在模板与文档中，但仍可解码并保留原校验（非法值退出码 `2`），旧 version 1 配置文件无需修改即可加载。待 `version = 2` 破坏性变更时再彻底移除该兼容层。
- **向后兼容扩展（v1.x）**：未来小版本仅允许新增带安全默认值的可选字段（不得改变现有字段默认语义，尤其是始终软删除与 `delete_extra = false`）。
- **破坏性变更（v2）**：仅当改变表结构或安全默认语义时引入 `version = 2`，届时提供显式迁移提示而非隐式改写用户 `config.toml`。

### 8.2 `state.db` Schema 版本化与迁移策略
- 采用 SQLite 内置整数头 **`PRAGMA user_version`** 管理 Schema 版本（v1 = `1`）：
  - `user_version == 0`（新建库）：在单个显式事务中创建 `sync_state`、`upload_sessions`、`job_runs`、`job_meta` 表与索引，最后置 `PRAGMA user_version = 1`。
  - `user_version == 1`：校验表存在后直接使用。
  - `user_version > 1`（降级旧二进制打开新库）：立即拒绝启动并报错（退出码 `1`），防止旧版本破坏新 Schema。
- 未来升级路径（`v1 -> v2`）：打开后在单事务内按版本阶梯顺序执行迁移 SQL；每步迁移前先保留备份说明，失败自动回滚。

### 8.3 `remote_dir` 变更与残留远端文件处置
- **检测机制**：在 `state.db` 的 `job_meta(job_name, remote_dir)` 中记录每个 Job 上次运行绑定（归一化后）的 `remote_dir`。
- **变更处置规则**（防 `sync_state` 陈旧 `file_id` 串写旧目录）：
  1. **旧远端目录只留不删**：当检测到某 Job 的 `config.remote_dir != job_meta.remote_dir` 时，**绝不自动删除或移动旧 `remote_dir` 中的任何云端文件**，记录 `WARN` 日志标明旧目录与新目录路径，由用户自行在 Google Drive 网页版归档或清理残留文件。
  2. **本地状态安全重置**：
     - 非 `dry-run`：在单个 SQLite 事务内（`ResetJobForRemoteDir(forceCtx, jobName, newRemoteDir)`）清空该 `job_name` 在 `sync_state` 与 `upload_sessions` 的旧绑定行，并更新 `job_meta.remote_dir` 为新路径；同时尽力对残留 `upload_sessions` 的 `session_uri` 调 `AbortUploadSession(forceCtx, ...)`。随后经 `PathResolver.ResolveDir` 解析新 `remote_dir` 规范目录 ID（含变更为 `"/"` 时解析真实 `root.ID`）并重新建立基线（`sync` 若新目录中已存在满足 §5.2 `matchesExpectedRemote` 的同名同 MD5 文件，则通过 §5.4 采纳机制避免重复上传）。
     - `dry-run`：不修改 `state.db`，在内存中视该 Job 的 `sync_state` 为空并打印 `WARN` 与预计全量上传计划。
- **`archive` 变更 `remote_dir`**：同样不清理旧目录快照；非 `dry-run` 时同样通过 `ResetJobForRemoteDir` 清空指向旧目录的未完成 `upload_sessions`（并尽力 `AbortUploadSession` 终止旧 `session_uri`、清理旧孤立暂存包），防止陈旧断点续传误上传至旧 `remote_dir`，随后仅向新 `remote_dir` 上传并在新目录内独立执行 `keep_versions`。

### 8.4 `logout` 与主密钥（`GSYNC_MASTER_KEY`）轮换
- **`gsync logout`**：先吊销云端 Token（`POST /revoke`），再清除 Keyring 与 `token.enc`。`logout` **不删除** `config.toml`、`state.db` 或云端已备份文件；用户随时可再次 `gsync login`（同一账号）无缝续用既有状态。
- **更换 Google 账号**：由于 `drive.file` 权限与 `file_id` 绑定于账号，若用户 `logout` 后登录了**不同**账号，旧 `sync_state` 中的 `file_id` 在 `PATCH` 时将收到 `404` 并自动回退 `POST` 重建上传，但推荐更换账号时手动移除旧 `state.db` 以免冗余检查。
- **无头 Linux 主密钥轮换（Key Rotation）**：
  - 因 `token.enc` 仅存可重新签发的 OAuth Token、非不可再生密钥，v1 轮换流程为：`gsync logout`（或直接备份/移除 `token.enc`）→ 更新环境变量 `GSYNC_MASTER_KEY` 为新密钥 → 重新执行 `gsync login` 生成全新随机 salt/nonce 的 `token.enc`。
  - 如需未来支持在线原地改密或升级 Argon2id 参数，`token.enc` 头部的 `Version`、`time`、`memory`、`threads` 已自描述，可无破坏向后兼容读取旧参数并在下次保存时以新参数重写。

### 8.5 回滚代价评估
- **二进制回滚**：单文件无运行时依赖，替换旧版本二进制即可完成回滚（`state.db` 与 `config.toml` 在 v1.x 内完全前向/后向兼容）。
- **数据回滚**：
  - 本地侧零风险：`local_dir` 物理只读，永远无需本地回滚。
  - 云端侧低代价：所有删除（`delete_extra`、`keep_versions`、MD5 校验失败清理）均走 `PATCH trashed=true` 进 Google Drive 回收站，享有 **30 天**网页端一键还原缓冲期；`sync` 覆盖更新走 `PATCH /upload/.../{fileId}`，保留 Google Drive 原生修订版本历史。
- **服务回滚**：macOS/Linux 执行 `gsync service uninstall` 即可无痕撤销 `launchd`/`systemd` 用户级注册；Windows 若采用 `schtasks` 替代方案则执行 `schtasks /Delete /TN "gsync" /F`，若采用用户账户 SCM 服务则执行 `gsync service uninstall`。

---

## 9. 验证方式

### 9.1 离线自动化测试矩阵（`go test ./...` 零外网访问）

| 包 | 被测公开行为 | Fake / 测试替身方式 |
| --- | --- | --- |
| `internal/paths` | macOS / Linux（含 XDG 回退）/ Windows 三端 ConfigDir 与 DataDir 解析；`GSYNC_CONFIG_DIR`/`GSYNC_DATA_DIR` 覆盖 | 注入 `paths.Env{GOOS, Getenv, UserHomeDir}` 纯内存表驱动测试 |
| `internal/logging` | `RedactingHandler` 敏感键脱敏、`SanitizeURL` 查询参数擦除、日志级别解析 | 写入 `bytes.Buffer`，断言输出零敏感明文泄露 |
| `internal/config` | 三端 `DefaultTemplateForOS("darwin"/"linux"/"windows")` 最小模板校验与宿主 OS `config.Load`、`RenderTemplate` 渲染与合法性校验、旧字段（`version=1`/`soft_delete=true`/`format="tar.zst"`）兼容与非法的 `version=0/2`/`soft_delete=false`/`format="zip"` 拒绝、`remote_dir` `path.Clean` 归一化与 `..`/`\` 拒绝、未知字段拒、`chunk_size_mb` 256KiB 倍数校验（`0.25/0.5/8` 过，`0.3/1.1/0/-1` 拒）、`ParseTimeWindow`、普通与跨夜 `TimeWindow.Contains`、空窗口 24/7、`keep_versions<0` 拒 | 纯内存字节解析 `config.Parse` 与 `t.TempDir()` |
| `internal/lock` | 首次 `TryLock` 成功、同路径第二实例 `TryLock` 返回 `false`、`Unlock` 后重新加锁成功 | `t.TempDir()` 真实文件锁（单进程双 `FileLock` 实例） |
| `internal/state` | `BuildSQLiteDSN` 跨平台 URI 构造（`TestBuildSQLiteDSNWindowsDrivePath`：Windows 大小写盘符 `file:///C:/...?_pragma=...`、特殊字符转义、UNC `//server/...` 不重复补 `/`、POSIX `/...`）；`modernc.org/sqlite` DSN `_pragma=` 生效校验（`busy_timeout=5000`/`journal_mode=wal`/`synchronous=2`/`foreign_keys=1`）与 `SetMaxOpenConns(1)`、双 `*Store` 实例并发读写无 `SQLITE_BUSY`（`TestConcurrentOpenBusyTimeout`）、`PRAGMA user_version` 建表迁移与高版本拒开、`CommitUploadSuccess` 事务原子性（`sync_state` 写 + `upload_sessions` 删）、`ResetJobForRemoteDir`、`JobRun` 统计查询、损坏库 `Open` 报错；`OpenReadOnly` 在 daemon 持有连接的 WAL 视图下读到未 checkpoint 的表与行（`TestOpenReadOnlySeesUncheckpointedWALRows`）、只读打开不改写 `state.db`、目录不可写时回退 `immutable=1` | `t.TempDir()` 独立 SQLite 文件（Zero-CGO `modernc.org/sqlite`）+ 纯内存表驱动 DSN 测试 |
| `internal/cred` | Keyring 优先读写；Keyring 不可用自动降级 `token.enc`；Argon2id + AES-256-GCM 往返；错误密码 `ErrDecryptFailed`；篡改头/盐/nonce/密文/tag 任一字节触发 `ErrDecryptFailed`；Unix `0600` 原子写与 `0644` 拒绝 `ErrInsecurePerms`；无 TTY 且无 `GSYNC_MASTER_KEY` 返 `ErrMasterKeyRequired`；`Status()` 零 TTY 交互（未设 `GSYNC_MASTER_KEY` 返回 `Locked: true`）；`Load()` 解锁后 `Save()` 复用内存口令防 `daemon` 刷新阻塞；`Delete` 双清理并清零内存口令 | 注入 Fake `Keyring`（可切换正常/不可用）+ Fake `PassphraseProvider` + `t.TempDir()`（加密测试通过包内未导出 Argon2 默认参数变量加速，另含 1 条生产默认参数回归用例） |
| `internal/auth` | `credentials.json`（Google `installed` 格式与扁平格式）优先于 `-ldflags`；PKCE `S256` 校验；`127.0.0.1:0` 回调成功换票；错误 `state` 回 `400`；`BrowserOpener` 失败时 stdout 仍输出 URL 并可手工回调完成；`ForceRefresh` 并发单飞与新 `refresh_token` 落盘；`Revoke` 正常与 `400 invalid_token` 幂等 | `httptest.NewServer` 模拟 Google `/token` 与 `/revoke` + 注入 Fake `BrowserOpener`（直接发 HTTP GET 回调本地回环地址） |
| `internal/scanner` | `filepath.ToSlash` 归一化；内置跳过 `.DS_Store`/`Thumbs.db`/`desktop.ini`；自定义 `*.tmp` 与 `.git/**` 与 `**/sub/*.log` 匹配；跳过符号链接并记 `WARN`；只读目录 `0555` 扫描；不可读子目录（`0000`）记 `WARN`、上报 `UnreadableEntry` 并继续扫描其余部分；AST 静态检查零写/删调用 | `t.TempDir()` 临时目录树 + `go/parser` AST 扫描测试 |
| `internal/archiver` | 多线程 `.tar.zst` 打包与解压内容 100% 校验；归档内相对路径 `/` 归一化；源文件打包中途**变大、变小或修改 `mtime`**（拷贝后 `f.Stat()` 复核）均触发 `ErrSourceModified` 并清理 `.part`（`TestPackDetectsGrowingSourceFile`）；`local_dir` 绝对只读（`0555` 目录验证）；命名与 `IsJobArchiveName` 正则校验 | `t.TempDir()`（分离只读 `localDir` 与可写 `stagingDir`） |
| `internal/drive` | `RemoteFile.Size` JSON 字符串反序列化（`TestRemoteFileJSONStringSize`，含 0B 与目录缺省 `size`）；`PathResolver` 经 `FolderClient`（含 `GetFile(..., "root")` 解析并缓存 My Drive 真实规范根 ID，`TestPathResolverRootCanonicalID`）逐级查找/创建、`dryRun` 不建目录及目录循环响应 `stopCtx`；分片上传（含 0 字节文件、多片文件、`PATCH` 建会话固定发 `{"name":"<name>"}`）；`308` 非对齐 `Range: bytes=0-M` 强制 `Seek(M+1, 0)` + MD5 一致；`308` 无 `Range` 视 `0`、`nextOffset > total` 立即报 `ErrInvalidRangeOffset`、`nextOffset <= offset` 达 `MaxRetries` 报 `ErrUploadNoProgress`（`TestUpload308ZeroProgressBounds`）；分片前脏读 `(mtime, size)` 触发 `DELETE session_uri` + `ErrDirtyRead`；`200 OK` 后 MD5 或 size 不符触发 `PATCH trashed=true` + `ErrIntegrityMismatch`；`stopCtx` 分片边界优雅暂停与**分片 `PUT`、建会话 `POST`/`PATCH`、`ListChildren` 遇 `503` 或翻页循环时 `stopCtx` 立即唤醒不空睡**（`TestStopCtxDuringChunkRetryExitsCleanly`、`TestStopCtxDuringSessionInitAndListChildren503`）；`429`/`5xx`/`408`/限流 `403` 退避 + `Retry-After`；非限流 `403` 零重试；`401` 单次刷新；`404`/`410` 重建前按 §5.2 `matchesExpectedRemote` 幂等采纳或重建（`TestCrashAfter200SessionGoneConverges`、`TestAdoptRejectsRenamedOrMovedFileID`：拒绝归属不符并清零 `ExistingFileID` 以 `POST` 重建）；AST 静态测试确认全仓零 `files.delete` 且 `internal/drive` 零导入 `internal/state` | 自定义 `httptest.NewServer`（Fake Google Drive v3 完整状态机，**严格按 Google Drive v3 契约以 JSON 字符串返回 `size`、目录省略 `size`，并将 `"root"` 别名映射为独立规范 ID 如 `"drive-root-id"` 且在根目录对象 `File.parents` 中返回 `["drive-root-id"]`**，记录全部 HTTP 方法/路径/Header/Body 并支持故障注入）+ 内存 `drive.SessionStore` + 可控 `RetryPolicy.Sleep` |
| `internal/engine` | 直接用 `drive.NewPathResolver(drv)` 适配注入的 Fake `DriveAPI`（透传 `(stopCtx, forceCtx)`，含 `GetFile(..., "root")` 规范根 ID 解析）并通过 `stateSessionAdapter` 桥接 `*state.Store` 与 `drive.SessionStore`；`remote_dir = "/"` 下 `sync` 与 `archive` 的根目录采纳及防 `POST` 重复建档（`TestRootDirAdoptNoDuplicate`）；`sync` 增量跳过/仅 mtime 变更零上传/同名远端按 `matchesExpectedRemote` 采纳/`delete_extra` 文件级软删除与**计划日志/`--dry-run` 显式标注 `[DELETE (excluded)]`**/熔断（`count` 与 `ratio` 两条）/改名表现/`remote_dir` 变更重置本地状态（含 `archive` 清理旧 `upload_sessions`）且不删旧目录/末片 `200 OK` 在首信号后仍用 `forceCtx` 提交事务；`archive` 空源保护/暂存包断点续传与 **`200 OK` 后崩溃会话 `410` 幂等采纳零重复快照**/`keep_versions` 排序与软删除（不触碰无关文件、不受熔断阻断、不写 `sync_state`）；不可读子目录下的云端文件不被 `delete_extra` 软删除且 Job 记 `failed`（`TestSyncDeleteExtraProtectsUnreadablePaths`）；`archive` 遇不完整源树返回 `ErrIncompleteSourceTree` 并保留历史快照（`TestArchiveRefusesIncompleteSourceTree`）；`dry-run` 零云端写入 | 注入 Fake `DriveAPI`（带写入计数器与远端内存树，**将 `"root"` 别名映射为规范 ID `"drive-root-id"` 并在 `Parents` 返回该规范 ID**）+ 真实临时 SQLite `state.Store` + 注入 `Clock` |
| `internal/scheduler` | 启动立即评估时间窗、周期 tick 调度、跨夜窗口跳过与放行、锁被占时记 `WARN` 跳过不退出、`stopCtx` 优雅停机 | 注入 Fake `Runner` + Fake `Locker` + Fake `Clock` + 可控通道 Ticker |
| `internal/sysservice` | macOS/Linux 生成 `UserService=true` 服务配置，且双平台都关闭自动重启（launchd `KeepAlive=false`、systemd `Restart=no`）；Windows（注入 `GOOS="windows"`）调用 `Install` 确定性返回 `ErrWindowsServiceRequiresUserAccount`、零 SCM 写入并输出 `schtasks`/用户账户 SCM 指引；`RunInteractiveOrService` 交互模式双信号与 `stopCtx`/`forceCtx` 透传 | 注入目标 `GOOS` 与 `bytes.Buffer` stdout/stderr 的离线单测（不触碰宿主机服务管理器） |
| `internal/cli` | 全部 8 个子命令端到端离线集成：`init`（首次可过 `config.Load` 与二次拒覆）、`login`、`logout`、`run`（含 `--job`/`--dry-run`/锁冲突 `6`/熔断 `3`/配置错 `2`/认证错 `4`）、`daemon`（经 `ServiceManager.RunInteractiveOrService` 启动并优雅退出 `0`）、`status`（纯只读不抢锁、不触发 TTY、未登录/未解锁均退出 `0` 及运行后统计）、`service install/uninstall` | 通过 `cli.App` 注入 `httptest` 端点、Fake `Keyring`、Fake `BrowserOpener`、Fake `ServiceManager` 与临时目录 |

### 9.2 静态检查与仓库质量门禁
每次提交前与 CI 中固定运行（在 `easygsync/` 目录下）：
1. `test -z "$(gofmt -l .)"`（格式检查须完全为空）
2. `go vet ./...`
3. `go build ./...`
4. `go test -count=1 ./...`（本机支持时加 `-race`）
5. `make build-all`（验证 4 个 `CGO_ENABLED=0` 交叉编译产物全部成功生成）
6. 内置 AST 守卫测试（随 `go test ./...` 自动运行）：
   - 验证 `internal/scanner` 不调用任何文件写/删 API；
   - 验证非测试代码中不存在向 `/drive/v3/files/` 发起 `http.MethodDelete` 的路径；
   - 验证 `internal/drive` 零导入 `internal/state`（严格遵守 §3.2 DAG 零耦合契约）。

### 9.3 无法离线验证的项与最小人工确认法（单列，不假装通过）
当前环境无 Google 账号/凭据、无真实 Drive 访问、且本机仅 macOS arm64，以下 5 项**明确标为未离线验证**，需在具备凭据与目标主机后按最小步骤人工确认：

| 未离线验证项 | 原因 | 最小人工确认法 |
| --- | --- | --- |
| **1. 真实 Google OAuth2 + PKCE + `drive.file` 授权与吊销** | 无真实 Google Cloud Console Desktop App 凭据与浏览器交互 | 放置测试账号 `credentials.json` → 执行 `gsync login` 完成授权 → 检查 Google 账号安全页仅授予 `drive.file` → 执行 `gsync logout` 确认授权撤销、再次 `run` 报退出码 `4` |
| **2. 真实 Google Drive v3 Resumable 分片上传、`308 Range`、MD5 校验与回收站软删除** | 无真实 `googleapis.com` 连通与云端配额 | 准备 20MB 测试文件（跨 3 个 8MB 分片）→ `gsync run` 上传中按一次 `Ctrl-C` 验证分片边界停机 → 再运行 `gsync run` 验证续传成功并在 Drive 网页版核对文件完整 → 删除本地测试文件开启 `delete_extra=true` 再跑，确认云端文件进入回收站而非永久消失 |
| **3. Linux Secret Service 与 Windows Credential Manager 原生钥匙串** | 开发机为 macOS arm64，缺少 Linux 桌面 D-Bus 与 Windows 环境 | 在 Ubuntu Desktop 与 Windows 11 分别执行 `gsync login` + `gsync status` 确认 `backend=keyring`；在无桌面 Ubuntu Server SSH 会话中设 `GSYNC_MASTER_KEY` 执行 `gsync login`，确认自动降级生成 `0600` 的 `token.enc` |
| **4. 真实系统服务注册、开机自启与 Windows 实机验证（`launchd` / `systemd` / Windows `schtasks` & SCM）** | 离线单测使用 Fake `ServiceManager` 或注入 `GOOS`，避免污染宿主机服务且无 Windows 实机 | 1) **macOS / Linux**：分别执行 `gsync service install` → `launchctl list` / `systemctl --user status gsync` 确认运行 → `gsync service uninstall` 确认清理干净；<br>2) **Windows 实机必测**：① 执行 `gsync.exe service install` 确认确定性退出码 `1`、零 SCM 服务创建（`sc query gsync` 返回不存在）且 stderr 输出清晰的 `schtasks` 与用户账户 SCM 替代指引；② 按指引执行 `schtasks /Create ...` 确认登录态自启的 `gsync.exe daemon` 能正常读取 `%APPDATA%\gsync\config.toml` 与 Windows Credential Manager；③ 可选以当前用户账户手动执行 `sc create gsync binPath= "\"<path>\" daemon" obj= "<DOMAIN>\<User>"` → `sc start gsync` → `sc query gsync` 确认状态为 `RUNNING`（无 30s Error 1053，验证 `RunInteractiveOrService` SCM 握手）→ `sc stop gsync` 确认优雅停机 → `gsync.exe service uninstall` 清理 |
| **5. Linux / Windows 实机二进制运行与默认模板冒烟** | 交叉编译仅验证可编译，未在目标 OS 实机启动 | 将 `make build-all` 产物拷贝至对应平台执行 `gsync init`（重点确认 Windows 实机生成的 `config.toml` 绝对路径直接通过 `config.Load`）与 `gsync status`（验证 Windows 盘符路径 `file:///C:/.../state.db?_pragma=...` 打开 SQLite 正常无 `invalid uri authority`）冒烟确认无动态库依赖报错且退出码为 `0` |

---

## 10. 关键风险、开放问题与需用户裁决项

### 10.1 关键技术风险与缓解措施

| 编号 | 风险描述 | 影响 | 缓解措施 |
| --- | --- | --- | --- |
| **R-01** | **Google Desktop App OAuth 实际要求携带 `client_secret`** | 若仅注入 `client_id` 而不支持 `client_secret`，真实 Google `/token` 端点对 Desktop App 类型客户端会返回 `400 client_secret is missing` | 设计已同时支持 `client_id` 与可选 `client_secret`（经 `credentials.json` 或 `-ldflags`），并在日志脱敏中严格保护 `client_secret`；待实网验证 §9.3 项 1 |
| **R-02** | **`archive` 暂存压缩包占用 `<DataDir>/tmp` 磁盘空间** | 为支持 `Content-Range` 总长度、`308 Seek` 与跨重启断点续传，需先在 `<DataDir>/tmp` 落盘 `.tar.zst`；超大源目录在 `<DataDir>` 所在分区空间不足时会触发 `ENOSPC` | 1) 严禁落在 `local_dir` 保障只读不变量；2) 打包出错/磁盘满立即删除 `.part`；3) 上传校验完成后立即删除暂存包；4) 支持通过 `GSYNC_DATA_DIR` 将数据目录指到大容量分区 |
| **R-03** | **Google Drive REST API 边角响应未实网验证** | 0 字节文件 resumable 上传、`403` 错误 JSON `reason` 枚举、及 Google Drive 服务端在 `308` 省略 `Range` 头或已完成会话返回 `404/410` 等细节仅基于 Google Drive API v3 文档认知实现（注：`RemoteFile.Size` 的 JSON 字符串编码与 `GET /files/root` 规范根 ID 契约均已锁定），离线测试无法覆盖线上协议漂移 | 代码按 Google Drive API v3 公开文档保守解析（`RemoteFile.Size` 强约束 `json:"size,string"`、`GET /drive/v3/files/root` 解析规范根 ID 供 `Parents` 校验、`PATCH` 固定发送 `{"name":"<name>"}`、`308` 无 `Range` 视为 `offset=0`、`404/410` 先按 §5.2 `matchesExpectedRemote` 幂等采纳再重建、`403` 仅在明确命中限流 reason 时重试），并在 §9.3 显式列出实网最小确认步骤 |
| **R-04** | **Linux `systemd --user` 无 linger 时开机未登录不自启** | 无头 Linux 服务器重启后若用户未开启 `loginctl enable-linger <user>`，用户级 `systemd` 不会在登录前拉起 `gsync daemon` | `gsync service install` 在 Linux 上成功注册后向 stdout 输出明确提示（提示执行 `loginctl enable-linger $USER` 以及在 unit 中配置 `GSYNC_MASTER_KEY` 环境文件），避免用户误以为无需额外配置 |
| **R-05** | **Windows 文件锁、符号链接/权限语义及 UNC SQLite URI 差异** | Windows 不存在 POSIX `0600` 权限位；`flock` 与打开中的文件在 Windows 上语义与 Unix 略有差异；若用户手动将 `GSYNC_DATA_DIR` 指向未映射盘符的 UNC 共享路径（`\\server\share`），未启用 `SQLITE_ALLOW_URI_AUTHORITY` 的 SQLite 构建可能拒绝 UNC `file:` URI | `token.enc` 的 `0600` 检查按 `runtime.GOOS != "windows"` 条件执行（Windows 依赖用户私有 `%LOCALAPPDATA%` ACL）；`gofrs/flock` 屏蔽平台锁差异；本地盘符路径经 `BuildSQLiteDSN` 补前导 `/` 严格生成 `file:///C:/...`，文档建议不要将 `state.db` 放在未映射的 UNC 网络共享（SQLite WAL 亦不推荐跨 SMB 共享，需映射或放本地 `%LOCALAPPDATA%`）；按 §9.3 项 5 做 Windows 实机冒烟 |
| **R-06** | **Windows 无交互 `service install` 受 `LocalSystem` 用户隔离限制** | Windows SCM 默认以 `LocalSystem` 运行，无法访问当前用户 `%APPDATA%` 配置与 Windows Credential Manager，且 v1 CLI 规范（spec §7）不含服务账户/密码参数 | 设计明确拒绝静默注册会启动失败的 `LocalSystem` 服务（确定性返回 `ErrWindowsServiceRequiresUserAccount` 与退出码 `1`），直接给出零明文密钥的 `schtasks` 用户态自启方案与用户账户 SCM 手动配置方案，且 `daemon` 已通过 `ServiceManager.RunInteractiveOrService` 原生支持 SCM 握手；需按 §9.3 项 4 完成 Windows 实机确认 |

### 10.2 已裁决事项记录（D-01 至 D-04 均已由主代理按推荐值 A 裁决生效）

| 编号 | 待裁决事项 | 备选方案 | 推荐默认值 |
| --- | --- | --- | --- |
| **D-01** | **`.github/workflows/release-gsync.yml` 文件位置**：GitHub Actions 仅执行仓库根 `.github/workflows/` 下的工作流（monorepo `easy_suite` 已存在 `.github/workflows/release-easymac.yml`），但任务书同时要求不修改 `easygsync/` 之外目录 | A. 施工阶段授权写入 monorepo 根 `.github/workflows/release-gsync.yml`（`working-directory: easygsync`）<br>B. 严格不碰 `easygsync/` 外任何路径，先放 `easygsync/.github/workflows/release-gsync.yml` 并注明需手工迁至仓库根 | **选 A（推荐）**：与 `release-easymac.yml` 一致且开箱生效；施工前由主代理/用户确认写集放行该单一文件 |
| **D-02** | **依赖精简与增量确认**：不引入 `google.golang.org/api` 与 `golang.org/x/oauth2`（改用标准库 `net/http`），新增引入 `golang.org/x/crypto`（Argon2id）与 `golang.org/x/term`（无回显主密码输入） | A. 采用标准库 HTTP + `x/crypto` + `x/term`<br>B. 强制引入官方 `google.golang.org/api` 与 `golang.org/x/oauth2` | **选 A（推荐）**：大幅降低依赖体量，且标准库 HTTP 是实现分片前脏读中止、`session_uri` 持久化、分片边界优雅退出及物理杜绝 `files.delete` 的最优解 |
| **D-03** | **小目录 `max_delete_ratio = 0.10` 熔断敏感度**：远端文件数 `R <= 9` 时，删除 1 个文件比例 `> 10%` 会触发熔断 | A. 严格按 `D > max_delete_count \|\| D/R > max_delete_ratio` 保守熔断<br>B. 仅当 `R >= 10` 时才启用比例熔断 | **选 A（推荐）**：忠实执行 spec §4 红线，安全优先；小目录镜像用户可显式调整 `max_delete_ratio` |
| **D-04** | **凭证覆盖文件名拼写**：spec §3.1 为 `credentials.json`（复数），任务书正文提及 `credential.json`（单数） | A. 仅认 `credentials.json`（对齐 spec §3.1 与 Google Cloud Console 导出名）<br>B. 同时兼容两个文件名 | **选 A（推荐）**：单一契约无歧义，严格以唯一需求源 `spec.md` §3.1 为准 |
