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

一个 `dsh-cloudflare-remote` bundle 即可：安装后在 DSH 的 **Plugins → Cloudflare 远程访问 → Configure** 图形化设置页一处填写、保存并启用（自动写入 profile 配置、Tunnel Token 存入 DSH Credentials、公网主机名加入 `connection.trustedHosts`）。不使用设置页时也可以手写 `cordis.patch.yml`（§6.1）。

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

> **推荐用设置页**：在 Plugins → Cloudflare 远程访问 → Configure 勾选「启用远程访问」并填 `publicHostname` 后保存，设置页会自动把该主机名加入 `connection.trustedHosts`（无需再手改本节内容）。保存会重启主插件/cloudflared，**只能在未经 Cloudflare 的页面保存**（通常是从本机 `localOrigin` 打开；局域网直连且未被 Cloudflare 代理的受信页面也可）；经 Cloudflare 公网域名打开时配置页只读。以下 CLI/手工方式仍可用。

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
> **用设置页保存过一次后**，插件会在 `connection` 行写入当时的 `trustedHosts` 静态列表（来源包括 `--trusted-host`）；之后再改启动参数不会自动改变这个静态列表。要换主机名，就在设置页把 `publicHostname` 改成新域名并保存（新域名会追加，旧域名不会自动移除）或手工编辑此 patch。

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
2. 在创建结果/隧道概览里复制 **Tunnel token**，之后在插件设置页的「Tunnel Token」粘贴并保存（存入 DSH Credentials，不写入 profile）。也可用旧的文件回退方式：保存到本机一个仅你可读的文件并填写 `tunnelTokenFile`（设置页不显示这个旧字段，需手写 YAML，见 §6.1）。

3. 在该 Tunnel 的 **Routes → Add route → Published application**：
   - Subdomain `dsh`，Domain 选你的域名；
   - **Service URL** 填 DSH 实际监听地址 `http://127.0.0.1:3080`（用 `dsh --profile web --port 3080` 常驻时就是它）；
   - 不要填 HTTP Host Header 覆盖，不要加路径前缀；
   - 保存后 Cloudflare 会自动创建代理的 CNAME 记录（域名完整托管在 Cloudflare 时）。
4. 插件设置页的「Tunnel 模式」选 Token，在「Tunnel Token」粘贴并保存（见 §6）。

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

3. 插件设置页的「Tunnel 模式」选 Local，填 `tunnelId` 与 `credentialsFile`。`credentialsFile` 留空只在 `tunnelId` 是 UUID 时可用（默认 `~/.cloudflared/<UUID>.json`）；如果 `tunnelId` 填的是 tunnel 名称，必须显式写 `credentialsFile`（cloudflared 以 UUID 命名凭据文件）。
4. 不需要在 Dashboard 再添加 Public Hostname；`tunnel route dns` 已建好 CNAME。

两种模式都不需要 Cloudflare **API Token**。只有让插件自动创建 Tunnel/DNS/Access 应用时才需要 API Token，本插件不做那种事。

## 6. 在 Plugins 设置页配置（推荐）

前提：插件已安装并重启/重载 DSH；Cloudflare 侧 Access 应用与 Tunnel 路由已按 §5 建好。设置页读取并写回当前 profile 的配置，不会改 Cloudflare 控制台（Tunnel/Access 的创建仍需手工）。

1. 打开本机 DSH 的 **Plugins** 页面 → **Cloudflare 远程访问** → 在该 bundle 下的 `cloudflare-remote` 行点击 **Configure**。
2. 填表并 **保存**：
   - **启用远程访问**：打开。
   - **公网主机名**：`dsh.example.com`（裸主机名）；**Team Domain**；**Application Audience (AUD)**。
   - **允许的身份**：每行一个（完整邮箱、`@域名`、`sub:<subject>`）。
   - **Tunnel 模式**：**Token（控制台 Tunnel）** 或 **Local（cloudflared CLI）**。
     - Token：在 **Tunnel Token** 粘贴 token。输入框只显示“已配置”状态，不回显 token；留空保存 = 保留已存值。来源状态会显示为：DSH Credentials（`stored`，可在 UI 中清除）、环境变量/.env（`env`/`project-env`/`user-env`，不可在此清除）、旧 `tunnelTokenFile` 文件（`token-file`，不可在此清除）。仅 DSH Credentials 中的 token 提供「清除已保存的 Token」按钮。
     - Local：填 **Tunnel ID 或名称** 与 **Credentials 文件**；`credentialsFile` 仅在 `tunnelId` 是 UUID 时可省（默认 `~/.cloudflared/<UUID>.json`）。
   - **cloudflared 路径**（桌面启动建议绝对路径）与 **时钟偏差（秒）**。
