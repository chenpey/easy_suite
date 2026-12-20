/**
 * Codex conversation views: thread list, thread timeline with incremental DOM
 * updates, composer, queue management, thread sync/actions, and SSE handlers.
 */
import { rpc, uploadFile } from '../api.js'
import {
  basename,
  formatDuration,
  formatRelative,
  formatTokens,
  h,
  renderDiff,
  renderMarkdown,
} from '../render.js'
import { describeApprovalRequest, renderApprovalCard } from './approvals.js'
import { openNewThreadSheet, openThreadMenuSheet, threadStatusLabel } from './sheets.js'

const MAX_CACHED_THREADS = 30

export function createCodexState() {
  return {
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
    timelineQueued: false,
    itemUpdates: new Set(),
    itemUpdateTimer: undefined,
    itemUpdateLast: 0,
    listRefreshTimer: undefined,
  }
}

export function resetCodexState(app) {
  app.threadCache.clear()
  app.threads = {
    list: [],
    cursor: null,
    archived: false,
    search: '',
    loading: false,
    loaded: false,
    nextCursor: null,
    pendingReset: false,
    pendingAppend: false,
  }
}

// ---------------------------------------------------------------- thread cache

function getCache(app, threadId) {
  const cache = app.threadCache.get(threadId)
  if (cache !== undefined) {
    app.threadCache.delete(threadId)
    app.threadCache.set(threadId, cache)
  }
  return cache
}

function pinnedThreadIds(app) {
  const pinned = new Set()
  if (app.currentThreadId !== null && app.currentThreadId !== undefined) pinned.add(app.currentThreadId)
  for (const request of app.pending.values()) {
    const threadId = request.params?.threadId ?? request.params?.conversationId
    if (typeof threadId === 'string' && threadId !== '') pinned.add(threadId)
  }
  return pinned
}

function evictThreadCache(app) {
  if (app.threadCache.size <= MAX_CACHED_THREADS) return
  const pinned = pinnedThreadIds(app)
  for (const threadId of app.threadCache.keys()) {
    if (app.threadCache.size <= MAX_CACHED_THREADS) break
    if (pinned.has(threadId)) continue
    app.threadCache.delete(threadId)
  }
}

