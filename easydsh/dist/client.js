/* Browser half: the Cloudflare remote access settings page. Loaded through the DSH ModuleLoader. */
window.__ModuleLoader__.load({
  id: 'easydsh',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const NS = 'easydsh'
    const API = 'easydsh/api/config'
    const PROVISION_API = 'easydsh/api/provision'
    const CLEANUP_API = 'easydsh/api/cleanup'
    // plugins.row.config is keyed by "<bundle package name>#<row id>";
    // the row's module specifier (easydsh/main) is not the key.
    const PAGE_KEY = 'easydsh#easydsh'
    const PREP_URL = 'https://github.com/chenpey/easy_suite/blob/main/easydsh/docs/preparation-guide.md'
    const PROTOCOL_ERROR = Symbol('protocol-error')
    const LOAD_TIMEOUT = Symbol('load-timeout')
    const GET_TIMEOUT_CONFIG_MS = 30000
    const WRITE_TIMEOUT_CONFIG_MS = 30000
    const WRITE_TIMEOUT_PROVISION_MS = 310000
    const WRITE_TIMEOUT_CLEANUP_MS = 190000

    const zh = {
      summary: 'EasyDSH：通过 Cloudflare Tunnel + Access 远程访问 DSH Web UI。',
      loading: '正在读取配置…',
      loadFailed: '读取配置失败',
      retry: '重试',
      save: '保存',
      saving: '保存中…',
      saved: '已保存，插件已重新加载。',
      saveHint: '「保存」用于提交后续的手动修改（例如取消勾选「启用远程访问」）；「自动配置并启用」成功后已自动保存，无需再点。',
      tokenCleared: '已清除保存在 DSH Credentials 中的 Tunnel Token。',
      apiTokenCleared: '已清除保存在 DSH Credentials 中的 Cloudflare API Token。',
      clearApiToken: '清除已保存的 API Token',
      clearApiTokenConfirm: '只清除保存在 DSH Credentials 中的 Cloudflare API Token？其它配置不会改变。',
      clearApiTokenDirty: '先保存或放弃表单修改，才能清除已保存的 API Token。',
      resetForm: '放弃修改',
      clockSkewInvalid: '时钟偏差必须是 0–120 之间的数字。',
      saveFailed: '保存失败',
      sectionGuide: '快速开始',
      guideIntro: '先在 Cloudflare 准备域名和 API Token（权限见《前置准备手册》），然后：',
      guideStep1: '「公网主机名」推荐使用 dsh.你的域名，例如 dsh.example.com。留空也可以：Token 只能访问一个 Zone 时，自动配置会使用 dsh.<该 Zone>。',
      guideStep2: '在「一键配置」粘贴 Cloudflare API Token，点「自动配置并启用」。插件会创建或复用 Access 应用与 Allow 策略、Tunnel、路由和 DNS 记录，然后保存并启用。',
      guideStep3: '打开公网主机名，用 Cloudflare Access 登录后即可进入 DSH。',
      guideLink: '打开《前置准备手册》',
      sectionAuto: '一键配置',
      autoIntro: '只需公网主机名和 Cloudflare API Token。点一下，插件会在 Cloudflare 创建或复用 Access 应用、Tunnel 与 DNS 记录，并自动保存、启用，无需再点底部的「保存」。',
      apiToken: 'Cloudflare API Token',
      apiTokenHint: '在 Cloudflare 控制台创建，所需权限见《前置准备手册》。保存或自动配置时存入 DSH Credentials。',
      apiTokenPlaceholderEmpty: '粘贴 Cloudflare API Token',
      apiTokenPlaceholderKeep: '已保存；留空则继续使用',
      provision: '自动配置并启用',
      provisioning: '正在配置 Cloudflare…',
      provisioned: '已自动配置 Cloudflare，并保存、启用了远程访问，无需再点「保存」。',
      provisionedReused: '已自动配置 Cloudflare，并保存、启用了远程访问，无需再点「保存」。已有的 Access 应用保留其现有策略；如果登录被拒绝，请在 Cloudflare 确认该应用的 Access policy。',
      provisionedReusedUpdated: '已自动配置 Cloudflare，并保存、启用了远程访问，无需再点「保存」。已复用已有的 Access 应用，并按当前允许身份更新了 Allow 策略。',
      provisionedReusedUnknown: '已自动配置 Cloudflare，并保存、启用了远程访问，无需再点「保存」。已复用已有的 Access 应用；如需确认其 Access 策略，请在 Cloudflare 控制台查看。',
      provisionedOwnerEmail: 'Allow 策略已放行 Cloudflare 账号邮箱：',
      provisionTokenFailed: 'Cloudflare 已配置并启用，但 API Token 未能保存到 DSH Credentials。输入框已保留 Token，请直接点「保存」再试一次。',
      provisionFailed: '自动配置失败',
      sectionAccess: '远程访问',
      enabled: '启用远程访问',
      enabledHint: '勾选后保存即启用；取消勾选并保存可暂停远程访问。',
      publicHostname: '公网主机名（Public hostname）',
      publicHostnameHint: '推荐使用 dsh.你的域名，例如 dsh.example.com。留空时，如果 Token 只可访问一个 Zone，自动配置会使用 dsh.<该 Zone>。与 Access 的 Public hostname 相同；也可以粘贴 https://dsh.example.com。',
      clearToken: '清除已保存的 Token',
      clearTokenConfirm: '只清除保存在 DSH Credentials 中的 Tunnel Token？其它配置不会改变。',
      clearTokenDirty: '先保存或放弃表单修改，才能清除已保存的 Token。',
      clearTokenEnabled: '当前已启用 token 模式。请先取消勾选「启用远程访问」并保存，再清除已保存的 Token；清除本身不会修改其它配置。',
      hostTrusted: 'DSH 已信任这个主机名。',
      hostAutoTrust: '保存启用时会自动把该主机名加入 DSH 的 connection.trustedHosts。',
      readOnlyRemote: '当前页面经 Cloudflare 公网域名访问，配置为只读。请在本机 DSH 页面修改并保存：',
      apiTokenNeeded: '请先粘贴 Cloudflare API Token，才能自动配置并启用。',
      sectionCleanup: '停用与清理',
      cleanupHint: '默认只停用远程访问并清除本地保存的凭据（Tunnel Token 与 API Token），不会改动 Cloudflare 云端资源。',
      deleteCloudflare: '同时删除 Cloudflare 资源（不可恢复）',
      deleteCloudflareHint: '勾选后还会删除已保存主机名对应的 Access 应用、匹配的 DNS CNAME 与 ingress 规则（共享 Tunnel 保留）；此操作不可恢复。',
      deleteCloudflareDirty: '先保存或放弃修改，才能勾选删除云端资源。',
      cleanup: '停用并清理',
      cleaning: '正在清理…',
      cleanupConfirm: '停用远程访问并清除本地保存的凭据？云端资源将保留不动。',
      cleanupDeleteConfirm: '同时删除 {hostname} 对应的 Cloudflare Access 应用、DNS CNAME 与 ingress 规则？此操作不可恢复（共享 Tunnel 保留）。',
      cleanupDone: '已停用远程访问并清理本地凭据，云端资源已保留。',
      cleanupDeleted: '已停用远程访问、清理本地凭据，并删除云端资源。',
      cleanupPartialDelete: '已停用远程访问并清除 Tunnel Token，但部分云端资源未能删除。已保存的 Cloudflare API Token 由服务端保留以便重试；本次粘贴但尚未保存的 Token 仍保留在输入框中，可直接重试：',
      cleanupAccessSkipped: '已停用远程访问并清除本地保存的凭据（Tunnel Token 与已保存的 Cloudflare API Token），但 Access 应用未自动删除（原因：{reason}）。请到 Cloudflare 控制台人工核对并删除该 Access 应用；云端资源尚未全部删除。',
      cleanupFailed: '清理失败',
      requestTimeout: '请求超时：服务器可能已完成更改，请刷新或重新加载页面确认当前状态。',
      invalidResponse: '服务端响应异常（缺少有效配置），请重新加载确认当前状态。',
      trustedHostsExpressionPreserved: 'trustedHosts 使用表达式配置，插件无法自动移除旧的公网主机名；请在 DSH 配置中手动核对 Host 信任项。',
    }

    const en = {
      summary: 'EasyDSH: reach the DSH Web UI through Cloudflare Tunnel + Access.',
      loading: 'Loading configuration…',
      loadFailed: 'Could not load the configuration',
      retry: 'Retry',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved. The plugin has reloaded.',
      saveHint: 'Save submits later manual changes (for example, clearing “Enable remote access”). One-click setup already saves and enables remote access, so no extra Save is needed after it succeeds.',
      tokenCleared: 'Cleared the Tunnel token stored in DSH Credentials.',
      apiTokenCleared: 'Cleared the Cloudflare API Token stored in DSH Credentials.',
      clearApiToken: 'Clear saved API token',
      clearApiTokenConfirm: 'Clear only the Cloudflare API Token stored in DSH Credentials? Other settings will not change.',
      clearApiTokenDirty: 'Save or discard your edits before clearing the saved API token.',
      resetForm: 'Discard changes',
      clockSkewInvalid: 'Clock skew must be a number between 0 and 120.',
      saveFailed: 'Save failed',
      sectionGuide: 'Quick start',
      guideIntro: 'Prepare a domain and an API token in Cloudflare (permissions in the preparation guide), then:',
      guideStep1: 'Use dsh.your-domain as the Public hostname, for example dsh.example.com. Or leave it empty: when the token can access one zone, setup uses dsh.<that zone>.',
      guideStep2: 'Paste your Cloudflare API Token under One-click setup and press “Configure and enable”. The plugin creates or reuses the Access application and Allow policy, Tunnel, its route and the DNS record, then saves and enables remote access.',
      guideStep3: 'Open the public hostname, sign in through Cloudflare Access, and you are in DSH.',
      guideLink: 'Open the preparation guide',
      sectionAuto: 'One-click setup',
      autoIntro: 'Only a public hostname and a Cloudflare API Token are needed. One click finds or creates the Access application, Tunnel and DNS record in Cloudflare, then saves and enables the plugin. No extra Save is needed.',
      apiToken: 'Cloudflare API Token',
      apiTokenHint: 'Create it in the Cloudflare dashboard; required permissions are in the preparation guide. It is stored in DSH Credentials when you save or press “Configure and enable”.',
      apiTokenPlaceholderEmpty: 'Paste your Cloudflare API Token',
      apiTokenPlaceholderKeep: 'Saved; leave blank to keep using it',
      provision: 'Configure and enable',
      provisioning: 'Configuring Cloudflare…',
      provisioned: 'Cloudflare is configured; remote access is saved and enabled. No extra Save is needed.',
      provisionedReused: 'Cloudflare is configured and remote access is saved and enabled; no extra Save is needed. An existing Access application keeps its current policies; if sign-in is refused, check its Access policy in Cloudflare.',
      provisionedReusedUpdated: 'Cloudflare is configured and remote access is saved and enabled; no extra Save is needed. An existing Access application was reused and its Allow policy was updated to match the current allowed identities.',
      provisionedReusedUnknown: 'Cloudflare is configured and remote access is saved and enabled; no extra Save is needed. An existing Access application was reused; check its Access policy in Cloudflare if you need to confirm it.',
      provisionedOwnerEmail: 'The Allow policy grants the Cloudflare account email:',
      provisionTokenFailed: 'Cloudflare is configured and enabled, but the API Token could not be saved to DSH Credentials. The token is still in the input; press “Save” to try storing it again.',
      provisionFailed: 'Automatic setup failed',
      sectionAccess: 'Remote access',
      enabled: 'Enable remote access',
      enabledHint: 'Save with this checked to enable; clear it and save to pause remote access.',
      publicHostname: 'Public hostname',
      publicHostnameHint: 'We recommend dsh.your-domain, for example dsh.example.com. Leave it empty and, when the token can access exactly one zone, setup uses dsh.<that zone>. It matches the Access Public hostname; a full URL also works.',
      clearToken: 'Clear saved token',
      clearTokenConfirm: 'Clear only the Tunnel token stored in DSH Credentials? Other settings will not change.',
      clearTokenDirty: 'Save or discard your edits before clearing the saved token.',
      clearTokenEnabled: 'Remote access is enabled in token mode. Uncheck "Enable remote access", save, then clear the saved token. Clearing the token itself does not change other settings.',
      hostTrusted: 'DSH already trusts this hostname.',
      hostAutoTrust: 'Saving with remote access enabled adds this hostname to DSH connection.trustedHosts.',
      readOnlyRemote: 'This page is read-only because it is served through the public Cloudflare hostname. Edit and save from a local DSH page:',
      apiTokenNeeded: 'Paste a Cloudflare API Token first to configure and enable remote access.',
      sectionCleanup: 'Disable & cleanup',
      cleanupHint: 'By default this only disables remote access and clears locally stored credentials (Tunnel token and API token); Cloudflare resources stay untouched.',
      deleteCloudflare: 'Also delete Cloudflare resources (irreversible)',
      deleteCloudflareHint: 'When checked, this also deletes the Access application, matching DNS CNAME and ingress rule for the saved hostname (the shared Tunnel is kept). This cannot be undone.',
      deleteCloudflareDirty: 'Save or discard your edits before selecting cloud resource deletion.',
      cleanup: 'Disable & cleanup',
      cleaning: 'Cleaning up…',
      cleanupConfirm: 'Disable remote access and clear locally stored credentials? Cloud resources will be kept.',
      cleanupDeleteConfirm: 'Also delete the Cloudflare Access application, DNS CNAME and ingress rule for {hostname}? This cannot be undone (the shared Tunnel is kept).',
      cleanupDone: 'Remote access is disabled and local credentials are cleared; cloud resources were kept.',
      cleanupDeleted: 'Remote access is disabled, local credentials are cleared, and cloud resources were deleted.',
      cleanupPartialDelete: 'Remote access is disabled and the Tunnel Token is cleared, but some cloud resources could not be deleted. The stored Cloudflare API Token is kept by the server for retry; the token you pasted but did not save stays in the input so you can retry directly:',
      cleanupAccessSkipped: 'Remote access is disabled and the locally stored credentials (Tunnel Token and saved Cloudflare API Token) are cleared, but the Access application was not deleted automatically (reason: {reason}). Check and delete the Access application manually in the Cloudflare dashboard; not all cloud resources have been deleted.',
      cleanupFailed: 'Cleanup failed',
      requestTimeout: 'The request timed out. The server may have completed the change; refresh or reload the page to confirm the current state.',
      invalidResponse: 'The server response is invalid (missing configuration). Reload to confirm the current state.',
      trustedHostsExpressionPreserved: 'trustedHosts is configured as an expression, so the plugin cannot remove the old public hostname automatically; review the trusted hosts in your DSH configuration manually.',
    }

    const STYLE = String.raw`
.cfr-root { display: flex; flex-direction: column; gap: 24px; max-width: 720px; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary); }
.cfr-section { display: flex; flex-direction: column; }
.cfr-section-title { margin: 0 0 8px; font-size: 14px; font-weight: 500; line-height: 20px; color: var(--dsw-alias-label-primary); }
.cfr-panel { display: flex; flex-direction: column; padding: 0 16px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1)); }
.cfr-field { display: flex; flex-direction: column; gap: 6px; padding: 12px 0; }
.cfr-panel > .cfr-field + .cfr-field { border-top: 0.5px solid var(--dsw-alias-border-l1); }
.cfr-section > .cfr-field + .cfr-field { border-top: 0.5px solid var(--dsw-alias-border-l1); }
.cfr-label { font-size: 13px; font-weight: 500; line-height: 1.5; color: var(--dsw-alias-label-primary); }
.cfr-input { box-sizing: border-box; width: 100%; height: 34px; padding: 0 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1, transparent); font: inherit; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary); }
.cfr-input:focus-visible { outline: none; border-color: var(--dsw-alias-brand-primary); }
.cfr-input:disabled { color: var(--dsw-alias-label-secondary); cursor: default; opacity: 0.8; }
.cfr-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.cfr-check { display: inline-flex; align-items: center; gap: 8px; align-self: flex-start; cursor: pointer; font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.cfr-check input { width: 16px; height: 16px; margin: 0; accent-color: var(--dsw-alias-brand-primary); }
.cfr-check:has(input:disabled) { cursor: default; color: var(--dsw-alias-label-secondary); }
.cfr-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding-top: 4px; }
.cfr-button { appearance: none; border: 1px solid transparent; border-radius: var(--dsw-radius-md, 8px); padding: 5px 14px; font: inherit; font-size: 13px; line-height: 1.5; cursor: pointer; background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-layer-1); }
.cfr-button:disabled { opacity: 0.4; cursor: default; }
.cfr-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.cfr-button-secondary { background: transparent; border-color: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary); }
.cfr-notice { margin: 0; font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.cfr-save-block { display: flex; flex-direction: column; gap: 8px; }
.cfr-notice-error { color: var(--dsw-alias-state-error-primary); }
.cfr-notice-ok { color: var(--dsw-alias-state-success-primary); }
.cfr-readonly { margin: 0; padding: 10px 12px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-state-warn-primary); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.cfr-loading { margin: 0; color: var(--dsw-alias-label-secondary); }
.cfr-guide { padding: 12px 16px; gap: 8px; }
.cfr-guide-intro { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.cfr-steps { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; font-size: 12px; line-height: 1.5; }
.cfr-steps li { margin: 0; }
.cfr-links { display: flex; flex-wrap: wrap; gap: 12px; }
.cfr-link { align-self: flex-start; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-brand-primary); text-decoration: none; }
.cfr-link:hover { text-decoration: underline; }
@media (max-width: 520px) { .cfr-panel { padding: 0 12px; } .cfr-actions { flex-direction: column; align-items: stretch; } .cfr-button { width: 100%; } }
`

    function splitIdentities(text) {
      return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    }

    function trimOrEmpty(value) {
      return typeof value === 'string' ? value.trim() : ''
    }

    function stringList(value) {
      return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item !== '') : []
    }

    function comparableHostname(value) {
      const raw = trimOrEmpty(value).toLowerCase()
      if (raw === '' || !raw.includes('://')) return raw
      let url
      try {
        url = new URL(raw)
      } catch {
        return raw
      }
      if ((url.protocol !== 'http:' && url.protocol !== 'https:')
        || url.username !== '' || url.password !== '' || url.port !== ''
        || url.search !== '' || url.hash !== ''
        || (url.pathname !== '/' && url.pathname !== '')) {
        return raw
      }
      // The server also rejects an explicit default port by checking the
      // alternate scheme, where that port is no longer the default.
      let alternate
      try {
        alternate = new URL(raw.replace(/^[a-z][a-z0-9+.-]*:/i, url.protocol === 'https:' ? 'http:' : 'https:'))
      } catch {
        return raw
      }
      if (alternate.port !== '') return raw
      return url.hostname
    }

    function isRecord(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    }

    function validServerData(data) {
      return isRecord(data) && data.ok === true && isRecord(data.config) && Array.isArray(data.config.allowedIdentities)
    }

    function isUsableSavedHostname(host) {
      if (typeof host !== 'string' || host === '' || host.length > 253) return false
      if (host.includes('://') || /[\s/?#@*:\\]/.test(host)) return false
      if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return false
      if (host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '::1'
        || /^127(?:\.\d{1,3}){3}$/.test(host) || /^\d+(?:\.\d+){3}$/.test(host)) return false
      const labels = host.split('.')
      if (labels.length < 2) return false
      return labels.every((label) => label.length > 0 && label.length <= 63
        && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
    }

    function configFromForm(form, identitiesText, clockSkewText) {
      const skewText = trimOrEmpty(clockSkewText)
      return {
        enabled: form.enabled === true,
        publicHostname: trimOrEmpty(form.publicHostname),
        teamDomain: trimOrEmpty(form.teamDomain),
        audience: trimOrEmpty(form.audience),
        allowedIdentities: [...new Set(splitIdentities(identitiesText))],
        clockSkewSeconds: skewText === '' ? 30 : Number(skewText),
      }
    }

    function snapshotFromServer(config) {
      return configFromForm(
        { ...config, enabled: config.enabled === true },
        (Array.isArray(config.allowedIdentities) ? config.allowedIdentities : []).join('\n'),
        String(config.clockSkewSeconds ?? 30),
      )
    }

    function errorText(error) {
      if (error instanceof Error && error.message) return error.message
      return String(error)
    }

    function confirmDestructive(message) {
      return typeof window.confirm === 'function' && window.confirm(message) === true
    }

    function clockSkewValid(text) {
      const trimmed = trimOrEmpty(text)
      if (trimmed === '') return true
      const value = Number(trimmed)
      return Number.isFinite(value) && value >= 0 && value <= 120
    }

    async function fetchConfig(signal) {
      const res = await fetch(API, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
        signal,
      })
      let data = null
      try {
        data = await res.json()
      } catch {
        data = null
      }
      return { data, status: res.status }
    }

    function Field(props) {
      return h('div', { className: 'cfr-field' },
        props.label === undefined
          ? null
          : props.htmlFor !== undefined
            ? h('label', { className: 'cfr-label', htmlFor: props.htmlFor }, props.label)
            : h('span', { className: 'cfr-label' }, props.label),
        props.children,
        props.hint === undefined ? null : h('p', { className: 'cfr-hint', id: props.hintId }, props.hint),
      )
    }

    function TextField({ label, id, hint, hintId, value, disabled, type = 'text', onChange, ...inputProps }) {
      return h(Field, { label, htmlFor: id, hint, hintId },
        h('input', {
          className: 'cfr-input',
          id,
          type,
          value,
          disabled,
          autoComplete: 'off',
          spellCheck: false,
          'aria-describedby': hintId,
          onChange: (event) => { onChange(event.target.value) },
          ...inputProps,
        }),
      )
    }

    function CloudflareRemoteSettings(props) {
      const t = props.t
      const view = props.view
      const [phase, setPhase] = useState('loading')
      const [server, setServer] = useState(null)
      const [form, setForm] = useState(null)
      const [identitiesText, setIdentitiesText] = useState('')
      const [clockSkewText, setClockSkewText] = useState('30')
      const [apiTokenInput, setApiTokenInput] = useState('')
      const [loadError, setLoadError] = useState('')
      const [saving, setSaving] = useState(false)
      const [provisioning, setProvisioning] = useState(false)
      const [clearing, setClearing] = useState(false)
      const [cleaningUp, setCleaningUp] = useState(false)
      const [deleteCloudflare, setDeleteCloudflare] = useState(false)
      const [notice, setNotice] = useState(null)
      const actionLock = useRef(false)
      const ticketSeq = useRef(0)
      const activeTicket = useRef(0)
      const getController = useRef(null)
      const getTimer = useRef(null)
      const writeSeq = useRef(0)
      const activeWrite = useRef(0)
      const writeController = useRef(null)
      const writeTimer = useRef(null)
      const onPage = useRef(view === 'page')
      onPage.current = view === 'page'

      const invalidateGet = useCallback(() => {
        activeTicket.current = 0
        const controller = getController.current
        getController.current = null
        if (controller !== null && typeof controller.abort === 'function') controller.abort()
        const timer = getTimer.current
        getTimer.current = null
        if (timer !== null) window.clearTimeout(timer)
      }, [])

      const cancelWrites = useCallback(() => {
        activeWrite.current = 0
        const controller = writeController.current
        writeController.current = null
        if (controller !== null && typeof controller.abort === 'function') controller.abort()
        const timer = writeTimer.current
        writeTimer.current = null
        if (timer !== null) window.clearTimeout(timer)
        actionLock.current = false
        setSaving(false)
        setProvisioning(false)
        setClearing(false)
        setCleaningUp(false)
      }, [])

      const beginGet = useCallback(() => {
        invalidateGet()
        ticketSeq.current += 1
        const ticket = ticketSeq.current
        activeTicket.current = ticket
        const controller = new AbortController()
        getController.current = controller
        return { ticket, signal: controller.signal, controller }
      }, [invalidateGet])

      const isCurrentGet = useCallback((ticket) => (
        activeTicket.current === ticket && onPage.current === true
      ), [])

      const beginGetTimeout = useCallback(({ ticket, controller, onTimeout }) => {
        const timer = window.setTimeout(() => {
          if (!isCurrentGet(ticket)) return
          activeTicket.current = 0
          if (getController.current === controller) getController.current = null
          if (getTimer.current === timer) getTimer.current = null
          if (typeof controller.abort === 'function') controller.abort()
          onTimeout()
        }, GET_TIMEOUT_CONFIG_MS)
        getTimer.current = timer
        return () => {
          window.clearTimeout(timer)
          if (getTimer.current === timer) getTimer.current = null
        }
      }, [isCurrentGet])

      const isCurrentWrite = useCallback((seq) => (
        activeWrite.current === seq && onPage.current === true
      ), [])

      const beginWrite = (kind, markBusy) => {
        const previousController = writeController.current
        activeWrite.current = 0
        if (previousController !== null && typeof previousController.abort === 'function') previousController.abort()
        writeSeq.current += 1
        const seq = writeSeq.current
        activeWrite.current = seq
        actionLock.current = true
        markBusy(true)
        const controller = new AbortController()
        writeController.current = controller
        const timeoutMs = kind === 'provision'
          ? WRITE_TIMEOUT_PROVISION_MS
          : kind === 'cleanup' ? WRITE_TIMEOUT_CLEANUP_MS : WRITE_TIMEOUT_CONFIG_MS
        const timer = window.setTimeout(() => {
          if (!isCurrentWrite(seq)) return
          activeWrite.current = 0
          if (writeController.current === controller) writeController.current = null
          if (writeTimer.current === timer) writeTimer.current = null
          if (typeof controller.abort === 'function') controller.abort()
          actionLock.current = false
          markBusy(false)
          setNotice({ kind: 'error', text: t('requestTimeout') })
        }, timeoutMs)
        writeTimer.current = timer
        const finish = () => {
          window.clearTimeout(timer)
          if (writeTimer.current === timer) writeTimer.current = null
          if (writeController.current === controller) writeController.current = null
          if (activeWrite.current !== seq) return
          activeWrite.current = 0
          actionLock.current = false
          markBusy(false)
        }
        return { seq, signal: controller.signal, finish }
      }

      const applyServer = useCallback((data) => {
        if (!validServerData(data)) return false
        setServer(data)
        const allowedIdentities = [...data.config.allowedIdentities]
        setForm({ ...data.config, allowedIdentities })
        setIdentitiesText(allowedIdentities.join('\n'))
        setClockSkewText(String(data.config.clockSkewSeconds ?? 30))
        setPhase('ready')
        return true
      }, [])

      const load = useCallback(async () => {
        const { ticket, signal, controller } = beginGet()
        setPhase('loading')
        setLoadError('')
        setNotice(null)
        const clearTimer = beginGetTimeout({
          ticket,
          controller,
          onTimeout: () => {
            setLoadError(LOAD_TIMEOUT)
            setPhase('error')
          },
        })
        try {
          const { data, status } = await fetchConfig(signal)
          if (!isCurrentGet(ticket)) return
          if (data === null || data === undefined || data.ok !== true) {
            const hasError = data !== null && data !== undefined && typeof data.error === 'string' && data.error.trim() !== ''
            const message = hasError ? data.error : `HTTP ${status}`
            throw new Error(message)
          }
          if (!validServerData(data)) {
            setLoadError(PROTOCOL_ERROR)
            setPhase('error')
            return
          }
          setApiTokenInput('')
          setDeleteCloudflare(false)
          applyServer(data)
        } catch (error) {
          if (!isCurrentGet(ticket)) return
          setLoadError(errorText(error))
          setPhase('error')
        } finally {
          clearTimer()
        }
      }, [applyServer, beginGet, beginGetTimeout, isCurrentGet])

      useEffect(() => {
        if (view === 'page') void load()
        else {
          invalidateGet()
          cancelWrites()
        }
        return () => {
          invalidateGet()
          cancelWrites()
        }
      }, [view, load, invalidateGet, cancelWrites])

      const refreshAfterPartial = useCallback(async (writeSeqGuard) => {
        const { ticket, signal, controller } = beginGet()
        const clearTimer = beginGetTimeout({ ticket, controller, onTimeout: () => {} })
        try {
          const { data } = await fetchConfig(signal)
          if (!isCurrentGet(ticket)) return
          if (writeSeqGuard !== undefined && !isCurrentWrite(writeSeqGuard)) return
          if (!validServerData(data)) return
          // Keep typed token inputs and the delete selection: a partial save may have rolled them back.
          applyServer(data)
        } catch {
          // Keep showing the partial-save error with the previous view when the refresh fails.
        } finally {
          clearTimer()
        }
      }, [applyServer, beginGet, beginGetTimeout, isCurrentGet, isCurrentWrite])

      if (view === 'summary') return t('summary')

      if (phase === 'loading') {
        return h('p', { className: 'cfr-loading', role: 'status' }, t('loading'))
      }

      if (phase === 'error' || form === null || server === null) {
        return h('div', { className: 'cfr-root' },
          h('p', { className: 'cfr-notice cfr-notice-error', role: 'alert' }, `${t('loadFailed')}: ${loadError === PROTOCOL_ERROR ? t('invalidResponse') : loadError === LOAD_TIMEOUT ? t('requestTimeout') : loadError}`),
          h('div', { className: 'cfr-actions' },
            h('button', { type: 'button', className: 'cfr-button', onClick: () => { void load() } }, t('retry')),
          ),
        )
      }

      const readOnly = server.canSave === false
      const configDirty = JSON.stringify(configFromForm(form, identitiesText, clockSkewText)) !== JSON.stringify(snapshotFromServer(server.config))
      const dirty = configDirty || apiTokenInput.trim() !== ''
      const savedHostname = comparableHostname(server.config.publicHostname)
      const cleanupTarget = isUsableSavedHostname(savedHostname) ? savedHostname : ''
      const canDeleteCloudflare = !readOnly && !configDirty && cleanupTarget !== ''
      const apiTokenConfigured = server.apiTokenConfigured === true
      const apiTokenStored = server.apiTokenSource === 'stored'
      const apiTokenMissing = !apiTokenConfigured && apiTokenInput.trim() === ''
      const disabled = readOnly || saving || provisioning || clearing || cleaningUp
      const tokenClearBlocked = server.config.enabled === true
      const clearTokenHint = dirty ? 'clearTokenDirty' : tokenClearBlocked ? 'clearTokenEnabled' : undefined
      const patchForm = (field, value) => {
        setForm((prev) => ({ ...prev, [field]: value }))
        setDeleteCloudflare(false)
      }
      const noticeNode = notice === null
        ? null
        : h('p', {
          className: `cfr-notice ${notice.kind === 'error' ? 'cfr-notice-error' : 'cfr-notice-ok'}`,
          role: notice.kind === 'error' ? 'alert' : 'status',
          'aria-live': notice.kind === 'error' ? 'assertive' : 'polite',
        }, notice.text)

      const submit = async (body, { quietSaving = false } = {}) => {
        if (actionLock.current) return
        const markBusy = quietSaving ? setClearing : setSaving
        const write = beginWrite('config', markBusy)
        const { seq, signal } = write
        setNotice(null)
        try {
          const res = await fetch(API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(body),
            signal,
          })
          let data = null
          try {
            data = await res.json()
          } catch {
            data = null
          }
          if (!isCurrentWrite(seq)) return
          if (data === null || data.ok !== true) {
            const message = data !== null && data !== undefined && typeof data.error === 'string' ? data.error : `${t('saveFailed')} (HTTP ${res.status})`
            const isPartial = data !== null && data !== undefined && data.partial === true
            const partialList = isPartial ? stringList(data.partialDetails) : []
            const partial = isPartial ? ` ${partialList.join('; ')}` : ''
            if (isPartial) await refreshAfterPartial(seq)
            if (!isCurrentWrite(seq)) return
            setNotice({ kind: 'error', text: `${message}${partial}` })
            return
          }
          if (!validServerData(data)) {
            setNotice({ kind: 'error', text: t('invalidResponse') })
            return
          }
          invalidateGet()
          setApiTokenInput('')
          applyServer(data)
          const okText = body.clearTunnelToken === true
            ? t('tokenCleared')
            : body.clearApiToken === true ? t('apiTokenCleared') : t('saved')
          const trustedWarning = data.trustedHostsCleanup === 'expression-preserved' ? ` ${t('trustedHostsExpressionPreserved')}` : ''
          setNotice({ kind: trustedWarning === '' ? 'ok' : 'error', text: `${okText}${trustedWarning}` })
        } catch (error) {
          if (!isCurrentWrite(seq)) return
          setNotice({ kind: 'error', text: `${t('saveFailed')}: ${errorText(error)}` })
        } finally {
          write.finish()
        }
      }

      const save = () => {
        if (disabled || saving || actionLock.current) return
        if (!clockSkewValid(clockSkewText)) {
          setNotice({ kind: 'error', text: t('clockSkewInvalid') })
          return
        }
        const hostnameChanged = comparableHostname(form.publicHostname) !== comparableHostname(server.config.publicHostname)
        const cloudflareConfigMissing = trimOrEmpty(form.teamDomain) === '' || trimOrEmpty(form.audience) === ''
        if (form.enabled === true && (cloudflareConfigMissing || hostnameChanged)) {
          // Team domain and AUD are hidden and only filled by one-click setup.
          // Saving an enabled config before that would fail validation on
          // fields the page no longer exposes, so run the same setup instead.
          if (apiTokenMissing) {
            setNotice({ kind: 'error', text: t('apiTokenNeeded') })
            return
          }
          void autoProvision()
          return
        }
        const body = { config: configFromForm(form, identitiesText, clockSkewText) }
        if (apiTokenInput.trim() !== '') body.apiToken = apiTokenInput.trim()
        void submit(body)
      }

      const autoProvision = async () => {
        if (disabled || actionLock.current) return
        if (!clockSkewValid(clockSkewText)) {
          setNotice({ kind: 'error', text: t('clockSkewInvalid') })
          return
        }
        const write = beginWrite('provision', setProvisioning)
        const { seq, signal } = write
        setNotice(null)
        try {
          const res = await fetch(PROVISION_API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              config: configFromForm(form, identitiesText, clockSkewText),
              apiToken: apiTokenInput.trim(),
            }),
            signal,
          })
          let data = null
          try {
            data = await res.json()
          } catch {
            data = null
          }
          if (!isCurrentWrite(seq)) return
          if (data === null || data.ok !== true) {
            const hasError = data !== null && data !== undefined && typeof data.error === 'string' && data.error.trim() !== ''
            const message = hasError ? data.error : `HTTP ${res.status}`
            const isPartial = data !== null && data !== undefined && data.partial === true
            const partialList = isPartial ? stringList(data.partialDetails) : []
            const partial = isPartial ? ` ${partialList.join('; ')}` : ''
            if (isPartial) await refreshAfterPartial(seq)
            if (!isCurrentWrite(seq)) return
            setNotice({
              kind: 'error',
              text: `${isPartial ? message : `${t('provisionFailed')}: ${message}`}${partial}`
            })
            return
          }
          if (!validServerData(data)) {
            setNotice({ kind: 'error', text: t('invalidResponse') })
            return
          }
          invalidateGet()
          applyServer(data)
          const provision = data.provision ?? {}
          let detailText = t('provisioned')
          if (provision.accessAppReused === true) {
            if (provision.accessPoliciesUnchanged === true) detailText = t('provisionedReused')
            else if (provision.accessPoliciesUpdated === true) detailText = t('provisionedReusedUpdated')
            else detailText = t('provisionedReusedUnknown')
          }
          if (typeof provision.ownerEmail === 'string' && provision.ownerEmail !== '') {
            detailText = `${detailText} ${t('provisionedOwnerEmail')} ${provision.ownerEmail}`
          }
          const trustedWarning = data.trustedHostsCleanup === 'expression-preserved' ? ` ${t('trustedHostsExpressionPreserved')}` : ''
          if (provision.apiTokenSaved === false) {
            setNotice({ kind: 'error', text: `${t('provisionTokenFailed')} ${detailText}${trustedWarning}` })
          } else {
            setApiTokenInput('')
            setNotice({ kind: trustedWarning === '' ? 'ok' : 'error', text: `${detailText}${trustedWarning}` })
          }
        } catch (error) {
          if (!isCurrentWrite(seq)) return
          setNotice({ kind: 'error', text: `${t('provisionFailed')}: ${errorText(error)}` })
        } finally {
          write.finish()
        }
      }

      const clearSavedToken = () => {
        if (disabled || clearing || dirty || tokenClearBlocked || actionLock.current) return
        if (!confirmDestructive(t('clearTokenConfirm'))) return
        void submit({ config: snapshotFromServer(server.config), clearTunnelToken: true }, { quietSaving: true })
      }

      const clearSavedApiToken = () => {
        if (disabled || clearing || dirty || actionLock.current) return
        if (!confirmDestructive(t('clearApiTokenConfirm'))) return
        void submit({ config: snapshotFromServer(server.config), clearApiToken: true }, { quietSaving: true })
      }

      const cleanup = async () => {
        if (disabled || actionLock.current) return
        const deleteResources = deleteCloudflare === true && canDeleteCloudflare
        const target = cleanupTarget
        const confirmKey = deleteResources ? 'cleanupDeleteConfirm' : 'cleanupConfirm'
        const confirmText = deleteResources ? t(confirmKey).replace('{hostname}', target) : t(confirmKey)
        if (!confirmDestructive(confirmText)) return
        const write = beginWrite('cleanup', setCleaningUp)
        const { seq, signal } = write
        setNotice(null)
        try {
          const res = await fetch(CLEANUP_API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              deleteCloudflareResources: deleteResources,
              ...(deleteResources ? { hostname: target, apiToken: apiTokenInput.trim() } : {}),
            }),
            signal,
          })
          let data = null
          try {
            data = await res.json()
          } catch {
            data = null
          }
          if (!isCurrentWrite(seq)) return
          if (data === null || data.ok !== true) {
            const hasError = data !== null && data !== undefined && typeof data.error === 'string' && data.error.trim() !== ''
            const message = hasError ? data.error : `${t('cleanupFailed')} (HTTP ${res.status})`
            const isPartial = data !== null && data !== undefined && data.partial === true
            const partialList = isPartial ? stringList(data.partialDetails) : []
            const partial = isPartial ? ` ${partialList.join('; ')}` : ''
            if (isPartial) await refreshAfterPartial(seq)
            if (!isCurrentWrite(seq)) return
            setNotice({
              kind: 'error',
              text: `${isPartial ? message : `${t('cleanupFailed')}: ${message}`}${partial}`
            })
            return
          }
          if (!validServerData(data)) {
            setNotice({ kind: 'error', text: t('invalidResponse') })
            return
          }
          invalidateGet()
          applyServer(data)
          const cleanupResult = data.cleanup ?? {}
          const cleanupErrors = stringList(cleanupResult.errors)
          const accessAppSkipped = typeof cleanupResult.accessAppSkipped === 'string' && cleanupResult.accessAppSkipped !== ''
            ? cleanupResult.accessAppSkipped
            : ''
          const trustedWarning = data.trustedHostsCleanup === 'expression-preserved' ? ` ${t('trustedHostsExpressionPreserved')}` : ''
          if (deleteResources && cleanupErrors.length > 0) {
            // Keep the pasted token and delete selection so the user can retry directly.
            setNotice({ kind: 'error', text: `${t('cleanupPartialDelete')} ${cleanupErrors.join('; ')}${trustedWarning}` })
          } else if (deleteResources && accessAppSkipped !== '') {
            setApiTokenInput('')
            setDeleteCloudflare(false)
            setNotice({ kind: 'error', text: `${t('cleanupAccessSkipped').replace('{reason}', accessAppSkipped)}${trustedWarning}` })
          } else if (deleteResources && cleanupResult.cloudResourcesDeleted === true) {
            setApiTokenInput('')
            setDeleteCloudflare(false)
            setNotice({ kind: trustedWarning === '' ? 'ok' : 'error', text: `${t('cleanupDeleted')}${trustedWarning}` })
          } else {
            setApiTokenInput('')
            setDeleteCloudflare(false)
            setNotice({ kind: trustedWarning === '' ? 'ok' : 'error', text: `${t('cleanupDone')}${trustedWarning}` })
          }
        } catch (error) {
          if (!isCurrentWrite(seq)) return
          setNotice({ kind: 'error', text: `${t('cleanupFailed')}: ${errorText(error)}` })
        } finally {
          write.finish()
        }
      }

      const resetForm = () => {
        if (actionLock.current) return
        invalidateGet()
        applyServer(server)
        setApiTokenInput('')
        setDeleteCloudflare(false)
        setNotice(null)
      }

      const currentHostname = comparableHostname(form.publicHostname)
      const hostHint = currentHostname === ''
        ? t('publicHostnameHint')
        : `${t('publicHostnameHint')} ${server.hostTrusted === true && currentHostname === savedHostname ? t('hostTrusted') : t('hostAutoTrust')}`

      return h('div', { className: 'cfr-root' },
        h('style', null, STYLE),
        readOnly
          ? h('p', { className: 'cfr-readonly', role: 'status' },
            t('readOnlyRemote'),
            server.localOrigin ? ` ${server.localOrigin}` : '',
          )
          : null,
        h('section', { className: 'cfr-section', 'aria-labelledby': 'cfr-guide-heading' },
          h('h4', { className: 'cfr-section-title', id: 'cfr-guide-heading' }, t('sectionGuide')),
          h('div', { className: 'cfr-panel cfr-guide' },
            h('p', { className: 'cfr-guide-intro' }, t('guideIntro')),
            h('ol', { className: 'cfr-steps' },
              h('li', null, t('guideStep1')),
              h('li', null, t('guideStep2')),
              h('li', null, t('guideStep3')),
            ),
            h('div', { className: 'cfr-links' },
              h('a', { className: 'cfr-link', href: PREP_URL, target: '_blank', rel: 'noreferrer' }, t('guideLink')),
            ),
          ),
        ),
        h('section', { className: 'cfr-section', 'aria-labelledby': 'cfr-auto-heading' },
          h('h4', { className: 'cfr-section-title', id: 'cfr-auto-heading' }, t('sectionAuto')),
          h('div', { className: 'cfr-panel' },
            h('p', { className: 'cfr-hint', style: { paddingTop: '12px' } }, t('autoIntro')),
            h(TextField, {
              label: t('publicHostname'),
              id: 'cfr-public-hostname',
              hint: hostHint,
              hintId: 'cfr-hostname-hint',
              value: form.publicHostname,
              disabled,
              placeholder: 'dsh.example.com',
              onChange: (value) => { patchForm('publicHostname', value) },
            }),
            h(Field, { label: t('apiToken'), htmlFor: 'cfr-api-token', hint: t('apiTokenHint'), hintId: 'cfr-api-token-hint' },
              h('input', {
                className: 'cfr-input',
                id: 'cfr-api-token',
                type: 'password',
                value: apiTokenInput,
                disabled,
                autoComplete: 'new-password',
                spellCheck: false,
                placeholder: apiTokenConfigured ? t('apiTokenPlaceholderKeep') : t('apiTokenPlaceholderEmpty'),
                'aria-describedby': 'cfr-api-token-hint',
                onChange: (event) => { setApiTokenInput(event.target.value) },
              }),
            ),
            h('div', { className: 'cfr-actions' },
              h('button', {
                type: 'button',
                className: 'cfr-button',
                disabled: disabled || saving || apiTokenMissing,
                'aria-describedby': apiTokenMissing ? 'cfr-api-token-needed' : undefined,
                onClick: () => { void autoProvision() },
              }, provisioning ? t('provisioning') : t('provision')),
            ),
            apiTokenMissing
              ? h('p', { className: 'cfr-hint', id: 'cfr-api-token-needed', style: { paddingBottom: '12px' } }, t('apiTokenNeeded'))
              : null,
          ),
        ),
        h('section', { className: 'cfr-section', 'aria-labelledby': 'cfr-access-heading' },
          h('h4', { className: 'cfr-section-title', id: 'cfr-access-heading' }, t('sectionAccess')),
          h('div', { className: 'cfr-panel' },
            h(Field, { hint: t('enabledHint'), hintId: 'cfr-enabled-hint' },
              h('label', { className: 'cfr-check' },
                h('input', {
                  type: 'checkbox',
                  id: 'cfr-enabled',
                  checked: form.enabled === true,
                  disabled,
                  'aria-describedby': 'cfr-enabled-hint',
                  onChange: (event) => { patchForm('enabled', event.target.checked) },
                }),
                h('span', null, t('enabled')),
              ),
            ),
          ),
        ),
        server.tokenSource === 'stored'
          ? h('div', { className: 'cfr-actions' },
            h('button', {
              type: 'button',
              className: 'cfr-button cfr-button-secondary',
              disabled: disabled || clearing || dirty || tokenClearBlocked,
              title: clearTokenHint === undefined ? undefined : t(clearTokenHint),
              'aria-describedby': clearTokenHint === undefined ? undefined : 'cfr-clear-token-hint',
              onClick: clearSavedToken,
            }, t('clearToken')),
            clearTokenHint === undefined
              ? null
              : h('p', { className: 'cfr-hint', id: 'cfr-clear-token-hint' }, t(clearTokenHint)),
          )
          : null,
        apiTokenStored
          ? h('div', { className: 'cfr-actions' },
            h('button', {
              type: 'button',
              className: 'cfr-button cfr-button-secondary',
              disabled: disabled || clearing || dirty,
              title: dirty ? t('clearApiTokenDirty') : undefined,
              'aria-describedby': dirty ? 'cfr-clear-api-token-hint' : undefined,
              onClick: clearSavedApiToken,
            }, t('clearApiToken')),
            dirty ? h('p', { className: 'cfr-hint', id: 'cfr-clear-api-token-hint' }, t('clearApiTokenDirty')) : null,
          )
          : null,
        h('div', { className: 'cfr-save-block' },
          h('div', { className: 'cfr-actions' },
            dirty && !readOnly
              ? h('button', {
                type: 'button',
                className: 'cfr-button cfr-button-secondary',
                disabled: disabled || saving,
                onClick: resetForm,
              }, t('resetForm'))
              : null,
            h('button', {
              type: 'button',
              className: 'cfr-button',
              disabled: disabled || saving,
              'aria-describedby': 'cfr-save-hint',
              onClick: save,
            }, saving ? t('saving') : t('save')),
          ),
          h('p', { className: 'cfr-hint', id: 'cfr-save-hint' }, t('saveHint')),
        ),
        h('section', { className: 'cfr-section', 'aria-labelledby': 'cfr-cleanup-heading' },
          h('h4', { className: 'cfr-section-title', id: 'cfr-cleanup-heading' }, t('sectionCleanup')),
          h('div', { className: 'cfr-panel' },
            h('p', { className: 'cfr-hint', style: { paddingTop: '12px' } }, t('cleanupHint')),
            h(Field, { hint: t('deleteCloudflareHint'), hintId: 'cfr-delete-cloudflare-hint' },
              h('label', { className: 'cfr-check' },
                h('input', {
                  type: 'checkbox',
                  id: 'cfr-delete-cloudflare',
                  checked: canDeleteCloudflare && deleteCloudflare === true,
                  disabled: disabled || !canDeleteCloudflare,
                  'aria-describedby': configDirty ? 'cfr-delete-cloudflare-hint cfr-delete-cloudflare-dirty' : 'cfr-delete-cloudflare-hint',
                  onChange: (event) => {
                    if (!canDeleteCloudflare) {
                      setDeleteCloudflare(false)
                      return
                    }
                    setDeleteCloudflare(event.target.checked === true)
                  },
                }),
                h('span', null, t('deleteCloudflare')),
              ),
            ),
            configDirty
              ? h('p', { className: 'cfr-hint', id: 'cfr-delete-cloudflare-dirty', style: { paddingBottom: '12px' } }, t('deleteCloudflareDirty'))
              : null,
            h('div', { className: 'cfr-actions', style: { paddingBottom: '12px' } },
              h('button', {
                type: 'button',
                className: 'cfr-button cfr-button-secondary',
                disabled: disabled || cleaningUp,
                onClick: () => { void cleanup() },
              }, cleaningUp ? t('cleaning') : t('cleanup')),
            ),
          ),
        ),
        noticeNode,
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'easydsh: locale')
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: PAGE_KEY,
          locale: NS,
        }, CloudflareRemoteSettings))
      },
    }
  },
})