3. 保存后：profile 的 `cloudflare-remote` 配置更新；DSH Credentials 中的 `CLOUDFLARE_TUNNEL_TOKEN` 保存/更新；若公网主机名尚未在 `connection.trustedHosts`，会自动追加；主插件重载、cloudflared 重启，页面显示“已保存，插件已重新加载”。仅换 Tunnel Token（其它字段不改）也会触发重载、新 token 生效。
4. **保存仅允许未经 Cloudflare 的请求**：请求带 `cf-ray` / `cf-connecting-ip` / `cf-access-jwt-assertion` 任一 Cloudflare 头，或 Host 等于 `publicHostname` 时，配置页会显示只读提示、Save 与清除按钮禁用、POST 返回 403（保存会重启隧道并切断当前连接）。请在 `localOrigin`（通常是 `http://127.0.0.1:<端口>`）或其他不经 Cloudflare 的受信地址打开 DSH 再保存；保存期间所有经隧道的其它连接也会短暂重连。
5. **token 存储与清除**：设置页保存的 Tunnel Token 在 DSH Credentials（ref `CLOUDFLARE_TUNNEL_TOKEN`），不会写进 profile、GET/POST 响应或错误消息。清除按钮只在它来源为 DSH Credentials 时出现；若清除后仍是已启用的 token 模式且没有可读的 `tunnelTokenFile` 回退，保存会被拒绝（先关闭启用、切到 local，或手写一个可读的 token 文件）。`CLOUDFLARE_TUNNEL_TOKEN` 也可以由环境变量或 `.env` 提供（DSH Credentials 来源显示为 env/project-env/user-env）；这时 UI 只显示来源，不提供清除。清除请求只使用上次读取的已保存配置快照，不携带未保存表单草稿。
6. **trustedHosts**：设置页保存启用且 `publicHostname` 非空时，会把该主机名追加到 `connection` 当前的有效 `trustedHosts`（读取插值后的当前列表），写回为静态列表。旧的公网主机名不会自动移除；需要时保留它或手工删。如果在保存前该列表不可读（connection 行未激活），保存会报错而不写任何内容。
7. 如果 `cloudflare-remote` 行被关闭（Plugins 里的行开关），Client 配置页也会被卸载，**Configure** 消失：重新打开该行开关，再进入 Configure 即可。`cloudflare-remote-admin` 行必须保持启用（默认启用）才能提供配置 API。
8. 保存失败的行为：先做轻量的字段/格式校验；若在写入后主插件启动失败（例如 `cloudflaredPath` 找不到 cloudflared、credentials 文件不可读等），插件会恢复 Tunnel Token 的原 stored 值（或无 stored 时 unset）、把 `connection.trustedHosts` 恢复为原 raw（含 `!!js` 表达式）、主插件 config 由 DSH configEditor 回滚，并强制主插件重载旧配置；补偿失败时接口返回 `partial` 错误并列出未恢复项。请按错误提示修正后重试。

### 6.1 手写 YAML（fallback）

配置文件：`$DSH_HOME/profiles/<profile>/cordis.patch.yml`（默认 `~/.dsh/profiles/<profile>/cordis.patch.yml`）。默认空数组 `[]`；首次添加时把它替换成下面的列表，或追加一个 `- id:` 项（保持缩进一致）。改完重启 DSH。**设置页保存也会写这个 profile patch**；不要同时手工改同一个文件。

