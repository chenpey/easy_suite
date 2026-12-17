# EasyDSH · Cloudflare 远程访问

用 **Cloudflare Tunnel + Cloudflare Access** 把本机 DeepSeek Harness Web UI 发布成一个固定域名：在任何设备的浏览器里通过 Access 登录，就能直接进入 DSH。插件在 DSH 进程内校验 Access JWT 并接入为 `owner` 会话，同时托管本机 `cloudflared`。

适配 **DeepSeek Harness 0.3.x**（`engines.dsh: ^0.3.0-rc.2`）。

> **安全提示**：通过 Cloudflare Access 的登录身份拥有 DSH 的完整 owner 权限（读写文件、执行终端命令、修改设置），请把 Access 应用只允许给你信任的账号。Cloudflare 边缘能看到明文流量。完整安全模型见 [docs/SECURITY.md](docs/SECURITY.md)。

## 开始前准备

先看 [前置准备手册](docs/preparation-guide.md)：域名托管、**推荐公网主机名 `dsh.你的域名`**（例如 `dsh.example.com`），以及一个 Cloudflare API Token 的权限和创建步骤。

## 一键配置（推荐）

安装插件（Web profile）：

```sh
dsh plugin --profile web add "github:chenpey/easy_suite#easydsh-plugin&path:/easydsh"
```

也可以从 DSH 的 **Plugins** 页面粘贴同一个 spec 安装（CLI 需要 `pnpm` 在 `PATH`）。

打开 **Plugins → Cloudflare 远程访问 → Configure**：

1. 粘贴 **Cloudflare API Token**。
2. **公网主机名** 推荐填 `dsh.你的域名`（例如 `dsh.example.com`）；Token 只能访问一个 Zone 时也可以留空，插件会自动使用 `dsh.<该 Zone>`。
3. 点 **自动配置并启用**。

插件通过 Cloudflare API 自动完成：读取团队域 → 新建 Access 应用与 Allow 策略（已有同主机名应用则复用并保留其策略）→ 创建 Tunnel 并配置 ingress 到 `http://127.0.0.1:<DSH 端口>` → 创建（或更新）CNAME → 回填 AUD 和 Tunnel Token → 保存并启用远程访问。

已有的同主机名 Access 应用、名为 `easydsh-<主机名>` 的 Tunnel、以及指向同一 Tunnel 的 CNAME 会直接复用；已有 Access 应用的策略保持不变。新建 Access 应用且「允许的身份」留空时，Allow 策略使用 Cloudflare 账号邮箱。Cloudflare API Token 与 Tunnel Token 存入 DSH Credentials（`CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_TUNNEL_TOKEN`）。

打开 `https://dsh.example.com`，完成 Cloudflare Access 登录后即可直接进入 DSH。

## 手动配置（可选）

不使用 Cloudflare API Token 时，按下面的步骤在 Cloudflare 控制台创建资源，再填 4 个字段。

准备一台运行 DSH 0.3.x 的电脑（Node.js ≥ 22.19）、一个已托管到 Cloudflare 的域名、Cloudflare Zero Trust（Free 计划即可），并安装 `cloudflared`（`brew install cloudflared`）。

### 1. 创建 Cloudflare Access 应用

在 Cloudflare 控制台打开 **Zero Trust → Access controls → Applications → Create new application**，选 **Self-hosted and private** → **Continue with Self-hosted and private**。

![选择 Self-hosted and private](docs/images/01-add-application.webp)

在 Application details 里填：

- **Destinations → Public hostname**：Subdomain 填 `dsh`，Domain 选你的域名，得到 `dsh.example.com`。
- **Access policies → Create new policy**：Action 保持 **Allow**；Include 选 **Emails**，输入你的登录邮箱并回车，再 **Save policy**。
- 点 **Create** 完成创建。

![Access 应用详情](docs/images/02-access-application.webp)

打开刚创建的应用，进入 **Additional settings → AUD tag**，复制 **Application Audience (AUD) Tag** 下的 Token。

![复制 AUD tag](docs/images/03-aud-tag.webp)

团队域在 **Zero Trust → Settings → Team domain**，复制 **Full domain**（例如 `your-team.cloudflareaccess.com`）。

![复制 Team domain](docs/images/04-team-domain.webp)

### 2. 创建 Tunnel 并添加路由

**Networking → Tunnels → Create Tunnel**，填 Tunnel name 后点 **Create Tunnel**。打开这个 Tunnel，进入 **Routes → Add route → Published application**：

- **Subdomain / Domain**：与 Access 应用的 Public hostname 一致（`dsh.example.com`）。
- **Service URL**：`http://127.0.0.1:3080`（`dsh --profile web` 的默认地址）。
- 点 **Add route**，Cloudflare 会自动创建 DNS 记录。

![填写 Published application](docs/images/05-tunnel-route.webp)

在 Tunnel 的 **Overview** 右侧 **Tunnel token** 卡片复制 token。

![复制 Tunnel token](docs/images/06-tunnel-token.webp)

### 3. 安装插件，填 4 个值并保存

