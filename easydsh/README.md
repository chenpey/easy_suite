# EasyDSH · Cloudflare 远程访问

通过 **Cloudflare Tunnel + Cloudflare Access** 将本机 DeepSeek Harness（DSH）Web UI 发布到固定公网域名：浏览器经 Access 登录后，插件在 DSH 进程内校验 Access JWT 并签发 `owner` 会话，同时托管本机 `cloudflared`。

适配 **DSH 0.3.x**（`engines.dsh: ^0.3.0-rc.2`，Node.js ≥ 22.19）。

> **安全提示**：通过 Access 登录的用户拥有 DSH 完整 owner 权限（文件读写、终端执行、修改配置），且 Cloudflare 边缘可见明文流量。请仅向完全信任的本人或账号放行 Access 策略。

## 安装

在 DSH 的 **Plugins** 页面粘贴以下 spec 安装（桌面版与 Web 版均在各自 profile 的插件页安装）：

```text
github:chenpey/easy_suite#easydsh-plugin&path:/easydsh
```

## 一键配置（推荐）

先按 [前置准备手册](docs/preparation-guide.md) 准备好已托管到 Cloudflare 的域名、自定义 API Token 及本机 `cloudflared`，然后打开 **Plugins → Cloudflare 远程访问 → Configure**：

1. 粘贴 **Cloudflare API Token**。
2. 填写 **公网主机名**（推荐 `dsh.<你的域名>`，如 `dsh.example.com`；若 Token 仅限单个 Zone，可留空自动使用 `dsh.<该 Zone>`）。
3. 点击 **自动配置并启用**。

插件会依次完成：读取 Zero Trust 团队域 → 查找或创建 `self_hosted` Access 应用及 Allow 策略 → 查找或创建名为 `easydsh-<主机名>` 的 Tunnel 并写入指向本机 DSH 的 ingress → 创建或更新 CNAME → 回填配置、将公网主机名加入 `connection.trustedHosts` 并启用。

- **幂等复用**：已有的同主机名 Access 应用（保持原策略不变）、同名云端管理 Tunnel 与指向该 Tunnel 的 CNAME 会直接复用；同名 DNS 指向其他目标时会报错中止，不覆盖现有记录。
- **默认放行策略**：新建 Access 应用且「允许的身份」留空时，自动读取 Cloudflare 账号邮箱创建 Allow 策略；已有应用不会同步修改策略。
- **凭据存储**：在设置页粘贴的 API Token 与生成的 Tunnel Token 均保存在 DSH Credentials（ref `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_TUNNEL_TOKEN`，不写入明文配置）；也可用同名环境变量或 `.env` 提供，不会落盘。

完成后访问 `https://<公网主机名>`，经 Cloudflare Access 登录即可进入 DSH。

## 手动配置（可选）

不使用 Cloudflare API Token 时，可在 Cloudflare 控制台手动创建资源（需已安装 `cloudflared`、域名已在 Cloudflare 生效并启用 Zero Trust）。

### 1. 创建 Access 应用

进入 **Zero Trust → Access controls → Applications → Create new application**，选择 **Self-hosted and private**：

![选择 Self-hosted and private](docs/images/01-add-application.webp)

填写 **Public hostname**（如 `dsh.example.com`），在 **Access policies** 创建 **Allow** 策略（例如 Include → Emails 填入你的登录邮箱）后点击 **Create**：

![Access 应用详情](docs/images/02-access-application.webp)

在应用的 **Additional settings → AUD tag** 复制 **Application Audience (AUD) Tag**：

![复制 AUD tag](docs/images/03-aud-tag.webp)

在 **Zero Trust → Settings → Team domain** 复制 **Full domain**（如 `your-team.cloudflareaccess.com`）：

![复制 Team domain](docs/images/04-team-domain.webp)

### 2. 创建 Tunnel 与路由

进入 **Networking → Tunnels → Create Tunnel**，创建后在 **Routes → Add route → Published application** 中将相同公网主机名指向本机 DSH 的 HTTP 监听地址（Web profile 默认 `http://127.0.0.1:3080`；桌面版使用系统分配的随机端口，请以实际监听地址为准），Cloudflare 会自动创建 DNS 记录：

![填写 Published application](docs/images/05-tunnel-route.webp)

在 Tunnel 的 **Overview** 复制 **Tunnel token**：

![复制 Tunnel token](docs/images/06-tunnel-token.webp)

### 3. 填写配置并启用

打开 **Plugins → Cloudflare 远程访问 → Configure**，填入以下 4 项，勾选 **启用远程访问** 并点击 **保存**：

| 字段 | 填什么 |
| --- | --- |
| 公网主机名 | `dsh.example.com`（也支持粘贴 `https://dsh.example.com`） |
| 团队域 | `your-team.cloudflareaccess.com`（也支持只填团队名 `your-team`） |
| Application Audience (AUD) Tag | 第 1 步复制的 AUD |
| Tunnel Token | 第 2 步复制的 Tunnel token |

## 高级选项与日常管理

展开设置页的 **高级选项** 可配置以下内容：

| 字段 | 说明 |
| --- | --- |
| 允许的身份 | 可选，每行一项：完整邮箱、`@域名` 或 `sub:<subject>`。留空表示接受该 Access 应用放行的全部登录用户。一键配置仅支持邮箱和 `@域名`，`sub:` 需手动配置 Access 策略。 |
| Tunnel 模式 | 默认 `token`（控制台 Tunnel）；`local` 适用于 `cloudflared` CLI 创建的 Tunnel。 |
| Tunnel ID / Credentials 文件 | 仅 `local` 模式：Tunnel UUID 或名称，以及 credentials JSON 绝对路径（UUID 时可留空，默认 `~/.cloudflared/<UUID>.json`）。 |
| cloudflared 路径 | 留空从 `PATH` 查找；macOS 桌面启动建议填 `/opt/homebrew/bin/cloudflared`。 |
| 时钟偏差（秒） | JWT `exp`/`nbf`/`iat` 容差，默认 `30`（范围 `0–120`）。 |

- **公网只读保护**：经 Cloudflare 公网域名访问设置页时为只读，修改与保存需在本机 DSH 页面操作。
- **暂停 / 清除凭据**：取消勾选「启用远程访问」并保存即可停止隧道；当 Tunnel Token 或 API Token 保存在 DSH Credentials 且表单无未保存修改时，可在页面底部单独清除。

## 开发与测试

```sh
pnpm install
pnpm build                              # 打包 dist/index.js、dist/admin.js 并同步 dist/client.js
pnpm test                               # 单元测试（node --test）
DSH_E2E=1 pnpm e2e                      # 隔离 DSH_HOME 的主插件 e2e
DSH_E2E=1 pnpm e2e:admin                # 隔离 DSH_HOME 的设置页 API e2e
```

## 许可

MIT License，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。非 DeepSeek 或 Cloudflare 官方产品。
