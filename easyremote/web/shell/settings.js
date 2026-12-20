/**
 * Harness-agnostic settings views: Remote Access, Notifications, and About &
 * Diagnostics (including harness restart and advanced RPC caller).
 */
import { getJson, postJson, rpc } from '../api.js'
import { h, safeExternalUrl } from '../render.js'
import { confirmSheet, selectField } from './dialogs.js'
import { notificationSummary, renderNotificationsPanel } from './notifications.js'

export const SETTINGS_PANEL_TITLES = {
  remote: '远程访问',
  notifications: '通知与提醒',
  about: '关于与诊断',
}

function settingsRow({ title, value, onClick, danger }) {
  return h('button', {
    class: `list-row ${danger ? 'danger' : ''}`,
    onclick: onClick,
  },
  h('div', { class: 'grow' },
    h('div', { class: 'name', text: title }),
    value ? h('div', { class: 'desc', text: value }) : null),
  h('span', { class: 'chev', text: '›' }))
}

function openPanel(app, panel) {
  app.settingsPanel = panel
  if (panel === 'remote') app.remoteForm = buildRemoteForm(app)
  app.render()
}

export function stopSettingsPolling(app) {
  if (app.aboutPollTimer !== undefined) {
    window.clearInterval(app.aboutPollTimer)
    app.aboutPollTimer = undefined
  }
}

export function renderSettingsView(app) {
  const container = h('section', { class: 'view' })
  if (app.settingsPanel !== 'about') stopSettingsPolling(app)
  if (app.settingsPanel === 'main') {
    const state = app.state ?? {}
    const remote = state.config?.remote ?? {}
    const harness = state.harness ?? {}
    const harnessLabel = harness.label || harness.id || 'Harness'
    const body = h('div', { class: 'view-pad', style: { paddingBottom: '28px' } })
    if (harness.error) {
      body.appendChild(h('div', { class: 'banner error', text: `${harnessLabel} 不可用：${harness.error}` }))
    }
    if (app.harnessStatus.state && app.harnessStatus.state !== 'ready') {
      body.appendChild(h('div', { class: 'banner warn', text: `${harnessLabel}：${app.harnessStatus.lastError || app.harnessStatus.state}` }))
    }
    body.appendChild(h('div', { class: 'section-title', text: '远程访问' }))
    body.appendChild(h('div', { class: 'list-card' },
      settingsRow({
        title: 'Cloudflare 远程访问',
        value: remote.enabled ? `https://${remote.publicHostname}` : '未启用',
        onClick: () => openPanel(app, 'remote'),
      })))
    body.appendChild(h('div', { class: 'section-title', text: '提醒' }))
    body.appendChild(h('div', { class: 'list-card' },
      settingsRow({
        title: '通知与提醒',
        value: notificationSummary(app),
        onClick: () => {
          openPanel(app, 'notifications')
          if (app.notifications?.supported() && app.notifications.permission() === 'default') {
            void app.notifications.request().then((result) => {
              if (result === 'granted') app.toast('已开启系统通知')
              else if (result === 'denied') app.toast('浏览器已拒绝通知权限，可在站点设置中重新允许', 'error')
              if (app.route.view === 'settings' && app.settingsPanel === 'notifications') app.render()
            })
          }
        },
      })))
    body.appendChild(h('div', { class: 'section-title', text: '系统' }))
    body.appendChild(h('div', { class: 'list-card' },
      settingsRow({
        title: '关于与诊断',
        value: `${harnessLabel} · ${app.harnessStatus.state ?? 'unknown'}`,
        onClick: () => openPanel(app, 'about'),
      })))
    container.appendChild(body)
    return container
  }

  const renderers = {
    remote: renderRemotePanel,
    notifications: renderNotificationsPanel,
    about: renderAboutPanel,
  }
  const renderer = renderers[app.settingsPanel]
  if (renderer === undefined) {
    app.settingsPanel = 'main'
    return renderSettingsView(app)
  }
  container.appendChild(renderer(app))
  return container
}

