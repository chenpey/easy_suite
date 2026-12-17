# EasyDSH 远程访问

通过 **Cloudflare Tunnel + Cloudflare Access** 将本机 DeepSeek Harness（DSH）Web UI 发布到固定公网域名：浏览器经 Access 登录后，插件在 DSH 进程内校验 Access JWT 并签发 `owner` 会话，同时托管本机 `cloudflared`。

适配 **DSH 0.3.x**（`engines.dsh: ^0.3.0-rc.2`，Node.js ≥ 22.19）。

> **安全提示**：通过 Access 登录的用户拥有 DSH 完整 owner 权限（文件读写、终端执行、修改配置），且 Cloudflare 边缘可见明文流量。请仅向完全信任的本人或账号放行 Access 策略。

## 安装

![EasyDSH 安装示例：在 DSH 的 Plugins 页面点击右上角「添加插件」，在对话框中粘贴安装地址并点击「安装」](docs/preview.svg)

1. 打开 DSH 的 **Plugins** 页面，点击右上角 **添加插件**（桌面版与 Web 版均在各自 profile 的插件页安装）。
2. 粘贴以下安装地址，点击 **安装**：

```text
github:chenpey/easy_suite#main&path:/easydsh
```

3. 若出现「需要允许安装脚本」提示，核对来源后点击 **允许这些脚本并重试**。pnpm 默认不运行安装脚本，请只在信任该插件来源时允许。
4. 安装完成后，在插件详情页的 **包含的组件** 中点击 **EasyDSH 远程访问 >** 进入配置页，按下方「一键配置」完成设置。

![EasyDSH 配置入口：在 DSH 插件详情页的「包含的组件」中点击「EasyDSH 远程访问 >」进入配置页](docs/preview-config.svg)

> **重装 / 升级**：请先在 **Plugins** 中卸载旧版，再按上述步骤重新安装同一个地址，不要在旧版上直接重复安装。重新配置时插件会复用已存在的同名 Cloudflare 资源。

## 一键配置

先按 [前置准备手册](docs/preparation-guide.md) 准备好已托管到 Cloudflare 的域名、自定义 API Token 及本机 `cloudflared`，然后在插件详情页的 **包含的组件** 中点击 **EasyDSH 远程访问 >** 进入配置页：

1. 粘贴 **Cloudflare API Token**。
2. 填写 **公网主机名**（推荐 `dsh.<你的域名>`，如 `dsh.example.com`；若 Token 仅限单个 Zone，可留空自动使用 `dsh.<该 Zone>`）。
3. 点击 **自动配置并启用**。

插件会依次完成：读取 Zero Trust 团队域 → 查找或创建 `self_hosted` Access 应用及 Allow 策略 → 查找或创建名为 `easydsh-<主机名>` 的 Tunnel 并写入指向本机 DSH 的 ingress → 创建或更新 CNAME → 回填配置、将公网主机名加入 `connection.trustedHosts` 并启用。

- **幂等复用**：已有的同主机名 Access 应用（保持原策略不变）、同名云端管理 Tunnel 与指向该 Tunnel 的 CNAME 会直接复用；同名 DNS 指向其他目标时会报错中止，不覆盖现有记录。
- **默认放行策略**：新建 Access 应用时，自动读取 Cloudflare 账号邮箱创建 Allow 策略；已有应用不会同步修改策略。
- **凭据存储**：在设置页粘贴的 API Token 与自动生成的 Tunnel Token 均保存在 DSH Credentials（ref `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_TUNNEL_TOKEN`，不写入明文配置）。
- **无需重复保存**：点击 **自动配置并启用** 成功后即已保存并启用远程访问，无需再点页面底部的 **保存**；该按钮用于提交之后的手动修改，例如取消勾选「启用远程访问」并保存以暂停，或重新勾选并保存以恢复。

完成后访问 `https://<公网主机名>`，经 Cloudflare Access 登录即可进入 DSH：登录成功回跳时页面会自动刷新一次，无需手动操作；若仍停在 `forbidden`，刷新一次页面即可。

## 日常管理

- **公网只读保护**：经 Cloudflare 公网域名访问设置页时为只读，修改与保存需在本机 DSH 页面操作。
- **DSH 重启与端口变化**：DSH Desktop 每次重启会为 Web UI 分配新的随机回环端口。token 模式下，插件每次激活都会在启动 cloudflared 前，用 DSH Credentials 中保存的 Cloudflare API Token 把 `easydsh-<公网主机名>` Tunnel 中对应 ingress 的 `service` 自动同步为当前 DSH 地址（已一致时不写入，其它规则与 `originRequest` 保持不变；总时延 8 秒并取消在途请求）。缺少 API Token、找不到该 Tunnel 或同步失败时只告警并继续启动 cloudflared；此时公网可能不可达，请重新点击「自动配置并启用」（清除过 API Token 则重新保存）。local 模式行为不变。
- **暂停 / 清除凭据**：取消勾选「启用远程访问」并保存即可停止隧道；当 Tunnel Token 或 API Token 保存在 DSH Credentials 且表单无未保存修改时，可在页面底部单独清除。token 模式清除已保存的 Tunnel Token 前，须先取消勾选「启用远程访问」并保存；清除不会修改其它配置。
- **重新配置**：修改公网主机名或更换 API Token 后，再次点击「自动配置并启用」即可更新 Cloudflare 资源并保存。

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
