# EasyDSH 远程访问

当前版本：`0.10.0`

EasyDSH 是一个独立的 DeepSeek Harness（DSH）插件：通过 **Cloudflare Tunnel + Cloudflare Access** 把本机 DSH Web UI 发布到固定 HTTPS 域名。浏览器经 Access 登录后，插件在 DSH 进程内校验身份并签发 `owner` 会话，同时托管本机 `cloudflared`，让手机、平板或其他电脑都能方便、稳定地访问自己的 DSH。

适配 DSH `0.3.0-rc.4`（`engines.dsh: ^0.3.0-rc.4`）与 Node.js ≥ 22.19。

## 核心特性

- **一键配置**：填写公网主机名与 Cloudflare API Token，自动创建或复用 Access 应用、Allow 策略、共享 Tunnel、ingress 规则与 DNS CNAME，并自动保存启用。
- **平滑兼容**：支持复用已有 Access 应用、共享 Tunnel 与 DNS 记录，新资源统一使用 `EasyDSH <主机名>`、`EasyDSH allow` 与 `easydsh` 命名。
- **端口自动同步**：DSH Desktop 每次启动绑定新的回环端口时，插件自动把共享 Tunnel 对应主机名的 ingress 指向当前 DSH 地址，重启后也能直接访问。
- **完整身份校验**：在 Host 进程内完成 Cloudflare Access JWT / JWKS 校验、允许身份过滤与 owner Peer 会话建立；支持完整邮箱、`@域名` 与 `sub:<subject>`。
- **凭据安全管理**：Cloudflare API Token 与 Tunnel Token 保存在 DSH Credentials（`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_TUNNEL_TOKEN`），不写入明文配置、不回显、不记日志。
- **专属设置页**：在 DSH Plugins 中直接打开 EasyDSH 设置页，查看状态、允许身份、端口同步与清理选项；经公网访问时自动启用只读保护。
- **可控清理与回滚**：保存与清理内置校验、幂等复用、补偿回滚和精确归属检查；共享 Tunnel 始终保持可用，云端资源按需清理。

完整功能与运维说明见 [远程访问说明](docs/remote-access.md)。

## 安装 / 更新 / 卸载

以下三条命令均由 `dsh plugin` 封装，分别完成首次安装、更新与完全卸载：

```sh
dsh plugin --profile desktop add "github:chenpey/easy_suite#main&path:/easydsh"
dsh plugin --profile desktop exec easydsh-update
dsh plugin --profile desktop exec easydsh-uninstall --apply
```

执行后重启 DSH，新会话生效；建议先退出 DSH Desktop 再执行卸载（或卸载后立即重启），避免运行中的配置写入与卸载同时发生。从 0.9.1 及更早版本升级时，先重新执行一次上面的安装命令以装好 `easydsh-update` 与 `easydsh-uninstall`，再使用它们更新或卸载。

`easydsh-uninstall` 默认只打印清理计划（`--check`，不发网络请求、不改文件），加上 `--apply` 才会执行完整卸载，一次清理：

- **Cloudflare 云端资源**：已保存公网主机名对应的受管 Access 应用、DNS CNAME 与共享 Tunnel 的 ingress 规则；共享 Tunnel 保留（可能承载其它主机名）。云端清理需要 DSH Credentials 中的 `CLOUDFLARE_API_TOKEN` 或同名环境变量；Token 缺失时可加 `--skip-cloud` 仅清理本地。
- **profile 配置**：`cordis.patch.yml` 中 EasyDSH 的配置行，以及 `connection.trustedHosts` 中由 EasyDSH 记录或保存的主机名；其它行与注释原样保留。
- **DSH Credentials**：`CLOUDFLARE_TUNNEL_TOKEN` 与 `CLOUDFLARE_API_TOKEN`（`--skip-cloud` 也会删除这两个 Token）。
- **构建许可与状态文件**：`pnpm-workspace.yaml` 与 `node_modules/` 状态文件中的历史构建许可记录。
- **依赖与登记**：EasyDSH 依赖、`node_modules` 副本、`.bin` 命令链接与 `dsh.profile.bundles` 条目。

云端清理失败时不会改动任何本地文件与凭据，修复后可直接重试；若 Access 应用无法确认归属，会保留该应用并提示在 Cloudflare Zero Trust → Access → Applications 手动处理。卸载不改动本机自行安装的 `cloudflared`，也不清理 pnpm 共享缓存。

## 启用与一键配置

先按 [前置准备手册](docs/preparation-guide.md) 准备 Cloudflare 托管域名、最小权限 User API Token 与本机 `cloudflared`。随后在 **Plugins → EasyDSH → 包含的组件** 中点击 **EasyDSH 远程访问 >** 打开设置页，填写公网主机名与 Cloudflare API Token，点击 **自动配置并启用**。

![EasyDSH 配置入口：在 EasyDSH 插件详情页的「包含的组件」中点击 EasyDSH 远程访问 > 进入设置页](docs/preview-config.svg)

一键配置会自动完成 Zero Trust 团队域读取、Access 应用与 Allow 策略配置、共享 Tunnel 与 ingress 配置、CNAME 配置、`connection.trustedHosts` 更新以及插件保存启用。成功后即可打开公网主机名，经 Cloudflare Access 登录进入 DSH。

- 允许身份留空时，新建策略默认放行 Cloudflare 账号邮箱，也可以在设置页填入完整邮箱、`@域名` 或 `sub:<subject>`。
- 公网主机名留空时，Token 可访问唯一 Zone 的情况下自动使用 `dsh.<该 Zone>`。
- 经 Cloudflare 公网访问设置页时自动只读；在本机 DSH 页面即可完成全部配置。

## 日常管理

- **暂停访问**：在设置页取消勾选「启用远程访问」并保存，即可暂停远程访问。
- **清除凭据**：在表单无未保存修改时，可以分别清除保存在 DSH Credentials 中的 Tunnel Token 与 Cloudflare API Token。
- **停用并清理**：默认停用远程访问、清除本地保存的凭据并保留 Cloudflare 资源；勾选「同时删除 Cloudflare 资源」后，会精确清理已保存主机名对应的受管 Access 应用、匹配的 DNS CNAME 与 ingress 规则，共享 Tunnel 持续保留。

## 开发与测试

```sh
npm ci --ignore-scripts   # 安装锁定构建工具链（esbuild / schemastery）
npm run build             # 重新生成 dist/index.js、dist/admin.js、dist/client.js、dist/cloudflare.js
npm run check:dist        # 校验预构建产物与 src 完全一致
npm test                  # 单元测试（含生命周期命令行封装）
```

源码在 `src/`，`dist/` 是随仓库提交的发布产物。修改源码后运行 `npm run build` 并提交 `dist/`。`dist` 文件头保持稳定，不内嵌版本号；在 easy_suite 根目录执行 `node scripts/version.mjs bump easydsh <kind>` 即可同步版本号到包清单、锁文件、README 与版本总表。

## 许可

MIT License，详见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