// ---- remote access panel

function buildRemoteForm(app) {
  const remote = app.state?.config?.remote ?? {}
  return {
    enabled: remote.enabled === true,
    publicHostname: remote.publicHostname ?? '',
    teamDomain: remote.teamDomain ?? '',
    audience: remote.audience ?? '',
    allowedIdentities: (remote.allowedIdentities ?? []).join('\n'),
    clockSkewSeconds: remote.clockSkewSeconds ?? 30,
    harnessBinaryPath: app.state?.config?.harness?.binaryPath ?? '',
    cloudflaredPath: app.state?.config?.cloudflaredPath ?? '',
    apiToken: '',
    tunnelToken: '',
    provisionToken: '',
    provisionHostname: remote.publicHostname ?? '',
    provisionIdentities: (remote.allowedIdentities ?? []).join('\n'),
  }
}

function parseIdentities(text) {
  return String(text ?? '').split(/[\n,]/).map((item) => item.trim()).filter((item) => item !== '')
}

function fieldInput(label, value, { placeholder = '', type = 'text', help = '', onInput, disabled = false } = {}) {
  return h('div', { class: 'field' },
    h('label', { text: label }),
    h('input', { type, value, placeholder, disabled, autocomplete: 'off', oninput: (event) => onInput?.(event.target.value) }),
    help ? h('div', { class: 'help', text: help }) : null)
}

function fieldTextarea(label, value, { placeholder = '', help = '', onInput, rows = 3 } = {}) {
  return h('div', { class: 'field' },
    h('label', { text: label }),
    h('textarea', { value, placeholder, rows, oninput: (event) => onInput?.(event.target.value) }),
    help ? h('div', { class: 'help', text: help }) : null)
}

function applyServiceState(app, nextState) {
  if (!nextState) return
  app.state = { ...app.state, ...nextState, local: app.local }
  app.harnessStatus = nextState.harnessStatus ?? app.harnessStatus
  app.tunnel = nextState.tunnel ?? {}
}

