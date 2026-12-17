# EasyDSH · Cloudflare 远程访问

用 **Cloudflare Tunnel + Cloudflare Access（Zero Trust）** 把本机的 DeepSeek Harness Web UI 暴露成一个固定域名：

- 不用 VPS、不用公网 IP、不用端口映射，也不用自己写反向代理或 WebSocket 隧道。
- Cloudflare 边缘负责登录（邮箱验证码 / Google / GitHub 等）；登录后的请求带 Cloudflare 签名的 Access JWT。
- 本插件在 **DSH 进程内** 校验 Access JWT，把通过校验的身份接成 DSH 的 `owner` Peer，并托管本机 `cloudflared` 进程。
- 不注入 DSH launch token、不改写 `Host` / `Origin`、不转发原始 Cookie、不做路径 WAF。
- 适配 **DeepSeek Harness 0.3.x**（从 `0.3.0-rc.2` 起；`engines.dsh: ^0.3.0-rc.2`，已在 `0.3.0-rc.3` 复测）。

> **安全提示**：通过 Cloudflare Access 的任何身份都会拿到**完整 owner 权限**（可以读写文件、执行终端命令、改设置）。本插件没有只读角色，也不提供多用户隔离。只允许你信任的账号/设备。Cloudflare 边缘能看到明文流量。详见 [docs/SECURITY.md](docs/SECURITY.md)。

---

## 1. 它是怎么工作的

```
远程浏览器 / 手机
   │ HTTPS / WSS 443
   ▼
Cloudflare Edge + Access           登录、策略；注入 Cf-Access-Jwt-Assertion
   │ Host / Origin 原样保留
   ▼
cloudflared（本插件拉起）           token 模式：控制台 Tunnel
   │                                local 模式：插件生成的 ingress 配置
   ▼
DSH webServer（只监听 loopback）
   ▼
Connection：Host / Origin / sec-fetch-site 校验
   ├─ Token Provider              原来的本机 ?token= / Cookie 登录，不受影响
   └─ 本插件 Provider             校验 Access JWT → owner Peer（按 token exp 失效）
```

一个 `dsh-cloudflare-remote` bundle 即可；配置写在 DSH profile 的 `cordis.patch.yml`（本版不提供图形设置页，原因见 §8）。

## 2. 前置条件

| 需要 | 说明 |
| --- | --- |
| DSH | `0.3.0-rc.2` 及以上（0.3.x；当前已在 `0.3.0-rc.3` 复测）；推荐 Web profile：`dsh --profile web` |
| 已托管到 Cloudflare 的域名 | 用它的一个子域名，例如 `dsh.example.com`；不要用路径（`example.com/dsh`） |
| 开通 Cloudflare Zero Trust | 控制台首次进入 Zero Trust，设置 team name，选 Free 计划并完成页面要求的支付信息（免费计划不扣费）；记下团队域 `https://<team>.cloudflareaccess.com` |
| cloudflared | 已安装（`brew install cloudflared`，或官方安装包）；macOS 从桌面启动 DSH 时，在配置里写绝对路径，例如 `/opt/homebrew/bin/cloudflared` |
| pnpm（仅 CLI 安装插件） | DSH 的插件安装/卸载底层调用 pnpm。`dsh plugin ... add` 需要 `pnpm` 在 `PATH`（或在 profile 配置 `pnpmCommand` 指向一份 pnpm）。桌面应用的 Plugins 页面使用应用自带的包管理器，无需另装 |
| Node.js | ≥ 22.19（DSH 自身的要求） |

插件自身没有运行时依赖，也没有安装/构建脚本；`dist/` 已预构建提交。

## 3. 安装插件（从 Git）

当前发布在 `easy_suite` 仓库的 **`easydsh-plugin` 分支** 的 `easydsh/` 子目录。pnpm 原生支持 Git 子目录，安装 spec 是：

```text
github:chenpey/easy_suite#easydsh-plugin&path:/easydsh
```

任选一种方式：

```sh
# Web profile（pnpm 需在 PATH）
dsh plugin --profile web add "github:chenpey/easy_suite#easydsh-plugin&path:/easydsh"
```

或在 DSH 的 **Plugins** 页面选择添加/安装插件，把上面的 spec 粘贴进去。安装后 Plugins 列表里会出现 **Cloudflare 远程访问**（行 id `cloudflare-remote`）。

也可以固定到某个提交，避免分支更新带来变化（把 `<40 位提交>` 换成完整 commit SHA）：