**token 模式（Tunnel Token 来自设置页保存的 DSH Credentials；也可以保留旧 `tunnelTokenFile`）：**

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
# 可选旧方式（建议用设置页保存到 DSH Credentials，而不是文件）：
#   tunnelTokenFile: /Users/you/.cloudflared/dsh.token
```

**local 模式：** 把 `tunnelMode` 换成 `local`，并填 `tunnelId` / `credentialsFile`（`credentialsFile` 留空只在 `tunnelId` 是 UUID 时可用，默认 `~/.cloudflared/<UUID>.json`；填 tunnel 名称时必须显式给 `credentialsFile`）：

```yaml
    tunnelMode: local
    tunnelId: <cloudflared tunnel 的 UUID 或名称>
    credentialsFile: /Users/you/.cloudflared/<uuid>.json
```

全部字段（手写 fallback；设置页不显示的内部字段不列在表单里）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `false` | 设为 `true` 才会做校验、注册 Provider、启动隧道 |
| `publicHostname` | 空 | 公网主机名，**裸主机名**（如 `dsh.example.com`，不带协议、端口、路径）；必须与 Access 应用和浏览器地址完全一致 |
| `teamDomain` | 空 | 团队域，如 `https://your-team.cloudflareaccess.com`（`https://` 可省）；用它的 origin 作为 `iss` 与 JWKS 地址 |
| `audience` | 空 | Access 应用的 Application Audience (AUD) Tag；必须与 token 的 `aud` 一致 |
| `allowedIdentities` | `[]` | 至少一项。完整邮箱（不区分大小写）、`@example.com`（按邮箱域匹配）、`sub:<subject>`（按用户 JWT 的 `sub` 精确匹配）。Access service token 不支持 |
| `tunnelMode` | `token` | `token` 或 `local` |
| `tunnelTokenFile` | 空 | 可选的旧 token 文件回退：绝对路径（或 `~/...`），建议 `0600`。一般请用设置页保存的 Tunnel Token（DSH Credentials；ref `CLOUDFLARE_TUNNEL_TOKEN`）；环境变量/`.env` 的同名值也可用 |
| `tunnelId` | 空 | local 模式必填：Tunnel 的 UUID 或名称 |
| `credentialsFile` | 空 | local 模式：credentials JSON。留空仅当 `tunnelId` 是 UUID 时有效，默认 `~/.cloudflared/<UUID>.json`；用名称时必须显式填写 |
| `cloudflaredPath` | 空 | 留空从 `PATH` 找 `cloudflared`；macOS 桌面启动建议填 `/opt/homebrew/bin/cloudflared` 或 `/usr/local/bin/cloudflared` |
| `clockSkewSeconds` | `30` | JWT `exp`/`nbf`/`iat` 的允许偏差（0–120） |
| `credentialRevision` | 空 | 内部字段：设置页保存/清除 Tunnel Token 时更新，用于触发主插件重载；**请勿手改** |

保存并重启（或设置页保存）后，插件行 active，日志里有 `cloudflare-remote: 已启用…`；cloudflared 连接后会有 `cloudflared 已连接 Cloudflare 边缘`。若启动失败，Plugins 页对应行会显示诊断（例如“DSH 尚未接受公网主机名”）。

## 7. 验收

1. 本机 DSH 的 **Plugins → Cloudflare 远程访问 → Configure**：能看到完整表单（初始：启用关闭、Tunnel 模式 token、时钟偏差 30）；填好配置并 **保存** 后提示“已保存，插件已重新加载。”；profile 的 `cloudflare-remote` 配置已更新、没有 token 明文，`connection` 行出现公网主机名（若此前未信任）。
2. 私密窗口打开 `https://dsh.example.com/`：应先看到 Cloudflare Access 登录（不是 DSH 登录页，也不是直接打开页面）；完成登录后直接进入 DSH Web UI，无需再输入 DSH token。
3. 在另一台已登录 Access 的设备的浏览器里打开同一个地址应正常；退出 Cloudflare 会话/清 Cookie 后再次打开会要求重新登录。
4. 用带 token 的 loopback 地址 `http://127.0.0.1:3080/?token=...` 登录本机 DSH 仍然正常；本机页面能保存设置，**经公网域名打开的同一 Configure 页为只读**（Save 与清除按钮禁用）。
5. 在 DSH 里完成一次对话/工具调用（例如让它读一个文件），确认远程 owner 权限正常。
6. 在设置页取消「启用远程访问」并保存（或 `enabled: false`）：cloudflared 退出，公网地址不再可达；重新启用后恢复。Token 模式可在关闭启用后点「清除已保存的 Token」移除 DSH Credentials 中的值。

