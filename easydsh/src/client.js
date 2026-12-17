/* Browser half: the Cloudflare remote access settings page. Loaded through the DSH ModuleLoader. */
window.__ModuleLoader__.load({
  id: 'dsh-cloudflare-remote',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    const NS = 'cloudflareRemote'
    const API = 'cloudflare-remote/api/config'
    const PAGE_KEY = 'dsh-cloudflare-remote#cloudflare-remote'

    const zh = {
      summary: '通过 Cloudflare Tunnel + Access 远程访问 DSH Web UI（JWT 鉴权与 cloudflared 托管）。',
      loading: '正在读取配置…',
      loadFailed: '读取配置失败',
      retry: '重试',
      save: '保存',
      saving: '保存中…',
      saved: '已保存，插件已重新加载。',
      tokenCleared: '已清除保存在 DSH Credentials 中的 Tunnel Token。',
      saveFailed: '保存失败',
      sectionAccess: '访问入口',
      sectionTunnel: 'Tunnel 与 cloudflared',
      enabled: '启用远程访问',
      enabledHint: '关闭时保留配置，但不注册鉴权也不启动隧道。',
      publicHostname: '公网主机名',
      publicHostnameHint: '例如 dsh.example.com。必须与 Cloudflare Access 应用和 Tunnel 路由一致；不含 https://、端口或路径。',
      teamDomain: 'Team Domain',
      teamDomainHint: 'Zero Trust 团队域，例如 https://your-team.cloudflareaccess.com。',
      audience: 'Application Audience (AUD)',
      audienceHint: 'Access 应用的 AUD Tag，在应用的 Additional settings 中复制。',
      allowedIdentities: '允许的身份',
      allowedIdentitiesHint: '每行一个：完整邮箱、@域名，或 sub:<subject>（用户 token）。至少一项。Access service token 不支持。',
      tunnelMode: 'Tunnel 模式',
      tunnelModeHint: 'token：在 Cloudflare 控制台创建 Tunnel 并填写 Tunnel Token；local：使用 cloudflared CLI 创建的 Tunnel 与 credentials 文件。',
      modeToken: 'Token（控制台 Tunnel）',
      modeLocal: 'Local（cloudflared CLI）',
      tunnelToken: 'Tunnel Token',
      tokenPlaceholderEmpty: '粘贴 Cloudflare Tunnel token',
      tokenPlaceholderKeep: '已配置；留空则保持不变',
      tokenHint: '保存后存入 DSH Credentials（不写入 cordis.patch.yml）。',
      tokenSourceStored: '当前来源：DSH Credentials 已保存。',
      tokenSourceEnv: '当前来源：环境变量或 .env 提供（这里不能清除）。',
      tokenSourceFile: '当前来源：旧 tunnelTokenFile 文件（这里不能清除）。',
      tokenSourceEmpty: '尚未配置。',
      clearToken: '清除已保存的 Token',
      clearTokenConfirm: '只清除保存在 DSH Credentials 中的 Tunnel Token？其它配置不会改变。',
      clearTokenDirty: '先保存或放弃表单修改，才能清除已保存的 Token。',
      tunnelId: 'Tunnel ID 或名称',
      tunnelIdHint: 'local 模式：cloudflared tunnel create 输出的 UUID，或 Tunnel 名称。用名称时必须填写 credentials 文件路径。',
      credentialsFile: 'Credentials 文件',
      credentialsFileHint: 'local 模式：cloudflared credentials JSON 的绝对路径。tunnelId 为 UUID 时可留空（默认 ~/.cloudflared/<UUID>.json）。',
      cloudflaredPath: 'cloudflared 路径',
      cloudflaredPathHint: '留空则从 PATH 查找；macOS 桌面启动建议填绝对路径，例如 /opt/homebrew/bin/cloudflared。',
      clockSkewSeconds: '时钟偏差（秒）',
      clockSkewSecondsHint: 'JWT 的 exp / nbf / iat 允许的偏差，默认 30。',
      hostTrusted: 'DSH 已信任这个主机名。',
      hostAutoTrust: '保存启用时会自动把该主机名加入 DSH 的 connection.trustedHosts。',
      readOnlyRemote: '你正在通过 Cloudflare 公网域名访问：保存会重启隧道并切断当前连接，因此此页只读。请在本机的 DSH 页面修改并保存：',
      tokenSourceInvalid: '当前 token 来源状态未知。',
    }

    const en = {
      summary: 'Reach the DSH Web UI through Cloudflare Tunnel + Access (Access JWT verification and managed cloudflared).',
      loading: 'Loading configuration…',
      loadFailed: 'Could not load the configuration',
      retry: 'Retry',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved. The plugin has reloaded.',
      tokenCleared: 'Cleared the Tunnel token stored in DSH Credentials.',
      saveFailed: 'Save failed',
      sectionAccess: 'Access',
      sectionTunnel: 'Tunnel and cloudflared',
      enabled: 'Enable remote access',
      enabledHint: 'When off, the settings stay but no provider is registered and no tunnel is started.',
      publicHostname: 'Public hostname',
      publicHostnameHint: 'For example dsh.example.com. Must match the Cloudflare Access application and tunnel route; no https://, port, or path.',
      teamDomain: 'Team domain',
      teamDomainHint: 'Zero Trust team domain, for example https://your-team.cloudflareaccess.com.',
      audience: 'Application Audience (AUD)',
      audienceHint: 'The AUD tag of the Access application, copied from its Additional settings.',
      allowedIdentities: 'Allowed identities',
      allowedIdentitiesHint: 'One per line: a full email, @domain, or sub:<subject> (user tokens). At least one. Access service tokens are not supported.',
      tunnelMode: 'Tunnel mode',
      tunnelModeHint: 'token: a tunnel created in the Cloudflare dashboard and its tunnel token; local: a tunnel created with the cloudflared CLI and its credentials file.',
      modeToken: 'Token (dashboard tunnel)',
      modeLocal: 'Local (cloudflared CLI)',
      tunnelToken: 'Tunnel token',
      tokenPlaceholderEmpty: 'Paste the Cloudflare tunnel token',
      tokenPlaceholderKeep: 'Configured; leave blank to keep it',
      tokenHint: 'Stored in DSH Credentials (never written to cordis.patch.yml).',
      tokenSourceStored: 'Source: saved in DSH Credentials.',
      tokenSourceEnv: 'Source: environment variable or .env (cannot be cleared here).',
      tokenSourceFile: 'Source: the legacy tunnelTokenFile file (cannot be cleared here).',
      tokenSourceEmpty: 'Not configured yet.',
      clearToken: 'Clear saved token',
      clearTokenConfirm: 'Clear only the Tunnel token stored in DSH Credentials? Other settings will not change.',
      clearTokenDirty: 'Save or discard your edits before clearing the saved token.',
      tunnelId: 'Tunnel ID or name',
      tunnelIdHint: 'local mode: the UUID printed by cloudflared tunnel create, or a tunnel name. A name requires an explicit credentials file.',
      credentialsFile: 'Credentials file',
      credentialsFileHint: 'local mode: absolute path of the cloudflared credentials JSON. With a UUID tunnelId it may stay empty (defaults to ~/.cloudflared/<UUID>.json).',
      cloudflaredPath: 'cloudflared path',
      cloudflaredPathHint: 'Leave blank to look it up on PATH; on macOS launched from the desktop use an absolute path such as /opt/homebrew/bin/cloudflared.',
      clockSkewSeconds: 'Clock skew (seconds)',
      clockSkewSecondsHint: 'Allowed skew for the JWT exp / nbf / iat claims; default 30.',
      hostTrusted: 'DSH already trusts this hostname.',
      hostAutoTrust: 'Saving with remote access enabled adds this hostname to DSH connection.trustedHosts.',
      readOnlyRemote: 'You are visiting through the public Cloudflare hostname. Saving would restart the tunnel and cut this connection, so this page is read-only. Change it from a local DSH page:',
      tokenSourceInvalid: 'The tunnel token source is unknown.',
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
.cfr-textarea { height: auto; min-height: 78px; padding: 8px 12px; resize: vertical; }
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
.cfr-notice-error { color: var(--dsw-alias-state-error-primary); }
.cfr-notice-ok { color: var(--dsw-alias-state-success-primary); }
.cfr-notice-info { color: var(--dsw-alias-label-secondary); }
.cfr-readonly { margin: 0; padding: 10px 12px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-state-warn-primary); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.cfr-loading { margin: 0; color: var(--dsw-alias-label-secondary); }
@media (max-width: 520px) { .cfr-panel { padding: 0 12px; } .cfr-actions { flex-direction: column; align-items: stretch; } .cfr-button { width: 100%; } }
`

    function splitIdentities(text) {
      return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    }

    function trimOrEmpty(value) {
      return typeof value === 'string' ? value.trim() : ''
    }

    function configFromForm(form, identitiesText, clockSkewText) {
      const skewText = trimOrEmpty(clockSkewText)
      return {
        enabled: form.enabled === true,
        publicHostname: trimOrEmpty(form.publicHostname),
        teamDomain: trimOrEmpty(form.teamDomain),
        audience: trimOrEmpty(form.audience),
        allowedIdentities: [...new Set(splitIdentities(identitiesText))],
        tunnelMode: form.tunnelMode === 'local' ? 'local' : 'token',
        tunnelId: trimOrEmpty(form.tunnelId),
        credentialsFile: trimOrEmpty(form.credentialsFile),
        cloudflaredPath: trimOrEmpty(form.cloudflaredPath),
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

    function tokenSourceText(t, source) {
      if (source === 'stored') return t('tokenSourceStored')
      if (source === 'token-file') return t('tokenSourceFile')
      if (source === 'env' || source === 'project-env' || source === 'user-env') return t('tokenSourceEnv')
      if (source === null || source === undefined) return t('tokenSourceEmpty')
      return `${t('tokenSourceEnv')} (${source})`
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

    function CloudflareRemoteSettings(props) {
      const t = props.t
      const view = props.view
      const [phase, setPhase] = useState('loading')
      const [server, setServer] = useState(null)
      const [form, setForm] = useState(null)
      const [identitiesText, setIdentitiesText] = useState('')
      const [clockSkewText, setClockSkewText] = useState('30')
      const [tokenInput, setTokenInput] = useState('')
      const [loadError, setLoadError] = useState('')
      const [saving, setSaving] = useState(false)
      const [clearing, setClearing] = useState(false)
      const [notice, setNotice] = useState(null)

      const applyServer = useCallback((data) => {
        setServer(data)
        setForm({ ...data.config, allowedIdentities: [...(data.config.allowedIdentities || [])] })
        setIdentitiesText((data.config.allowedIdentities || []).join('\n'))
        setClockSkewText(String(data.config.clockSkewSeconds ?? 30))
        setPhase('ready')
      }, [])

      const load = useCallback(async () => {
        setPhase('loading')
        setLoadError('')
        setNotice(null)
        try {
          const res = await fetch(API, {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { accept: 'application/json' },
          })
          let data = null
          try {
            data = await res.json()
          } catch {
            data = null
          }
          if (data === null || data.ok !== true) {
            const message = data !== null && data !== undefined && typeof data.error === 'string' ? data.error : `${t('loadFailed')} (HTTP ${res.status})`
            throw new Error(message)
          }
          setTokenInput('')
          applyServer(data)
        } catch (error) {
          setLoadError(errorText(error))
          setPhase('error')
        }
      }, [applyServer, t])

      useEffect(() => {
        if (view === 'page') void load()
      }, [view, load])

      const refreshAfterPartial = useCallback(async () => {
        try {
          const res = await fetch(API, {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { accept: 'application/json' },
          })
          let data = null
          try {
            data = await res.json()
          } catch {
            data = null
          }
          if (data !== null && data.ok === true) {
            setTokenInput('')
            applyServer(data)
          }
        } catch {
          // Keep showing the partial-save error with the previous view when the refresh fails.
        }
      }, [applyServer])

      if (view === 'summary') return t('summary')

      if (phase === 'loading') {
        return h('p', { className: 'cfr-loading', role: 'status' }, t('loading'))
      }

      if (phase === 'error' || form === null || server === null) {
        return h('div', { className: 'cfr-root' },
          h('p', { className: 'cfr-notice cfr-notice-error', role: 'alert' }, `${t('loadFailed')}: ${loadError}`),
          h('div', { className: 'cfr-actions' },
            h('button', { type: 'button', className: 'cfr-button', onClick: () => { void load() } }, t('retry')),
          ),
        )
      }

      const readOnly = server.canSave === false
      const dirty = JSON.stringify(configFromForm(form, identitiesText, clockSkewText)) !== JSON.stringify(snapshotFromServer(server.config))
        || tokenInput !== ''
      const disabled = readOnly || saving
      const patchForm = (field, value) => { setForm((prev) => ({ ...prev, [field]: value })) }
      const noticeNode = notice === null
        ? null
        : h('p', {
          className: `cfr-notice ${notice.kind === 'error' ? 'cfr-notice-error' : 'cfr-notice-ok'}`,
          role: notice.kind === 'error' ? 'alert' : 'status',
          'aria-live': notice.kind === 'error' ? 'assertive' : 'polite',
        }, notice.text)

      const submit = async (body) => {
        setSaving(true)
        setNotice(null)
        try {
          const res = await fetch(API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(body),
          })
          let data = null
          try {
            data = await res.json()
          } catch {
            data = null
          }
          if (data === null || data.ok !== true) {
            const message = data !== null && data !== undefined && typeof data.error === 'string' ? data.error : `${t('saveFailed')} (HTTP ${res.status})`
            const isPartial = data !== null && data !== undefined && data.partial === true
            const partial = isPartial ? ` ${JSON.stringify(data.partialDetails ?? [])}` : ''
            if (isPartial) await refreshAfterPartial()
            setNotice({ kind: 'error', text: `${message}${partial}` })
            return
          }
          setTokenInput('')
          applyServer(data)
          setNotice({ kind: 'ok', text: body.clearTunnelToken === true ? t('tokenCleared') : t('saved') })
        } catch (error) {
          setNotice({ kind: 'error', text: `${t('saveFailed')}: ${errorText(error)}` })
        } finally {
          setSaving(false)
        }
      }

      const save = () => {
        if (disabled || saving) return
        const body = { config: configFromForm(form, identitiesText, clockSkewText) }
        if (tokenInput.trim() !== '') body.tunnelToken = tokenInput.trim()
        void submit(body)
      }

      const clearSavedToken = () => {
        if (disabled || clearing || dirty) return
        if (typeof window.confirm === 'function' && !window.confirm(t('clearTokenConfirm'))) return
        setClearing(true)
        void submit({ config: snapshotFromServer(server.config), clearTunnelToken: true }).finally(() => { setClearing(false) })
      }

      const hostHint = form.publicHostname.trim() === ''
        ? t('publicHostnameHint')
        : `${t('publicHostnameHint')} ${server.hostTrusted ? t('hostTrusted') : t('hostAutoTrust')}`
      const tokenSource = server.tokenSource
      const tokenConfigured = server.tokenConfigured === true
      const tokenHint = `${t('tokenHint')} ${tokenSourceText(t, tokenSource)}`

      return h('div', { className: 'cfr-root' },
        h('style', null, STYLE),
        readOnly
          ? h('p', { className: 'cfr-readonly', role: 'status' },
            t('readOnlyRemote'),
            server.localOrigin ? ` ${server.localOrigin}` : '',
          )
          : null,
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
            h(Field, { label: t('publicHostname'), htmlFor: 'cfr-public-hostname', hint: hostHint, hintId: 'cfr-hostname-hint' },
              h('input', {
                className: 'cfr-input',
                id: 'cfr-public-hostname',
                type: 'text',
                value: form.publicHostname,
                disabled,
                autoComplete: 'off',
                spellCheck: false,
                'aria-describedby': 'cfr-hostname-hint',
                onChange: (event) => { patchForm('publicHostname', event.target.value) },
              }),
            ),
            h(Field, { label: t('teamDomain'), htmlFor: 'cfr-team-domain', hint: t('teamDomainHint'), hintId: 'cfr-team-domain-hint' },
              h('input', {
                className: 'cfr-input',
                id: 'cfr-team-domain',
                type: 'text',
                value: form.teamDomain,
                disabled,
                autoComplete: 'off',
                spellCheck: false,
                'aria-describedby': 'cfr-team-domain-hint',
                onChange: (event) => { patchForm('teamDomain', event.target.value) },
              }),
            ),
            h(Field, { label: t('audience'), htmlFor: 'cfr-audience', hint: t('audienceHint'), hintId: 'cfr-audience-hint' },
              h('input', {
                className: 'cfr-input',
                id: 'cfr-audience',
                type: 'text',
                value: form.audience,
                disabled,
                autoComplete: 'off',
                spellCheck: false,
                'aria-describedby': 'cfr-audience-hint',
                onChange: (event) => { patchForm('audience', event.target.value) },
              }),
            ),
            h(Field, { label: t('allowedIdentities'), htmlFor: 'cfr-identities', hint: t('allowedIdentitiesHint'), hintId: 'cfr-identities-hint' },
              h('textarea', {
                className: 'cfr-input cfr-textarea',
                id: 'cfr-identities',
                rows: 3,
                value: identitiesText,
                disabled,
                spellCheck: false,
                'aria-describedby': 'cfr-identities-hint',
                onChange: (event) => { setIdentitiesText(event.target.value) },
              }),
            ),
          ),
        ),
        h('section', { className: 'cfr-section', 'aria-labelledby': 'cfr-tunnel-heading' },
          h('h4', { className: 'cfr-section-title', id: 'cfr-tunnel-heading' }, t('sectionTunnel')),
          h('div', { className: 'cfr-panel' },
            h(Field, { label: t('tunnelMode'), htmlFor: 'cfr-tunnel-mode', hint: t('tunnelModeHint'), hintId: 'cfr-tunnel-mode-hint' },
              h('select', {
                className: 'cfr-input',
                id: 'cfr-tunnel-mode',
                value: form.tunnelMode === 'local' ? 'local' : 'token',
                disabled,
                'aria-describedby': 'cfr-tunnel-mode-hint',
                onChange: (event) => { patchForm('tunnelMode', event.target.value === 'local' ? 'local' : 'token') },
              },
                h('option', { value: 'token' }, t('modeToken')),
                h('option', { value: 'local' }, t('modeLocal')),
              ),
            ),
            form.tunnelMode === 'local'
              ? h(Field, { label: t('tunnelId'), htmlFor: 'cfr-tunnel-id', hint: t('tunnelIdHint'), hintId: 'cfr-tunnel-id-hint' },
                h('input', {
                  className: 'cfr-input',
                  id: 'cfr-tunnel-id',
                  type: 'text',
                  value: form.tunnelId,
                  disabled,
                  autoComplete: 'off',
                  spellCheck: false,
                  'aria-describedby': 'cfr-tunnel-id-hint',
                  onChange: (event) => { patchForm('tunnelId', event.target.value) },
                }),
              )
              : h(Field, { label: t('tunnelToken'), htmlFor: 'cfr-tunnel-token', hint: tokenHint, hintId: 'cfr-tunnel-token-hint' },
                h('input', {
                  className: 'cfr-input',
                  id: 'cfr-tunnel-token',
                  type: 'password',
                  value: tokenInput,
                  disabled,
                  autoComplete: 'off',
                  spellCheck: false,
                  placeholder: tokenConfigured ? t('tokenPlaceholderKeep') : t('tokenPlaceholderEmpty'),
                  'aria-describedby': 'cfr-tunnel-token-hint',
                  onChange: (event) => { setTokenInput(event.target.value) },
                }),
              ),
            form.tunnelMode === 'local'
              ? h(Field, { label: t('credentialsFile'), htmlFor: 'cfr-credentials-file', hint: t('credentialsFileHint'), hintId: 'cfr-credentials-file-hint' },
                h('input', {
                  className: 'cfr-input',
                  id: 'cfr-credentials-file',
                  type: 'text',
                  value: form.credentialsFile,
                  disabled,
                  autoComplete: 'off',
                  spellCheck: false,
                  'aria-describedby': 'cfr-credentials-file-hint',
                  onChange: (event) => { patchForm('credentialsFile', event.target.value) },
                }),
              )
              : null,
            h(Field, { label: t('cloudflaredPath'), htmlFor: 'cfr-cloudflared-path', hint: t('cloudflaredPathHint'), hintId: 'cfr-cloudflared-path-hint' },
              h('input', {
                className: 'cfr-input',
                id: 'cfr-cloudflared-path',
                type: 'text',
                value: form.cloudflaredPath,
                disabled,
                autoComplete: 'off',
                spellCheck: false,
                'aria-describedby': 'cfr-cloudflared-path-hint',
                onChange: (event) => { patchForm('cloudflaredPath', event.target.value) },
              }),
            ),
            h(Field, { label: t('clockSkewSeconds'), htmlFor: 'cfr-clock-skew', hint: t('clockSkewSecondsHint'), hintId: 'cfr-clock-skew-hint' },
              h('input', {
                className: 'cfr-input',
                id: 'cfr-clock-skew',
                type: 'number',
                min: 0,
                max: 120,
                step: 1,
                value: clockSkewText,
                disabled,
                'aria-describedby': 'cfr-clock-skew-hint',
                onChange: (event) => { setClockSkewText(event.target.value) },
              }),
            ),
          ),
        ),
        tokenSource === 'stored'
          ? h('div', { className: 'cfr-actions' },
            h('button', {
              type: 'button',
              className: 'cfr-button cfr-button-secondary',
              disabled: disabled || clearing || dirty,
              title: dirty ? t('clearTokenDirty') : undefined,
              onClick: clearSavedToken,
            }, t('clearToken')),
            dirty ? h('p', { className: 'cfr-hint' }, t('clearTokenDirty')) : null,
          )
          : null,
        h('div', { className: 'cfr-actions' },
          h('button', {
            type: 'button',
            className: 'cfr-button',
            disabled: disabled || saving,
            onClick: save,
          }, saving ? t('saving') : t('save')),
        ),
        noticeNode,
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'cloudflare-remote: locale')
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: PAGE_KEY,
          locale: NS,
        }, CloudflareRemoteSettings))
      },
    }
  },
})
