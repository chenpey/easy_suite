# EasyDSH · 远程访问边界与排障

EasyDSH 是独立的 DSH 插件包，默认关闭（`enabled: false`）。关闭时不注册鉴权 Provider、不启动 `cloudflared`、不写云端资源，但仍挂载无副作用的浏览器载具行与轻量 owner-only 本地设置接口，用于查看状态、修复配置和重新启用。主插件与设置页载具分离，因此主插件因配置损坏、非回环监听或缺少 `cloudflared` 激活失败时，仍可从设置页停用、清理或修复。

## 1. 启用后的组成

- **主机名与回环边界**：仅支持 DSH `webServer` 的明文回环 HTTP 监听，TLS 由 Cloudflare 边缘终止。`apply` 在注册 Provider、读取访问凭据或启动 `cloudflared` 前校验 `protocol === 'http:'` 且 `getOrigin()` 主机在严格回环白名单（`localhost`、`*.localhost`、`127.0.0.0/8`、`::1`，不做 DNS 解析）；非 `http:` 或 LAN IP、`0.0.0.0`、`[::]` 等直接拒绝且零副作用。请让 DSH 仅绑定 `127.0.0.1` 或 `::1`。
- **身份校验**：Cloudflare Access JWT 在 Host 进程内校验（JWKS 缓存、issuer/audience/exp/nbf/iat、允许时钟偏差 0–120 秒、未知 `kid` 限速刷新），成功且命中 `allowedIdentities` 后签发 DSH `owner` Peer。`allowedIdentities` 留空接受该 Access 应用允许的全部登录用户。
- **允许身份格式**：本地 JWT 过滤与已有 Access 应用均支持完整邮箱、`@域名` 与 `sub:<subject>`；`sub:` 须由 Access 策略先行放行该身份。一键**新建或改写** Access 策略仅支持完整邮箱与 `@域名`，含 `sub:` 时以 `unsupported-identity` 拒绝。
- **跨站登录回跳**：Access 在团队域完成登录后回跳公网主机名属于跨站导航。插件只对 DSH 首页文档 GET 且已通过本地 Access 校验的请求返回同源自动刷新页，并用 `__Host-easydsh_access_retry` 瞬态 Cookie 防止循环；之后仍走 DSH 原有源站围栏、Provider 与 Peer 流程。
- **Tunnel 进程**：`cloudflared` 以 Token 模式启动并带 `--no-autoupdate`，环境经白名单清理，宿主 `TUNNEL_*`/`CLOUDFLARE_*` 变量不会泄漏给子进程。凭据仅在内存与 DSH Credentials 中，不写入配置或日志。

## 2. 一键配置与共享 Tunnel

- **凭据引用**：Tunnel Token 与 Cloudflare API Token 使用 `CLOUDFLARE_TUNNEL_TOKEN` / `CLOUDFLARE_API_TOKEN`，引用与旧 DSH-Remote 相同；不写明文配置、不回显、不记日志。
- **默认放行**：新建 Access 应用时使用 `EasyDSH <主机名>` 与 `EasyDSH allow`，身份留空时读取 Cloudflare 账号邮箱创建 Allow 策略。已有应用若其唯一 allow 策略的 `include` 已与请求一致、且 `require`/`exclude` 为空，则以只读方式复用（`accessPoliciesUnchanged: true`）；已记录归属的单主机应用保持 `accessAppManaged: true`，共享/多 destination/子路径或未记录归属时为 `false`。只有单主机且归属/策略匹配的受管 Allow 策略才更新 include；多候选、多 destination、子路径（含无 scheme 的 `host/path`）、畸形字段、额外策略属性或外部应用均 fail-closed 返回 `access-policy-mismatch`，不修改策略、DNS 或 Tunnel。
- **新 Tunnel 与默认子域名**：新账号创建共享 Tunnel `easydsh`（Cloudflare-managed config）。公网主机名留空时仅在 Token 可访问唯一 Zone 时默认 `dsh.<zone>`；多 Zone 或零 Zone 报错。
- **旧 DSH-Remote 资源识别**：为兼容迁移，插件只读识别旧 Access 应用名 `DSH-Remote <主机名>`、旧策略名 `DSH-Remote allow` 与旧共享 Tunnel 名 `dsh-remote`。新 Access 应用与策略始终使用 EasyDSH 名称；旧应用被证明为受管单主机后记录 `managedAccessAppId`，更新策略沿用原策略名。应用名与策略名各自必须在已知新/旧名称集合内，不把其他名称视为归属。
- **共享 Tunnel 真值表**：`provision`、端口同步 `syncCloudflareIngress`、破坏性 `cleanup` 每次**同时**查询 `easydsh` 与 `dsh-remote`。任一查询失败立即 fail-closed，不降级为不存在或另一个候选；两个同时存在返回 `shared-tunnel-ambiguous` 并零云写，提示人工在 Cloudflare 只保留一个共享 Tunnel。