## 8. 故障排查

| 现象 | 检查 |
| --- | --- |
| Plugins 里没有 **Configure** 按钮 | 确认 bundle 已安装、版本 ≥0.2.0 并刷新/重启 DSH；确认 `cloudflare-remote` **行开关**是打开的（关闭行会同时卸载 Client 配置页）；`cloudflare-remote-admin` 行也要启用。若刚升级后仍没有，检查 profile 的插件条目没有手工覆盖 package 的 exports。 |
| 经公网域名打开配置页时字段/保存灰掉 | 这是有意的只读模式：保存会重启隧道并切断当前连接。请在本机 DSH 页面（`localOrigin`，通常是 `http://127.0.0.1:<端口>`）打开 Plugins → Cloudflare 远程访问 → Configure 修改并保存。 |
| 插件行 failed：“DSH 尚未接受公网主机名 …（Host 校验返回 403）” | 设置页保存启用且填了 `publicHostname` 时会自动加入 `connection.trustedHosts`；若仍失败，确认保存时 API 能读到 connection 的 trustedHosts（connection 行未激活会报错），或按 §4 手工加 `--trusted-host` / connection patch。 |
| 访问域名得到 DSH 的 403 | 浏览器实际访问的 Host 与 `publicHostname`/`trustedHosts` 不一致（例如用了别的子域名、带端口、或 Tunnel 里设了 HTTP Host Header 覆盖）。 |
| Access 登录后仍是 401 / DSH 登录页 | 通常是 JWT 未通过：`audience` 是否复制了正确的 **AUD**；`teamDomain` 是否为同一个团队域；`allowedIdentities` 是否包含该邮箱（或 domain / sub）；系统时钟偏差。Access service token 不受支持（会被拒绝）。Cloudflare Access 应用必须覆盖这个精确主机名。 |
| 访问域名 502 / 530 / 隧道没连上 | `cloudflared` 是否安装且路径正确（启动日志会报“找不到 cloudflared”）；设置页的 Tunnel Token 是否保存成功（看 `tokenSource`；环境变量/.env 来源需重启 DSH 才能被读取为 ambient 值）；旧 `tunnelTokenFile` 文件是否正确且无多余换行；local 模式的 credentials 文件路径/权限；token 模式下 Dashboard 的 **Service URL** 是否等于 DSH 实际监听端口；手动运行 `cloudflared tunnel --loglevel info run ...` 看连接错误。 |
| 桌面应用里提示找不到 cloudflared | GUI 的 PATH 往往不含 Homebrew：配置 `cloudflaredPath: /opt/homebrew/bin/cloudflared`（Intel 常见为 `/usr/local/bin/cloudflared`），或 `which cloudflared` 查实际路径。 |
| 连接一段时间后重连一次 | Cloudflare Access 会话过期（`Session Duration`）属预期；刷新页面重新走 Access 登录。Cloudflare 也可能重启边缘节点断开 WebSocket；DSH 客户端会自动重连。本 DSH 版本 API Gateway 默认每 2 秒发 WebSocket Ping，空闲保活由它负责。 |
| `dsh plugin ... add` 报 pnpm 找不到 | 给主机安装 pnpm（例如 `npm install -g pnpm`），或在 profile 里把 `pnpmCommand` 指向已有的 pnpm。桌面应用内 Plugins 页面不需要这一项。 |
| DSH 被强杀（SIGKILL）/崩溃/断电后 `cloudflared` 可能还在跑 | 正常停用、卸载与 SIGTERM 退出会回收子进程；SIGKILL 等无法运行清理。用 `pgrep -fl cloudflared` 找到残留并 `kill <pid>`；需要硬保证时用 systemd/launchd 等外部 supervisor 管理 DSH 与 cloudflared。 |
| 想换主机名/换隧道 | 在设置页把 `publicHostname` 改新域名并保存（自动追加新 hostname；旧 hostname 不会自动移除，可保留或手工删），同时改 Access 应用域名和 Tunnel 路由。只改一处会导致 403/401 或路由不到。 |
| 卸载后公网还能通 | 先停用（`enabled: false`）并重启再卸载插件；Cloudflare 侧的 Tunnel 路由和 Access 应用要自己在控制台删。 |

