# Easy Remote · DSH 适配器

通过 Cloudflare Tunnel + Cloudflare Access 把 DSH Web UI 发布到固定 HTTPS 域名，并复用 Easy Remote 的共享 Cloudflare/Access 内核。

## 安装

在 DSH 的 **Plugins → 添加插件** 中粘贴以下地址：

```text
github:chenpey/easy_suite#main&path:/easyremote/src/adapters/dsh
```

安装后在插件详情页的「包含的组件」中进入配置页，填写公网主机名与 Cloudflare API Token，再点击「自动配置并启用」。

设置页只提供基础操作：公网主机名、Cloudflare API Token、启用/停用开关、保存/重置、清除已保存的 Token、「自动配置并启用」以及「停用并清理」。`tunnelMode`、`tunnelId`、`credentialsFile`、`cloudflaredPath`、`allowedIdentities`、`clockSkewSeconds` 等高级字段不在设置页中提供，请通过配置文件或后端 API 配置；`teamDomain` 与 `audience` 由一键配置写入。

未填写且未保存 API Token 时，页面会在本地提示先粘贴 Token，不会向服务端发送空配置请求。经 Cloudflare 或非回环地址访问配置页时仅可查看，修改需在本机 `localOrigin` 进行。

## 停用与清理

设置页「停用并清理」默认只停用远程访问、清除本地保存的 Tunnel Token 与 API Token，**保留** Cloudflare 云端资源。只有显式勾选同时删除云端资源时，才按当前已保存的主机名删除对应 Access 应用、DNS CNAME 与 ingress 规则；共享 Tunnel 不会删除。若云端删除存在未完成项，本地已保存的 API Token 会保留以便重试；全部成功后才随之清理。该删除操作不可恢复。

## 共享 Tunnel

- DSH 适配器与独立网关（如内置 `codex` Harness）共用名为 `easyremote` 的 Tunnel；每个公网主机名仍各自拥有 Access 应用、Allow 策略与 DNS CNAME，并分别维护 Tunnel 中自己的 ingress 规则。
- 共享 Tunnel 的适配器需使用同一个 Cloudflare 账号，并在同一台本机运行；各自启动的 `cloudflared` 会从 Cloudflare 拉取包含所有主机名规则的同一份 ingress 配置。

## 开发

```sh
npm install
npm run build
npm test
```

构建会把共享内核打进 `dist/index.js` 与 `dist/admin.js`，因此发布包不依赖仓库内其他目录。
