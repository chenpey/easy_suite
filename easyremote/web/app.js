/**
 * Easy Remote mobile web app: router, multi-thread state cache, live SSE updates,
 * approvals, composer and timeline rendering. Settings/terminal/files live in
 * views.js.
 */
import {
  base64ToBytes,
  connectEvents,
  fetchState,
  onAuthExpired,
  postJson,
  respondServerRequest,
  rpc,
  uploadFile,
} from './api.js'
import {
  appendChildren,
  basename,
  escapeHtml,
  formatDuration,
  formatRelative,
  formatTokens,
  h,
  icon,
  renderDiff,
  renderMarkdown,
  safeExternalUrl,
  stripAnsi,
} from './render.js'
import {
  openNewThreadSheet,
  openThreadMenuSheet,
  openThreadSettingsSheet,
  renderFilesView,
  renderSettingsView,
  renderTerminalView,
  stopSettingsPolling,
  threadStatusLabel,
} from './views.js'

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
  bridge: {},
  tunnel: {},
  pending: new Map(),
  approvalSubmitting: new Set(),
  threads: {
    list: [],
    cursor: null,
    archived: false,
    search: '',
    loading: false,
    loaded: false,
    nextCursor: null,
    pendingReset: false,
    pendingAppend: false,
  },
  threadCache: new Map(),
  currentThreadId: null,
  composer: { text: '', attachments: [], sending: false, steer: true },
  models: null,
  modelProviders: null,
  settingsPanel: 'main',
  settingsCache: {},
  remoteBusy: false,
  terminal: { handle: null, output: '', pending: '', flushQueued: false, running: false, cwd: '', shell: '', busy: false, attaching: false, decoder: null },
  files: { path: '', entries: [], loading: false, open: null, editing: false, editText: '', savedText: '', query: '', results: [], requestToken: 0 },
  renderQueued: false,
  timelineQueued: false,
  itemUpdates: new Set(),
  itemUpdateTimer: undefined,
  itemUpdateLast: 0,
  listRefreshTimer: undefined,
  syncToken: 0,
  bootSync: null,
  bootSyncPending: false,
  bootReadyMerged: false,
  unauthorizedShown: false,
}

const LOCAL_DEBUG_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
if (LOCAL_DEBUG_HOSTS.has(window.location.hostname) && new URLSearchParams(window.location.search).has('debug')) {
  window.__easyremote = app
}

const NOTIFY_STORAGE_KEY = 'easyremote.notifications.enabled'
const NOTIFY_SOUND_KEY = 'easyremote.notifications.sound'

function readFlag(key, fallback = false) {
  try {
    const value = window.localStorage.getItem(key)
    return value === null ? fallback : value === '1'
  } catch {
    return fallback
  }
}

function writeFlag(key, value) {
  try {
    window.localStorage.setItem(key, value === true ? '1' : '0')
  } catch {
    // Private mode or disabled storage: keep the in-memory preference only.
  }
}

app.notifications = {
  supported: () => typeof window.Notification !== 'undefined',
  permission: () => (typeof window.Notification !== 'undefined' ? window.Notification.permission : 'unsupported'),
  enabled: () => readFlag(NOTIFY_STORAGE_KEY, false),
  setEnabled: (value) => writeFlag(NOTIFY_STORAGE_KEY, value),
  sound: () => readFlag(NOTIFY_SOUND_KEY, true),
  setSound: (value) => writeFlag(NOTIFY_SOUND_KEY, value),
  request: () => new Promise((resolve) => {
    if (typeof window.Notification === 'undefined') {
      resolve('unsupported')
      return
    }
    let settled = false
    const finish = (permission) => {
      if (settled) return
      settled = true
      if (permission === 'granted') writeFlag(NOTIFY_STORAGE_KEY, true)
      resolve(permission)
    }
    try {
      const result = window.Notification.requestPermission((permission) => finish(permission))
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        result.then(finish, () => finish(window.Notification.permission))
      }
    } catch {
      finish(window.Notification.permission)
    }
  }),
}

app.hasUnsavedFileEdit = () => app.files.editing === true
  && app.files.open?.kind === 'text'
  && app.files.editText !== app.files.savedText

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

app.toast = toast
app.openSheet = openSheet
app.closeSheet = closeSheet
app.navigate = navigate

// ---------------------------------------------------------------- thread cache

const MAX_CACHED_THREADS = 30

function getCache(threadId) {
  const cache = app.threadCache.get(threadId)
  if (cache !== undefined) {
    app.threadCache.delete(threadId)
    app.threadCache.set(threadId, cache)
  }
  return cache
}

function pinnedThreadIds() {
  const pinned = new Set()
  if (app.currentThreadId !== null && app.currentThreadId !== undefined) pinned.add(app.currentThreadId)
  for (const request of app.pending.values()) {
    const threadId = request.params?.threadId ?? request.params?.conversationId
    if (typeof threadId === 'string' && threadId !== '') pinned.add(threadId)
  }
  return pinned
}

function evictThreadCache() {
  if (app.threadCache.size <= MAX_CACHED_THREADS) return
  const pinned = pinnedThreadIds()
  for (const threadId of app.threadCache.keys()) {
    if (app.threadCache.size <= MAX_CACHED_THREADS) break
    if (pinned.has(threadId)) continue
    app.threadCache.delete(threadId)
  }
}

function ensureCache(threadId) {
  let cache = getCache(threadId)
  if (cache === undefined) {
    cache = {
      threadId,
      thread: null,
      turns: [],
      settings: null,
      diff: '',
      plan: null,
      queue: [],
      usage: null,
      loaded: false,
      loading: false,
      stale: false,
      error: '',
      loadToken: 0,
    }
    app.threadCache.set(threadId, cache)
    evictThreadCache()
  }
  return cache
}

function findItem(cache, itemId) {
  for (const turn of cache.turns) {
    for (const item of turn.items) {
      if (item.id === itemId) return { turn, item }
    }
  }
  return undefined
}

function upsertItem(cache, turnId, item) {
  let turn = cache.turns.find((candidate) => candidate.id === turnId)
  if (turn === undefined) {
    turn = { id: turnId, items: [], status: 'inProgress' }
    cache.turns.push(turn)
  }
  const index = turn.items.findIndex((candidate) => candidate.id === item.id)
  if (index === -1) turn.items.push(item)
  else turn.items[index] = item
}

function upsertTurn(cache, turn) {
  if (turn === null || turn === undefined || typeof turn.id !== 'string') return
  const existing = cache.turns.find((candidate) => candidate.id === turn.id)
  if (existing === undefined) {
    cache.turns.push({ ...turn, items: Array.isArray(turn.items) ? turn.items : [] })
  } else {
    const items = Array.isArray(turn.items) && turn.items.length > 0 ? turn.items : existing.items
    Object.assign(existing, turn, { items })
  }
}

function upsertSummary(thread) {
  if (thread === null || thread === undefined || typeof thread.id !== 'string') return
  const { turns: _turns, ...summary } = thread
  const list = app.threads.list
  const index = list.findIndex((candidate) => candidate.id === summary.id)
  if (index === -1) {
    if (!summary.archived) list.unshift(summary)
  } else {
    list[index] = { ...list[index], ...summary }
  }
}

function applyThreadMeta(cache, thread) {
  if (thread === null || thread === undefined) return
  cache.thread = { ...(cache.thread ?? {}), ...thread }
  upsertSummary(thread)
}

function threadTitle(thread) {
  if (!thread) return '会话'
  if (typeof thread.name === 'string' && thread.name.trim() !== '') return thread.name.trim()
  if (typeof thread.preview === 'string' && thread.preview.trim() !== '') return thread.preview.trim().slice(0, 60)
  return '未命名会话'
}

function activeTurnOf(cache) {
  if (cache === null) return undefined
  for (let index = cache.turns.length - 1; index >= 0; index -= 1) {
    if (cache.turns[index].status === 'inProgress') return cache.turns[index]
  }
  return undefined
}

// ---------------------------------------------------------------- top-level chrome

function connDot() {
  const state = app.sse === 'open' ? '' : app.sse === 'connecting' ? 'connecting' : 'offline'
  return h('span', { class: `conn-dot ${state}`, title: app.sse })
}

function renderTopbar() {
  const parts = []
  const { view } = app.route
  if (view === 'thread') {
    const cache = app.threadCache.get(app.route.threadId)
    const thread = cache?.thread
    parts.push(h('button', { class: 'icon-btn', text: '‹', 'aria-label': '返回', onclick: () => navigate('#/') }))
    const subtitle = thread
      ? `${threadStatusLabel(thread.status)}${thread.cwd ? ` · ${basename(thread.cwd)}` : ''}`
      : ''
    parts.push(h('div', { class: 'title' },
      h('div', { text: threadTitle(thread) }),
      h('div', { class: 'subtitle', text: subtitle })))
    parts.push(connDot())
    parts.push(h('button', {
      class: 'icon-btn',
      text: '⋯',
      'aria-label': '会话操作',
      onclick: () => openThreadMenuSheet(app, app.route.threadId),
    }))
  } else if (view === 'settings' && app.settingsPanel !== 'main') {
    parts.push(h('button', { class: 'icon-btn', text: '‹', onclick: () => backToSettings() }))
    const titles = {
      remote: '远程访问',
      account: '账户',
      models: '模型与提供商',
      config: '配置',
      mcp: 'MCP 服务器',
      skills: '技能',
      plugins: '插件',
      hooks: '钩子',
      projects: '项目',
      about: '关于',
      notifications: '通知与提醒',
      review: '会话 Diff',
      newthread: '新建会话',
    }
    parts.push(h('div', { class: 'title', text: titles[app.settingsPanel] ?? '设置' }))
    parts.push(connDot())
  } else {
    const titles = { threads: 'Easy Remote', terminal: '终端', files: '文件', settings: '设置' }
    parts.push(h('div', { class: 'title' }, h('div', { text: titles[view] ?? 'Easy Remote' })))
    parts.push(connDot())
    if (view === 'threads') {
      parts.push(h('button', {
        class: 'icon-btn',
        text: '⟳',
        'aria-label': '刷新',
        onclick: () => {
          void refreshThreads({ reset: true })
          toast('已刷新会话列表')
        },
      }))
      parts.push(h('button', {
        class: 'icon-btn',
        text: '＋',
        'aria-label': '新建会话',
        onclick: () => openNewThreadSheet(app),
      }))
    }
  }
  topbar.replaceChildren(...parts)
}