```text
github:chenpey/easy_suite#<40 位提交>&path:/easydsh
```

> 合并进 `main` 后可以省略分支：`github:chenpey/easy_suite#path:/easydsh`。
> 本机开发可直接用目录安装：`dsh plugin --profile web add /绝对路径/easydsh`（`link:` 依赖，改完源码重新构建后重启 DSH 即可）。

安装不等于启用：**插件默认 `enabled: false`，不会注册鉴权、不会启动 cloudflared**。还要完成下面两步。

## 4. 让 DSH 接受公网主机名（trustedHosts）

DSH 自己的 Host/Origin 护栏只接受 loopback、监听 IP，或 `trustedHosts` 中的公网主机名。只让 Cloudflare 认识域名还不够，DSH 也要认识它。

### 4.1 Web profile（推荐）

启动时加 `--trusted-host`（值是不带协议、端口的裸主机名）：

```sh
dsh --profile web --no-open --port 3080 --trusted-host dsh.example.com
```

可选：加 `--public-url https://dsh.example.com/`，让 DSH 打印/宣传的地址和 `DSH_WEB_URL` 使用公网地址（只是展示，不改变信任）。

### 4.2 Desktop profile（或不想改启动参数）

编辑 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`（默认 `~/.dsh/profiles/desktop/cordis.patch.yml`），追加：

```yaml
- id: connection
  name: '@deepseek-ai/dsh-client-connection'
  config:
    trustedHosts:
      - dsh.example.com
```

> 这条 patch 会**替换** `connection` 行的整个 config。若该行已有配置（`recovery`、`maxRequestBodyBytes`、其它 `trustedHosts`），请一并保留。Web profile 下 `trustedHosts` 原本由 `--trusted-host` 动态传入；写静态覆盖后要改信任列表就改这里。
> 修改后重启 DSH（Desktop 退出并重开）。若你已有连接配置不想覆盖，也可以继续用 4.1 的启动参数。

插件启用时会用 `Host: dsh.example.com` 无凭据探测本机 DSH：**401 说明主机名已被接受，403 说明没有被接受**。后者会让插件启动失败并显示提示，不会启动隧道。

## 5. 在 Cloudflare 配置 Tunnel 和 Access

先配 Access，再开 Tunnel 路由（顺序反了会有一段时间域名直接暴露）。

### 5.1 建 Access 应用

1. Zero Trust → **Access controls → Applications → Create new application → Self-hosted and private**。
2. **Add public hostname**：Domain 选你的域名，子域名填 `dsh`（即 `dsh.example.com`）。
3. **Access policies**：Allow → Include → Emails → 你的邮箱（或 Email domain / Access group）。
   - 不要加 Bypass 或对所有人放行。没有 Allow 策略的请求不会放行。
   - 需要更强的登录：在 Zero Trust → Settings → Authentication → Login methods 启用 One-time PIN 或配置 Google/GitHub/Entra 等 IdP。
   - One-time PIN 只是邮箱单因素；要 MFA，用 IdP 的 2FA/passkey，或给该应用配置 Independent MFA。国家/WARP 设备姿态可作为附加条件（取决于套餐）。
4. **Session Duration**：按风险选（例如 8 小时–24 小时）。本插件会让远程 Peer 在 Access token `exp` 时失效；会话过期后重新打开页面登录即可。
5. 创建后进入应用 **Additional settings**：
   - 复制 **Application Audience (AUD) Tag**（后面填进插件）。
   - 推荐 Cookie settings：**HttpOnly 开**；**SameSite = Lax**（Strict 可能让 OAuth 回调循环，需实测）；浏览器专用场景可开 **Binding cookie**。应用域 `CF_Authorization` 的 HttpOnly/SameSite 默认不设，需要手动开。
   - 不建议把 DSH 挂在 `example.com/dsh` 路径或与公开站点共用同一个 Access 应用。

### 5.2 选一种 Tunnel 模式

两种模式都得到固定域名；**只选一种**。

#### A. token 模式（Dashboard 管理 Tunnel）

适合 DSH 监听端口固定的情况（`dsh --profile web` 默认 `3080`）。

1. Networking → **Tunnels** → Create a tunnel → 选择 **Cloudflared** → 命名并创建。
2. 在创建结果/隧道概览里复制 **Tunnel token**，保存到本机一个仅你可读的文件，例如：

   ```sh
   mkdir -p ~/.cloudflared
   # 用编辑器把 token 粘进去（不要放进命令历史），或：
   # (umask 077; read -rs T && printf '%s' "$T" > ~/.cloudflared/dsh.token)
   chmod 600 ~/.cloudflared/dsh.token
   ```

3. 在该 Tunnel 的 **Routes → Add route → Published application**：
   - Subdomain `dsh`，Domain 选你的域名；
   - **Service URL** 填 DSH 实际监听地址 `http://127.0.0.1:3080`（用 `dsh --profile web --port 3080` 常驻时就是它）；
   - 不要填 HTTP Host Header 覆盖，不要加路径前缀；
   - 保存后 Cloudflare 会自动创建代理的 CNAME 记录（域名完整托管在 Cloudflare 时）。
