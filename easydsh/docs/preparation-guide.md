# 前置准备手册

本手册说明开启 EasyDSH 的 Cloudflare 远程访问前，需要准备的域名与 Cloudflare 凭据。准备好以后，在 DSH 的 **Plugins → Cloudflare 远程访问 → Configure** 里填 **Cloudflare API Token**，点 **自动配置并启用** 即可。公网主机名推荐 `dsh.你的域名`；Token 只能访问一个 Zone 时可以留空，插件会自动使用这个推荐值。

> [!IMPORTANT]
> **推荐公网主机名：`dsh.你的域名`。** 例如根域名是 `example.com`，就填 `dsh.example.com`。它会作为访问地址 `https://dsh.example.com`，同时也是 Cloudflare Access 应用的 Public hostname 和 Tunnel 的路由主机名。

## 凭据需求一览

| 配置方式 | Cloudflare API Token | 其他输入 |
| :--- | :--- | :--- |
| **一键自动配置（推荐）** | Zone Read、DNS Edit、Cloudflare Tunnel Edit、Access: Apps and Policies Edit、Access: Organizations, Identity Providers, and Groups Read、User Details Read | 无需其他凭据；公网主机名推荐 `dsh.你的域名`，单 Zone Token 可留空自动推导 |
| **手动配置** | — | 公网主机名、团队域、AUD、Tunnel Token（步骤见 [README](../README.md#手动配置可选)） |

## 1. 域名注册与 Cloudflare 托管

### 1.1 准备一个根域名

准备一个自有根域名（例如 `example.com`）。已有域名可以直接跳到 1.2。

### 1.2 添加域名到 Cloudflare

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/)。
2. 点击 **Add a domain**，输入根域名并选择 **Free** 计划。
3. 按提示把域名接入 Cloudflare。接入完成后，控制台会显示该域名的状态为 **Active**。

### 1.3 修改名称服务器

1. 在域名注册商的控制面板进入 **DNS / Nameservers** 设置。
2. 把名称服务器改为 Cloudflare 分配的两条地址并保存。
3. 等待 DNS 传播，确认 Cloudflare 控制台显示 **Active**。

### 1.4 公网主机名（推荐值）

- **推荐直接使用一级子域名：`dsh.你的域名`**。例如根域名 `example.com` → 公网主机名 `dsh.example.com`。
- 在 DSH 设置页的「公网主机名」填 `dsh.example.com`；也可以粘贴 `https://dsh.example.com`，插件会自动取出主机名。
- **留空也可以**：当 API Token 只能访问一个 Zone（本手册推荐的授权方式）时，插件会自动使用 `dsh.<该 Zone>`。例如 Zone 为 `example.com`，自动得到 `dsh.example.com`。
- 需要多个环境时，按用途命名：`dsh-home.example.com`、`dsh-office.example.com` 等。
- 公网主机名保持全小写、简短，不带路径和端口；Access 应用的 Public hostname、Tunnel 的 Published application 和设置页填写的公网主机名保持一致。

### 1.5 登录方式

在 **Zero Trust → Settings → Authentication → Login methods** 中确认至少启用一种登录方式：**One-time PIN**（输入邮箱、接收一次性验证码）或已配置的 Google / GitHub / 企业 IdP。配置 Access 策略时使用的邮箱就是在这里登录的邮箱。

## 2. Cloudflare API Token 准备（一键自动配置）

一键自动配置只使用一个自定义 Cloudflare API Token。请把它限制在目标账户和目标域名（Zone）内。

### 2.1 权限明细

| 类别 | 权限项（控制台名称） | 作用 |
| :--- | :--- | :--- |
| **账户（Account）** | Cloudflare Tunnel — Edit | 创建或查找 Tunnel、写 ingress、获取 Tunnel Token |
| **账户（Account）** | Access: Apps and Policies — Edit | 创建或查找 Access 应用和 Allow 策略 |
| **账户（Account）** | Access: Organizations, Identity Providers, and Groups — Read | 读取 Zero Trust 团队域 `auth_domain` |
| **用户（User）** | User Details Read | 读取当前账号邮箱，用于创建 Access Allow 策略 |
| **区域（Zone）** | Zone — Read | 根据公网主机名查找 `zone.id` 和 `account.id` |
| **区域（Zone）** | DNS — Edit | 创建或更新指向 `<tunnel-id>.cfargotunnel.com` 的 CNAME |