function renderRemotePanel(app) {
  const state = app.state ?? {}
  const harnessLabel = state.harness?.label || state.harness?.id || 'Harness'
  const form = app.remoteForm ?? (app.remoteForm = buildRemoteForm(app))
  const creds = state.credentials ?? {}
  const tunnel = state.tunnel ?? {}
  const busy = app.remoteBusy === true
  const body = h('div', { class: 'view-pad', style: { paddingBottom: '32px' } })

  const publicHostname = state.config?.remote?.publicHostname ?? ''
  if (state.remoteError) {
    body.appendChild(h('div', { class: 'banner error', text: `远程访问配置无效：${state.remoteError}` }))
  }
  if (state.config?.remote?.enabled) {
    body.appendChild(h('div', { class: 'banner ok' },
      h('div', { text: `远程访问已启用：https://${publicHostname}` }),
      h('div', { text: `cloudflared：${tunnel.phase ?? '?'}${tunnel.connected ? '（已连接 Cloudflare）' : ''}` })))
    const remoteUrl = safeExternalUrl(`https://${publicHostname}`)
    if (remoteUrl !== '') {
      body.appendChild(h('div', { class: 'field' },
        h('a', { href: remoteUrl, target: '_blank', rel: 'noopener noreferrer', text: `打开 https://${publicHostname}` })))
    }
  } else {
    body.appendChild(h('div', { class: 'banner', text: `远程访问未启用。配置后可通过固定公网域名经 Cloudflare Access 登录，在手机上操作本机 ${harnessLabel}。` }))
  }
  if (!app.local) {
    body.appendChild(h('div', { class: 'banner warn', text: '公网访问下设置页为只读。请在电脑上打开本机地址（127.0.0.1）修改远程访问设置。' }))
  }

  body.appendChild(h('div', { class: 'section-title', text: '会话与设备' }))
  const sessionCard = h('div', { class: 'list-card' })
  sessionCard.appendChild(h('div', { class: 'list-row' },
    h('div', { class: 'grow' },
      h('div', { class: 'name', text: '退出当前设备' }),
      h('div', {
        class: 'desc',
        text: app.local ? '清除本机登录状态；重新打开需再次登录。' : '清除本设备登录 Cookie，并跳转到 Cloudflare Access 退出。',
      })),
    h('button', {
      class: 'btn small danger',
      text: '退出',
      onclick: () => confirmLogoutDevice(app),
    })))
  if (app.local) {
    sessionCard.appendChild(h('div', { class: 'list-row' },
      h('div', { class: 'grow' },
        h('div', { class: 'name', text: '吊销所有设备' }),
        h('div', { class: 'desc', text: '立即轮换会话密钥，所有设备（包括当前设备）都需要重新登录。' })),
      h('button', {
        class: 'btn small danger',
        text: '全部吊销',
        onclick: () => confirmRevokeAllSessions(app),
      })))
  }
  body.appendChild(sessionCard)

  if (app.local) {
    body.appendChild(h('div', { class: 'section-title', text: '一键配置 Cloudflare' }))
    body.appendChild(h('div', { class: 'list-card', style: { padding: '12px' } },
      h('div', { class: 'view-pad', style: { padding: '0' } },
        fieldInput('Cloudflare API Token', form.provisionToken, {
          type: 'password',
          placeholder: creds.apiToken ? '已保存，留空则沿用已保存的 Token' : '粘贴 Cloudflare User API Token',
          help: '需要 Zero Trust、Access 应用、Tunnel 与 DNS 编辑权限；Token 只保存在本机凭据存储中。',
          onInput: (value) => { form.provisionToken = value },
        }),
        fieldInput('公网主机名', form.provisionHostname, {
          placeholder: 'remote.example.com',
          help: '可粘贴完整 https:// 地址，会自动取主机名。',
          onInput: (value) => { form.provisionHostname = value },
        }),
        fieldTextarea('允许的身份（可选，每行一个）', form.provisionIdentities, {
          rows: 2,
          placeholder: 'you@example.com\n@example.com\nsub:xxxx',
          help: '留空则使用 Cloudflare 账号邮箱创建 Allow 策略；已有 Access 应用不会修改其策略。',
          onInput: (value) => { form.provisionIdentities = value },
        }),
        h('button', {
          class: 'btn primary block',
          text: '自动配置并启用',
          disabled: busy,
          onclick: () => void provisionRemote(app),
        }),
        h('div', { class: 'help', text: '会依次创建/复用 Access 应用与 Allow 策略、Tunnel 与 ingress、DNS CNAME；成功后立即启用 cloudflared。' }))))

    body.appendChild(h('div', { class: 'section-title', text: '手动设置' }))
    body.appendChild(h('div', { class: 'list-card', style: { padding: '12px' } },
      h('div', { class: 'view-pad', style: { padding: '0' } },
        h('div', { class: 'switch-row' },
          h('label', { text: '启用远程访问' }),
          h('input', {
            type: 'checkbox',
            checked: form.enabled,
            onchange: (event) => { form.enabled = event.target.checked },
          })),
        selectField('Tunnel 模式', [{ value: 'token', label: 'token 模式（控制台 / 一键创建）' }], 'token', () => {}),
        fieldInput('公网主机名', form.publicHostname, {
          placeholder: 'remote.example.com',
          onInput: (value) => { form.publicHostname = value },
        }),
        fieldInput('Cloudflare Zero Trust 团队域', form.teamDomain, {
          placeholder: 'https://your-team.cloudflareaccess.com',
          onInput: (value) => { form.teamDomain = value },
        }),
        fieldInput('Access Application Audience (AUD)', form.audience, {
          placeholder: 'Application Audience Tag',
          onInput: (value) => { form.audience = value },
        }),
        fieldTextarea('允许的身份（可选，每行一个）', form.allowedIdentities, {
          rows: 2,
          onInput: (value) => { form.allowedIdentities = value },
        }),
        fieldInput('Tunnel Token', form.tunnelToken, {
          type: 'password',
          placeholder: creds.tunnelToken ? '已保存，留空则沿用已保存的 Token' : '粘贴 Tunnel Token',
          onInput: (value) => { form.tunnelToken = value },
        }),
        fieldInput('cloudflared 可执行文件（可选）', form.cloudflaredPath, {
          placeholder: '留空则从 PATH 查找',
          onInput: (value) => { form.cloudflaredPath = value },
        }),
        fieldInput(`${harnessLabel} 可执行文件（可选）`, form.harnessBinaryPath, {
          placeholder: '留空则从 PATH 查找',
          onInput: (value) => { form.harnessBinaryPath = value },
        }),
        h('button', {
          class: 'btn primary block',
          text: '保存并应用',
          disabled: busy,
          onclick: () => void saveRemote(app),
        }))))

    body.appendChild(h('div', { class: 'section-title', text: '凭据' }))
    body.appendChild(h('div', { class: 'list-card' },
      h('div', { class: 'list-row' },
        h('div', { class: 'grow' },
          h('div', { class: 'name', text: 'Cloudflare API Token' }),
          h('div', { class: 'desc', text: creds.apiToken ? '已保存（用于同步 Tunnel ingress）' : '未保存' })),
        h('button', {
          class: 'btn small',
          text: '清除',
          disabled: !creds.apiToken || busy,
          onclick: () => confirmSheet(app, {
            title: '清除 Cloudflare API Token',
            message: '清除后将无法在端口变化时自动同步 ingress，重新点击自动配置即可恢复。',
            confirmLabel: '清除',
            onConfirm: () => void clearCredential(app, 'apiToken'),
          }),
        })),
      h('div', { class: 'list-row' },
        h('div', { class: 'grow' },
          h('div', { class: 'name', text: 'Tunnel Token' }),
          h('div', { class: 'desc', text: creds.tunnelToken ? '已保存' : '未保存' })),
        h('button', {
          class: 'btn small',
          text: '清除',
          disabled: !creds.tunnelToken || state.config?.remote?.enabled || busy,
          onclick: () => confirmSheet(app, {
            title: '清除 Tunnel Token',
            message: '清除后 cloudflared 将无法启动，直到重新配置。',
            confirmLabel: '清除',
            onConfirm: () => void clearCredential(app, 'tunnelToken'),
          }),
        }))))
  }
  return body
}

