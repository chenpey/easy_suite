/**
 * Easy Remote mobile web shell: routing, topbar/tabbar chrome, sheet & toast
 * host, SSE lifecycle, and bootstrap. Harness views live under web/<harness>/.
 */
import { connectEvents, fetchState, onAuthExpired } from '../api.js'
import { appendChildren, h, icon } from '../render.js'
import { createNotifications } from './notifications.js'
import { createTerminalState, handleTerminalNotification, renderTerminalView, stopTerminalObserver } from './terminal.js'
import { createFilesState, hasUnsavedFileEdit, renderFilesView } from './files.js'
import { renderSettingsView, SETTINGS_PANEL_TITLES, stopSettingsPolling } from './settings.js'
import {
  bindCodexActions,
  createCodexState,
  ensureCache,
  handleCodexNotification,
  notifyApprovalRequest,
  refreshThreadChrome,
  refreshThreads,
  refreshTimeline,
  renderThreadsTopbarActions,
  renderThreadsView,
  renderThreadTopbar,
  renderThreadView,
  syncThread,
} from '../codex/threads.js'

const main = document.getElementById('main')
const topbar = document.getElementById('topbar')
const tabbar = document.getElementById('tabbar')
const sheetRoot = document.getElementById('sheet-root')
const toastRoot = document.getElementById('toast-root')

const app = {
  state: null,
  local: false,
  route: parseHash(),
  sse: 'connecting',
  harnessStatus: {},
  capabilities: { terminal: true, files: true, diff: true, review: true, revert: true, queue: true },
  tunnel: {},
  pending: new Map(),
  approvalSubmitting: new Set(),
  settingsPanel: 'main',
  remoteBusy: false,
  terminal: createTerminalState(),
  files: createFilesState(),
  notifications: createNotifications(),
  renderQueued: false,
  syncToken: 0,
  bootSync: null,
  bootSyncPending: false,
  bootReadyMerged: false,
  unauthorizedShown: false,
  ...createCodexState(),
}

const LOCAL_DEBUG_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
if (LOCAL_DEBUG_HOSTS.has(window.location.hostname) && new URLSearchParams(window.location.search).has('debug')) {
  window.__easyremote = app
}

