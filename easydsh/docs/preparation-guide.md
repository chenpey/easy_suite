# 前置准备手册

使用 **一键配置** 开启 EasyDSH 远程访问前，只需准备 3 件事：Cloudflare 托管的域名、一个最小权限的自定义 API Token、以及本机 `cloudflared`。不使用 API Token 时可直接按 [README 手动配置](../README.md#手动配置可选) 操作。

## 1. 域名与 Zero Trust

1. 在 [Cloudflare Dashboard](https://dash.cloudflare.com/) 添加你的根域名（Free 计划即可），在域名注册商处切换名称服务器，等待状态变为 **Active**。
2. 在 **Zero Trust → Settings → Authentication → Login methods** 确认至少启用了一种登录方式（如 **One-time PIN**、Google 或 GitHub）。
3. 确定公网主机名，推荐 `dsh.<你的域名>`（如 `dsh.example.com`；多环境可用 `dsh-home.example.com`）。若 API Token 仅授权单个 Zone，设置页中可留空由插件自动推导为 `dsh.<该 Zone>`。

## 2. 创建自定义 Cloudflare API Token

进入 **My Profile → API Tokens → Create token → Create Custom Token**（新版控制台：**Manage account → Settings → User settings → API credentials → API tokens**），添加以下权限：

| 作用域 | 权限项 | 用途 |
| :--- | :--- | :--- |
| **Account** | Cloudflare Tunnel — Edit | 创建/复用 Tunnel、写入 ingress、读取 Tunnel Token |
| **Account** | Access: Apps and Policies — Edit | 创建/复用 Access 应用与 Allow 策略 |
| **Account** | Access: Organizations, Identity Providers, and Groups — Read | 读取 Zero Trust 团队域 `auth_domain` |
| **User** | User Details — Read | 新建 Access 应用且「允许的身份」留空时读取账号邮箱（已手填邮箱或 `@域名` 时可省略） |
| **Zone** | Zone — Read | 按主机名解析 `zone.id` 与 `account.id` |
| **Zone** | DNS — Edit | 创建或更新指向 `<tunnel-id>.cfargotunnel.com` 的 CNAME |

资源范围建议收紧到最小：

- **Account resources**：选择你的目标账户。
- **Zone resources**：选择 **Include → Specific zone → 你的根域名**。

创建后复制 Token（仅显示一次），粘贴到 DSH 设置页的 **Cloudflare API Token** 输入框即可。

> Token 会存入 DSH Credentials，不写入明文配置、不回显、不记日志；后续无需重复粘贴，需要时可在设置页底部点击「清除已保存的 API Token」移除。

## 3. 本机环境

- **DeepSeek Harness 0.3.x**（Node.js ≥ 22.19）
- **`cloudflared`**（macOS 可运行 `brew install cloudflared`；桌面启动若找不到 `PATH`，在设置页高级选项填写 `/opt/homebrew/bin/cloudflared`）

准备就绪后，回到 [README 一键配置](../README.md#一键配置推荐) 安装插件并点击 **自动配置并启用**。