| 新 `easydsh` | 旧 `dsh-remote` | 一键配置 | 端口同步 | 破坏性清理 |
| --- | --- | --- | --- | --- |
| 查询失败 | 任意 | 抛查询错误，零云写 | 告警，不写 ingress | 记录错误，零云写，保留 API Token |
| 存在 | 查询失败 | 抛查询错误，零云写 | 告警，不写 ingress | 记录错误，零云写，保留 API Token |
| 不存在 | 查询失败 | 抛查询错误，不新建 | 告警，不返回 missing | 记录错误，零云写，保留 API Token |
| 存在 | 存在 | `shared-tunnel-ambiguous`，零云写 | 告警，不写 ingress | 记录错误，零云写，保留 API Token |
| 存在 | 不存在 | 复用新 Tunnel | 更新新 Tunnel | 只清理新 Tunnel |
| 不存在 | 存在 | 复用旧 Tunnel 与已有 CNAME | 更新旧 Tunnel | 只清理旧 Tunnel |
| 不存在 | 不存在 | 新建新 Tunnel | 返回 `missing` | 无 ingress；同名 DNS 记录非空则报错 |

- **DNS 安全**：写入前检查同名记录。已有单条 CNAME 只有指向当前/即将复用的 Tunnel 才允许并补 `proxied: true`；指向其他目标、非 CNAME、多条同名记录一律 `dns-conflict` 且不覆盖。Tunnel ingress PUT 后再次读取 DNS 并校验，防止并发改动。
- **端口自动同步**：若 DSH Credentials 已保存 API Token，每次主插件激活并启动 `cloudflared` 前，将该共享 Tunnel 中对应主机名的无路径 ingress `service` 更新为当前 `webServer.getOrigin()`，保留其他主机名/路径规则、`originRequest` 与 catch-all。缺少 API Token、找不到 Tunnel、查询失败、双 Tunnel 歧义或写入失败都会告警但继续启动 `cloudflared`（公网可能不可达）；绝不写入错误 Tunnel，可重新点击一键配置。
- **插件重载**：保存/清除凭据或一键配置触发主插件重载并重启 `cloudflared`；经 Cloudflare 公网访问设置页时只读，保存/启用/清理必须在本机页面操作。

## 3. 停用与清理

- **默认非破坏性**：停用远程访问并清除 DSH Credentials 中保存的 Tunnel Token 与 API Token，保留 Cloudflare 云端资源。
- **云端清理范围（显式勾选删除才执行）**：仅针对已保存且规范化的主机名执行，共享 Tunnel 永不删除。
  - **Access 应用**：仅当候选为 `self_hosted` 且单主机 destination（`destinations` 恰为一项 public 且路径空或 `/`，或 `domain` 精确等于目标主机；冲突/畸形/多目标/子路径跳过），并且归属可证明时删除。归属为 `managedAccessAppId` 精确匹配，或无记录 ID 时的保守签名：精确新/旧应用名、唯一单主机 destination，且唯一策略符合受管简易 Allow 规则（名称在 `EasyDSH allow` / `DSH-Remote allow` 内、`decision: allow`、`reusable` 非 true、`require`/`exclude` 空、`include` 仅含可识别 email/email_domain 项）。多个候选、共享应用、外部应用、策略不匹配或读取策略失败一律跳过并返回 `accessAppSkipped`（`multi-destination`、`ambiguous-destinations`、`not-managed`、`not-managed-or-ambiguous`），不发出 DELETE。
  - **DNS**：仅删除与目标主机同名（忽略大小写与结尾点）、`type` 为 `CNAME` 且 `content` 精确为 `<tunnelId>.cfargotunnel.com` 的记录；指向其他目标的同名记录不动。
  - **Tunnel ingress**：只移除目标主机名的无路径规则，保留其他主机名、路径规则与 catch-all；共享 Tunnel 保留。
  - **记录维护**：成功删除 Access 应用后清空 `managedAccessAppId`；跳过时保留记录以便人工修正后重试。
- **仅 Access 应用跳过**：`accessAppSkipped` 非空且无其他 `errors` 时仍完成本地停用并清除本地保存的两个凭据；`cloudResourcesDeleted: false`，设置页以警告提示原因并提示到 Cloudflare 控制台人工核对，不宣称已删除全部云端资源。

### 取消、失败与部分成功