4. 插件配置填 `tunnelMode: token` 和 `tunnelTokenFile`（见 §6）。

> token 模式里 Service URL 是写死在 Cloudflare 的。Desktop profile 的监听端口由桌面应用分配、不保证固定；请改用 local 模式，或改用 Web profile 固定 3080 端口。

#### B. local 模式（插件生成 ingress 配置，推荐用于 Desktop / 动态端口）

1. 安装 cloudflared 并登录一次（浏览器授权）：

   ```sh
   cloudflared tunnel login
   cloudflared tunnel create easydsh      # 记下 UUID 和 credentials 文件路径
   cloudflared tunnel route dns easydsh dsh.example.com
   ```

2. 插件每次启动时生成临时配置（0600，退出删除），ingress 指向 `webServer.getOrigin()` 的实时端口，不会写 `httpHostHeader`：

   ```yaml
   tunnel: "<tunnelId>"
   credentials-file: "<credentialsFile>"
   ingress:
     - hostname: "dsh.example.com"
       service: "http://127.0.0.1:<DSH 实际端口>"
     - service: http_status:404
   ```

3. 插件配置填 `tunnelMode: local`、`tunnelId`、`credentialsFile`。`credentialsFile` 留空只在 `tunnelId` 是 UUID 时可用（默认 `~/.cloudflared/<UUID>.json`）；如果 `tunnelId` 填的是 tunnel 名称，必须显式写 `credentialsFile`（cloudflared 以 UUID 命名凭据文件）。
4. 不需要在 Dashboard 再添加 Public Hostname；`tunnel route dns` 已建好 CNAME。

两种模式都不需要 Cloudflare **API Token**。只有让插件自动创建 Tunnel/DNS/Access 应用时才需要 API Token，本插件不做那种事。

## 6. 写插件配置并启用

配置文件：`$DSH_HOME/profiles/<profile>/cordis.patch.yml`（默认 `~/.dsh/profiles/<profile>/cordis.patch.yml`）。

默认文件内容是一个空数组 `[]`：第一次添加时把它替换成下面的列表；如果已经有其它条目，就在列表末尾追加一个 `- id:` 项（保持缩进一致）。改完重启 DSH。

**token 模式：**

```yaml
- id: cloudflare-remote
  name: dsh-cloudflare-remote
  config:
    enabled: true
    publicHostname: dsh.example.com
    teamDomain: https://your-team.cloudflareaccess.com
    audience: 在这里填 Access 应用的 AUD
    allowedIdentities:
      - you@example.com
    tunnelMode: token
    tunnelTokenFile: /Users/you/.cloudflared/dsh.token
```

**local 模式：** 只把 `tunnelMode`/`tunnelTokenFile` 两行换成 `tunnelId`/`credentialsFile`（`credentialsFile` 仅在 `tunnelId` 为 UUID 时可省，默认 `~/.cloudflared/<UUID>.json`；填 tunnel 名称时必须显式给 `credentialsFile`）：

```yaml
    tunnelMode: local
    tunnelId: <cloudflared tunnel 的 UUID 或名称>
    credentialsFile: /Users/you/.cloudflared/<uuid>.json
```