function backToSettings() {
  app.settingsPanel = 'main'
  render()
}
app.backToSettings = backToSettings

function renderTabbar() {
  if (app.route.view === 'thread') {
    tabbar.className = 'hidden'
    return
  }
  tabbar.className = ''
  const active = app.route.view
  const tabs = [
    { view: 'threads', label: '会话', icon: 'threads' },
    { view: 'terminal', label: '终端', icon: 'terminal' },
    { view: 'files', label: '文件', icon: 'files' },
    { view: 'settings', label: '设置', icon: 'settings' },
  ]
  tabbar.replaceChildren(...tabs.map((tab) => {
    const button = h('button', {
      class: active === tab.view ? 'active' : '',
      onclick: () => navigate(tab.view === 'threads' ? '#/' : `#/${tab.view}`),
    })
    const iconWrap = h('span', { html: icon(tab.icon) })
    button.appendChild(iconWrap)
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
  if (view !== 'terminal') app.terminalObserver?.disconnect()
  if (view === 'thread') {
    renderThreadView()
  } else if (view === 'terminal') {
    main.replaceChildren(renderTerminalView(app))
  } else if (view === 'files') {
    main.replaceChildren(renderFilesView(app))
  } else if (view === 'settings') {
    main.replaceChildren(renderSettingsView(app))
  } else {
    main.replaceChildren(renderThreadsView())
  }
}

function scheduleChrome() {
  if (app.renderQueued) return
  app.renderQueued = true
  requestAnimationFrame(() => {
    app.renderQueued = false
    renderTopbar()
    renderTabbar()
    if (app.route.view === 'thread') refreshThreadChrome()
  })
}

// ---------------------------------------------------------------- threads list

function renderThreadsView() {
  const container = h('section', { class: 'view' })
  const search = h('input', {
    type: 'search',
    placeholder: '搜索会话…',
    value: app.threads.search,
    oninput: (event) => {
      app.threads.search = event.target.value
      clearTimeout(search._timer)
      search._timer = setTimeout(() => void refreshThreads({ reset: true }), 300)
    },
  })
  const archivedButton = h('button', {
    class: 'btn small',
    text: app.threads.archived ? '返回活跃' : '已归档',
    onclick: () => {
      app.threads.archived = !app.threads.archived
      void refreshThreads({ reset: true })
    },
  })
  container.appendChild(h('div', { class: 'search-row' }, search, archivedButton))

  const pendingAll = [...app.pending.values()]
  if (pendingAll.length > 0 && !app.threads.archived) {
    const area = h('div', { class: 'view-pad' })
    for (const request of pendingAll) area.appendChild(renderApprovalCard(request, app.threadCache.get(request.params?.threadId)))
    container.appendChild(area)
  }

  if (app.bridge.state !== 'ready') {
    container.appendChild(h('div', { class: 'view-pad' }, h('div', {
      class: 'banner warn',
      text: app.bridge.lastError || 'Codex app-server 正在启动或重启，稍候会自动恢复…',
    })))
  }

  const list = h('div', { class: 'thread-list' })
  if (app.threads.list.length === 0) {
    list.appendChild(h('div', {
      class: 'empty',
      text: app.threads.loading ? '加载中…' : app.threads.search !== '' ? '没有匹配的会话' : '还没有会话，点击右上角 ＋ 开始。',
    }))
  }
  for (const thread of app.threads.list) {
    const status = thread.status?.type
    const waiting = status === 'active' && Array.isArray(thread.status.activeFlags)
      && thread.status.activeFlags.some((flag) => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput')
    const row = h('div', {
      class: 'thread-row',
      onclick: () => navigate(`#/thread/${encodeURIComponent(thread.id)}`),
    },
    h('div', { class: 'body' },
      h('div', { class: 'name', text: threadTitle(thread) }),
      h('div', { class: 'meta' },
        status === 'active' ? h('span', { class: 'badge amber' }, h('span', { class: 'spin' }), waiting ? '等待确认' : '运行中') : null,
        status === 'systemError' ? h('span', { class: 'badge red', text: '错误' }) : null,
        h('span', { text: basename(thread.cwd ?? '') }),
        h('span', { text: formatRelative(thread.updatedAt ?? thread.recencyAt) })),
      thread.preview ? h('div', { class: 'preview', text: thread.preview }) : null),
    h('button', {
      class: 'icon-btn menu-btn',
      text: '⋯',
      'aria-label': '会话操作',
      onclick: (event) => {
        event.stopPropagation()
        openThreadMenuSheet(app, thread.id)
      },
    }))
    list.appendChild(row)
  }
  if (app.threads.nextCursor) {
    list.appendChild(h('button', {
      class: 'btn block',
      text: app.threads.loading ? '加载中…' : '加载更多',
      onclick: () => void refreshThreads({ append: true }),
    }))
  }
  container.appendChild(list)
  return container
}

async function refreshThreads({ reset = false, append = false } = {}) {
  if (app.threads.loading) {
    if (reset) app.threads.pendingReset = true
    else if (append) app.threads.pendingAppend = true
    return
  }
  app.threads.loading = true
  try {
    const params = { limit: 30, archived: app.threads.archived ? true : undefined }
    if (app.threads.search.trim() !== '') params.searchTerm = app.threads.search.trim()
    if (append && app.threads.nextCursor) params.cursor = app.threads.nextCursor
    const result = await rpc('thread/list', params)
    if (!app.threads.pendingReset) {
      const threads = Array.isArray(result?.data) ? result.data : []
      if (reset || !append) {
        app.threads.list = threads
      } else {
        const seen = new Set(app.threads.list.map((item) => item.id))
        app.threads.list.push(...threads.filter((item) => !seen.has(item.id)))
      }
      app.threads.nextCursor = result?.nextCursor ?? null
      app.threads.loaded = true
      for (const thread of threads) {
        const cache = app.threadCache.get(thread.id)
        if (cache !== undefined) cache.thread = { ...(cache.thread ?? {}), ...thread }
      }
    }
  } catch (error) {
    if (!app.threads.pendingReset) toast(`加载会话列表失败：${error.message}`, 'error')
  } finally {
    app.threads.loading = false
  }
  const pendingReset = app.threads.pendingReset === true
  if (app.route.view === 'threads' && !pendingReset) render()
  if (pendingReset || app.threads.pendingAppend) {
    app.threads.pendingReset = false
    app.threads.pendingAppend = false
    await refreshThreads(pendingReset ? { reset: true } : { append: true })
  }
}
app.refreshThreads = refreshThreads

function scheduleListRefresh() {
  clearTimeout(app.listRefreshTimer)
  app.listRefreshTimer = setTimeout(() => {
    void refreshThreads({ reset: true })
  }, 700)
}

// ---------------------------------------------------------------- thread view

function renderThreadView() {
  const threadId = app.route.threadId
  if (app.composer.threadId !== threadId) {
    app.composer = { threadId, text: '', attachments: [], sending: false, steer: true }
  }
  const cache = ensureCache(threadId)
  const timeline = h('div', { class: 'timeline', id: 'timeline' })
  const approvalArea = h('div', { id: 'approval-area' })
  const planArea = h('div', { id: 'plan-area' })
  const queueArea = h('div', { id: 'queue-area' })
  const usageArea = h('div', { id: 'usage-area' })

  const textarea = h('textarea', {
    id: 'composer-text',
    rows: 1,
    placeholder: '给 Codex 发消息…',
    value: app.composer.text,
    oninput: (event) => {
      app.composer.text = event.target.value
      autoGrow(event.target)
    },
    onkeydown: (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        void sendFromComposer()
      }
    },
  })
  const attachInput = h('input', {
    type: 'file',
    class: 'attach-input',
    accept: 'image/*,audio/*',
    multiple: true,
    onchange: (event) => {
      const files = [...(event.target.files ?? [])]
      event.target.value = ''
      if (files.length > 0) void attachFiles(files)
    },
  })
  const attachmentsRow = h('div', { class: 'attachments', id: 'composer-attachments' })
  const steerLabel = h('span', { id: 'steer-label' })
  const sendButton = h('button', { class: 'send', 'aria-label': '发送', text: '↑', onclick: () => void sendFromComposer() })
  const interruptButton = h('button', {
    class: 'btn small danger',
    id: 'composer-interrupt',
    text: '停止',
    onclick: () => void interruptTurn(),
  })
  const queueButton = h('button', {
    class: 'btn small',
    id: 'composer-queue',
    text: '排队',
    onclick: () => void queueFromComposer(),
  })
  const attachButton = h('button', {
    class: 'btn small ghost',
    text: '附件',
    onclick: () => attachInput.click(),
  })
  const composerRow = h('div', { class: 'row' }, textarea, sendButton)
  const composer = h('div', { class: 'composer', id: 'composer' },
    attachmentsRow,
    attachInput,
    composerRow,
    h('div', { class: 'send-row' }, attachButton, interruptButton, queueButton, steerLabel))
  const composerWrap = h('div', { class: 'composer-wrap' },
    approvalArea, planArea, queueArea, usageArea, composer)
  const view = h('section', { class: 'view thread-view', id: 'thread-view' }, timeline, composerWrap)
  main.replaceChildren(view)

  renderComposerAttachments()
  autoGrow(textarea)
  refreshTimeline(true)
  refreshThreadChrome()

  if (!cache.loaded && !cache.loading) {
    void syncThread(threadId, { silent: false }).then(() => {
      if (app.route.view === 'thread' && app.currentThreadId === threadId) {
        refreshTimeline(true)
        refreshThreadChrome()
        renderTopbar()
      }
    })
  }
}

function autoGrow(textarea) {
  if (!textarea) return
  textarea.style.height = 'auto'
  textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`
}

function renderComposerAttachments() {
  const row = document.getElementById('composer-attachments')
  if (row === null) return
  row.replaceChildren(...app.composer.attachments.map((attachment, index) => h('span', { class: 'attachment-chip' },
    attachment.kind === 'image'
      ? h('img', { src: fileUrl(attachment.path), alt: attachment.name ?? 'image' })
      : null,
    h('span', { text: attachment.name ?? basename(attachment.path) }),
    h('button', {
      type: 'button',
      text: '×',
      'aria-label': '移除附件',
      onclick: () => {
        app.composer.attachments.splice(index, 1)
        renderComposerAttachments()
      },
    }))))
}

async function attachFiles(files) {
  for (const file of files) {
    try {
      const result = await uploadFile(file)
      app.composer.attachments.push({ path: result.path, kind: result.kind, name: file.name })
    } catch (error) {
      toast(`上传 ${file.name} 失败：${error.message}`, 'error')
    }
  }
  renderComposerAttachments()
}

function fileUrl(path) {
  return `/api/file?path=${encodeURIComponent(path)}`
}

function refreshThreadChrome() {
  const threadId = app.currentThreadId
  const cache = threadId === null ? undefined : app.threadCache.get(threadId)
  const approvalArea = document.getElementById('approval-area')
  const planArea = document.getElementById('plan-area')
  const queueArea = document.getElementById('queue-area')
  const usageArea = document.getElementById('usage-area')
  if (!cache || approvalArea === null) return

  const relevant = [...app.pending.values()].filter((request) => {
    const requestThread = request.params?.threadId ?? request.params?.conversationId
    return requestThread === threadId || requestThread === undefined
  })
  approvalArea.replaceChildren(...relevant.map((request) => renderApprovalCard(request, cache)))

  if (cache.plan && Array.isArray(cache.plan.plan) && cache.plan.plan.length > 0) {
    planArea.replaceChildren(renderPlanPanel(cache.plan))
  } else {
    planArea.replaceChildren()
  }

  if (Array.isArray(cache.queue) && cache.queue.length > 0) {
    queueArea.replaceChildren(h('div', { class: 'queue-row' },
      cache.queue.map((entry, index) => h('span', { class: 'queue-chip' },
        h('span', { text: queuedText(entry), title: '点击编辑排队内容', onclick: () => editQueued(threadId, entry) }),
        index > 0
          ? h('button', {
            type: 'button',
            text: '↑',
            title: '前移',
            'aria-label': '前移排队消息',
            onclick: () => void moveQueued(threadId, index, -1),
          })
          : null,
        h('button', {
          type: 'button',
          text: '▶',
          title: '立即处理',
          'aria-label': '立即处理排队消息',
          onclick: () => void startQueued(threadId, entry.id),
        }),
        h('button', {
          type: 'button',
          text: '×',
          'aria-label': '删除排队消息',
          onclick: () => void deleteQueued(threadId, entry.id),
        })))))
  } else {
    queueArea.replaceChildren()
  }

  if (cache.usage) {
    const total = cache.usage.total ?? {}
    const parts = [
      `输入 ${formatTokens(total.inputTokens ?? 0)}`,
      `输出 ${formatTokens(total.outputTokens ?? 0)}`,
    ]
    if (cache.usage.modelContextWindow) parts.push(`上下文 ${formatTokens(cache.usage.modelContextWindow)}`)
    usageArea.replaceChildren(h('div', { class: 'note', text: parts.join(' · ') }))
  } else {
    usageArea.replaceChildren()
  }

  const active = activeTurnOf(cache)
  const interruptButton = document.getElementById('composer-interrupt')
  const queueButton = document.getElementById('composer-queue')
  const steerLabel = document.getElementById('steer-label')
  const sendButton = document.querySelector('#composer .send')
  if (interruptButton) interruptButton.style.display = active ? '' : 'none'
  if (queueButton) queueButton.style.display = active ? '' : 'none'
  if (steerLabel) steerLabel.textContent = active ? '发送将引导当前轮次' : ''
  if (sendButton) sendButton.disabled = app.composer.sending
}

function renderPlanPanel(plan) {
  const list = h('ul')
  for (const step of plan.plan) {
    const cls = step.status === 'completed' ? 'done' : step.status === 'inProgress' ? 'running' : ''
    list.appendChild(h('li', { class: cls, text: step.step }))
  }
  const details = h('details', { class: 'plan-panel', open: plan.plan.some((step) => step.status === 'inProgress') },
    h('summary', { text: `计划（${plan.plan.filter((step) => step.status === 'completed').length}/${plan.plan.length}）` }),
    plan.explanation ? h('div', { class: 'note', text: plan.explanation }) : null,
    list)
  return details
}

function queuedText(entry) {
  const input = Array.isArray(entry.input) ? entry.input : []
  const text = input.find((part) => part.type === 'text')?.text ?? '（附件）'
  return text.length > 40 ? `${text.slice(0, 40)}…` : text
}

// ---------------------------------------------------------------- timeline

function itemOutput(text) {
  return h('pre', { text: text ?? '' })
}

function renderItem(item, cache) {
  const type = item?.type
  const wrapper = h('div', {
    class: 'item',
    dataset: { itemId: item?.id ?? '', itemType: type ?? '', itemStatus: item?.status ?? '' },
  })
  if (type === 'userMessage') {
    wrapper.className = 'item user'
    const bubble = h('div', { class: 'bubble' })
    for (const part of item.content ?? []) {
      if (part.type === 'text') bubble.appendChild(h('span', { text: part.text ?? '' }))
      else if ((part.type === 'localImage' || part.type === 'image') && typeof part.path === 'string') {
        bubble.appendChild(h('img', { src: fileUrl(part.path), alt: '附件图片', loading: 'lazy' }))
      } else if (part.type === 'localAudio') {
        bubble.appendChild(h('div', { class: 'note', text: `语音：${basename(part.path)}` }))
      } else if (part.type === 'skill' || part.type === 'mention') {
        bubble.appendChild(h('div', { class: 'note', text: `${part.type === 'skill' ? '技能' : '提及'}：${part.name}` }))
      } else if (part.type === 'image' || part.type === 'audio') {
        bubble.appendChild(h('div', { class: 'note', text: `[${part.type}]` }))
      }
    }
    wrapper.appendChild(bubble)
    return wrapper
  }
  if (type === 'agentMessage') {
    wrapper.className = 'item agent'
    wrapper.appendChild(h('div', { class: 'md', html: renderMarkdown(item.text ?? '') }))
    return wrapper
  }
  if (type === 'reasoning') {
    const summary = Array.isArray(item.summary) ? item.summary.filter(Boolean).join('\n\n') : ''
    const content = Array.isArray(item.content) ? item.content.filter(Boolean).join('\n\n') : ''
    const body = [summary, content].filter(Boolean).join('\n\n')
    wrapper.className = 'item note'
    if (body === '') {
      wrapper.appendChild(h('span', { text: '…' }))
      return wrapper
    }
    wrapper.appendChild(h('details', {},
      h('summary', { text: '思考过程' }),
      h('pre', { text: body })))
    return wrapper
  }
  if (type === 'commandExecution') {
    const card = h('div', { class: 'card' })
    const status = item.status ?? ''
    card.appendChild(h('div', { class: 'card-head' },
      statusBadge(status),
      h('span', { class: 'label cmd', text: `$ ${item.command ?? ''}` })))
    if (item.cwd) card.appendChild(h('div', { class: 'note', text: item.cwd }))
    const output = item.aggregatedOutput ?? ''
    if (output !== '') {
      const long = output.length > 1500
      const details = h('details', { open: status === 'inProgress' || !long },
        h('summary', { text: `输出（${output.length} 字符）` }),
        h('pre', { text: output }))
      card.appendChild(details)
    }
    const meta = []
    if (typeof item.exitCode === 'number') meta.push(`exit ${item.exitCode}`)
    if (item.durationMs) meta.push(formatDuration(item.durationMs))
    if (meta.length > 0) card.appendChild(h('div', { class: 'note', text: meta.join(' · ') }))
    wrapper.appendChild(card)
    return wrapper
  }
  if (type === 'fileChange') {
    const card = h('div', { class: 'card' })
    const changes = Array.isArray(item.changes) ? item.changes : []
    card.appendChild(h('div', { class: 'card-head' },
      statusBadge(item.status ?? '', 'file'),
      h('span', { class: 'label', text: `文件变更（${changes.length}）` })))
    const details = h('details', { open: changes.length <= 2 },
      h('summary', { text: '查看修改内容' }))
    for (const change of changes) {
      const kind = typeof change.kind === 'string' ? change.kind : change.kind?.type ?? ''
      details.appendChild(h('div', { class: 'note' },
        h('span', { class: 'badge', text: kind }),
        ' ',
        h('span', { class: 'file-path', text: change.path ?? '' })))
      details.appendChild(h('div', { class: 'copy-wrap', dataset: { copyText: change.diff ?? '' } },
        h('div', { class: 'code-head' },
          h('span', { class: 'code-lang', text: 'diff' }),
          h('button', {
            type: 'button',
            class: 'code-copy',
            dataset: { copy: 'true' },
            'aria-label': '复制 Diff',
            text: '复制',
          })),
        h('pre', { class: 'diff', html: renderDiff(change.diff ?? '') })))
    }
    card.appendChild(details)
    wrapper.appendChild(card)
    return wrapper
  }
  if (type === 'mcpToolCall' || type === 'dynamicToolCall' || type === 'collabAgentToolCall' || type === 'subAgentActivity') {
    const title = type === 'mcpToolCall'
      ? `${item.server ?? 'MCP'} · ${item.tool ?? ''}`
      : type === 'dynamicToolCall'
        ? `工具 · ${item.tool ?? ''}`
        : type === 'subAgentActivity'
          ? `子代理 · ${basename(item.agentPath ?? '')}`
          : '协作工具调用'
    const card = h('div', { class: 'card' })
    card.appendChild(h('div', { class: 'card-head' },
      statusBadge(item.status ?? ''),
      h('span', { class: 'label', text: title })))
    const details = h('details', {},
      h('summary', { text: '参数与结果' }),
      h('pre', { text: JSON.stringify({ arguments: item.arguments, result: item.result, error: item.error, success: item.success, states: item.agentsStates }, null, 2) }))
    card.appendChild(details)
    wrapper.appendChild(card)
    return wrapper
  }
  if (type === 'webSearch') {
    const card = h('div', { class: 'card' })
    card.appendChild(h('div', { class: 'card-head' }, h('span', { class: 'label', text: `搜索：${item.query ?? ''}` })))
    if (item.results) card.appendChild(h('details', {}, h('summary', { text: '搜索结果' }), h('pre', { text: JSON.stringify(item.results, null, 2) })))
    wrapper.appendChild(card)
    return wrapper
  }
  if (type === 'plan') {
    wrapper.className = 'item agent'
    wrapper.appendChild(h('div', { class: 'md', html: renderMarkdown(item.text ?? '') }))
    return wrapper
  }
  if (type === 'contextCompaction') {
    wrapper.className = 'item note'
    wrapper.appendChild(h('div', { class: 'turn-divider', text: '上下文已压缩' }))
    return wrapper
  }
  if (type === 'enteredReviewMode' || type === 'exitedReviewMode') {
    wrapper.className = 'item note'
    wrapper.appendChild(h('div', {
      class: 'turn-divider',
      text: type === 'enteredReviewMode' ? `进入审查：${item.review ?? ''}` : `退出审查：${item.review ?? ''}`,
    }))
    return wrapper
  }
  if (type === 'imageView' || type === 'imageGeneration') {
    const path = item.path ?? item.savedPath ?? item.filePath
    wrapper.className = 'item'
    if (typeof path === 'string') wrapper.appendChild(h('img', { src: fileUrl(path), alt: type, style: { maxWidth: '100%', borderRadius: '10px' } }))
    else wrapper.appendChild(h('div', { class: 'note', text: `[${type}]` }))
    return wrapper
  }
  if (type === 'sleep' || type === 'hookPrompt') {
    wrapper.className = 'item note'
    wrapper.appendChild(h('div', { class: 'turn-divider', text: type === 'sleep' ? '等待中…' : '系统提示' }))
    return wrapper
  }
  wrapper.className = 'item'
  const card = h('div', { class: 'card' })
  card.appendChild(h('div', { class: 'card-head' }, h('span', { class: 'label', text: type ?? '未知条目' })))
  card.appendChild(h('details', {}, h('summary', { text: '详情' }), h('pre', { text: JSON.stringify(item, null, 2) })))
  wrapper.appendChild(card)
  return wrapper
}

function statusBadge(status, kind = 'command') {
  if (status === 'inProgress') return h('span', { class: 'badge amber' }, h('span', { class: 'spin' }), '运行中')
  if (status === 'completed') return h('span', { class: 'badge green', text: '完成' })
  if (status === 'failed') return h('span', { class: 'badge red', text: '失败' })
  if (status === 'declined') return h('span', { class: 'badge red', text: '已拒绝' })
  return h('span', { class: 'badge', text: kind === 'file' ? '变更' : '进行中' })
}

function renderTimelineNodes(cache) {
  const nodes = []
  for (const turn of cache.turns) {
    const turnEl = h('div', { class: 'turn', dataset: { turnId: turn.id } })
    for (const item of turn.items ?? []) turnEl.appendChild(renderItem(item, cache))
    if (turn.error?.message) turnEl.appendChild(h('div', { class: 'error-card', text: turn.error.message }))
    if (turn.status === 'interrupted') turnEl.appendChild(h('div', { class: 'note', text: '已中断' }))
    nodes.push(turnEl)
  }
  if (nodes.length === 0) nodes.push(h('div', { class: 'empty', text: cache.loading ? '加载中…' : '还没有消息，发送第一条指令开始。' }))
  return nodes
}

function refreshTimeline(forceScroll = false) {
  if (app.route.view !== 'thread') return
  const timeline = document.getElementById('timeline')
  const cache = app.threadCache.get(app.currentThreadId)
  if (timeline === null || cache === undefined) return
  const atBottom = forceScroll || timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 140
  const previousTop = timeline.scrollTop
  timeline.replaceChildren(...renderTimelineNodes(cache))
  if (atBottom) timeline.scrollTop = timeline.scrollHeight
  else timeline.scrollTop = previousTop
}

function scheduleTimelineRender() {
  if (app.timelineQueued) return
  app.timelineQueued = true
  requestAnimationFrame(() => {
    app.timelineQueued = false
    refreshTimeline(false)
  })
}

function linearTextOffset(root, node, offset) {
  if (node === null || node === undefined) return null
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let total = 0
  let current = walker.nextNode()
  while (current !== null) {
    if (current === node) return total + Math.min(offset, current.nodeValue.length)
    total += current.nodeValue.length
    current = walker.nextNode()
  }
  return null
}

function selectionAtOffset(root, target) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let total = 0
  let current = walker.nextNode()
  let last = null
  while (current !== null) {
    const length = current.nodeValue.length
    if (target <= total + length) return { node: current, offset: target - total }
    total += length
    last = current
    current = walker.nextNode()
  }
  return last === null ? null : { node: last, offset: last.nodeValue.length }
}

function saveSelection(root) {
  const selection = window.getSelection()
  if (selection === null || selection.rangeCount === 0) return null
  if (!root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return null
  const anchor = linearTextOffset(root, selection.anchorNode, selection.anchorOffset)
  const focus = linearTextOffset(root, selection.focusNode, selection.focusOffset)
  if (anchor === null || focus === null) return null
  return { anchor, focus }
}

function restoreSelection(root, saved) {
  if (saved === null) return
  const selection = window.getSelection()
  if (selection === null) return
  const anchor = selectionAtOffset(root, saved.anchor)
  const focus = selectionAtOffset(root, saved.focus)
  if (anchor === null || focus === null) return
  try {
    selection.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset)
  } catch {
    // Selection restoration is best-effort.
  }
}

function reasoningBody(item) {
  const summary = Array.isArray(item.summary) ? item.summary.filter(Boolean).join('\n\n') : ''
  const content = Array.isArray(item.content) ? item.content.filter(Boolean).join('\n\n') : ''
  return [summary, content].filter(Boolean).join('\n\n')
}

function updateItemInPlace(existing, item) {
  const type = item?.type
  if (existing.dataset.itemType !== type) return false
  if (type === 'agentMessage' || type === 'plan') {
    const md = existing.querySelector('.md')
    if (md === null) return false
    md.innerHTML = renderMarkdown(item.text ?? '')
    return true
  }
  if (type === 'reasoning') {
    const pre = existing.querySelector('details pre')
    const body = reasoningBody(item)
    if (pre === null || body === '') return false
    pre.textContent = body
    return true
  }
  if (type === 'commandExecution') {
    if ((existing.dataset.itemStatus ?? '') !== String(item.status ?? '')) return false
    const details = existing.querySelector('details')
    const pre = details?.querySelector('pre') ?? null
    if (details === null || details === undefined || pre === null) return false
    const output = item.aggregatedOutput ?? ''
    pre.textContent = output
    const summary = details.querySelector('summary')
    if (summary !== null) summary.textContent = `输出（${output.length} 字符）`
    return true
  }
  return false
}

function flushItemUpdates() {
  app.itemUpdateTimer = undefined
  const cache = app.threadCache.get(app.currentThreadId)
  const timeline = document.getElementById('timeline')
  if (cache === undefined || timeline === null || app.route.view !== 'thread') {
    app.itemUpdates.clear()
    return
  }
  const atBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 140
  let mutated = false
  for (const itemId of app.itemUpdates) {
    const found = findItem(cache, itemId)
    if (found === undefined) continue
    const existing = timeline.querySelector(`[data-item-id="${CSS.escape(itemId)}"]`)
    if (existing === null) {
      let turnEl = timeline.querySelector(`[data-turn-id="${CSS.escape(found.turn.id)}"]`)
      if (turnEl === null) {
        turnEl = h('div', { class: 'turn', dataset: { turnId: found.turn.id } })
        timeline.querySelector('.empty')?.remove()
        timeline.appendChild(turnEl)
      }
      turnEl.appendChild(renderItem(found.item, cache))
      mutated = true
      continue
    }
    const savedSelection = saveSelection(existing)
    if (updateItemInPlace(existing, found.item)) {
      restoreSelection(existing, savedSelection)
      mutated = true
      continue
    }
    const openBefore = existing.querySelector('details')?.open
    const next = renderItem(found.item, cache)
    if (openBefore !== undefined) {
      const nextDetails = next.querySelector('details')
      if (nextDetails !== null) nextDetails.open = openBefore
    }
    existing.replaceWith(next)
    restoreSelection(next, savedSelection)
    mutated = true
  }
  app.itemUpdates.clear()
  if (mutated && atBottom) timeline.scrollTop = timeline.scrollHeight
}

function scheduleItemUpdate(itemId) {
  app.itemUpdates.add(itemId)
  if (app.itemUpdateTimer !== undefined) return
  const elapsed = app.itemUpdateLast === 0 ? 100 : performance.now() - app.itemUpdateLast
  const delay = Math.max(0, 100 - elapsed)
  app.itemUpdateTimer = window.setTimeout(() => {
    app.itemUpdateLast = performance.now()
    flushItemUpdates()
  }, delay)
}

// ---------------------------------------------------------------- approvals

const DECISION_LABELS = {
  accept: ['允许', 'primary'],
  acceptForSession: ['本会话允许', ''],
  decline: ['拒绝', 'danger'],
  cancel: ['拒绝并中止', 'danger'],
}

function findApprovalItem(cache, itemId) {
  if (cache === undefined) return undefined
  return findItem(cache, itemId)
}

function renderApprovalCard(request, cache) {
  const { requestId, method, params } = request
  const submitting = app.approvalSubmitting.has(String(requestId))
  const sheet = h('div', { class: 'approval-sheet' })
  const submit = (result) => void respondApproval(requestId, { result })
  const actions = (buttons) => h('div', { class: 'actions' }, buttons.map((button) =>
    h('button', {
      class: `btn small ${button.kind ?? ''}`,
      text: button.label,
      disabled: submitting,
      onclick: button.onClick,
    })))

  if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
    const isLegacy = method === 'execCommandApproval'
    const command = isLegacy ? (Array.isArray(params.command) ? params.command.join(' ') : String(params.command ?? '')) : String(params.command ?? '')
    const kind = params.kind ?? 'command'
    sheet.appendChild(h('div', { class: 'title', text: kind === 'humanCommand' ? '需要人工确认' : '命令执行审批' }))
    sheet.appendChild(h('pre', { class: 'cmd', text: `$ ${command}` }))
    if (params.cwd) sheet.appendChild(h('div', { class: 'why', text: `目录：${params.cwd}` }))
    if (params.reason) sheet.appendChild(h('div', { class: 'why', text: params.reason }))
    if (params.networkApprovalContext) sheet.appendChild(h('div', { class: 'why', text: `网络：${JSON.stringify(params.networkApprovalContext)}` }))
    const decisions = Array.isArray(params.availableDecisions) && params.availableDecisions.length > 0
      ? params.availableDecisions
      : isLegacy
        ? ['approved', 'approved_for_session', 'denied', 'abort']
        : kind === 'humanCommand'
          ? ['accept', 'decline', 'cancel']
          : ['accept', 'acceptForSession', 'decline', 'cancel']
    const LEGACY_LABELS = {
      approved: ['允许', 'primary'],
      approved_for_session: ['本会话允许', ''],
      denied: ['拒绝', 'danger'],
      abort: ['拒绝并中止', 'danger'],
    }
    sheet.appendChild(actions(decisions.map((decision) => {
      if (typeof decision === 'string') {
        const [label, kindClass] = isLegacy ? (LEGACY_LABELS[decision] ?? [decision, '']) : (DECISION_LABELS[decision] ?? [decision, ''])
        return { label, kind: kindClass, onClick: () => submit({ decision }) }
      }
      const label = decision?.acceptWithExecpolicyAmendment !== undefined
        ? '允许并记住规则'
        : decision?.applyNetworkPolicyAmendment !== undefined
          ? '应用网络规则'
          : '允许（附加选项）'
      return { label, kind: 'primary', onClick: () => submit({ decision }) }
    })))
    return sheet
  }

  if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
    sheet.appendChild(h('div', { class: 'title', text: '文件修改审批' }))
    if (params.reason) sheet.appendChild(h('div', { class: 'why', text: params.reason }))
    if (params.grantRoot) sheet.appendChild(h('div', { class: 'why', text: `授权目录：${params.grantRoot}` }))
    if (method === 'applyPatchApproval') {
      const changes = Object.entries(params.fileChanges ?? {})
      for (const [path, change] of changes.slice(0, 4)) {
        sheet.appendChild(h('div', { class: 'file-path', text: path }))
        sheet.appendChild(h('pre', { class: 'diff', html: renderDiff(change?.diff ?? change?.unified_diff ?? '') }))
      }
      sheet.appendChild(actions([
        { label: '允许', kind: 'primary', onClick: () => submit({ decision: 'approved' }) },
        { label: '本会话允许', onClick: () => submit({ decision: 'approved_for_session' }) },
        { label: '拒绝', kind: 'danger', onClick: () => submit({ decision: 'denied' }) },
        { label: '拒绝并中止', kind: 'danger', onClick: () => submit({ decision: 'abort' }) },
      ]))
      return sheet
    }
    const found = findApprovalItem(cache, params.itemId)
    const changes = Array.isArray(found?.item?.changes) ? found.item.changes : []
    for (const change of changes.slice(0, 4)) {
      sheet.appendChild(h('div', { class: 'file-path', text: change.path ?? '' }))
      sheet.appendChild(h('pre', { class: 'diff', html: renderDiff(change.diff ?? '') }))
    }
    sheet.appendChild(actions([
      { label: '允许', kind: 'primary', onClick: () => submit({ decision: 'accept' }) },
      { label: '本会话允许', onClick: () => submit({ decision: 'acceptForSession' }) },
      { label: '拒绝', kind: 'danger', onClick: () => submit({ decision: 'decline' }) },
      { label: '拒绝并中止', kind: 'danger', onClick: () => submit({ decision: 'cancel' }) },
    ]))
    return sheet
  }

  if (method === 'item/permissions/requestApproval') {
    sheet.appendChild(h('div', { class: 'title', text: '额外权限申请' }))
    if (params.reason) sheet.appendChild(h('div', { class: 'why', text: params.reason }))
    if (params.cwd) sheet.appendChild(h('div', { class: 'why', text: `目录：${params.cwd}` }))
    sheet.appendChild(h('pre', { text: JSON.stringify(params.permissions ?? {}, null, 2) }))
    sheet.appendChild(actions([
      { label: '本回合允许', kind: 'primary', onClick: () => submit({ permissions: params.permissions ?? {}, scope: 'turn' }) },
      { label: '本会话允许', onClick: () => submit({ permissions: params.permissions ?? {}, scope: 'session' }) },
      { label: '拒绝', kind: 'danger', onClick: () => submit({ permissions: { fileSystem: null, network: null } }) },
    ]))
    return sheet
  }

  if (method === 'item/tool/requestUserInput') {
    sheet.appendChild(h('div', { class: 'title', text: '需要你的输入' }))
    const questions = Array.isArray(params.questions) ? params.questions : []
    const inputs = new Map()
    for (const question of questions) {
      const select = h('select')
      select.appendChild(h('option', { value: '', text: '请选择…' }))
      for (const option of question.options ?? []) {
        select.appendChild(h('option', { value: option.label ?? option.value ?? '', text: option.label ?? option.value ?? '' }))
      }
      const free = h('input', { type: question.isSecret ? 'password' : 'text', placeholder: '输入答案' })
      const field = h('div', { class: 'field' },
        h('label', { text: `${question.header ?? ''}：${question.question ?? ''}` }),
        question.options && question.options.length > 0 ? h('div', { class: 'field-row' }, select) : null,
        question.isOther || !question.options || question.options.length === 0 ? free : null)
      inputs.set(question.id, { select, free, question })
      sheet.appendChild(field)
    }
    const collect = () => {
      const answers = {}
      for (const [id, entry] of inputs) {
        const value = entry.free?.value?.trim() ?? ''
        const selected = entry.select?.value ?? ''
        const answer = value !== '' ? value : selected
        if (answer !== '') answers[id] = { answers: [answer] }
      }
      return answers
    }
    sheet.appendChild(actions([
      { label: '提交', kind: 'primary', onClick: () => submit({ answers: collect() }) },
      { label: '跳过', kind: 'danger', onClick: () => submit({ answers: {} }) },
    ]))
    return sheet
  }

  if (method === 'mcpServer/elicitation/request') {
    sheet.appendChild(h('div', { class: 'title', text: `MCP 请求：${params.serverName ?? ''}` }))
    if (params.message) sheet.appendChild(h('div', { class: 'why', text: params.message }))
    if (params.description) sheet.appendChild(h('div', { class: 'why', text: params.description }))
    if (params.mode === 'url' && typeof params.url === 'string') {
      const safeUrl = safeExternalUrl(params.url)
      sheet.appendChild(safeUrl !== ''
        ? h('a', { href: safeUrl, target: '_blank', rel: 'noopener noreferrer', text: '打开授权链接' })
        : h('div', { class: 'note', text: '授权链接无效（仅支持 http/https），已阻止打开。' }))
      sheet.appendChild(actions([
        { label: '已完成授权', kind: 'primary', onClick: () => submit({ action: 'accept' }) },
        { label: '拒绝', kind: 'danger', onClick: () => submit({ action: 'decline' }) },
        { label: '取消', onClick: () => submit({ action: 'cancel' }) },
      ]))
      return sheet
    }
    if (params.mode === 'form' && params.requestedSchema?.properties) {
      const fields = new Map()
      const required = new Set(params.requestedSchema.required ?? [])
      for (const [key, schema] of Object.entries(params.requestedSchema.properties)) {
        let control
        if (schema.type === 'boolean') {
          control = h('input', { type: 'checkbox', checked: Boolean(schema.default) })
        } else if (schema.type === 'enum' || Array.isArray(schema.enum)) {
          control = h('select')
          for (const value of schema.enum ?? []) control.appendChild(h('option', { value, text: value }))
        } else if (schema.type === 'number' || schema.type === 'integer') {
          control = h('input', { type: 'number', value: schema.default ?? '' })
        } else {
          control = h('input', { type: 'text', value: schema.default ?? '' })
        }
        fields.set(key, { control, schema })
        sheet.appendChild(h('div', { class: 'field' },
          h('label', { text: `${schema.title ?? key}${required.has(key) ? ' *' : ''}` }),
          control,
          schema.description ? h('div', { class: 'help', text: schema.description }) : null))
      }
      const collect = () => {
        const content = {}
        for (const [key, { control, schema }] of fields) {
          if (schema.type === 'boolean') content[key] = control.checked
          else if (schema.type === 'number' || schema.type === 'integer') {
            if (control.value !== '') content[key] = Number(control.value)
          } else if (control.value !== '') content[key] = control.value
        }
        return content
      }
      sheet.appendChild(actions([
        { label: '提交', kind: 'primary', onClick: () => submit({ action: 'accept', content: collect() }) },
        { label: '拒绝', kind: 'danger', onClick: () => submit({ action: 'decline' }) },
        { label: '取消', onClick: () => submit({ action: 'cancel' }) },
      ]))
      return sheet
    }
    sheet.appendChild(h('pre', { text: JSON.stringify(params, null, 2) }))
    sheet.appendChild(actions([
      { label: '接受', kind: 'primary', onClick: () => submit({ action: 'accept' }) },
      { label: '拒绝', kind: 'danger', onClick: () => submit({ action: 'decline' }) },
      { label: '取消', onClick: () => submit({ action: 'cancel' }) },
    ]))
    return sheet
  }

  sheet.appendChild(h('div', { class: 'title', text: `待处理请求：${method}` }))
  sheet.appendChild(h('pre', { text: JSON.stringify(params ?? {}, null, 2) }))
  sheet.appendChild(actions([
    {
      label: '拒绝',
      kind: 'danger',
      onClick: () => void respondApproval(requestId, { error: { code: -32000, message: '用户拒绝' } }),
    },
  ]))
  return sheet
}

async function respondApproval(requestId, payload) {
  const key = String(requestId)
  if (app.approvalSubmitting.has(key)) return
  app.approvalSubmitting.add(key)
  refreshApprovalChrome()
  try {
    await respondServerRequest(requestId, payload)
    app.pending.delete(key)
  } catch (error) {
    if (error.code === 409 || /不存在|已处理/.test(error.message)) {
      app.pending.delete(key)
    } else {
      toast(`提交审批失败：${error.message}`, 'error')
    }
  } finally {
    app.approvalSubmitting.delete(key)
    refreshApprovalChrome()
  }
}

function refreshApprovalChrome() {
  if (app.route.view === 'thread') refreshThreadChrome()
  else if (app.route.view === 'threads') render()
  renderTabbar()
}

// ---------------------------------------------------------------- composer

function buildInput() {
  const input = []
  const text = app.composer.text
  if (text.trim() !== '') input.push({ type: 'text', text })
  for (const attachment of app.composer.attachments) {
    input.push(attachment.kind === 'image'
      ? { type: 'localImage', path: attachment.path }
      : { type: 'localAudio', path: attachment.path })
  }
  return input
}

function clearComposer() {
  app.composer.text = ''
  app.composer.attachments = []
  const textarea = document.getElementById('composer-text')
  if (textarea) {
    textarea.value = ''
    autoGrow(textarea)
  }
  renderComposerAttachments()
}

async function sendFromComposer() {
  if (app.composer.sending) return
  const threadId = app.currentThreadId
  if (threadId === null) return
  const input = buildInput()
  if (input.length === 0) return
  app.composer.sending = true
  refreshThreadChrome()
  const cache = ensureCache(threadId)
  try {
    const active = activeTurnOf(cache)
    if (active !== undefined) {
      await rpc('turn/steer', { threadId, expectedTurnId: active.id, input })
    } else {
      await rpc('turn/start', { threadId, input })
    }
    clearComposer()
  } catch (error) {
    toast(`发送失败：${error.message}`, 'error')
  } finally {
    app.composer.sending = false
    refreshThreadChrome()
  }
}

async function queueFromComposer() {
  const threadId = app.currentThreadId
  if (threadId === null) return
  const input = buildInput()
  if (input.length === 0) return
  try {
    const added = await rpc('thread/queue/add', { threadId, clientUserMessageId: crypto.randomUUID(), input })
    clearComposer()
    const cache = ensureCache(threadId)
    const result = await rpc('thread/queue/list', { threadId })
    cache.queue = Array.isArray(result?.data) && result.data.length > 0
      ? result.data
      : added?.queuedSubmission !== undefined ? [added.queuedSubmission] : []
    refreshThreadChrome()
  } catch (error) {
    toast(`排队失败：${error.message}`, 'error')
  }
}

async function deleteQueued(threadId, queuedSubmissionId) {
  try {
    await rpc('thread/queue/delete', { threadId, queuedSubmissionId })
    await reloadQueue(threadId)
  } catch (error) {
    toast(`删除排队消息失败：${error.message}`, 'error')
  }
}

async function reloadQueue(threadId) {
  const cache = ensureCache(threadId)
  const result = await rpc('thread/queue/list', { threadId })
  cache.queue = result?.data ?? []
  if (threadId === app.currentThreadId) refreshThreadChrome()
  return cache.queue
}

async function moveQueued(threadId, index, delta) {
  const cache = ensureCache(threadId)
  const ids = (cache.queue ?? []).map((entry) => entry.id)
  const target = index + delta
  if (target < 0 || target >= ids.length) return
  const [moved] = ids.splice(index, 1)
  ids.splice(target, 0, moved)
  try {
    await rpc('thread/queue/reorder', { threadId, queuedSubmissionIds: ids })
    await reloadQueue(threadId)
  } catch (error) {
    toast(`调整队列顺序失败：${error.message}`, 'error')
  }
}

async function startQueued(threadId, queuedSubmissionId) {
  try {
    await rpc('thread/queue/start', { threadId, queuedSubmissionId })
    await reloadQueue(threadId)
  } catch (error) {
    toast(`启动排队消息失败：${error.message}`, 'error')
  }
}

function editQueued(threadId, entry) {
  const input = Array.isArray(entry.input) ? entry.input : []
  const textPart = input.find((part) => part.type === 'text')
  const textarea = h('textarea', { rows: 5 })
  textarea.value = textPart?.text ?? ''
  app.openSheet({
    title: '编辑排队消息',
    content: h('div', { class: 'field' },
      h('label', { text: '文本内容（附件保持不变）' }),
      textarea),
    actions: [
      { label: '取消', onClick: () => app.closeSheet() },
      {
        label: '保存',
        kind: 'primary',
        onClick: async () => {
          const text = textarea.value.trim()
          if (text === '') {
            toast('内容不能为空', 'error')
            return
          }
          const nextInput = input.map((part) => ({ ...part }))
          const existing = nextInput.find((part) => part.type === 'text')
          if (existing !== undefined) existing.text = text
          else nextInput.unshift({ type: 'text', text })
          app.closeSheet()
          try {
            await rpc('thread/queue/update', {
              threadId,
              queuedSubmissionId: entry.id,
              input: nextInput,
            })
            await reloadQueue(threadId)
          } catch (error) {
            toast(`编辑排队消息失败：${error.message}`, 'error')
          }
        },
      },
    ],
  })
}

async function interruptTurn() {
  const threadId = app.currentThreadId
  if (threadId === null) return
  const cache = ensureCache(threadId)
  const active = activeTurnOf(cache)
  if (active === undefined) return
  try {
    await rpc('turn/interrupt', { threadId, turnId: active.id })
  } catch (error) {
    toast(`中断失败：${error.message}`, 'error')
  }
}

// ---------------------------------------------------------------- thread sync

async function syncThread(threadId, { silent = false } = {}) {
  const cache = ensureCache(threadId)
  cache.loading = true
  const token = (cache.loadToken = (cache.loadToken ?? 0) + 1)
  try {
    let resume
    try {
      resume = await rpc('thread/resume', { threadId, excludeTurns: true })
    } catch {
      resume = undefined
    }
    if (token !== cache.loadToken) return
    if (resume?.thread) applyThreadMeta(cache, resume.thread)
    const read = await rpc('thread/read', { threadId, includeTurns: true })
    if (token !== cache.loadToken) return
    const thread = read?.thread ?? {}
    applyThreadMeta(cache, thread)
    cache.settings = {
      model: resume?.model ?? thread.model,
      modelProvider: resume?.modelProvider,
      reasoningEffort: resume?.reasoningEffort ?? thread.reasoningEffort,
      approvalPolicy: resume?.approvalPolicy,
      sandbox: resume?.sandbox,
      cwd: resume?.cwd ?? thread.cwd,
    }
    cache.turns = Array.isArray(thread.turns)
      ? thread.turns.map((turn) => ({ ...turn, items: Array.isArray(turn.items) ? turn.items : [] }))
      : []
    const queueResult = await rpc('thread/queue/list', { threadId }).catch(() => ({ data: [] }))
    if (token !== cache.loadToken) return
    cache.queue = queueResult?.data ?? []
    cache.loaded = true
    cache.stale = false
    cache.error = ''
    if (threadId === app.currentThreadId) renderTopbar()
  } catch (error) {
    cache.error = error.message
    if (!silent) toast(`加载会话失败：${error.message}`, 'error')
  } finally {
    if (token === cache.loadToken) cache.loading = false
  }
}

// ---------------------------------------------------------------- notifications

const ORIGINAL_TITLE = document.title
let titleFlashTimer
let audioContext = null

function ensureAudioContext() {
  const AudioCtor = window.AudioContext || window.webkitAudioContext
  if (AudioCtor === undefined) return null
  if (audioContext === null) {
    try {
      audioContext = new AudioCtor()
    } catch {
      return null
    }
  }
  if (audioContext.state === 'suspended') void audioContext.resume().catch(() => undefined)
  return audioContext
}

function beep() {
  const context = ensureAudioContext()
  if (context === null) return
  try {
    const oscillator = context.createOscillator()
    const gain = context.createGain()
    oscillator.type = 'sine'
    oscillator.frequency.value = 880
    gain.gain.setValueAtTime(0.0001, context.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.08, context.currentTime + 0.01)
    gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.26)
    oscillator.connect(gain)
    gain.connect(context.destination)
    oscillator.start()
    oscillator.stop(context.currentTime + 0.27)
  } catch {
    // Audio is best-effort and may be blocked by autoplay policies.
  }
}

function flashDocumentTitle(message) {
  if (!document.hidden || titleFlashTimer !== undefined) return
  let alertVisible = true
  document.title = `● ${message}`
  titleFlashTimer = window.setInterval(() => {
    alertVisible = !alertVisible
    document.title = alertVisible ? `● ${message} · ${ORIGINAL_TITLE}` : ORIGINAL_TITLE
  }, 1200)
}

function restoreDocumentTitle() {
  if (titleFlashTimer !== undefined) {
    window.clearInterval(titleFlashTimer)
    titleFlashTimer = undefined
  }
  document.title = ORIGINAL_TITLE
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) restoreDocumentTitle()
})

document.addEventListener('pointerdown', () => {
  if (app.notifications.sound()) ensureAudioContext()
}, { once: true })

function threadLabel(threadId) {
  const cache = typeof threadId === 'string' ? app.threadCache.get(threadId) : undefined
  const thread = cache?.thread ?? app.threads.list.find((item) => item.id === threadId)
  return thread ? threadTitle(thread) : 'Easy Remote'
}

function showSystemNotification(title, options = {}) {
  if (!app.notifications.enabled()) return
  if (app.notifications.permission() === 'granted') {
    try {
      const notification = new window.Notification(title, { icon: '/icon.svg', ...options })
      notification.onclick = () => {
        window.focus()
        notification.close()
      }
    } catch {
      // Some browsers reject constructing notifications (e.g. Android Chrome).
    }
  }
  if (app.notifications.sound()) beep()
  if (document.hidden) flashDocumentTitle(title)
}

function describeApprovalRequest(request) {
  const params = request?.params ?? {}
  if (typeof params.command === 'string' && params.command !== '') return `命令：${params.command.slice(0, 120)}`
  if (Array.isArray(params.command) && params.command.length > 0) return `命令：${params.command.join(' ').slice(0, 120)}`
  if (typeof params.reason === 'string' && params.reason !== '') return params.reason.slice(0, 120)
  return request?.method ?? '有待处理请求'
}

function notifyApprovalRequest(request) {
  const threadId = request?.params?.threadId ?? request?.params?.conversationId
  showSystemNotification(`需要确认 · ${threadLabel(threadId)}`, {
    body: describeApprovalRequest(request),
    tag: `approval-${request?.requestId ?? ''}`,
  })
}

function notifyTurnCompleted(threadId) {
  if (!app.notifications.enabled()) return
  if (!document.hidden && threadId === app.currentThreadId) return
  const cache = typeof threadId === 'string' ? app.threadCache.get(threadId) : undefined
  const preview = typeof cache?.thread?.preview === 'string' ? cache.thread.preview.slice(0, 120) : ''
  showSystemNotification(`任务已完成 · ${threadLabel(threadId)}`, {
    body: preview || '当前轮次已完成',
    tag: `turn-${threadId ?? ''}`,
  })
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
  app.bridge = data.bridge ?? app.bridge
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
            await syncThread(app.currentThreadId, { silent: true })
          }
          refreshTimeline(false)
          refreshThreadChrome()
          renderTopbar()
        } else if (app.route.view === 'threads') {
          if (!app.threads.loaded) await refreshThreads({ reset: true })
          else render()
        }
        scheduleChrome()
      })
    }
    return
  }
  const token = ++app.syncToken
  void (async () => {
    await refreshThreads({ reset: true })
    if (app.route.view === 'thread' && app.currentThreadId !== null) {
      await syncThread(app.currentThreadId, { silent: true })
      if (token !== app.syncToken) return
      if (app.route.view === 'thread') {
        refreshTimeline(false)
        refreshThreadChrome()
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
    refreshThreadChrome()
  } else if (app.route.view === 'threads') {
    render()
  }
  renderTabbar()
  if (app.route.view === 'thread' && threadId !== undefined && threadId !== app.currentThreadId) {
    toast('其他会话有新的待处理请求，可在会话列表查看')
  }
  notifyApprovalRequest(normalized)
}

function handleServerRequestResolved({ requestId }) {
  app.pending.delete(String(requestId))
  if (app.route.view === 'thread') refreshThreadChrome()
  else if (app.route.view === 'threads') render()
  renderTabbar()
}

function handleBridgeStatus({ bridge }) {
  const wasReady = app.bridge?.ready === true
  app.bridge = bridge ?? app.bridge
  if (!wasReady && app.bridge.ready === true) {
    // Reconnected after an app-server restart: refresh authoritative state.
    const token = ++app.syncToken
    void (async () => {
      await refreshThreads({ reset: true })
      if (app.route.view === 'thread' && app.currentThreadId !== null) {
        await syncThread(app.currentThreadId, { silent: true })
        if (token !== app.syncToken) return
        refreshTimeline(false)
        refreshThreadChrome()
      }
    })()
  }
  scheduleChrome()
}

function touchThread(threadId) {
  const cache = app.threadCache.get(threadId)
  if (cache?.thread) {
    cache.thread.updatedAt = Math.floor(Date.now() / 1000)
    upsertSummary(cache.thread)
  }
}

function updateItemDelta(threadId, itemId) {
  if (threadId !== app.currentThreadId) return
  scheduleItemUpdate(itemId)
}

function marksThreadStale(method) {
  return method.startsWith('turn/') || method.startsWith('item/')
    || method === 'thread/tokenUsage/updated' || method === 'thread/queue/changed'
}

function handleNotification({ method, params }) {
  if (params === null || typeof params !== 'object') return
  if (method === 'process/outputDelta') {
    app.terminalSink?.onDelta?.(params)
    return
  }
  if (method === 'process/exited') {
    app.terminalSink?.onExit?.(params)
    return
  }
  const threadId = params.threadId
  const isNonCurrent = typeof threadId === 'string' && threadId !== app.currentThreadId
  if (isNonCurrent && marksThreadStale(method)) {
    const cache = getCache(threadId)
    if (cache !== undefined) cache.stale = true
  }
  if (method === 'turn/completed') notifyTurnCompleted(threadId)
  if (typeof threadId === 'string' && app.route.view === 'thread' && threadId !== app.currentThreadId) {
    // Keep non-visible threads minimally up to date for status badges.
    const cache = getCache(threadId)
    const summary = app.threads.list.find((item) => item.id === threadId)
    if (method === 'thread/status/changed' && params.status) {
      if (cache !== undefined && cache.thread !== null) cache.thread.status = params.status
      if (summary !== undefined) summary.status = params.status
      if (cache !== undefined && cache.thread !== null) upsertSummary({ ...cache.thread })
    } else if (method === 'thread/name/updated') {
      if (cache !== undefined && cache.thread !== null) cache.thread.name = params.threadName ?? ''
      if (summary !== undefined) summary.name = params.threadName ?? ''
      if (cache !== undefined && cache.thread !== null) upsertSummary(cache.thread)
    }
    if (method === 'thread/deleted') {
      app.threads.list = app.threads.list.filter((item) => item.id !== threadId)
      app.threadCache.delete(threadId)
    } else if (method === 'thread/archived') {
      app.threads.list = app.threads.list.filter((item) => item.id !== threadId)
    }
    return
  }

  switch (method) {
    case 'turn/started': {
      const cache = app.threadCache.get(threadId)
      if (cache !== undefined) {
        upsertTurn(cache, params.turn)
        if (cache.thread) {
          cache.thread.status = { type: 'active', activeFlags: [] }
          upsertSummary(cache.thread)
        }
        touchThread(threadId)
        scheduleTimelineRender()
        refreshThreadChrome()
        scheduleListRefresh()
      }
      break
    }
    case 'turn/completed': {
      const cache = app.threadCache.get(threadId)
      if (cache !== undefined) {
        upsertTurn(cache, params.turn)
        scheduleTimelineRender()
        refreshThreadChrome()
        scheduleListRefresh()
      }
      break
    }
    case 'item/started':
    case 'item/completed': {
      const cache = app.threadCache.get(threadId)
      if (cache !== undefined && params.item) {
        upsertItem(cache, params.turnId, params.item)
        if (threadId === app.currentThreadId) scheduleItemUpdate(params.item.id)
        else scheduleTimelineRender()
        refreshThreadChrome()
      }
      break
    }
    case 'item/agentMessage/delta': {
      const cache = app.threadCache.get(threadId)
      if (cache === undefined) break
      const found = findItem(cache, params.itemId)
      if (found === undefined) {
        upsertItem(cache, params.turnId, { id: params.itemId, type: 'agentMessage', text: params.delta ?? '' })
      } else {
        found.item.text = (found.item.text ?? '') + (params.delta ?? '')
      }
      updateItemDelta(threadId, params.itemId)
      break
    }
    case 'item/reasoning/summaryPartAdded': {
      const cache = app.threadCache.get(threadId)
      if (cache === undefined) break
      let found = findItem(cache, params.itemId)
      if (found === undefined) {
        upsertItem(cache, params.turnId, { id: params.itemId, type: 'reasoning', summary: [], content: [] })
        found = findItem(cache, params.itemId)
      }
      if (found !== undefined) {
        if (!Array.isArray(found.item.summary)) found.item.summary = []
        while (found.item.summary.length <= params.summaryIndex) found.item.summary.push('')
      }
      updateItemDelta(threadId, params.itemId)
      break
    }
    case 'item/reasoning/summaryTextDelta': {
      const cache = app.threadCache.get(threadId)
      if (cache === undefined) break
      let found = findItem(cache, params.itemId)
      if (found === undefined) {
        upsertItem(cache, params.turnId, { id: params.itemId, type: 'reasoning', summary: [], content: [] })
        found = findItem(cache, params.itemId)
      }
      if (found !== undefined) {
        if (!Array.isArray(found.item.summary)) found.item.summary = []
        while (found.item.summary.length <= params.summaryIndex) found.item.summary.push('')
        found.item.summary[params.summaryIndex] += params.delta ?? ''
      }
      updateItemDelta(threadId, params.itemId)
      break
    }
    case 'item/reasoning/textDelta': {
      const cache = app.threadCache.get(threadId)
      if (cache === undefined) break
      let found = findItem(cache, params.itemId)
      if (found === undefined) {
        upsertItem(cache, params.turnId, { id: params.itemId, type: 'reasoning', summary: [], content: [] })
        found = findItem(cache, params.itemId)
      }
      if (found !== undefined) {
        if (!Array.isArray(found.item.content)) found.item.content = []
        while (found.item.content.length <= params.contentIndex) found.item.content.push('')
        found.item.content[params.contentIndex] += params.delta ?? ''
      }
      updateItemDelta(threadId, params.itemId)
      break
    }
    case 'item/commandExecution/outputDelta': {
      const cache = app.threadCache.get(threadId)
      if (cache === undefined) break
      let found = findItem(cache, params.itemId)
      if (found === undefined) {
        upsertItem(cache, params.turnId, { id: params.itemId, type: 'commandExecution', command: '', status: 'inProgress', commandActions: [], cwd: '' })
        found = findItem(cache, params.itemId)
      }
      if (found !== undefined) found.item.aggregatedOutput = (found.item.aggregatedOutput ?? '') + (params.delta ?? '')
      updateItemDelta(threadId, params.itemId)
      break
    }
    case 'item/fileChange/patchUpdated': {
      const cache = app.threadCache.get(threadId)
      if (cache === undefined) break
      const found = findItem(cache, params.itemId)
      if (found !== undefined) found.item.changes = params.changes ?? found.item.changes
      updateItemDelta(threadId, params.itemId)
      break
    }
    case 'item/plan/delta': {
      const cache = app.threadCache.get(threadId)
      if (cache === undefined) break
      let found = findItem(cache, params.itemId)
      if (found === undefined) {
        upsertItem(cache, params.turnId, { id: params.itemId, type: 'plan', text: '' })
        found = findItem(cache, params.itemId)
      }
      if (found !== undefined) found.item.text = (found.item.text ?? '') + (params.delta ?? '')
      updateItemDelta(threadId, params.itemId)
      break
    }
    case 'turn/diff/updated': {
      const cache = app.threadCache.get(threadId)
      if (cache !== undefined) cache.diff = params.diff ?? ''
      break
    }
    case 'turn/plan/updated': {
      const cache = app.threadCache.get(threadId)
      if (cache !== undefined) {
        cache.plan = { explanation: params.explanation ?? null, plan: params.plan ?? [] }
        if (threadId === app.currentThreadId) refreshThreadChrome()
      }
      break
    }
    case 'thread/status/changed': {
      const cache = app.threadCache.get(threadId)
      if (cache !== undefined && cache.thread) cache.thread.status = params.status
      const summary = app.threads.list.find((item) => item.id === threadId)
      if (summary !== undefined) summary.status = params.status
      if (threadId === app.currentThreadId) {
        renderTopbar()
        refreshThreadChrome()
        if (params.status?.type !== 'active') scheduleListRefresh()
      } else if (app.route.view === 'threads') {
        render()
      }
      break
    }
    case 'thread/name/updated': {
      const cache = app.threadCache.get(threadId)
      if (cache !== undefined && cache.thread) cache.thread.name = params.threadName ?? ''
      const summary = app.threads.list.find((item) => item.id === threadId)
      if (summary !== undefined) summary.name = params.threadName ?? ''
      if (threadId === app.currentThreadId) renderTopbar()
      if (app.route.view === 'threads') render()
      break
    }
    case 'thread/tokenUsage/updated': {
      const cache = app.threadCache.get(threadId)
      if (cache !== undefined) {
        cache.usage = params.tokenUsage ?? null
        if (threadId === app.currentThreadId) refreshThreadChrome()
      }
      break
    }
    case 'thread/queue/changed': {
      if (threadId !== app.currentThreadId) break
      const cache = app.threadCache.get(threadId)
      if (cache === undefined) break
      void rpc('thread/queue/list', { threadId }).then((result) => {
        cache.queue = result?.data ?? []
        refreshThreadChrome()
      }).catch(() => undefined)
      break
    }
    case 'thread/archived': {
      app.threads.list = app.threads.list.filter((item) => item.id !== threadId)
      if (app.route.view === 'threads') render()
      break
    }
    case 'thread/unarchived': {
      scheduleListRefresh()
      break
    }
    case 'thread/deleted': {
      app.threads.list = app.threads.list.filter((item) => item.id !== threadId)
      app.threadCache.delete(threadId)
      if (app.currentThreadId === threadId) navigate('#/')
      else if (app.route.view === 'threads') render()
      break
    }
    case 'thread/started': {
      if (params.thread) {
        upsertSummary(params.thread)
        if (app.route.view === 'threads') render()
      }
      break
    }
    case 'account/login/completed': {
      if (params.success) toast('Codex 账户已登录')
      else if (params.error) toast(`Codex 登录失败：${params.error}`, 'error')
      delete app.settingsCache.account
      if (app.route.view === 'settings' && app.settingsPanel === 'account') render()
      break
    }
    case 'error': {
      const message = params.error?.message ?? 'Codex 报告了一个错误'
      toast(message, 'error')
      if (app.route.view === 'thread') refreshThreadChrome()
      break
    }
    default:
      break
  }
}

// ---------------------------------------------------------------- thread actions

async function renameThread(threadId, name) {
  const trimmed = name.trim()
  if (trimmed === '') return
  try {
    await rpc('thread/name/set', { threadId, name: trimmed })
    const cache = app.threadCache.get(threadId)
    if (cache?.thread) cache.thread.name = trimmed
    const summary = app.threads.list.find((item) => item.id === threadId)
    if (summary) summary.name = trimmed
    render()
  } catch (error) {
    toast(`重命名失败：${error.message}`, 'error')
  }
}

async function archiveThread(threadId, archive) {
  try {
    await rpc(archive ? 'thread/archive' : 'thread/unarchive', { threadId })
    if (archive && app.currentThreadId === threadId) navigate('#/')
    await refreshThreads({ reset: true })
  } catch (error) {
    toast(`${archive ? '归档' : '取消归档'}失败：${error.message}`, 'error')
  }
}

async function deleteThread(threadId) {
  try {
    await rpc('thread/delete', { threadId })
    app.threadCache.delete(threadId)
    app.threads.list = app.threads.list.filter((item) => item.id !== threadId)
    if (app.currentThreadId === threadId) navigate('#/')
    else render()
  } catch (error) {
    toast(`删除失败：${error.message}`, 'error')
  }
}

async function forkThread(threadId) {
  try {
    const result = await rpc('thread/fork', { threadId })
    const newId = result?.thread?.id
    await refreshThreads({ reset: true })
    if (typeof newId === 'string' && newId !== '') navigate(`#/thread/${encodeURIComponent(newId)}`)
  } catch (error) {
    toast(`分叉失败：${error.message}`, 'error')
  }
}

async function compactThread(threadId) {
  try {
    await rpc('thread/compact/start', { threadId })
    toast('已开始压缩上下文')
  } catch (error) {
    toast(`压缩失败：${error.message}`, 'error')
  }
}

async function startReview(threadId, target) {
  try {
    await rpc('review/start', { threadId, target })
    toast('已开始审查')
    scheduleListRefresh()
  } catch (error) {
    toast(`审查失败：${error.message}`, 'error')
  }
}

async function revertThread(threadId, beforeTurnId) {
  try {
    await rpc('thread/revert', { threadId, beforeTurnId })
    await syncThread(threadId, { silent: true })
    refreshTimeline(true)
    refreshThreadChrome()
    toast('已回滚到该轮次之前')
  } catch (error) {
    toast(`回滚失败：${error.message}`, 'error')
  }
}

async function updateThreadSettings(patch) {
  const threadId = app.currentThreadId
  if (threadId === null) return
  try {
    await rpc('thread/settings/update', { threadId, ...patch })
    const cache = ensureCache(threadId)
    cache.settings = { ...(cache.settings ?? {}), ...patch }
    toast('会话设置已更新')
  } catch (error) {
    toast(`更新会话设置失败：${error.message}`, 'error')
  }
}

async function loadModels(force = false) {
  if (app.models !== null && !force) return app.models
  const result = await rpc('model/list', { includeHidden: true })
  app.models = Array.isArray(result?.data) ? result.data : []
  return app.models
}

async function createThread({ cwd, model, approvalPolicy, sandbox }) {
  const params = { cwd }
  if (model) params.model = model
  if (approvalPolicy) params.approvalPolicy = approvalPolicy
  if (sandbox) params.sandbox = sandbox
  try {
    const result = await rpc('thread/start', params)
    const threadId = result?.thread?.id
    if (typeof threadId !== 'string' || threadId === '') throw new Error('Codex 未返回会话 ID')
    const cache = ensureCache(threadId)
    cache.settings = {
      model: result.model,
      modelProvider: result.modelProvider,
      reasoningEffort: result.reasoningEffort,
      approvalPolicy: result.approvalPolicy,
      sandbox: result.sandbox,
      cwd: result.cwd,
    }
    applyThreadMeta(cache, result.thread)
    cache.turns = Array.isArray(result.thread?.turns) ? result.thread.turns : []
    cache.loaded = true
    closeSheet()
    await refreshThreads({ reset: true })
    navigate(`#/thread/${encodeURIComponent(threadId)}`)
  } catch (error) {
    toast(`创建会话失败：${error.message}`, 'error')
    throw error
  }
}

app.syncThread = syncThread
app.refreshTimeline = refreshTimeline
app.refreshThreadChrome = refreshThreadChrome
app.renameThread = renameThread
app.archiveThread = archiveThread
app.deleteThread = deleteThread
app.forkThread = forkThread
app.compactThread = compactThread
app.startReview = startReview
app.revertThread = revertThread
app.updateThreadSettings = updateThreadSettings
app.loadModels = loadModels
app.createThread = createThread
app.ensureCache = ensureCache
app.findItem = findItem
app.threadTitle = threadTitle
app.render = render
app.openNewThreadSheet = () => openNewThreadSheet(app)
app.openThreadMenu = (threadId) => openThreadMenuSheet(app, threadId)
app.openThreadSettings = () => openThreadSettingsSheet(app, app.currentThreadId)
app.fileUrl = fileUrl
app.scheduleChrome = scheduleChrome
app.renderComposerAttachments = renderComposerAttachments

// ---------------------------------------------------------------- routing / boot

async function bootstrap() {
  onAuthExpired(showUnauthorized)
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined)
  }
  try {
    const state = await fetchState()
    app.state = state
    app.local = state.local === true
    app.bridge = state.bridge ?? {}
    app.tunnel = state.tunnel ?? {}
  } catch (error) {
    if (error?.data?.authExpired === true) {
      showUnauthorized()
      return
    }
    main.replaceChildren(h('div', { class: 'empty', text: `无法连接 Easy Remote：${error.message}` }))
    return
  }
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
        await syncThread(app.currentThreadId, { silent: false })
        if (app.route.view === 'thread') {
          refreshTimeline(true)
          refreshThreadChrome()
          renderTopbar()
        }
      }
      await refreshThreads({ reset: true })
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
    onStatus: handleBridgeStatus,
    onUnauthorized: showUnauthorized,
  })
  render()
  await bootSync
}

