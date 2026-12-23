# 前置准备手册

使用 **一键配置** 开启 EasyDSH 远程访问前，只需准备 3 件事：Cloudflare 托管的域名、一个最小权限的自定义 API Token、以及本机环境（DSH 0.3.x 与 `cloudflared`）。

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

> 请使用 **User API Token**（新版以 `cfut_` 开头）。`cfat_` 开头的 Account API Token、`cfk_` 开头的 Global API Key 以及 `cfoat_` 开头的 Wrangler OAuth Token 不能用于这里的用户 Token 验证。请完整复制 Token，不要带 `Bearer` 前缀、引号、反引号或换行。

> Token 会存入 DSH Credentials，不写入明文配置、不回显、不记日志；后续无需重复粘贴，需要时可在设置页底部点击「清除已保存的 API Token」移除。

## 3. 本机环境

### DeepSeek Harness

- **DeepSeek Harness 0.3.x**，`engines.dsh: ^0.3.0-rc.4`（Node.js ≥ 22.19）

### 安装 cloudflared

EasyDSH 本身不包含也不自动下载 `cloudflared`，只负责在启用后托管本机已安装的 `cloudflared` 进程（启动参数带 `--no-autoupdate`，后续升级需自行处理）。该进程主动向 Cloudflare 边缘建立出站连接，无需在路由器或防火墙开放入站端口；使用 Token 模式时也无需执行 `cloudflared tunnel login`。

| 平台 | 安装方式 |
| :--- | :--- |
| macOS | `brew install cloudflared`（或从 [GitHub Releases](https://github.com/cloudflare/cloudflared/releases) 下载 pkg / 二进制） |
| Debian / Ubuntu | 按 [Cloudflare 软件源](https://pkg.cloudflare.com/) 添加后 `sudo apt-get install cloudflared`，或下载 Releases 中的 `.deb` 安装 |
| 其他 Linux | 从 [GitHub Releases](https://github.com/cloudflare/cloudflared/releases) 下载对应架构二进制，放到 `PATH` 中（如 `/usr/local/bin/cloudflared`）并赋予可执行权限 |
| Windows | 从 [GitHub Releases](https://github.com/cloudflare/cloudflared/releases) 下载 `cloudflared-windows-amd64.exe` 重命名为 `cloudflared.exe` 放入 `PATH`，或安装 MSI 安装包 |

安装后在终端确认可用：

```sh
cloudflared --version
```

**找不到可执行文件时**：插件会先从 `PATH` 查找 `cloudflared`，再检查 macOS 常见安装位置 `/opt/homebrew/bin/cloudflared` 与 `/usr/local/bin/cloudflared`。仍找不到时请确认已按上表安装成功。

准备就绪后，回到 [README 安装](../README.md#安装) 按步骤安装插件。安装完成后，在插件详情页的 **包含的组件** 中点击 **EasyDSH 远程访问 >** 进入设置页，填写公网主机名与 API Token，再点击 **自动配置并启用**。成功后即已保存并启用，无需再点「保存」。