全部字段：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `false` | 设为 `true` 才会做校验、注册 Provider、启动隧道 |
| `publicHostname` | 空 | 公网主机名，**裸主机名**（如 `dsh.example.com`，不带协议、端口、路径）；必须与 Access 应用和浏览器地址完全一致 |
| `teamDomain` | 空 | 团队域，如 `https://your-team.cloudflareaccess.com`（`https://` 可省）；用它的 origin 作为 `iss` 与 JWKS 地址 |
| `audience` | 空 | Access 应用的 Application Audience (AUD) Tag；必须与 token 的 `aud` 一致 |
| `allowedIdentities` | `[]` | 至少一项。支持：完整邮箱（不区分大小写）、`@example.com`（按邮箱域匹配）、`sub:<subject>`（按用户 JWT 的 `sub` 精确匹配）。Access service token 不支持（其 `sub` 为空，没有 `email`，会被拒绝） |
| `tunnelMode` | `token` | `token` 或 `local` |
| `tunnelTokenFile` | 空 | token 模式必填：含 Tunnel token 的文件的绝对路径（或 `~/...`），建议 `0600` |
| `tunnelId` | 空 | local 模式必填：Tunnel 的 UUID 或名称 |
| `credentialsFile` | 空 | local 模式：credentials JSON。留空仅当 `tunnelId` 是 UUID 时有效，默认 `~/.cloudflared/<UUID>.json`；用名称时必须显式填写 |
| `cloudflaredPath` | 空 | 留空从 `PATH` 找 `cloudflared`；macOS 桌面启动建议填 `/opt/homebrew/bin/cloudflared` 或 `/usr/local/bin/cloudflared` |
| `clockSkewSeconds` | `30` | JWT `exp`/`nbf`/`iat` 的允许偏差（0–120） |

保存并重启后，插件行变为 active，日志里有 `cloudflare-remote: 已启用…`；cloudflared 连接后会有 `cloudflared 已连接 Cloudflare 边缘`。若启动失败，Plugins 页对应行会显示诊断（例如“DSH 尚未接受公网主机名”）。

## 7. 验收

1. 私密窗口打开 `https://dsh.example.com/`：应先看到 Cloudflare Access 登录（不是 DSH 登录页，也不是直接打开页面）；完成登录后直接进入 DSH Web UI，无需再输入 DSH token。
2. 在另一台已登录 Access 的设备的浏览器里打开同一个地址应正常；退出 Cloudflare 会话/清 Cookie 后再次打开会要求重新登录。
3. 用带 token 的 loopback 地址 `http://127.0.0.1:3080/?token=...` 登录本机 DSH 仍然正常（Access 远程流程不影响本机 Token/Cookie 流程）。
4. 在 DSH 里完成一次对话/工具调用（例如让它读一个文件），确认远程 owner 权限正常。
5. 停用插件（`enabled: false` 或删除配置块并重启）：cloudflared 退出，公网地址不再可达；重新启用后恢复。

## 8. 故障排查

| 现象 | 检查 |
| --- | --- |
| Plugins 里没有 **Configure** 按钮 | 本版没有自定义设置页：配置在 `cordis.patch.yml`（§6）。`enabled` 默认 `false`，不写 YAML 不会启用。 |
| 插件行 failed：“DSH 尚未接受公网主机名 …（Host 校验返回 403）” | 没有设置 `trustedHosts`。按 §4 加 `--trusted-host dsh.example.com`，或在 profile 的 `connection` 行加 `trustedHosts`；然后重启。 |
| 访问域名得到 DSH 的 403 | 浏览器实际访问的 Host 与 `publicHostname`/`trustedHosts` 不一致（例如用了别的子域名、带端口、或 Tunnel 里设了 HTTP Host Header 覆盖）。 |
| Access 登录后仍是 401 / DSH 登录页 | 通常是 JWT 未通过：`audience` 是否复制了正确的 **AUD**；`teamDomain` 是否为同一个团队域；`allowedIdentities` 是否包含该邮箱（或 domain / sub）；系统时钟偏差。Access service token 不受支持（会被拒绝）。Cloudflare Access 应用必须覆盖这个精确主机名。 |
| 访问域名 502 / 530 / 隧道没连上 | `cloudflared` 是否安装且路径正确（插件启动日志会报“找不到 cloudflared”）；token 文件内容是否正确且无多余换行；local 模式的 credentials 文件路径/权限；token 模式下 Dashboard 的 **Service URL** 是否等于 DSH 实际监听端口；手动运行 `cloudflared tunnel --loglevel info run ...` 看连接错误。 |
| 桌面应用里提示找不到 cloudflared | GUI 的 PATH 往往不含 Homebrew：配置 `cloudflaredPath: /opt/homebrew/bin/cloudflared`（Intel 常见为 `/usr/local/bin/cloudflared`），或 `which cloudflared` 查实际路径。 |
| 连接一段时间后重连一次 | Cloudflare Access 会话过期（`Session Duration`）属预期；刷新页面重新走 Access 登录。Cloudflare 也可能重启边缘节点断开 WebSocket；DSH 客户端会自动重连。本 DSH 版本 API Gateway 默认每 2 秒发 WebSocket Ping，空闲保活由它负责。 |
| `dsh plugin ... add` 报 pnpm 找不到 | 给主机安装 pnpm（例如 `npm install -g pnpm`），或在 profile 里把 `pnpmCommand` 指向已有的 pnpm。桌面应用内 Plugins 页面不需要这一项。 |
| DSH 被强杀（SIGKILL）/崩溃/断电后 `cloudflared` 可能还在跑 | 正常停用、卸载与 SIGTERM 退出会回收子进程；SIGKILL 等无法运行清理。用 `pgrep -fl cloudflared` 找到残留并 `kill <pid>`；需要硬保证时用 systemd/launchd 等外部 supervisor 管理 DSH 与 cloudflared。 |
| 想换主机名/换隧道 | 改 `publicHostname`、Access 应用域名和 Tunnel 路由三处，并同步更新 `trustedHosts`；只改一处会导致 403/401 或路由不到。 |
| 卸载后公网还能通 | 先停用（`enabled: false`）并重启再卸载插件；Cloudflare 侧的 Tunnel 路由和 Access 应用要自己在控制台删。 |