export function ensureCache(app, threadId) {
  let cache = getCache(app, threadId)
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
    evictThreadCache(app)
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

function upsertSummary(app, thread) {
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

function applyThreadMeta(app, cache, thread) {
  if (thread === null || thread === undefined) return
  cache.thread = { ...(cache.thread ?? {}), ...thread }
  upsertSummary(app, thread)
}

export function threadTitle(thread) {
  if (!thread) return '会话'
  if (typeof thread.name === 'string' && thread.name.trim() !== '') return thread.name.trim()
  if (typeof thread.preview === 'string' && thread.preview.trim() !== '') return thread.preview.trim().slice(0, 60)
  return '未命名会话'
}

function threadLabel(app, threadId) {
  const cache = typeof threadId === 'string' ? app.threadCache.get(threadId) : undefined
  const thread = cache?.thread ?? app.threads.list.find((item) => item.id === threadId)
  return thread ? threadTitle(thread) : 'Easy Remote'
}

function activeTurnOf(cache) {
  if (!cache) return undefined
  for (let index = cache.turns.length - 1; index >= 0; index -= 1) {
    if (cache.turns[index].status === 'inProgress') return cache.turns[index]
  }
  return undefined
}

export function notifyApprovalRequest(app, request) {
  const threadId = request?.params?.threadId ?? request?.params?.conversationId
  app.notifications?.show(`需要确认 · ${threadLabel(app, threadId)}`, {
    body: describeApprovalRequest(request),
    tag: `approval-${request?.requestId ?? ''}`,
  })
}

function notifyTurnCompleted(app, threadId) {
  if (!app.notifications?.enabled()) return
  if (!document.hidden && threadId === app.currentThreadId) return
  const cache = typeof threadId === 'string' ? app.threadCache.get(threadId) : undefined
  const preview = typeof cache?.thread?.preview === 'string' ? cache.thread.preview.slice(0, 120) : ''
  app.notifications.show(`任务已完成 · ${threadLabel(app, threadId)}`, {
    body: preview || '当前轮次已完成',
    tag: `turn-${threadId ?? ''}`,
  })
}

// ---------------------------------------------------------------- topbar helpers

export function renderThreadTopbar(app, connDotNode) {
  const cache = app.threadCache.get(app.route.threadId)
  const thread = cache?.thread
  const subtitle = thread
    ? `${threadStatusLabel(thread.status)}${thread.cwd ? ` · ${basename(thread.cwd)}` : ''}`
    : ''
  return [
    h('button', { class: 'icon-btn', text: '‹', 'aria-label': '返回', onclick: () => app.navigate('#/') }),
    h('div', { class: 'title' },
      h('div', { text: threadTitle(thread) }),
      h('div', { class: 'subtitle', text: subtitle })),
    connDotNode,
    h('button', {
      class: 'icon-btn',
      text: '⋯',
      'aria-label': '会话操作',
      onclick: () => openThreadMenuSheet(app, app.route.threadId),
    }),
  ]
}

export function renderThreadsTopbarActions(app) {
  return [
    h('button', {
      class: 'icon-btn',
      text: '⟳',
      'aria-label': '刷新',
      onclick: () => {
        void refreshThreads(app, { reset: true })
        app.toast('已刷新会话列表')
      },
    }),
    h('button', {
      class: 'icon-btn',
      text: '＋',
      'aria-label': '新建会话',
      onclick: () => openNewThreadSheet(app),
    }),
  ]
}

// ---------------------------------------------------------------- threads list

export function renderThreadsView(app) {
  const container = h('section', { class: 'view' })
  const search = h('input', {
    type: 'search',
    placeholder: '搜索会话…',
    value: app.threads.search,
    oninput: (event) => {
      app.threads.search = event.target.value
      clearTimeout(search._timer)
      search._timer = setTimeout(() => void refreshThreads(app, { reset: true }), 300)
    },
  })
  const archivedButton = h('button', {
    class: 'btn small',
    text: app.threads.archived ? '返回活跃' : '已归档',
    onclick: () => {
      app.threads.archived = !app.threads.archived
      void refreshThreads(app, { reset: true })
    },
  })
  container.appendChild(h('div', { class: 'search-row' }, search, archivedButton))

  const pendingAll = [...app.pending.values()]
  if (pendingAll.length > 0 && !app.threads.archived) {
    const area = h('div', { class: 'view-pad' })
    for (const request of pendingAll) {
      area.appendChild(renderApprovalCard(app, request, app.threadCache.get(request.params?.threadId)))
    }
    container.appendChild(area)
  }

  if (app.harnessStatus.state !== 'ready') {
    const label = app.state?.harness?.label || 'Harness'
    container.appendChild(h('div', { class: 'view-pad' }, h('div', {
      class: 'banner warn',
      text: app.harnessStatus.lastError || `${label} 正在启动或重启，稍候会自动恢复…`,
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
      onclick: () => app.navigate(`#/thread/${encodeURIComponent(thread.id)}`),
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
      onclick: () => void refreshThreads(app, { append: true }),
    }))
  }
  container.appendChild(list)
  return container
}

export async function refreshThreads(app, { reset = false, append = false } = {}) {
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
    if (!app.threads.pendingReset) app.toast(`加载会话列表失败：${error.message}`, 'error')
  } finally {
    app.threads.loading = false
  }
  const pendingReset = app.threads.pendingReset === true
  if (app.route.view === 'threads' && !pendingReset) app.render()
  if (pendingReset || app.threads.pendingAppend) {
    app.threads.pendingReset = false
    app.threads.pendingAppend = false
    await refreshThreads(app, pendingReset ? { reset: true } : { append: true })
  }
}

function scheduleListRefresh(app) {
  clearTimeout(app.listRefreshTimer)
  app.listRefreshTimer = setTimeout(() => {
    void refreshThreads(app, { reset: true })
  }, 700)
}

// ---------------------------------------------------------------- thread view

export function renderThreadView(app) {
  const threadId = app.route.threadId
  if (app.composer.threadId !== threadId) {
    app.composer = { threadId, text: '', attachments: [], sending: false, steer: true }
  }
  const cache = ensureCache(app, threadId)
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
        void sendFromComposer(app)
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
      if (files.length > 0) void attachFiles(app, files)
    },
  })
  const attachmentsRow = h('div', { class: 'attachments', id: 'composer-attachments' })
  const steerLabel = h('span', { id: 'steer-label' })
  const sendButton = h('button', { class: 'send', 'aria-label': '发送', text: '↑', onclick: () => void sendFromComposer(app) })
  const interruptButton = h('button', {
    class: 'btn small danger',
    id: 'composer-interrupt',
    text: '停止',
    onclick: () => void interruptTurn(app),
  })
  const queueButton = h('button', {
    class: 'btn small',
    id: 'composer-queue',
    text: '排队',
    onclick: () => void queueFromComposer(app),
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

  setTimeout(() => {
    renderComposerAttachments(app)
    autoGrow(textarea)
    refreshTimeline(app, true)
    refreshThreadChrome(app)
    if (!cache.loaded && !cache.loading) {
      void syncThread(app, threadId, { silent: false }).then(() => {
        if (app.route.view === 'thread' && app.currentThreadId === threadId) {
          refreshTimeline(app, true)
          refreshThreadChrome(app)
          app.renderTopbar()
        }
      })
    }
  }, 0)

  return view
}

function autoGrow(textarea) {
  if (!textarea) return
  textarea.style.height = 'auto'
  textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`
}

function renderComposerAttachments(app) {
  const row = document.getElementById('composer-attachments')
  if (row === null) return
  row.replaceChildren(...app.composer.attachments.map((attachment, index) => h('span', { class: 'attachment-chip' },
    attachment.kind === 'image'
      ? h('img', { src: app.fileUrl(attachment.path), alt: attachment.name ?? 'image' })
      : null,
    h('span', { text: attachment.name ?? basename(attachment.path) }),
    h('button', {
      type: 'button',
      text: '×',
      'aria-label': '移除附件',
      onclick: () => {
        app.composer.attachments.splice(index, 1)
        renderComposerAttachments(app)
      },
    }))))
}

async function attachFiles(app, files) {
  for (const file of files) {
    try {
      const result = await uploadFile(file)
      app.composer.attachments.push({ path: result.path, kind: result.kind, name: file.name })
    } catch (error) {
      app.toast(`上传 ${file.name} 失败：${error.message}`, 'error')
    }
  }
  renderComposerAttachments(app)
}

export function refreshThreadChrome(app) {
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
  approvalArea.replaceChildren(...relevant.map((request) => renderApprovalCard(app, request, cache)))

  if (cache.plan && Array.isArray(cache.plan.plan) && cache.plan.plan.length > 0) {
    planArea.replaceChildren(renderPlanPanel(cache.plan))
  } else {
    planArea.replaceChildren()
  }

  if (Array.isArray(cache.queue) && cache.queue.length > 0) {
    queueArea.replaceChildren(h('div', { class: 'queue-row' },
      cache.queue.map((entry, index) => h('span', { class: 'queue-chip' },
        h('span', { text: queuedText(entry), title: '点击编辑排队内容', onclick: () => editQueued(app, threadId, entry) }),
        index > 0
          ? h('button', {
            type: 'button',
            text: '↑',
            title: '前移',
            'aria-label': '前移排队消息',
            onclick: () => void moveQueued(app, threadId, index, -1),
          })
          : null,
        h('button', {
          type: 'button',
          text: '▶',
          title: '立即处理',
          'aria-label': '立即处理排队消息',
          onclick: () => void startQueued(app, threadId, entry.id),
        }),
        h('button', {
          type: 'button',
          text: '×',
          'aria-label': '删除排队消息',
          onclick: () => void deleteQueued(app, threadId, entry.id),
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
  if (queueButton) queueButton.style.display = active && app.capabilities?.queue !== false ? '' : 'none'
  if (steerLabel) steerLabel.textContent = active ? '发送将引导当前轮次' : ''
  if (sendButton) sendButton.disabled = app.composer.sending
}

function renderPlanPanel(plan) {
  const list = h('ul')
  for (const step of plan.plan) {
    const cls = step.status === 'completed' ? 'done' : step.status === 'inProgress' ? 'running' : ''
    list.appendChild(h('li', { class: cls, text: step.step }))
  }
  return h('details', { class: 'plan-panel', open: plan.plan.some((step) => step.status === 'inProgress') },
    h('summary', { text: `计划（${plan.plan.filter((step) => step.status === 'completed').length}/${plan.plan.length}）` }),
    plan.explanation ? h('div', { class: 'note', text: plan.explanation }) : null,
    list)
}

function queuedText(entry) {
  const input = Array.isArray(entry.input) ? entry.input : []
  const text = input.find((part) => part.type === 'text')?.text ?? '（附件）'
  return text.length > 40 ? `${text.slice(0, 40)}…` : text
}

// ---------------------------------------------------------------- timeline

function renderItem(app, item) {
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
        bubble.appendChild(h('img', { src: app.fileUrl(part.path), alt: '附件图片', loading: 'lazy' }))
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
    const body = reasoningBody(item)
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
      card.appendChild(h('details', { open: status === 'inProgress' || !long },
        h('summary', { text: `输出（${output.length} 字符）` }),
        h('pre', { text: output })))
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
    card.appendChild(h('details', {},
      h('summary', { text: '参数与结果' }),
      h('pre', { text: JSON.stringify({ arguments: item.arguments, result: item.result, error: item.error, success: item.success, states: item.agentsStates }, null, 2) })))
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
    if (typeof path === 'string') wrapper.appendChild(h('img', { src: app.fileUrl(path), alt: type, style: { maxWidth: '100%', borderRadius: '10px' } }))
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

function renderTimelineNodes(app, cache) {
  const nodes = []
  for (const turn of cache.turns) {
    const turnEl = h('div', { class: 'turn', dataset: { turnId: turn.id } })
    for (const item of turn.items ?? []) turnEl.appendChild(renderItem(app, item))
    if (turn.error?.message) turnEl.appendChild(h('div', { class: 'error-card', text: turn.error.message }))
    if (turn.status === 'interrupted') turnEl.appendChild(h('div', { class: 'note', text: '已中断' }))
    nodes.push(turnEl)
  }
  if (nodes.length === 0) nodes.push(h('div', { class: 'empty', text: cache.loading ? '加载中…' : '还没有消息，发送第一条指令开始。' }))
  return nodes
}

export function refreshTimeline(app, forceScroll = false) {
  if (app.route.view !== 'thread') return
  const timeline = document.getElementById('timeline')
  const cache = app.threadCache.get(app.currentThreadId)
  if (timeline === null || cache === undefined) return
  const atBottom = forceScroll || timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 140
  const previousTop = timeline.scrollTop
  timeline.replaceChildren(...renderTimelineNodes(app, cache))
  if (atBottom) timeline.scrollTop = timeline.scrollHeight
  else timeline.scrollTop = previousTop
}

function scheduleTimelineRender(app) {
  if (app.timelineQueued) return
  app.timelineQueued = true
  requestAnimationFrame(() => {
    app.timelineQueued = false
    refreshTimeline(app, false)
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

function flushItemUpdates(app) {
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
      turnEl.appendChild(renderItem(app, found.item))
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
    const next = renderItem(app, found.item)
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

function scheduleItemUpdate(app, itemId) {
  app.itemUpdates.add(itemId)
  if (app.itemUpdateTimer !== undefined) return
  const elapsed = app.itemUpdateLast === 0 ? 100 : performance.now() - app.itemUpdateLast
  const delay = Math.max(0, 100 - elapsed)
  app.itemUpdateTimer = window.setTimeout(() => {
    app.itemUpdateLast = performance.now()
    flushItemUpdates(app)
  }, delay)
}

// ---------------------------------------------------------------- composer & queue

function buildInput(app) {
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

function clearComposer(app) {
  app.composer.text = ''
  app.composer.attachments = []
  const textarea = document.getElementById('composer-text')
  if (textarea) {
    textarea.value = ''
    autoGrow(textarea)
  }
  renderComposerAttachments(app)
}

async function sendFromComposer(app) {
  if (app.composer.sending) return
  const threadId = app.currentThreadId
  if (threadId === null) return
  const input = buildInput(app)
  if (input.length === 0) return
  app.composer.sending = true
  refreshThreadChrome(app)
  const cache = ensureCache(app, threadId)
  try {
    const active = activeTurnOf(cache)
    if (active !== undefined) {
      await rpc('turn/steer', { threadId, expectedTurnId: active.id, input })
    } else {
      await rpc('turn/start', { threadId, input })
    }
    clearComposer(app)
  } catch (error) {
    app.toast(`发送失败：${error.message}`, 'error')
  } finally {
    app.composer.sending = false
    refreshThreadChrome(app)
  }
}

async function queueFromComposer(app) {
  const threadId = app.currentThreadId
  if (threadId === null) return
  const input = buildInput(app)
  if (input.length === 0) return
  try {
    const added = await rpc('thread/queue/add', { threadId, clientUserMessageId: crypto.randomUUID(), input })
    clearComposer(app)
    const cache = ensureCache(app, threadId)
    const result = await rpc('thread/queue/list', { threadId })
    cache.queue = Array.isArray(result?.data) && result.data.length > 0
      ? result.data
      : added?.queuedSubmission !== undefined ? [added.queuedSubmission] : []
    refreshThreadChrome(app)
  } catch (error) {
    app.toast(`排队失败：${error.message}`, 'error')
  }
}

async function reloadQueue(app, threadId) {
  const cache = ensureCache(app, threadId)
  const result = await rpc('thread/queue/list', { threadId })
  cache.queue = result?.data ?? []
  if (threadId === app.currentThreadId) refreshThreadChrome(app)
  return cache.queue
}

async function deleteQueued(app, threadId, queuedSubmissionId) {
  try {
    await rpc('thread/queue/delete', { threadId, queuedSubmissionId })
    await reloadQueue(app, threadId)
  } catch (error) {
    app.toast(`删除排队消息失败：${error.message}`, 'error')
  }
}

async function moveQueued(app, threadId, index, delta) {
  const cache = ensureCache(app, threadId)
  const ids = (cache.queue ?? []).map((entry) => entry.id)
  const target = index + delta
  if (target < 0 || target >= ids.length) return
  const [moved] = ids.splice(index, 1)
  ids.splice(target, 0, moved)
  try {
    await rpc('thread/queue/reorder', { threadId, queuedSubmissionIds: ids })
    await reloadQueue(app, threadId)
  } catch (error) {
    app.toast(`调整队列顺序失败：${error.message}`, 'error')
  }
}

async function startQueued(app, threadId, queuedSubmissionId) {
  try {
    await rpc('thread/queue/start', { threadId, queuedSubmissionId })
    await reloadQueue(app, threadId)
  } catch (error) {
    app.toast(`启动排队消息失败：${error.message}`, 'error')
  }
}

function editQueued(app, threadId, entry) {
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
            app.toast('内容不能为空', 'error')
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
            await reloadQueue(app, threadId)
          } catch (error) {
            app.toast(`编辑排队消息失败：${error.message}`, 'error')
          }
        },
      },
    ],
  })
}

async function interruptTurn(app) {
  const threadId = app.currentThreadId
  if (threadId === null) return
  const cache = ensureCache(app, threadId)
  const active = activeTurnOf(cache)
  if (active === undefined) return
  try {
    await rpc('turn/interrupt', { threadId, turnId: active.id })
  } catch (error) {
    app.toast(`中断失败：${error.message}`, 'error')
  }
}

// ---------------------------------------------------------------- thread sync & actions

export async function syncThread(app, threadId, { silent = false } = {}) {
  const cache = ensureCache(app, threadId)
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
    if (resume?.thread) applyThreadMeta(app, cache, resume.thread)
    const read = await rpc('thread/read', { threadId, includeTurns: true })
    if (token !== cache.loadToken) return
    const thread = read?.thread ?? {}
    applyThreadMeta(app, cache, thread)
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
    if (threadId === app.currentThreadId) app.renderTopbar()
  } catch (error) {
    cache.error = error.message
    if (!silent) app.toast(`加载会话失败：${error.message}`, 'error')
  } finally {
    if (token === cache.loadToken) cache.loading = false
  }
}

function touchThread(app, threadId) {
  const cache = app.threadCache.get(threadId)
  if (cache?.thread) {
    cache.thread.updatedAt = Math.floor(Date.now() / 1000)
    upsertSummary(app, cache.thread)
  }
}

function marksThreadStale(method) {
  return method.startsWith('turn/') || method.startsWith('item/')
    || method === 'thread/tokenUsage/updated' || method === 'thread/queue/changed'
}

export function handleCodexNotification(app, { method, params }) {
  const threadId = params.threadId
  const isNonCurrent = typeof threadId === 'string' && threadId !== app.currentThreadId
  if (isNonCurrent && marksThreadStale(method)) {
    const cache = getCache(app, threadId)
    if (cache !== undefined) cache.stale = true
  }
  if (method === 'turn/completed') notifyTurnCompleted(app, threadId)
  if (typeof threadId === 'string' && app.route.view === 'thread' && threadId !== app.currentThreadId) {
    const cache = getCache(app, threadId)
    const summary = app.threads.list.find((item) => item.id === threadId)
    if (method === 'thread/status/changed' && params.status) {
      if (cache !== undefined && cache.thread !== null) cache.thread.status = params.status
      if (summary !== undefined) summary.status = params.status
      if (cache !== undefined && cache.thread !== null) upsertSummary(app, { ...cache.thread })
    } else if (method === 'thread/name/updated') {
      if (cache !== undefined && cache.thread !== null) cache.thread.name = params.threadName ?? ''
      if (summary !== undefined) summary.name = params.threadName ?? ''
      if (cache !== undefined && cache.thread !== null) upsertSummary(app, cache.thread)
    }
    if (method === 'thread/deleted') {
      app.threads.list = app.threads.list.filter((item) => item.id !== threadId)
      app.threadCache.delete(threadId)
    } else if (method === 'thread/archived') {
      app.threads.list = app.threads.list.filter((item) => item.id !== threadId)
    }
    return
  }

  const updateDelta = (id) => {
    if (threadId === app.currentThreadId) scheduleItemUpdate(app, id)
  }

  switch (method) {
    case 'turn/started': {
      const cache = app.threadCache.get(threadId)
      if (cache !== undefined) {
        upsertTurn(cache, params.turn)
        if (cache.thread) {
          cache.thread.status = { type: 'active', activeFlags: [] }
          upsertSummary(app, cache.thread)
        }
        touchThread(app, threadId)
        scheduleTimelineRender(app)
        refreshThreadChrome(app)
        scheduleListRefresh(app)
      }
      break
    }
    case 'turn/completed': {
      const cache = app.threadCache.get(threadId)
      if (cache !== undefined) {
        upsertTurn(cache, params.turn)
        scheduleTimelineRender(app)
        refreshThreadChrome(app)
        scheduleListRefresh(app)
      }
      break
    }
    case 'item/started':
    case 'item/completed': {
      const cache = app.threadCache.get(threadId)
      if (cache !== undefined && params.item) {
        upsertItem(cache, params.turnId, params.item)
        if (threadId === app.currentThreadId) scheduleItemUpdate(app, params.item.id)
        else scheduleTimelineRender(app)
        refreshThreadChrome(app)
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
      updateDelta(params.itemId)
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
      updateDelta(params.itemId)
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
      updateDelta(params.itemId)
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
      updateDelta(params.itemId)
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
      updateDelta(params.itemId)
      break
    }
    case 'item/fileChange/patchUpdated': {
      const cache = app.threadCache.get(threadId)
      if (cache === undefined) break
      const found = findItem(cache, params.itemId)
      if (found !== undefined) found.item.changes = params.changes ?? found.item.changes
      updateDelta(params.itemId)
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
      updateDelta(params.itemId)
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
        if (threadId === app.currentThreadId) refreshThreadChrome(app)
      }
      break
    }
    case 'thread/status/changed': {
      const cache = app.threadCache.get(threadId)
      if (cache !== undefined && cache.thread) cache.thread.status = params.status
      const summary = app.threads.list.find((item) => item.id === threadId)
      if (summary !== undefined) summary.status = params.status
      if (threadId === app.currentThreadId) {
        app.renderTopbar()
        refreshThreadChrome(app)
        if (params.status?.type !== 'active') scheduleListRefresh(app)
      } else if (app.route.view === 'threads') {
        app.render()
      }
      break
    }
    case 'thread/name/updated': {
      const cache = app.threadCache.get(threadId)
      if (cache !== undefined && cache.thread) cache.thread.name = params.threadName ?? ''
      const summary = app.threads.list.find((item) => item.id === threadId)
      if (summary !== undefined) summary.name = params.threadName ?? ''
      if (threadId === app.currentThreadId) app.renderTopbar()
      if (app.route.view === 'threads') app.render()
      break
    }
    case 'thread/tokenUsage/updated': {
      const cache = app.threadCache.get(threadId)
      if (cache !== undefined) {
        cache.usage = params.tokenUsage ?? null
        if (threadId === app.currentThreadId) refreshThreadChrome(app)
      }
      break
    }
    case 'thread/queue/changed': {
      if (threadId !== app.currentThreadId) break
      const cache = app.threadCache.get(threadId)
      if (cache === undefined) break
      void rpc('thread/queue/list', { threadId }).then((result) => {
        cache.queue = result?.data ?? []
        refreshThreadChrome(app)
      }).catch(() => undefined)
      break
    }
    case 'thread/archived': {
      app.threads.list = app.threads.list.filter((item) => item.id !== threadId)
      if (app.route.view === 'threads') app.render()
      break
    }
    case 'thread/unarchived': {
      scheduleListRefresh(app)
      break
    }
    case 'thread/deleted': {
      app.threads.list = app.threads.list.filter((item) => item.id !== threadId)
      app.threadCache.delete(threadId)
      if (app.currentThreadId === threadId) app.navigate('#/')
      else if (app.route.view === 'threads') app.render()
      break
    }
    case 'thread/started': {
      if (params.thread) {
        upsertSummary(app, params.thread)
        if (app.route.view === 'threads') app.render()
      }
      break
    }
    case 'error': {
      const message = params.error?.message ?? 'Codex 报告了一个错误'
      app.toast(message, 'error')
      if (app.route.view === 'thread') refreshThreadChrome(app)
      break
    }
    default:
      break
  }
}

export function bindCodexActions(app) {
  app.ensureCache = (threadId) => ensureCache(app, threadId)
  app.threadTitle = threadTitle
  app.syncThread = (threadId, options) => syncThread(app, threadId, options)
  app.refreshThreads = (options) => refreshThreads(app, options)
  app.refreshTimeline = (forceScroll) => refreshTimeline(app, forceScroll)
  app.refreshThreadChrome = () => refreshThreadChrome(app)
  app.resetHarnessState = () => resetCodexState(app)

  app.renameThread = async (threadId, name) => {
    const trimmed = name.trim()
    if (trimmed === '') return
    try {
      await rpc('thread/name/set', { threadId, name: trimmed })
      const cache = app.threadCache.get(threadId)
      if (cache?.thread) cache.thread.name = trimmed
      const summary = app.threads.list.find((item) => item.id === threadId)
      if (summary) summary.name = trimmed
      app.render()
    } catch (error) {
      app.toast(`重命名失败：${error.message}`, 'error')
    }
  }

  app.archiveThread = async (threadId, archive) => {
    try {
      await rpc(archive ? 'thread/archive' : 'thread/unarchive', { threadId })
      if (archive && app.currentThreadId === threadId) app.navigate('#/')
      await refreshThreads(app, { reset: true })
    } catch (error) {
      app.toast(`${archive ? '归档' : '取消归档'}失败：${error.message}`, 'error')
    }
  }

  app.deleteThread = async (threadId) => {
    try {
      await rpc('thread/delete', { threadId })
      app.threadCache.delete(threadId)
      app.threads.list = app.threads.list.filter((item) => item.id !== threadId)
      if (app.currentThreadId === threadId) app.navigate('#/')
      else app.render()
    } catch (error) {
      app.toast(`删除失败：${error.message}`, 'error')
    }
  }

  app.forkThread = async (threadId) => {
    try {
      const result = await rpc('thread/fork', { threadId })
      const newId = result?.thread?.id
      await refreshThreads(app, { reset: true })
      if (typeof newId === 'string' && newId !== '') app.navigate(`#/thread/${encodeURIComponent(newId)}`)
    } catch (error) {
      app.toast(`分叉失败：${error.message}`, 'error')
    }
  }

  app.compactThread = async (threadId) => {
    try {
      await rpc('thread/compact/start', { threadId })
      app.toast('已开始压缩上下文')
    } catch (error) {
      app.toast(`压缩失败：${error.message}`, 'error')
    }
  }

  app.startReview = async (threadId, target) => {
    try {
      await rpc('review/start', { threadId, target })
      app.toast('已开始审查')
      scheduleListRefresh(app)
    } catch (error) {
      app.toast(`审查失败：${error.message}`, 'error')
    }
  }

  app.revertThread = async (threadId, beforeTurnId) => {
    try {
      await rpc('thread/revert', { threadId, beforeTurnId })
      await syncThread(app, threadId, { silent: true })
      refreshTimeline(app, true)
      refreshThreadChrome(app)
      app.toast('已回滚到该轮次之前')
    } catch (error) {
      app.toast(`回滚失败：${error.message}`, 'error')
    }
  }

  app.updateThreadSettings = async (threadId, patch) => {
    const targetId = typeof threadId === 'string' ? threadId : app.currentThreadId
    const payload = typeof threadId === 'string' ? patch : threadId
    if (targetId === null || targetId === undefined) return
    try {
      await rpc('thread/settings/update', { threadId: targetId, ...payload })
      const cache = ensureCache(app, targetId)
      cache.settings = { ...(cache.settings ?? {}), ...payload }
      app.toast('会话设置已更新')
    } catch (error) {
      app.toast(`更新会话设置失败：${error.message}`, 'error')
    }
  }

  app.loadModels = async (force = false) => {
    if (app.models !== null && !force) return app.models
    const result = await rpc('model/list', { includeHidden: true })
    app.models = Array.isArray(result?.data) ? result.data : []
    return app.models
  }

  app.createThread = async ({ cwd, model, approvalPolicy, sandbox }) => {
    const params = { cwd }
    if (model) params.model = model
    if (approvalPolicy) params.approvalPolicy = approvalPolicy
    if (sandbox) params.sandbox = sandbox
    try {
      const result = await rpc('thread/start', params)
      const threadId = result?.thread?.id
      if (typeof threadId !== 'string' || threadId === '') throw new Error('Codex 未返回会话 ID')
      const cache = ensureCache(app, threadId)
      cache.settings = {
        model: result.model,
        modelProvider: result.modelProvider,
        reasoningEffort: result.reasoningEffort,
        approvalPolicy: result.approvalPolicy,
        sandbox: result.sandbox,
        cwd: result.cwd,
      }
      applyThreadMeta(app, cache, result.thread)
      cache.turns = Array.isArray(result.thread?.turns) ? result.thread.turns : []
      cache.loaded = true
      app.closeSheet()
      await refreshThreads(app, { reset: true })
      app.navigate(`#/thread/${encodeURIComponent(threadId)}`)
    } catch (error) {
      app.toast(`创建会话失败：${error.message}`, 'error')
      throw error
    }
  }
}