```sh
dsh plugin --profile web add "github:chenpey/easy_suite#easydsh-plugin&path:/easydsh"
```

也可以通过 DSH 的 **Plugins** 页面粘贴同一个 spec 安装（CLI 需要 `pnpm` 在 `PATH`）。

打开 **Plugins → Cloudflare 远程访问 → Configure**，填写这 4 项：

| 字段 | 填什么 |
| --- | --- |
| 公网主机名 | `dsh.example.com`；也可以直接粘贴 `https://dsh.example.com` |
| 团队域 | `your-team.cloudflareaccess.com`；也可以只填团队名 `your-team` |
| Application Audience (AUD) Tag | 第 1 步复制的 AUD |
| Tunnel Token | 第 2 步复制的 Tunnel token |

勾选 **启用远程访问** → **保存**。保存会自动把公网主机名加入 `connection.trustedHosts`，并加载新配置、重启 cloudflared。

打开 `https://dsh.example.com`，完成 Cloudflare Access 登录后即可直接进入 DSH。

> 截图为 Cloudflare 控制台示例，请按你的实际域名、团队名和邮箱填写。

## 设置页字段

| 字段 | 说明 |
| --- | --- |
| 启用远程访问 | 勾选并保存后启用；取消勾选并保存可暂停。 |
| 公网主机名 | 与 Access 应用、Tunnel 路由的 Public hostname 相同。 |
| Cloudflare API Token | 一键配置用；保存在 DSH Credentials（ref `CLOUDFLARE_API_TOKEN`）。权限见[前置准备手册](docs/preparation-guide.md)。 |
| 团队域 | Zero Trust → Settings → Team domain 的 Full domain；支持只填团队名。 |
| Application Audience (AUD) Tag | Access 应用 → Additional settings → AUD tag → Token。 |
| Tunnel Token | Tunnel → Overview → Tunnel token → 复制；保存到 DSH Credentials（ref `CLOUDFLARE_TUNNEL_TOKEN`）。 |
| 允许的身份（高级，可选） | 每行一个完整邮箱、`@域名` 或 `sub:<subject>`；留空时，该 Access 应用允许的登录用户都可访问。 |
| Tunnel 模式（高级） | `token`（默认，控制台创建的 Tunnel）或 `local`（cloudflared CLI 创建的 Tunnel）。 |
| Tunnel ID / Credentials 文件（高级，Local） | Tunnel 的 UUID 或名称；credentials JSON 路径（UUID 时可留空，默认 `~/.cloudflared/<UUID>.json`）。 |
| cloudflared 路径（高级） | 留空则从 PATH 查找；macOS 桌面启动可填 `/opt/homebrew/bin/cloudflared`。 |
| 时钟偏差（秒，高级） | 默认 30。 |

日常操作：

- 维护登录方式或允许的邮箱：在 Cloudflare Access 应用的 **Access policies** 中修改。
- 更换公网域名：同步更新 Access 应用的 Public hostname、Tunnel 的 Published application 和插件设置页的公网主机名。
- 暂停远程访问：取消勾选「启用远程访问」并保存。
- 清除已保存的 Tunnel Token：Token 输入框下方点「清除已保存的 Token」。
- 清除已保存的 Cloudflare API Token：API Token 输入框下方点「清除已保存的 API Token」。

## 直接编辑配置文件（可选）

设置页写入的是 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 里 `cloudflare-remote` 行的配置。等价的 YAML：

```yaml
- id: cloudflare-remote
  name: dsh-cloudflare-remote
  config:
    enabled: true
    publicHostname: dsh.example.com
    teamDomain: your-team.cloudflareaccess.com
    audience: <Access 应用的 AUD>
    tunnelMode: token
```

`teamDomain` 也支持 `https://your-team.cloudflareaccess.com`。Tunnel Token 通过设置页保存到 DSH Credentials，也可以由环境变量 `CLOUDFLARE_TUNNEL_TOKEN` 提供。

**local 模式**（在终端用 `cloudflared tunnel login`、`cloudflared tunnel create`、`cloudflared tunnel route dns` 创建 Tunnel）：

```yaml
    tunnelMode: local
    tunnelId: <Tunnel UUID 或名称>
    credentialsFile: /Users/you/.cloudflared/<UUID>.json
```

local 模式下插件会生成临时 ingress 配置，把 `publicHostname` 指向 DSH 当前的监听地址。

## 本地开发

```sh
pnpm install
pnpm build        # esbuild 打包 dist/index.js、dist/admin.js；复制 src/client.js → dist/client.js
pnpm test         # node --test
DSH_E2E=1 node scripts/e2e.mjs          # 临时 DSH_HOME 的真实 DSH e2e
DSH_E2E=1 node scripts/e2e-admin.mjs    # 设置页 Host API 的 e2e
```

源码入口：`src/index.js`、`src/admin.js`、`src/client.js`、`src/cloudflare-api.js`、`src/access-jwt.js`、`src/peers.js`、`src/cloudflared.js`、`src/config.js`。

## 许可

MIT License。详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。非 DeepSeek 或 Cloudflare 官方产品。