function confirmLeaveFiles(nextRoute) {
  if (app.route.view !== 'files' || nextRoute.view === 'files') return true
  if (!app.hasUnsavedFileEdit()) return true
  if (window.confirm('当前文件有未保存的修改，确定离开吗？')) return true
  const restore = `${window.location.pathname}${window.location.search}#/files`
  window.history.replaceState(null, '', restore)
  return false
}

function onRouteChange() {
  const nextRoute = parseHash()
  if (!confirmLeaveFiles(nextRoute)) return
  app.route = nextRoute
  if (app.route.view === 'thread') {
    const previousThreadId = app.currentThreadId
    app.currentThreadId = app.route.threadId
    const cache = ensureCache(app.route.threadId)
    if (previousThreadId !== app.route.threadId) {
      app.composer = { threadId: app.route.threadId, text: '', attachments: [], sending: false, steer: true }
    }
    render()
    if (!cache.loading && (!cache.loaded || cache.stale)) {
      void syncThread(app.route.threadId, { silent: false }).then(() => {
        if (app.route.view === 'thread' && app.route.threadId === app.currentThreadId) {
          refreshTimeline(true)
          refreshThreadChrome()
          renderTopbar()
        }
      })
    }
  } else {
    app.currentThreadId = null
    if (app.route.view === 'settings' && app.settingsPanel !== 'main') app.settingsPanel = 'main'
    render()
    if (app.route.view === 'threads' && !app.threads.loaded) void refreshThreads({ reset: true })
  }
}

window.addEventListener('beforeunload', (event) => {
  if (!app.hasUnsavedFileEdit()) return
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