诊断顺序：DSH 源校验（403）→ JWT 校验（401）→ 隧道（502）。`cloudflared` 的原始日志本插件不写入 DSH 日志（避免请求头/凭据泄露）；需要排障时在终端手动运行同样的 `cloudflared` 命令（info 级别）。

## 9. 安全边界（必读）

- **Access 身份 = 完整 owner**。不要允许不受信任的人；没有只读/隔离。给其他人只读请看 DSH 的 Liveshare 分享（view）。
- **Cloudflare 边缘终结 TLS**：提示词、文件内容、终端输出对 Cloudflare 可见；Cloudflare 控制台账号是信任边界的一部分（给它开 2FA/硬件密钥，用受限 API Token，不用 Global API Key）。
- 插件**校验 Access JWT**：RS256 签名、`kid` 对应团队 JWKS、`iss`、`aud` 包含你配置的 AUD、`exp`/`nbf`/`iat`（允许 `clockSkewSeconds`）、`sub` 非空、再匹配 `allowedIdentities`。JWT 来源优先 `Cf-Access-Jwt-Assertion` 头，WS 升级可能只带 `CF_Authorization` cookie 时也逐个校验；不信任任何未签名头。无法验签一律 401/拒绝，不降级。
- 插件 **不会** 改 Host/Origin 或绕过 DSH 的 Host/Origin/sec-fetch-site 检查；也不注入 DSH token。
- **凭据**：Tunnel token 优先读 DSH Credentials（ref `CLOUDFLARE_TUNNEL_TOKEN`，设置页保存；也可由环境变量或 `.env` 提供），其次读旧 `tunnelTokenFile` 文件；插件读入后只通过环境变量 `TUNNEL_TOKEN` 传给子进程；不进 argv；子进程环境固定 `TUNNEL_LOGLEVEL=info`，清掉 ambient `TUNNEL_*` 设置。token 不写进 profile、GET/POST 响应或错误消息；UI 输入框不回显。cloudflared 输出只留内存环（≤8 KiB），不转发到 DSH 日志；DSH 日志只出现状态、退出码。JWT/token 不写日志。
- **配置 API**：`/cloudflare-remote/api` 由 admin 行注册，`auth:'required'`（DSH 的 Host/Origin/sec-fetch-site 与凭据源检查先执行），handler 再要求 `peer.principal.kind === 'owner'`；非 owner 返回 403 JSON，未认证由 DSH 401。只接受同源 JSON（非 JSON 415、过大 413）；只允许读写上述白名单字段。经 Cloudflare 的请求（`cf-ray`/`cf-connecting-ip`/`cf-access-jwt-assertion` 或 Host 等于公网主机名）GET 可读、POST 403，不写状态。保存会先做校验，写入失败会恢复 credential、connection 原始 raw 与强制重载主插件（无法完全恢复时返回 `partial`）。
- **会话**：每个 `iss|aud|sub|iat|exp` 登录一个 owner Peer（上限 32 个，超出淘汰最早到期者并释放其 socket）；Peer 在 `exp` 到期时被 dispose，已建立的 WebSocket 会关闭。停用/卸载插件释放全部 Peer/socket。外部提前 abort 的 Peer 会被清理。
- **不在 DSH Devices 页显示**：这些 Peer 不是 Token/Remote 设备登录，无法在 DSH 里逐个设备登出。撤销方式：Cloudflare 侧结束该用户会话/改策略（新请求被 Access 拒绝）、改 `allowedIdentities` 后重载插件、设 `enabled:false`/停用插件，或停 DSH。
- 需要“仅本机可访问”的敏感工作区请考虑不暴露；更敏感场景用 WireGuard/Headscale 等端到端组网（Cloudflare 边缘不解密）。
- 本插件要求 DSH 使用明文 HTTP 监听（`--tls-cert`/`--tls-key` 启用时会拒绝启用，避免 cloudflared 对证书不匹配的回环地址返回 502）；强烈建议只绑定 127.0.0.1（插件检查协议，但不强制校验绑定地址）。TLS 由 Cloudflare 边缘终止。
- 不支持多用户隔离、路径/接口级 WAF 或只读角色。