function parseHash() {
  const hash = window.location.hash.replace(/^#\/?/, '')
  if (hash.startsWith('thread/')) {
    let id
    try {
      id = decodeURIComponent(hash.slice('thread/'.length))
    } catch {
      return { view: 'threads' }
    }
    return id === '' ? { view: 'threads' } : { view: 'thread', threadId: id }
  }
  if (hash === 'terminal') return { view: 'terminal' }
  if (hash === 'files') return { view: 'files' }
  if (hash === 'settings') return { view: 'settings' }
  return { view: 'threads' }
}

function normalizeRoute(route) {
  if (route.view === 'terminal' && app.capabilities.terminal === false) return { view: 'threads' }
  if (route.view === 'files' && app.capabilities.files === false) return { view: 'threads' }
  return route
}

function replaceHashIfNormalized(raw, normalized) {
  if (raw.view !== normalized.view) {
    const target = `${window.location.pathname}${window.location.search}#/`
    window.history.replaceState(null, '', target)
  }
}

function navigate(hash) {
  if (window.location.hash === hash) {
    onRouteChange()
  } else {
    window.location.hash = hash
  }
}

function toast(message, kind = 'info') {
  const node = h('div', { class: `toast ${kind === 'error' ? 'error' : ''}`, text: message })
  toastRoot.appendChild(node)
  setTimeout(() => node.remove(), kind === 'error' ? 4200 : 2600)
}

function openSheet({ title, content, actions }) {
  const sheet = h('div', { class: 'sheet' })
  if (title) sheet.appendChild(h('h3', { text: title }))
  if (content) appendChildren(sheet, [content])
  if (actions && actions.length > 0) {
    const row = h('div', { class: 'actions' })
    for (const action of actions) {
      row.appendChild(h('button', {
        class: `btn ${action.kind ?? ''}`,
        text: action.label,
        onclick: () => action.onClick?.(sheet),
      }))
    }
    sheet.appendChild(row)
  }
  const backdrop = h('div', {
    class: 'sheet-backdrop',
    onclick: (event) => {
      if (event.target === backdrop) closeSheet()
    },
  }, sheet)
  sheetRoot.replaceChildren(backdrop)
  const firstInput = sheet.querySelector('textarea, input, select')
  if (firstInput) setTimeout(() => firstInput.focus(), 50)
  return sheet
}

function closeSheet() {
  sheetRoot.replaceChildren()
}

function fileUrl(path) {
  return `/api/file?path=${encodeURIComponent(path)}`
}

function connDot() {
  const state = app.sse === 'open' ? '' : app.sse === 'connecting' ? 'connecting' : 'offline'
  return h('span', { class: `conn-dot ${state}`, title: app.sse })
}

function backToSettings() {
  app.settingsPanel = 'main'
  render()
}

function renderTopbar() {
  const { view } = app.route
  if (view === 'thread') {
    topbar.replaceChildren(...renderThreadTopbar(app, connDot()))
    return
  }
  const parts = []
  if (view === 'settings' && app.settingsPanel !== 'main') {
    parts.push(h('button', { class: 'icon-btn', text: '‹', onclick: () => backToSettings() }))
    parts.push(h('div', { class: 'title', text: SETTINGS_PANEL_TITLES[app.settingsPanel] ?? '设置' }))
    parts.push(connDot())
  } else {
    const titles = { threads: 'Easy Remote', terminal: '终端', files: '文件', settings: '设置' }
    parts.push(h('div', { class: 'title' }, h('div', { text: titles[view] ?? 'Easy Remote' })))
    parts.push(connDot())
    if (view === 'threads') parts.push(...renderThreadsTopbarActions(app))
  }
  topbar.replaceChildren(...parts)
}

function renderTabbar() {
  if (app.route.view === 'thread') {
    tabbar.className = 'hidden'
    return
  }
  tabbar.className = ''
  const active = app.route.view
  const tabs = [{ view: 'threads', label: '会话', icon: 'threads' }]
  if (app.capabilities.terminal !== false) tabs.push({ view: 'terminal', label: '终端', icon: 'terminal' })
  if (app.capabilities.files !== false) tabs.push({ view: 'files', label: '文件', icon: 'files' })
  tabs.push({ view: 'settings', label: '设置', icon: 'settings' })

  tabbar.replaceChildren(...tabs.map((tab) => {
    const button = h('button', {
      class: active === tab.view ? 'active' : '',
      onclick: () => navigate(tab.view === 'threads' ? '#/' : `#/${tab.view}`),
    })
    button.appendChild(h('span', { html: icon(tab.icon) }))
    button.appendChild(h('span', { text: tab.label }))
    if (tab.view === 'threads' && app.pending.size > 0) {
      button.appendChild(h('span', { class: 'dot' }))
    }
    return button
  }))
}

function render() {
  renderTopbar()
  renderTabbar()
  const { view } = app.route
  if (view !== 'settings') stopSettingsPolling(app)
  if (view !== 'terminal') stopTerminalObserver(app)
  if (view === 'thread') {
    main.replaceChildren(renderThreadView(app))
  } else if (view === 'terminal' && app.capabilities.terminal !== false) {
    main.replaceChildren(renderTerminalView(app))
  } else if (view === 'files' && app.capabilities.files !== false) {
    main.replaceChildren(renderFilesView(app))
  } else if (view === 'settings') {
    main.replaceChildren(renderSettingsView(app))
  } else {
    main.replaceChildren(renderThreadsView(app))
  }
}

function scheduleChrome() {
  if (app.renderQueued) return
  app.renderQueued = true
  requestAnimationFrame(() => {
    app.renderQueued = false
    renderTopbar()
    renderTabbar()
    if (app.route.view === 'thread') refreshThreadChrome(app)
  })
}

function refreshApprovalChrome() {
  if (app.route.view === 'thread') refreshThreadChrome(app)
  else if (app.route.view === 'threads') render()
  renderTabbar()
}

function showUnauthorized() {
  if (app.unauthorizedShown) return
  app.unauthorizedShown = true
  app.sse = 'offline'
  renderTopbar()
  const notice = h('section', { class: 'view' },
    h('div', { class: 'view-pad' },
      h('div', { class: 'banner warn', text: '登录状态已失效，请刷新页面重新通过 Cloudflare Access 登录。' }),
      h('button', {
        class: 'btn primary',
        text: '刷新页面',
        onclick: () => window.location.reload(),
      })))
  main.replaceChildren(notice)
  tabbar.className = 'hidden'
}

// ---------------------------------------------------------------- SSE events

function handleReady(data) {
  app.sse = 'open'
  app.harnessStatus = data.harness ?? app.harnessStatus
  app.pending = new Map((data.pendingServerRequests ?? []).map((request) => [String(request.requestId), request]))
  scheduleChrome()
  if (app.route.view === 'threads') render()
  if (app.bootReadyMerged !== true || app.bootSyncPending === true) {
    app.bootReadyMerged = true
    const bootSync = app.bootSync
    if (bootSync !== null && bootSync !== undefined) {
      void bootSync.then(async () => {
        if (app.route.view === 'thread' && app.currentThreadId !== null) {
          const cache = app.threadCache.get(app.currentThreadId)
          if (cache !== undefined && !cache.loaded && !cache.loading) {
            await syncThread(app, app.currentThreadId, { silent: true })
          }
          refreshTimeline(app, false)
          refreshThreadChrome(app)
          renderTopbar()
        } else if (app.route.view === 'threads') {
          if (!app.threads.loaded) await refreshThreads(app, { reset: true })
          else render()
        }
        scheduleChrome()
      })
    }
    return
  }
  const token = ++app.syncToken
  void (async () => {
    await refreshThreads(app, { reset: true })
    if (app.route.view === 'thread' && app.currentThreadId !== null) {
      await syncThread(app, app.currentThreadId, { silent: true })
      if (token !== app.syncToken) return
      if (app.route.view === 'thread') {
        refreshTimeline(app, false)
        refreshThreadChrome(app)
        renderTopbar()
      }
    }
  })()
}

function handleServerRequest(request) {
  const normalized = { ...request, requestId: String(request.requestId) }
  app.pending.set(normalized.requestId, normalized)
  const threadId = normalized.params?.threadId ?? normalized.params?.conversationId
  if (app.route.view === 'thread' && (threadId === app.currentThreadId || threadId === undefined)) {
    refreshThreadChrome(app)
  } else if (app.route.view === 'threads') {
    render()
  }
  renderTabbar()
  if (app.route.view === 'thread' && threadId !== undefined && threadId !== app.currentThreadId) {
    toast('其他会话有新的待处理请求，可在会话列表查看')
  }
  notifyApprovalRequest(app, normalized)
}

function handleServerRequestResolved({ requestId }) {
  app.pending.delete(String(requestId))
  refreshApprovalChrome()
}

function handleHarnessStatus({ harness }) {
  const wasReady = app.harnessStatus?.ready === true
  app.harnessStatus = harness ?? app.harnessStatus
  if (!wasReady && app.harnessStatus.ready === true) {
    const token = ++app.syncToken
    void (async () => {
      await refreshThreads(app, { reset: true })
      if (app.route.view === 'thread' && app.currentThreadId !== null) {
        await syncThread(app, app.currentThreadId, { silent: true })
        if (token !== app.syncToken) return
        refreshTimeline(app, false)
        refreshThreadChrome(app)
      }
    })()
  }
  scheduleChrome()
}

function handleNotification({ method, params }) {
  if (params === null || typeof params !== 'object') return
  if (handleTerminalNotification(app, method, params)) return
  handleCodexNotification(app, { method, params })
}

// ---------------------------------------------------------------- app hooks & boot

app.toast = toast
app.openSheet = openSheet
app.closeSheet = closeSheet
app.navigate = navigate
app.fileUrl = fileUrl
app.render = render
app.renderTopbar = renderTopbar
app.scheduleChrome = scheduleChrome
app.refreshApprovalChrome = refreshApprovalChrome
app.backToSettings = backToSettings
bindCodexActions(app)

async function bootstrap() {
  onAuthExpired(showUnauthorized)
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined)
  }
  try {
    const state = await fetchState()
    app.state = state
    app.local = state.local === true
    app.harnessStatus = state.harnessStatus ?? {}
    app.capabilities = state.harness?.capabilities ?? app.capabilities
    app.tunnel = state.tunnel ?? {}
  } catch (error) {
    if (error?.data?.authExpired === true) {
      showUnauthorized()
      return
    }
    main.replaceChildren(h('div', { class: 'empty', text: `无法连接 Easy Remote：${error.message}` }))
    return
  }
  const normalizedBoot = normalizeRoute(app.route)
  replaceHashIfNormalized(app.route, normalizedBoot)
  app.route = normalizedBoot
  if (app.route.view === 'thread') {
    app.currentThreadId = app.route.threadId
    app.composer = { threadId: app.route.threadId, text: '', attachments: [], sending: false, steer: true }
  } else {
    app.currentThreadId = null
  }
  app.bootSyncPending = true
  const bootSync = (async () => {
    try {
      if (app.route.view === 'thread' && app.currentThreadId !== null) {
        await syncThread(app, app.currentThreadId, { silent: false })
        if (app.route.view === 'thread') {
          refreshTimeline(app, true)
          refreshThreadChrome(app)
          renderTopbar()
        }
      }
      await refreshThreads(app, { reset: true })
    } finally {
      app.bootSyncPending = false
    }
  })()
  app.bootSync = bootSync
  connectEvents({
    onConnection: (status) => {
      app.sse = status === 'open' ? 'open' : status === 'connecting' ? 'connecting' : 'reconnecting'
      renderTopbar()
    },
    onReady: handleReady,
    onNotification: handleNotification,
    onServerRequest: handleServerRequest,
    onServerRequestResolved: handleServerRequestResolved,
    onStatus: handleHarnessStatus,
    onUnauthorized: showUnauthorized,
  })
  render()
  await bootSync
}