诊断顺序：DSH 源校验（403）→ JWT 校验（401）→ 隧道（502）。`cloudflared` 的原始日志本插件不写入 DSH 日志（避免请求头/凭据泄露）；需要排障时在终端手动运行同样的 `cloudflared` 命令（info 级别）。

## 9. 安全边界（必读）

- **Access 身份 = 完整 owner**。不要允许不受信任的人；没有只读/隔离。给其他人只读请看 DSH 的 Liveshare 分享（view）。
- **Cloudflare 边缘终结 TLS**：提示词、文件内容、终端输出对 Cloudflare 可见；Cloudflare 控制台账号是信任边界的一部分（给它开 2FA/硬件密钥，用受限 API Token，不用 Global API Key）。
- 插件**校验 Access JWT**：RS256 签名、`kid` 对应团队 JWKS、`iss`、`aud` 包含你配置的 AUD、`exp`/`nbf`/`iat`（允许 `clockSkewSeconds`）、`sub` 非空、再匹配 `allowedIdentities`。JWT 来源优先 `Cf-Access-Jwt-Assertion` 头，WS 升级可能只带 `CF_Authorization` cookie 时也逐个校验；不信任任何未签名头。无法验签一律 401/拒绝，不降级。
- 插件 **不会** 改 Host/Origin 或绕过 DSH 的 Host/Origin/sec-fetch-site 检查；也不注入 DSH token。
- **凭据**：Tunnel token 只放在你指定的文件里，插件读入后只通过环境变量 `TUNNEL_TOKEN` 传给子进程；不进 argv；子进程环境固定 `TUNNEL_LOGLEVEL=info`，清掉 ambient `TUNNEL_*` 设置。cloudflared 输出只留内存环（≤8 KiB），不转发到 DSH 日志；DSH 日志只出现状态、退出码。JWT/token 不写日志。
- **会话**：每个 `iss|aud|sub|iat|exp` 登录一个 owner Peer（上限 32 个，超出淘汰最早到期者并释放其 socket）；Peer 在 `exp` 到期时被 dispose，已建立的 WebSocket 会关闭。停用/卸载插件释放全部 Peer/socket。外部提前 abort 的 Peer 会被清理。
- **不在 DSH Devices 页显示**：这些 Peer 不是 Token/Remote 设备登录，无法在 DSH 里逐个设备登出。撤销方式：Cloudflare 侧结束该用户会话/改策略（新请求被 Access 拒绝）、改 `allowedIdentities` 后重载插件、设 `enabled:false`/停用插件，或停 DSH。
- 需要“仅本机可访问”的敏感工作区请考虑不暴露；更敏感场景用 WireGuard/Headscale 等端到端组网（Cloudflare 边缘不解密）。
- 本插件要求 DSH 使用明文 HTTP 监听（`--tls-cert`/`--tls-key` 启用时会拒绝启用，避免 cloudflared 对证书不匹配的回环地址返回 502）；强烈建议只绑定 127.0.0.1（插件检查协议，但不强制校验绑定地址）。TLS 由 Cloudflare 边缘终止。
- 不支持多用户隔离、路径/接口级 WAF 或只读角色。

完整的威胁模型与限制见 [docs/SECURITY.md](docs/SECURITY.md)。

## 10. 更新、停用与卸载