function logoutTarget(value) {
  const safe = safeExternalUrl(value)
  if (safe !== '') return safe
  if (typeof value === 'string' && value.startsWith('/') && !value.startsWith('//')) return value
  return '/'
}

function confirmLogoutDevice(app) {
  confirmSheet(app, {
    title: '退出当前设备',
    message: app.local
      ? '将清除本机登录状态，确定退出吗？'
      : '将清除本设备登录状态并跳转到 Cloudflare Access 退出，确定退出吗？',
    confirmLabel: '退出',
    onConfirm: async () => {
      try {
        const result = await postJson('/api/logout', {})
        window.location.href = logoutTarget(result?.logoutUrl)
      } catch (error) {
        app.toast(`退出失败：${error.message}`, 'error')
      }
    },
  })
}

function confirmRevokeAllSessions(app) {
  confirmSheet(app, {
    title: '吊销所有设备',
    message: '将立即轮换会话密钥，所有设备（包括当前设备）都会被登出并需要重新登录。确定继续吗？',
    confirmLabel: '全部吊销',
    onConfirm: async () => {
      try {
        const result = await postJson('/api/setup/revoke-sessions', {})
        applyServiceState(app, result.state)
        app.remoteForm = buildRemoteForm(app)
        app.pending = new Map()
        app.resetHarnessState?.()
        app.render()
        app.openSheet({
          title: '已吊销所有会话',
          content: h('div', { class: 'banner warn', text: '所有设备（包括当前设备）的会话已失效，需要重新登录。' }),
          actions: [
            { label: '刷新页面', kind: 'primary', onClick: () => window.location.reload() },
            { label: '关闭', onClick: () => app.closeSheet() },
          ],
        })
      } catch (error) {
        app.toast(`吊销会话失败：${error.message}`, 'error')
      }
    },
  })
}