完整的威胁模型与限制见 [docs/SECURITY.md](docs/SECURITY.md)。

## 10. 更新、停用与卸载

- **停用**：在设置页取消「启用远程访问」并保存（或把 `enabled: false` / 删除插件配置块并重启 DSH）；cloudflared 会停止，临时配置目录被清理。
- **关闭行**：关闭 `cloudflare-remote` 行会让 Client 配置页一起卸载（Configure 消失）；重新打开行开关即可。`cloudflare-remote-admin` 行关闭后设置页无法读取配置。
- **更新**：用新的 Git spec（建议固定提交）重新安装，然后重启 DSH。插件按 `engines.dsh: ^0.3.0-rc.2` 检查兼容性（覆盖 0.3.x，不含 0.4.0）；跨到不兼容的 DSH minor 版本需要等插件更新。0.2.0 新增图形设置页与 admin 行；从 0.1.0 升级后需重载/重启 DSH 让 Client 模块生效。
- **卸载**：先停用，再从 Plugins 页面卸载，或：
  ```sh
  dsh plugin --profile web remove dsh-cloudflare-remote
  ```
  然后删除 profile patch 里的 `cloudflare-remote` 配置块。Cloudflare 侧的 Tunnel、DNS 记录、Access 应用不会被自动删除，请按你的意愿在控制台清理。
- **备份**：本插件没有独立持久状态；备份你的 `cordis.patch.yml`、DSH Credentials 存储（含 `CLOUDFLARE_TUNNEL_TOKEN`）与 token/credentials 文件即可（不要提交到公开仓库）。

## 11. 开发

```sh
pnpm install
pnpm build        # esbuild 打包 src/index.js → dist/index.js、src/admin.js → dist/admin.js；复制 src/client.js → dist/client.js
pnpm test         # node --test：JWT、配置、cloudflared 参数、PeerStore、trustedHosts 探测、admin 辅助逻辑
```

隔离的真实 DSH 端到端脚本（只操作临时 `DSH_HOME`）：

```sh
DSH_E2E=1 node scripts/e2e.mjs            # 安装本地目录；需要 DSH_NODE_EXECUTABLE / DSH_INSTALL_DIR / pnpm / openssl
DSH_E2E=1 node scripts/e2e.mjs "github:chenpey/easy_suite#easydsh-plugin&path:/easydsh"
DSH_E2E=1 node scripts/e2e-admin.mjs      # 图形设置页的 Host API/凭据/补偿（无浏览器）
```

`scripts/e2e-admin.mjs` 会：在临时 Web profile 安装插件（不预写插件 YAML；先放一份坏类型 YAML 验证安全回显）→ 启动真实 DSH web（不传 `--trusted-host`）→ 本地 `?token=` 登录取 Cookie → 校验 API 的未认证 401、非 JSON 415、PUT 405、未知路径 404、经 Cloudflare 头只读 403 → 保存 local 配置并断言自动写入 `trustedHosts`、JWT 请求 200、ingress 正确 → 保存 Tunnel Token 到 DSH Credentials（profile 无明文、fake cloudflared 收到 `TUNNEL_TOKEN`）→ 只换 token 时强制重载生效 → 关闭启用后显式清除 token → 第二个干净 profile 用 `--trusted-host` 启动，保存旧 token 后故意提交「新 hostname + 新 token + 不存在的 cloudflaredPath」触发主插件 apply 失败，断言 config/credential/connection（原 `!!js` 表达式或去掉覆盖）回滚并强制重载后 fake cloudflared 又收到旧 token。

