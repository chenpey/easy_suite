# EasyDSH 远程访问

当前版本：`0.7.0`

EasyDSH 是一个独立的 DeepSeek Harness（DSH）插件包：通过 **Cloudflare Tunnel + Cloudflare Access** 把本机 DSH Web UI 发布到固定 HTTPS 域名。浏览器经 Access 登录后，插件在 DSH 进程内校验 Access JWT 并签发 `owner` 会话，同时托管本机 `cloudflared`。

> **安全提示**：获准通过 Access 的用户拥有 DSH 完整 owner 权限（文件读写、终端执行、修改配置）。请仅允许完全信任的账号通过 Access，并妥善保管 Cloudflare API Token 与 DSH Credentials。

EasyDSH 已从 `DSH-Pi` 中完全拆分；DSH-Pi `0.11.0` 起不再内置或导出 DSH-Remote。适配 DSH `0.3.0-rc.4`（`engines.dsh: ^0.3.0-rc.4`）与 Node.js ≥ 22.19。

## 安装

- **在 DSH Desktop**：打开 **Plugins → 添加插件**，粘贴下面的安装地址并点击安装：

```text
github:chenpey/easy_suite#main&path:/easydsh
```

- **使用 `dsh` 命令**（默认 `desktop` profile，其他 profile 替换 `desktop`）：

```sh
dsh plugin --profile desktop add 'github:chenpey/easy_suite#main&path:/easydsh'
```

也可在 **Plugins → 添加插件** 中选择本仓库的 `easy_suite/easydsh` 本地目录。安装或更新后重启 DSH。插件不带安装期构建脚本，仓库已提交预构建的 `dist/index.js`、`dist/admin.js`、`dist/client.js`。

![EasyDSH 安装示例：在 DSH 的 Plugins 页面点击右上角「添加插件」，粘贴安装地址并点击「安装」](docs/preview.svg)

## 启用与一键配置

先按 [前置准备手册](docs/preparation-guide.md) 准备 Cloudflare 托管域名、最小权限 User API Token 与本机 `cloudflared`。然后在 **Plugins → EasyDSH → 包含的组件** 中点击 **EasyDSH 远程访问 >** 打开设置页（`EasyDSH` 是插件包/载具行，`EasyDSH 远程访问` 是带箭头的设置入口主组件行），填写公网主机名与 Cloudflare API Token，点击 **自动配置并启用**。

![EasyDSH 配置入口：在 EasyDSH 插件详情页的「包含的组件」中点击 EasyDSH 远程访问 > 进入设置页](docs/preview-config.svg)

插件会读取 Zero Trust 团队域，查找或创建单主机 `self_hosted` Access 应用与简单 Allow 策略、共享 Tunnel、指向当前 DSH 回环地址的 ingress 规则及对应 CNAME，然后把公网主机名加入 `connection.trustedHosts` 并自动保存启用。成功后无需再点「保存」。

- **新资源命名**：Access 应用 `EasyDSH <主机名>`、策略 `EasyDSH allow`、共享 Tunnel `easydsh`。公网主机名留空时，若 Token 仅可访问一个 Zone，仍自动使用 `dsh.<该 Zone>`。
- **默认放行身份**：允许身份留空时，新建策略使用 Cloudflare 账号邮箱；一键托管策略仅支持完整邮箱与 `@域名`，`sub:<subject>` 以 `unsupported-identity` 拒绝。
- **现有应用**：只读复用策略已匹配的应用；只有可证明归属的受管单主机 Allow 策略才更新 include。多候选、多 destination、子路径、字段畸形或外部应用继续 fail-closed 拒绝（`access-policy-mismatch`），不修改策略、DNS 或 Tunnel。
- **凭据**：粘贴的 API Token 与自动生成的 Tunnel Token 保存在 DSH Credentials（`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_TUNNEL_TOKEN`），不写入明文配置、不回显、不记日志。
- **端口自动同步**：DSH Desktop 每次启动绑定新的回环端口。启用后插件在启动 `cloudflared` 前，用已保存的 API Token 将当前共享 Tunnel 中对应主机名的 ingress `service` 更新为当前 `webServer.getOrigin()`；缺少 API Token、找不到 Tunnel 或同步失败时仅告警并继续启动 `cloudflared`，此时公网可能不可达，可重新点击一键配置。
- **只读保护**：经 Cloudflare 或非回环地址访问设置页时为只读；保存、启用与清理必须在本机 DSH 页面进行。