function clockSkewNumber(value) {
  if (value === null || value === undefined) return 30
  if (typeof value === 'string' && value.trim() === '') return 30
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 30
}

async function provisionRemote(app) {
  if (app.remoteBusy === true) return
  const form = app.remoteForm
  const publicHostname = form.provisionHostname.trim()
  if (publicHostname === '') {
    app.toast('请填写公网主机名', 'error')
    return
  }
  app.remoteBusy = true
  app.render()
  try {
    const result = await postJson('/api/setup/provision', {
      apiToken: form.provisionToken,
      publicHostname,
      allowedIdentities: parseIdentities(form.provisionIdentities),
    })
    applyServiceState(app, result.state)
    app.remoteForm = buildRemoteForm(app)
    app.toast('Cloudflare 已配置并启用远程访问')
  } catch (error) {
    app.toast(error.message, 'error')
  } finally {
    app.remoteBusy = false
    app.render()
  }
}

async function saveRemote(app) {
  if (app.remoteBusy === true) return
  const form = app.remoteForm
  app.remoteBusy = true
  app.render()
  try {
    const payload = {
      enabled: form.enabled,
      publicHostname: form.publicHostname,
      teamDomain: form.teamDomain,
      audience: form.audience,
      allowedIdentities: parseIdentities(form.allowedIdentities),
      clockSkewSeconds: clockSkewNumber(form.clockSkewSeconds),
      cloudflaredPath: form.cloudflaredPath,
      harness: { binaryPath: form.harnessBinaryPath },
    }
    if (form.tunnelToken.trim() !== '') payload.tunnelToken = form.tunnelToken
    if (form.apiToken.trim() !== '') payload.apiToken = form.apiToken
    const result = await postJson('/api/setup/save', payload)
    applyServiceState(app, result.state)
    app.remoteForm = buildRemoteForm(app)
    app.toast(result.restartRequired === true
      ? '已保存，端口变更需重启 Easy Remote 生效'
      : (form.enabled ? '已保存并应用' : '远程访问已暂停'))
  } catch (error) {
    app.toast(error.message, 'error')
  } finally {
    app.remoteBusy = false
    app.render()
  }
}

async function clearCredential(app, which) {
  if (app.remoteBusy === true) return
  app.remoteBusy = true
  app.render()
  try {
    const result = await postJson('/api/setup/clear-credential', { which })
    applyServiceState(app, result.state)
    app.remoteForm = buildRemoteForm(app)
    app.toast('已清除凭据')
  } catch (error) {
    app.toast(error.message, 'error')
  } finally {
    app.remoteBusy = false
    app.render()
  }
}

// ---- about & diagnostics panel

