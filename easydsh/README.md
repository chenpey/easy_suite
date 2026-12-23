# EasyDSH 远程访问

当前版本：`0.8.0`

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

### 首次安装

在 DSH Desktop 打开 **Plugins → 添加插件**，粘贴下面的安装地址并点击安装：

```text
github:chenpey/easy_suite#main&path:/easydsh
```

也可以使用 `dsh` 命令（默认 `desktop` profile，其他 profile 替换 `desktop`）：

```sh
dsh plugin --profile desktop add 'github:chenpey/easy_suite#main&path:/easydsh'
```

安装完成后重启 DSH。插件已随仓库提供预构建产物 `dist/index.js`、`dist/admin.js`、`dist/client.js`，开箱即用。

![EasyDSH 安装示例：在 DSH 的 Plugins 页面点击右上角「添加插件」，粘贴安装地址并点击「安装」](docs/preview.svg)

### 更新 / 重装 / 卸载

安装 EasyDSH 后，以下命令由插件内置的 `easydsh` 命令行统一封装，自动在当前 DSH profile 中更新、重装或卸载并输出结果：

```sh
# 更新到 GitHub main 最新版本
dsh plugin --profile desktop exec easydsh update

# 查看当前已安装版本
dsh plugin --profile desktop exec easydsh --version

# 重新安装 / 刷新安装
dsh plugin --profile desktop exec easydsh install

# 卸载 EasyDSH
dsh plugin --profile desktop exec easydsh uninstall
```

同时提供与更新场景直接对应的别名 `easydsh-update`：

```sh
dsh plugin --profile desktop exec easydsh-update
dsh plugin --profile desktop exec easydsh-update --version
```

更新、重装或卸载后重启 DSH，新会话生效。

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
npm run build             # 重新生成 dist/index.js、dist/admin.js、dist/client.js
npm run check:dist        # 校验预构建产物与 src 完全一致
npm test                  # 单元测试（含生命周期命令行封装）
```

源码在 `src/`，`dist/` 是随仓库提交的发布产物。修改源码后运行 `npm run build` 并提交 `dist/`。`dist` 文件头保持稳定，不内嵌版本号；在 easy_suite 根目录执行 `node scripts/version.mjs bump easydsh <kind>` 即可同步版本号到包清单、锁文件、README 与版本总表。

## 许可

MIT License，详见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