完整运行边界、失败恢复与清理规则见 [远程访问边界与排障](docs/remote-access.md)。

## 从 DSH-Pi 内置 DSH-Remote 迁移

EasyDSH 与旧 DSH-Pi 内置的 DSH-Remote 不应同时启用。推荐顺序：

1. （推荐）在旧 DSH-Remote 设置页执行一次非破坏性的 **停用并清理**（不勾选删除云端资源），释放旧插件记录的 `managedTrustedHosts`；若跳过此步，升级后请手动核对一次 `connection.trustedHosts`。
2. 更新 DSH-Pi 到 `0.11.0` 或更高版本并重启 DSH，使旧远程组件行、设置页与 `cloudflared` 退出。
3. 按上方方式安装 EasyDSH 并重启，打开新的 EasyDSH 设置页，重新点击 **自动配置并启用**。

迁移说明：

- **不自动复制旧配置**：旧 `dsh-remote` profile 行中的配置不会写入新 `easydsh` 行；DSH Credentials 中的两个凭据引用保持不变，因此无需重新创建 Token，只需在新设置页确认公网主机名与允许身份并一键配置。
- **云资源原位接管**：新配置优先使用 `easydsh` Tunnel；若它不存在但检测到旧 `dsh-remote` 共享 Tunnel，会复用它及其已有 CNAME。旧 Access 应用 `DSH-Remote <主机名>` 与策略 `DSH-Remote allow` 可被识别并记录为受管；新创建资源只使用 EasyDSH 名称。插件不会自动重命名或删除旧云端资源。
- **并发保护**：若旧 `dsh-remote` 行仍为启用状态，EasyDSH 的启用保存或一键配置会返回 `409 legacy-remote-enabled`，且不写凭据或云资源；先停用旧插件再启用。

## 日常管理

- **暂停**：取消勾选「启用远程访问」并保存；已保存的 Tunnel Token / API Token 可在表单无未保存修改时分别清除（启用 token 模式时须先停用再清除 Tunnel Token）。
- **停用并清理**：默认只停用、清除本地保存的凭据并保留 Cloudflare 资源。显式勾选删除云端资源时，只清理已保存且规范化主机名对应的受管单主机 Access 应用、同名且指向共享 Tunnel 的 CNAME 与无路径 ingress 规则；**共享 Tunnel 永不删除**，归属不确定或读取失败时 fail-closed 跳过并提示人工核对。
- **保存与清理失败**：保存/凭据更新失败按实际改动精确回滚；清理在首次真实云写前取消失败不产生本地或云端改动。进入云写后失败按 best-effort 记录 `errors`，仍本地停用、清除 Tunnel Token 并保留已保存 API Token 供重试。

## 开发与测试

```sh
npm ci --ignore-scripts   # 安装锁定构建工具链（esbuild / schemastery）
npm run build             # 重新生成 dist/index.js、dist/admin.js、dist/client.js
npm run check:dist        # 校验预构建产物与 src 完全一致
npm test                  # 单元测试
```

源码在 `src/`；`dist/` 是提交到仓库的独立发布产物。修改源码后必须重建并提交 `dist/`。`dist` 文件头不内嵌版本号；在 easy_suite 根目录执行 `node scripts/version.mjs bump easydsh <kind>` 只同步版本真源、锁文件与 README，不需要为版本号重建产物。

## 许可

MIT License，详见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。非 DeepSeek 或 Cloudflare 官方产品。