- **清理预变更阶段取消**：开始删除前先校验本地停用与凭据清理计划；本地校验异常提前中止且不碰云端。`/cleanup` 在首次真实云写之前（包括 Zone/共享 Tunnel/DNS/Access 的 GET 探测）检测到客户端断连/取消时返回 `503 cleanup-aborted`：零云写，本地配置、凭据与 `trustedHosts` 均不变。探测阶段的普通请求/总预算超时与 `shared-tunnel-ambiguous` 记录为 `errors`，清理在此返回且零云写；admin 仍本地停用、清除 Tunnel Token、保留已保存 API Token 供重试，`cloudResourcesDeleted: false`。
- **进入真实云写后失败或取消**：按 best-effort 记录 `errors`，仍完成本地停用、清除 Tunnel Token、保留已保存 API Token 以便重试，返回 200 与清理明细；设置页显示 `cleanupPartialDelete`，保留本次粘贴的 Token 与删除勾选，并区分服务端已保存 Token 与输入框未保存 Token。之后若本地停用保存失败，返回带 `partial`/`partialDetails` 的 500 `partial-cleanup`；仅在确认修改/删除过云端资源时才宣称云端资源已删除，仅探测出错时明确提示未确认删除任何云端资源。
- **一键配置取消与回滚**：`/provision` 在本地凭据/配置提交开始前检测到客户端断连时返回 `503 provision-aborted`（非 partial，本地不变；已创建云端资源不自动回滚，重试按幂等查找或创建复用）。一旦本地提交开始则继续完成；保存失败回滚时先恢复本次粘贴的 API Token，再触发补偿性重载。`shared-tunnel-ambiguous` 映射为 `409`。
- **保存回滚**：`trustedHosts` 与主配置/凭据保存失败时按实际加入/移除精确回滚，保留并发外部新增；凭据保存顺序与失败补偿沿用既有测试覆盖。
- **设置页请求**：首次 GET 配置超时 30s；写请求使用统一代次 + `AbortController`，保存/清除 30s、清理 190s、一键配置 310s。超时或离开页面会中止请求并释放锁与按钮忙碌态；迟到或跨视图响应按过期代次丢弃，不覆盖新表单或新输入 Token，不显示过期通知。

## 4. trustedHosts 与内部字段

- `managedAccessAppId` 与 `managedTrustedHosts` 仅由服务端保存计划合并进持久配置（读取原始配置，不进入设置页/`sanitizeUiConfig`，不信任请求体同名键）；旧配置缺省空字符串/空数组，无需存储迁移，请勿手改。
- 启用并把尚未信任的公网主机名加入 `connection.trustedHosts` 时，只把实际追加的裸主机名记入 `managedTrustedHosts`；停用、清理或更换主机名时只移除归属的旧裸主机名，保留外部条目。
- 若 `trustedHosts` 是表达式或其他非数组形态：无需新增主机名（停用/清理，或目标已受信任）时保持原样并返回 `trustedHostsCleanup: 'expression-preserved'`，设置页警告手动核对；启用并保存尚未受信任的新主机名时物化为静态数组（现有有效条目 + 新主机名，移除归属旧条目）。
- **从旧插件迁移**：旧 DSH-Pi 行记录的 `managedTrustedHosts` 不会自动转交给新 `easydsh` 行。建议升级前先在旧设置页做一次非破坏性「停用并清理（保留云端资源）」；否则升级后手动核对/移除 `connection.trustedHosts` 中旧公网主机名。

## 5. 新旧插件与单实例边界

- 仅面向一台机器上的一个 DeepSeek Desktop 实例；不与独立网关或其他 DSH profile 共享同一个 Tunnel Token。
- 若 profile 中旧 `dsh-remote` 行仍启用，EasyDSH 的启用保存或 `/provision` 在任何凭据/云写入前返回 `409 legacy-remote-enabled` 并提示先停用旧 DSH-Remote/升级 DSH-Pi；旧行仅停用状态时允许迁移。停用当前 EasyDSH 与清理不受阻。
- 配置 schema 字段与旧 DSH-Remote 一致，但 profile 配置归属 `easydsh` 行，需在新设置页重新确认/一键配置；Credentials 引用保持不变。

## 6. 已知未实测边界

- Cloudflare 真实 API 的 Access `destinations`/`domain` 字段形态、按 ID 查询应用与受管策略读取在真实账户的 403/字段差异尚未在本仓库自动化中实测；无法确认归属/单主机 destination 时清理 fail-closed 跳过 Access 删除。
- 真实 Cloudflare 账户接管旧 `dsh-remote` Tunnel/Access 应用、真实 `cloudflared` 端到端、DSH Desktop 安装后的组件显示/页面渲染/热重载需在隔离测试 profile 与测试账号人工验收；自动化测试使用 API 替身验证了同一状态机与失败路径。