> [!NOTE]
> Cloudflare 的权限选择器按 **Account** 和 **Zone** 分组：Tunnel 与 Access 相关权限加在账户下，DNS 和 Zone Read 加在区域下；它们都放进同一个 Token。权限名称取自 Cloudflare 官方 [API token permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)。
>
> 在设置页的「高级选项 → 允许的身份」里填写了邮箱或 `@域名` 时，可以不勾选 `User Details Read`。

### 2.2 创建步骤

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/)，进入 **My Profile → API Tokens → Create token**（新版控制台路径为 **Manage account → Settings → User settings → API credentials → API tokens**）。
2. 选择 **Start from scratch**（或 **Create Custom Token**）。
3. 在 **Permissions** 中依次添加 2.1 表格里的 6 项权限；每项的适用资源选目标账户或目标 Zone。
4. 在 **Account resources** 选择你的账户；在 **Zone resources** 选择 **Include → Specific zone → example.com**（换成你的根域名）。
5. 点击 **Continue to summary**，核对账户、Zone 和权限后点 **Create token**。
6. 复制只显示一次的 Token，粘贴到 DSH 设置页的 **Cloudflare API Token** 输入框。

> [!TIP]
> 设置页会把 Token 保存在 DSH Credentials（`CLOUDFLARE_API_TOKEN`），不会写入 `cordis.patch.yml`、不回显到页面、不写入日志。保存成功后输入框留空即可，后续自动配置会继续使用已保存的 Token；需要移除时，从 DSH Credentials 中删除 `CLOUDFLARE_API_TOKEN`。

## 3. 设置页里只填 Cloudflare API Token

| 字段 | 填什么 |
| :--- | :--- |
| **Cloudflare API Token** | 第 2 步创建的 Token |
| **公网主机名**（可选） | 推荐值 `dsh.example.com`；Token 只能访问一个 Zone 时留空，插件自动使用 `dsh.<该 Zone>` |

点击 **自动配置并启用**。插件会按顺序自动完成：

1. 根据公网主机名找到 `zone.id` 和 `account.id`；
2. 读取 Zero Trust 团队域；
3. 新建 Access 应用和 Allow 策略（已有同主机名应用则复用，策略保持不变）；新建时 `允许的身份` 留空会使用 Cloudflare 账号邮箱；
4. 创建（或复用）名为 `easydsh-<公网主机名>` 的 Tunnel，把 ingress 指向 DSH 当前监听地址 `http://127.0.0.1:<端口>`；
5. 创建（或复用）指向 `<tunnel-id>.cfargotunnel.com` 的 CNAME；
6. 回填团队域、AUD、Tunnel Token，并保存、启用远程访问。

重复点击「自动配置并启用」时会复用已经存在的 Access 应用、Tunnel 和 CNAME；已有 Access 应用的策略保持不变。

> [!NOTE]
> 一键配置生成的 Access Allow 策略支持完整邮箱和 `@域名`；`sub:<subject>` 形式请使用 README 的手动配置步骤，在 Cloudflare 控制台维护 Access 策略。

## 4. 开始前检查清单

- [ ] 根域名已托管到 Cloudflare，状态为 **Active**
- [ ] 已确定公网主机名：推荐 `dsh.你的域名`（例如 `dsh.example.com`）
- [ ] API Token 的 Zone 资源范围只包含目标 Zone（这样公网主机名可以留空，自动使用 `dsh.<该 Zone>`）
- [ ] Zero Trust 已启用一种登录方式（One-time PIN 或 IdP）
- [ ] 已创建 Custom API Token，加入了 2.1 的全部权限，资源范围限定为你的账户和目标 Zone
- [ ] 本机已安装 `cloudflared`（`brew install cloudflared`）

不使用 Cloudflare API Token 的手动配置步骤见 [README 的手动配置章节](../README.md#手动配置可选)。