`scripts/e2e.mjs` 会：用 openssl 生成 `127.0.0.1` 自签证书起一个本地 HTTPS JWKS 服务 → 在临时 Web profile 安装插件（本地目录或 Git spec）→ 写 profile patch 配置（临时 tunnel + 假 cloudflared）→ 启动真实 DSH web `--trusted-host dsh.example.test` → 断言无 JWT 401、合法 JWT 200、错 aud/iss/过期/身份等 401、错 Host 403、cookie 回退 200、本机 `?token=` 登录 303→Cookie→200、WS 有 JWT 101 / 无 JWT 401、短 exp 的 WS 在到期前保持打开并在到期后被服务端关闭（超时即判失败，不自行断开）、local ingress 配置正确、DSH 退出后 cloudflared 退出且临时目录清理。它不验证真实 Cloudflare Access 登录或真实 Tunnel 连接（需要你的账号/域名）。

文件：

- `src/index.js` — Cordis 入口：`Config`/`inject`/`apply`、trustedHosts 探测、Provider 注册、`webserver/upgrade` socket 跟踪、临时目录与 supervisor 接线、DSH Credentials token 读取
- `src/admin.js` — Host admin 行：`/cloudflare-remote/api/config`（GET/POST）、owner-only、trustedHosts 自动合并、token 存取/清除、保存补偿回滚
- `src/client.js` — Client 半侧：`plugins.row.config` 配置页（表单、只读、token 清除、zh/en）
- `src/access-jwt.js` — Access JWT 校验、身份白名单、JWKS 拉取与缓存
- `src/peers.js` — PeerStore（复用、到期、32 上限淘汰、socket 关闭、卸载）
- `src/trust-probe.js` — 本机 `Host:` 探测（401/403/其它）
- `src/cloudflared.js` — ingress/argv/env 构造与 `CloudflaredSupervisor`
- `src/config.js` — Config schema 与启用时的严格校验
- `scripts/build.mjs`、`scripts/e2e.mjs`、`scripts/e2e-admin.mjs`、`test/*.test.mjs`
- `dist/index.js`、`dist/admin.js`、`dist/client.js` — 预构建产物（由构建生成，勿手改）

## 12. 已知限制

- 图形设置页的**保存**只在请求未经 Cloudflare 时可用（通常是从本机 `localOrigin` 打开的页面；局域网直连不受 Cloudflare 代理的受信页面也可）；经 Cloudflare 公网域名打开时只读（保存会重启隧道并切断当前连接）。设置页只管理本插件，Cloudflare 侧 Tunnel/Access/DNS 仍需在控制台手工建。
- 设置页只在 HTTP DSH Web UI 中验证；Electron 原生 file:// 载体未验证（当前 Web GUI 是 HTTP URL）。
- 基线 0.1.0 的 Web profile（macOS）在 DSH `0.3.0-rc.2` 与 `0.3.0-rc.3` 验证；0.2.0 新增的图形设置页/admin API/credential token 只在 `0.3.0-rc.3` 实测（0.3.0-rc.2 未复核）。Desktop 实跑与 Windows 未验证。
- 未在真实 Cloudflare 环境验证 Access 登录/tunnel；上线前请按 §7 验收。Cloudflare 是否在 WebSocket 升级请求上带断言头、DSH 的 2 秒 Ping 是否足以避免边缘空闲关闭，取决于真实环境实测（代码对头/cookie 都支持）。
- 没有自动更新 cloudflared，也没有自动创建/清理 Cloudflare 资源。
- 仅支持 DSH 明文 HTTP 监听（建议只绑定 127.0.0.1；插件不强制校验绑定地址）；`publicHostname` 只接受裸主机名（默认 443 端口）。
- 建议使用较新的 cloudflared（例如 2025.4.0 或更新；`cloudflared --version` 查看）；插件只用到常规参数，未对旧版本做专项验证。

MIT License。非 DeepSeek 或 Cloudflare 官方产品。