- **停用**：把 `enabled: false`（或删除插件配置块）并重启 DSH；cloudflared 会停止，临时配置目录被清理。
- **更新**：用新的 Git spec（建议固定提交）重新安装，然后重启 DSH。插件按 `engines.dsh: ^0.3.0-rc.2` 检查兼容性（覆盖 0.3.x，不含 0.4.0）；跨到不兼容的 DSH minor 版本需要等插件更新。
- **卸载**：先停用，再从 Plugins 页面卸载，或：
  ```sh
  dsh plugin --profile web remove dsh-cloudflare-remote
  ```
  然后删除 profile patch 里的 `cloudflare-remote` 配置块。Cloudflare 侧的 Tunnel、DNS 记录、Access 应用不会被自动删除，请按你的意愿在控制台清理。
- **备份**：本插件没有持久状态；备份你的 `cordis.patch.yml` 与 token/credentials 文件即可（不要提交到公开仓库）。

## 11. 开发

```sh
pnpm install
pnpm build        # esbuild 打包 src/ → dist/index.js（包含 schemastery 以便 DSH 校验 Config）
pnpm test         # node --test：JWT、配置、cloudflared 参数、PeerStore、trustedHosts 探测
```

隔离的真实 DSH 端到端脚本（只操作临时 `DSH_HOME`）：

```sh
DSH_E2E=1 node scripts/e2e.mjs            # 安装本地目录；需要 DSH_NODE_EXECUTABLE / DSH_INSTALL_DIR / pnpm / openssl
DSH_E2E=1 node scripts/e2e.mjs "github:chenpey/easy_suite#easydsh-plugin&path:/easydsh"
```

`scripts/e2e.mjs` 会：用 openssl 生成 `127.0.0.1` 自签证书起一个本地 HTTPS JWKS 服务 → 在临时 Web profile 安装插件（本地目录或 Git spec）→ 写 profile patch 配置（临时 tunnel + 假 cloudflared）→ 启动真实 DSH web `--trusted-host dsh.example.test` → 断言无 JWT 401、合法 JWT 200、错 aud/iss/过期/身份等 401、错 Host 403、cookie 回退 200、本机 `?token=` 登录 303→Cookie→200、WS 有 JWT 101 / 无 JWT 401、短 exp 的 WS 在到期前保持打开并在到期后被服务端关闭（超时即判失败，不自行断开）、local ingress 配置正确、DSH 退出后 cloudflared 退出且临时目录清理。它不验证真实 Cloudflare Access 登录或真实 Tunnel 连接（需要你的账号/域名）。

文件：

- `src/index.js` — Cordis 入口：`Config`/`inject`/`apply`、trustedHosts 探测、Provider 注册、`webserver/upgrade` socket 跟踪、临时目录与 supervisor 接线
- `src/access-jwt.js` — Access JWT 校验、身份白名单、JWKS 拉取与缓存
- `src/peers.js` — PeerStore（复用、到期、32 上限淘汰、socket 关闭、卸载）
- `src/trust-probe.js` — 本机 `Host:` 探测（401/403/其它）
- `src/cloudflared.js` — ingress/argv/env 构造与 `CloudflaredSupervisor`
- `src/config.js` — Config schema 与启用时的严格校验
- `scripts/build.mjs`、`scripts/e2e.mjs`、`test/*.test.mjs`
- `dist/index.js` — 预构建的插件入口（由构建生成，勿手改）

## 12. 已知限制

- 无图形设置页；用 `cordis.patch.yml` 配置。桌面 profile 的 `trustedHosts` 需要手工 patch。
- 已在 DSH `0.3.0-rc.2` 与 `0.3.0-rc.3` 的 Web profile（macOS）通过同一套测试与隔离 e2e；Desktop 实跑与 Windows 未验证。
- 未在真实 Cloudflare 环境验证 Access 登录/tunnel；上线前请按 §7 验收。Cloudflare 是否在 WebSocket 升级请求上带断言头、DSH 的 2 秒 Ping 是否足以避免边缘空闲关闭，取决于真实环境实测（代码对头/cookie 都支持）。
- 没有自动更新 cloudflared，也没有自动创建/清理 Cloudflare 资源。
- 仅支持 DSH 明文 HTTP 监听（建议只绑定 127.0.0.1；插件不强制校验绑定地址）；`publicHostname` 只接受裸主机名（默认 443 端口）。
- 建议使用较新的 cloudflared（例如 2025.4.0 或更新；`cloudflared --version` 查看）；插件只用到常规参数，未对旧版本做专项验证。

MIT License。非 DeepSeek 或 Cloudflare 官方产品。
