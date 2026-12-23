# EasyDSH · 功能与运维说明

EasyDSH 通过 Cloudflare Tunnel + Cloudflare Access 为 DSH Web UI 提供固定 HTTPS 域名访问。浏览器经 Access 登录后，插件在 DSH Host 进程内完成身份验证并建立 `owner` 会话，同时托管本机 `cloudflared` 进程。

## 功能概览

- **Host 内身份验证**：校验 Cloudflare Access JWT / JWKS、issuer、audience、有效期与允许时钟偏差（0–120 秒），支持未知 `kid` 的平滑刷新与 JWKS 公钥缓存。验证通过且命中允许身份后建立 DSH `owner` Peer。
- **身份允许列表**：`allowedIdentities` 支持完整邮箱、`@域名` 与 `sub:<subject>`；留空时接受该 Access 应用允许的全部登录用户。一键托管策略支持完整邮箱与 `@域名`。
- **可信回环连接**：适配 DSH webServer 的明文回环 HTTP 监听，由 Cloudflare 边缘终止 TLS；支持 `localhost`、`*.localhost`、`127.0.0.0/8` 与 `::1`。
- **顺畅的登录回跳**：Access 登录完成回到公网主机名时，插件自动完成一次同源刷新再进入 DSH，并用瞬态安全 Cookie 保持流程幂等。
- **安全的进程与凭据**：`cloudflared` 以 Token 模式启动并带 `--no-autoupdate`；环境变量按白名单清理。Cloudflare API Token 与 Tunnel Token 由 DSH Credentials 托管，仅驻留内存与凭据存储。

## 一键配置

在 EasyDSH 设置页填入公网主机名与 Cloudflare API Token，点击 **自动配置并启用**，插件会自动完成全部云端与本地配置：

1. 校验 Token 并解析目标 Zone、Account 与 Zero Trust 团队域。
2. 查找或创建单主机 `self_hosted` Access 应用与 Allow 策略。
3. 查找或创建共享 Tunnel，并将对应主机名的 ingress 指向当前 DSH 回环地址。
4. 查找或创建指向 Tunnel 的 DNS CNAME。
5. 将公网主机名加入 `connection.trustedHosts`，保存配置与凭据并启用远程访问。

配置细节：

- **统一命名**：新建资源使用 Access 应用 `EasyDSH <主机名>`、策略 `EasyDSH allow` 与共享 Tunnel `easydsh`。
- **资源复用**：已存在的同主机名 Access 应用、共享 Tunnel 与匹配 CNAME 可以直接复用；支持平滑接管既有 EasyDSH 部署资源。
- **默认子域名**：公网主机名留空时，Token 可访问唯一 Zone 即自动使用 `dsh.<该 Zone>`。
- **默认允许身份**：允许身份留空时，自动使用 Cloudflare 账号邮箱创建 Allow 策略，也可以在设置页填写允许身份后重新一键配置。
- **端口自动同步**：启用后每次 DSH 启动并绑定新的回环端口，插件会在启动 `cloudflared` 前自动把共享 Tunnel 中对应主机名的 ingress `service` 更新为当前 `webServer.getOrigin()`，同时保留其他主机名、路径规则、`originRequest` 与 catch-all 规则。
- **设置页保护**：经 Cloudflare 公网域名或非回环地址打开设置页时自动进入只读模式；本机 DSH 页面拥有完整配置能力。

## 日常管理

- **暂停与恢复**：在设置页取消勾选「启用远程访问」并保存即可暂停；重新勾选并保存即可恢复。
- **更新凭据**：在「一键配置」粘贴新的 Cloudflare API Token 或重新填写公网主机名，再次点击 **自动配置并启用** 即可完成更新。
- **清除单个凭据**：在表单无未保存修改时，可以分别清除保存在 DSH Credentials 中的 Tunnel Token 与 Cloudflare API Token；清除操作只影响所选凭据。
- **停用并清理**：点击「停用并清理」默认会停用远程访问、清除本地保存的 Tunnel Token 与 API Token，并保留 Cloudflare 资源。勾选「同时删除 Cloudflare 资源」后，会额外清理已保存主机名对应的受管单主机 Access 应用、指向当前共享 Tunnel 的同名 CNAME 以及该主机名的无路径 ingress 规则；共享 Tunnel 持续保留，其他主机名、路径规则与 catch-all 规则原样保留。
- **精确的归属管理**：插件在 `managedAccessAppId` 中记录自己创建或接管的 Access 应用，在 `managedTrustedHosts` 中记录自动加入的 `connection.trustedHosts` 条目。停用、清理或更换主机名时，只释放自己管理的条目，外部配置保持原样。
- **设置页生命周期**：保存、清除凭据或一键配置会自动重载主插件并应用最新配置。

## 内部配置字段

- `credentialRevision`：保存或清除凭据时自动更新，用于触发插件重载。
- `managedAccessAppId`：由服务端记录受管 Access 应用 ID，用于精确归属管理。
- `managedTrustedHosts`：由服务端记录插件自动加入 `connection.trustedHosts` 的裸主机名。

以上字段由插件自动维护，存储在 DSH 持久配置中，不进入设置页表单。

## 相关文档

- [README](../README.md)：安装、更新、卸载与快速开始。
- [前置准备手册](preparation-guide.md)：Cloudflare 域名、API Token 权限与 `cloudflared` 安装。