function renderAboutPanel(app) {
  stopSettingsPolling(app)
  const state = app.state ?? {}
  const harness = state.harness ?? {}
  const harnessLabel = harness.label || harness.id || 'Harness'
  const body = h('div', { class: 'view-pad', style: { paddingBottom: '32px' } })
  const liveNodes = new Map()
  const liveValue = (key) => {
    if (key === 'harness-status') return `${app.harnessStatus.state ?? '?'}${app.harnessStatus.lastError ? ` · ${app.harnessStatus.lastError}` : ''}`
    if (key === 'subscribed') return String(app.harnessStatus.subscribedThreads ?? 0)
    if (key === 'pending') return String(app.harnessStatus.pendingRequests ?? 0)
    if (key === 'cloudflared') return `${app.tunnel?.phase ?? 'disabled'}${app.tunnel?.lastError ? ` · ${app.tunnel.lastError}` : ''}`
    return ''
  }
  const rows = [
    ['版本', state.version ?? '?'],
    ['状态目录', state.home ?? ''],
    ['访问方式', app.local ? '本机 127.0.0.1（可修改设置）' : '公网 Cloudflare Access（设置只读）'],
    ['当前 Harness', `${harnessLabel}${harness.id ? ` (${harness.id})` : ''}`],
    ['可执行文件', harness.binary || harness.configuredPath || '未找到'],
    ['启动错误', harness.error || '无'],
    ['Harness 状态', '', 'harness-status'],
    ['已订阅会话数', '', 'subscribed'],
    ['待处理请求数', '', 'pending'],
    ['cloudflared', '', 'cloudflared'],
  ]
  const card = h('div', { class: 'list-card' })
  for (const [label, value, key] of rows) {
    const desc = h('div', { class: 'desc', text: key === undefined ? value : liveValue(key) })
    if (key !== undefined) liveNodes.set(key, desc)
    card.appendChild(h('div', { class: 'list-row' },
      h('div', { class: 'grow' },
        h('div', { class: 'name', text: label }),
        desc)))
  }
  body.appendChild(card)
  const refreshAbout = async () => {
    try {
      const next = await getJson('/api/state')
      app.state = { ...app.state, ...next }
      app.harnessStatus = next.harnessStatus ?? app.harnessStatus
      app.tunnel = next.tunnel ?? {}
      app.local = next.local === true
      for (const [key, node] of liveNodes) node.textContent = liveValue(key)
    } catch {
      // Keep previous values when the backend is unreachable.
    }
  }
  body.appendChild(h('div', { class: 'field-row' },
    h('button', {
      class: 'btn',
      text: '刷新状态',
      onclick: async () => {
        await refreshAbout()
        app.render()
      },
    }),
    app.local
      ? h('button', {
        class: 'btn',
        text: `重启 ${harnessLabel}`,
        onclick: () => confirmSheet(app, {
          title: `重启 ${harnessLabel}`,
          message: '正在运行的轮次会中断，重连后自动恢复会话订阅。',
          confirmLabel: '重启',
          kind: 'primary',
          onConfirm: async () => {
            try {
              await postJson('/api/setup/restart-harness', {})
              app.toast(`已请求重启 ${harnessLabel}`)
            } catch (error) {
              app.toast(error.message, 'error')
            }
          },
        }),
      })
      : null))
  body.appendChild(h('div', { class: 'help', text: 'Easy Remote 通过本机编程代理 Harness 工作；公网访问由 Cloudflare Access 保护。' }))
  body.appendChild(h('div', { class: 'section-title', text: '高级：调用 RPC 方法' }))
  const methodInput = h('input', { value: 'model/list', placeholder: '例如 thread/list' })
  const paramsInput = h('textarea', { rows: 4, placeholder: 'JSON 参数，例如 {}' })
  paramsInput.value = '{}'
  const result = h('pre', { class: 'code', text: '' })
  body.appendChild(h('div', { class: 'card' },
    h('div', { class: 'note', text: '直接调用当前 Harness 的 RPC 方法；参数必须是 JSON 对象。仅用于界面未覆盖的高级调试或操作。' }),
    h('div', { class: 'field' }, h('label', { text: 'method' }), methodInput),
    h('div', { class: 'field' }, h('label', { text: 'params' }), paramsInput),
    h('button', {
      class: 'btn primary',
      text: '调用',
      onclick: async () => {
        const method = methodInput.value.trim()
        if (method === '') {
          app.toast('请填写方法名', 'error')
          return
        }
        let params
        try {
          params = JSON.parse(paramsInput.value || '{}')
        } catch {
          app.toast('params 必须是有效 JSON', 'error')
          return
        }
        result.textContent = '调用中…'
        try {
          const response = await rpc(method, params)
          result.textContent = JSON.stringify(response, null, 2)
        } catch (error) {
          result.textContent = `失败：${error.message}`
        }
      },
    }),
    result))
  const poll = async () => {
    if (app.route.view !== 'settings' || app.settingsPanel !== 'about' || !body.isConnected) {
      stopSettingsPolling(app)
      return
    }
    if (document.hidden) return
    await refreshAbout()
  }
  app.aboutPollTimer = window.setInterval(() => void poll(), 4000)
  return body
}