function confirmLeaveFiles(nextRoute) {
  if (app.route.view !== 'files' || nextRoute.view === 'files') return true
  if (!hasUnsavedFileEdit(app)) return true
  if (window.confirm('当前文件有未保存的修改，确定离开吗？')) return true
  const restore = `${window.location.pathname}${window.location.search}#/files`
  window.history.replaceState(null, '', restore)
  return false
}

function onRouteChange() {
  const rawNext = parseHash()
  const nextRoute = normalizeRoute(rawNext)
  if (!confirmLeaveFiles(nextRoute)) return
  replaceHashIfNormalized(rawNext, nextRoute)
  app.route = nextRoute
  if (app.route.view === 'thread') {
    const previousThreadId = app.currentThreadId
    app.currentThreadId = app.route.threadId
    const cache = ensureCache(app, app.route.threadId)
    if (previousThreadId !== app.route.threadId) {
      app.composer = { threadId: app.route.threadId, text: '', attachments: [], sending: false, steer: true }
    }
    render()
    if (!cache.loading && (!cache.loaded || cache.stale)) {
      void syncThread(app, app.route.threadId, { silent: false }).then(() => {
        if (app.route.view === 'thread' && app.route.threadId === app.currentThreadId) {
          refreshTimeline(app, true)
          refreshThreadChrome(app)
          renderTopbar()
        }
      })
    }
  } else {
    app.currentThreadId = null
    if (app.route.view === 'settings' && app.settingsPanel !== 'main') app.settingsPanel = 'main'
    render()
    if (app.route.view === 'threads' && !app.threads.loaded) void refreshThreads(app, { reset: true })
  }
}

window.addEventListener('beforeunload', (event) => {
  if (!hasUnsavedFileEdit(app)) return
  event.preventDefault()
  event.returnValue = ''
})

async function copyFromButton(button) {
  const host = button.closest('.code-block, .copy-wrap')
  let text = host?.dataset?.copyText
  if (text === undefined) {
    const node = host?.querySelector('pre code') ?? host?.querySelector('pre')
    text = node?.textContent ?? ''
  }
  if (typeof text !== 'string' || text === '') {
    toast('没有可复制的内容', 'error')
    return
  }
  try {
    await navigator.clipboard.writeText(text)
    toast('已复制到剪贴板')
  } catch {
    toast('复制失败，请手动选择文本复制', 'error')
  }
}

document.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target : null
  const button = target?.closest('[data-copy]')
  if (button === null || button === undefined) return
  event.preventDefault()
  void copyFromButton(button)
})

window.addEventListener('hashchange', onRouteChange)
void bootstrap()
