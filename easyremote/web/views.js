/**
 * Non-conversation views and dialogs: new-thread sheet, thread actions, PTY
 * terminal, local file browser/editor and the settings panels (remote access,
 * account, models, config, MCP, skills, plugins, hooks, projects, about).
 */
import { base64ToBytes, bytesToBase64, getJson, postJson, rpc } from './api.js'
import {
  basename,
  formatRelative,
  formatTokens,
  h,
  isAbsolutePath,
  joinPath,
  parentPath,
  renderDiff,
  renderMarkdown,
  safeExternalUrl,
  stripAnsi,
} from './render.js'

export function threadStatusLabel(status) {
  if (status === null || status === undefined) return ''
  if (status.type === 'notLoaded') return ''
  if (status.type === 'idle') return '空闲'
  if (status.type === 'systemError') return '系统错误'
  if (status.type === 'active') {
    const flags = Array.isArray(status.activeFlags) ? status.activeFlags : []
    if (flags.includes('waitingOnApproval')) return '等待审批'
    if (flags.includes('waitingOnUserInput')) return '等待输入'
    return '运行中'
  }
  return ''
}

// ---------------------------------------------------------------- shared sheets

function promptSheet(app, { title, label, value = '', placeholder = '', confirmLabel = '确定', type = 'text', onConfirm }) {
  const input = h('input', { value, placeholder, type, autocomplete: type === 'password' ? 'off' : undefined })
  const submit = () => {
    app.closeSheet()
    void onConfirm(input.value)
  }
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      submit()
    }
  })
  app.openSheet({
    title,
    content: h('div', { class: 'field' }, label ? h('label', { text: label }) : null, input),
    actions: [
      { label: '取消', onClick: () => app.closeSheet() },
      { label: confirmLabel, kind: 'primary', onClick: submit },
    ],
  })
}

function confirmSheet(app, { title, message, confirmLabel = '确定', kind = 'danger', onConfirm }) {
  app.openSheet({
    title,
    content: h('div', { class: 'banner warn', text: message }),
    actions: [
      { label: '取消', onClick: () => app.closeSheet() },
      {
        label: confirmLabel,
        kind,
        onClick: () => {
          app.closeSheet()
          void onConfirm()
        },
      },
    ],
  })
}

function selectField(label, options, value, onchange, help) {
  const select = h('select', { onchange: (event) => onchange?.(event.target.value) })
  for (const option of options) {
    const node = h('option', { value: option.value, text: option.label })
    if (option.value === value) node.selected = true
    select.appendChild(node)
  }
  return h('div', { class: 'field' },
    h('label', { text: label }),
    h('div', { class: 'field-row' }, select),
    help ? h('div', { class: 'help', text: help }) : null)
}

const APPROVAL_POLICIES = [
  { value: 'untrusted', label: 'untrusted（谨慎：每次执行前确认）' },
  { value: 'on-request', label: 'on-request（按需确认）' },
  { value: 'never', label: 'never（不询问）' },
]

const SANDBOX_MODES = [
  { value: 'read-only', label: 'read-only（只读）' },
  { value: 'workspace-write', label: 'workspace-write（工作区可写）' },
  { value: 'danger-full-access', label: 'danger-full-access（完全访问，谨慎）' },
]

function sandboxPolicyForMode(mode) {
  if (mode === 'read-only') return { type: 'readOnly' }
  if (mode === 'workspace-write') return { type: 'workspaceWrite' }
  if (mode === 'danger-full-access') return { type: 'dangerFullAccess' }
  return undefined
}

function sandboxModeForPolicy(policy) {
  if (typeof policy === 'string') return policy
  if (policy?.type === 'readOnly') return 'read-only'
  if (policy?.type === 'workspaceWrite') return 'workspace-write'
  if (policy?.type === 'dangerFullAccess') return 'danger-full-access'
  return ''
}

function defaultCwd(app) {
  const cache = app.currentThreadId === null ? undefined : app.threadCache.get(app.currentThreadId)
  return cache?.settings?.cwd ?? cache?.thread?.cwd ?? app.state?.userHome ?? ''
}

// ---------------------------------------------------------------- new thread

export function openNewThreadSheet(app) {
  const form = {
    cwd: app.lastNewThreadCwd ?? defaultCwd(app),
    model: '',
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
  }
  const cwdInput = h('input', {
    value: form.cwd,
    placeholder: '/Users/you/project',
    oninput: (event) => {
      form.cwd = event.target.value
    },
  })
  const modelSelect = h('select', { onchange: (event) => { form.model = event.target.value } })
  modelSelect.appendChild(h('option', { value: '', text: '默认模型' }))
  const effortHelp = h('div', { class: 'help', text: '会话内可随时调整模型、推理强度、审批策略与沙箱模式。' })
  const content = h('div', { class: 'view-pad', style: { padding: '0' } },
    h('div', { class: 'field' }, h('label', { text: '工作目录（绝对路径）' }), cwdInput),
    h('div', { class: 'field' }, h('label', { text: '模型' }), h('div', { class: 'field-row' }, modelSelect), effortHelp),
    selectField('审批策略', APPROVAL_POLICIES, form.approvalPolicy, (value) => { form.approvalPolicy = value }),
    selectField('沙箱模式', SANDBOX_MODES, form.sandbox, (value) => { form.sandbox = value }))
  app.openSheet({
    title: '新建会话',
    content,
    actions: [
      { label: '取消', onClick: () => app.closeSheet() },
      {
        label: '创建',
        kind: 'primary',
        onClick: async () => {
          const cwd = form.cwd.trim()
          if (!isAbsolutePath(cwd)) {
            app.toast('请填写绝对路径的工作目录', 'error')
            return
          }
          app.lastNewThreadCwd = cwd
          try {
            await app.createThread({
              cwd,
              model: form.model,
              approvalPolicy: form.approvalPolicy,
              sandbox: form.sandbox,
            })
          } catch {
            // createThread already surfaced the error.
          }
        },
      },
    ],
  })
  void app.loadModels().then((models) => {
    for (const model of models) {
      if (model.hidden) continue
      modelSelect.appendChild(h('option', { value: model.model ?? model.id, text: model.displayName ?? model.model ?? model.id }))
    }
  }).catch(() => undefined)
}

// ---------------------------------------------------------------- thread menu

export function openThreadMenuSheet(app, threadId) {
  const cache = app.threadCache.get(threadId)
  const thread = cache?.thread ?? app.threads.list.find((item) => item.id === threadId)
  if (!thread) {
    app.toast('找不到该会话', 'error')
    return
  }
  const archivedView = app.threads.archived
  const options = [
    {
      label: '重命名',
      onClick: () => {
        app.closeSheet()
        promptSheet(app, {
          title: '重命名会话',
          label: '会话名称',
          value: thread.name ?? '',
          onConfirm: (value) => app.renameThread(threadId, value),
        })
      },
    },
    {
      label: '会话设置（模型 / 推理强度 / 审批 / 沙箱）',
      onClick: () => {
        app.closeSheet()
        openThreadSettingsSheet(app, threadId)
      },
    },
    {
      label: '查看本会话 Diff',
      onClick: () => {
        app.closeSheet()
        openDiffSheet(app, threadId)
      },
    },
    {
      label: '分叉会话',
      onClick: () => {
        app.closeSheet()
        void app.forkThread(threadId)
      },
    },
    {
      label: '压缩上下文',
      onClick: () => {
        app.closeSheet()
        void app.compactThread(threadId)
      },
    },
    {
      label: '发起代码审查',
      onClick: () => {
        app.closeSheet()
        openReviewSheet(app, threadId)
      },
    },
    {
      label: '回滚到某一轮之前',
      onClick: () => {
        app.closeSheet()
        openRevertSheet(app, threadId)
      },
    },
    {
      label: archivedView ? '取消归档' : '归档会话',
      onClick: () => {
        app.closeSheet()
        void app.archiveThread(threadId, !archivedView)
      },
    },
    {
      label: '删除会话',
      kind: 'danger',
      onClick: () => {
        app.closeSheet()
        confirmSheet(app, {
          title: '删除会话',
          message: '删除后无法恢复，确定删除这个会话及其历史记录吗？',
          confirmLabel: '删除',
          onConfirm: () => app.deleteThread(threadId),
        })
      },
    },
  ]
  const list = h('div', { class: 'option-list' },
    options.map((option) => h('button', {
      class: option.kind === 'danger' ? 'btn danger' : '',
      text: option.label,
      onclick: option.onClick,
    })))
  app.openSheet({ title: app.threadTitle(thread), content: list })
}

export async function openThreadSettingsSheet(app, threadId) {
  const cache = app.ensureCache(threadId)
  if (!cache.loaded) await app.syncThread(threadId, { silent: true })
  const settings = cache.settings ?? {}
  const draft = {
    model: settings.model ?? '',
    effort: settings.reasoningEffort ?? '',
    approvalPolicy: typeof settings.approvalPolicy === 'string' ? settings.approvalPolicy : 'on-request',
    sandbox: sandboxModeForPolicy(settings.sandbox),
  }
  const modelSelect = h('select', { onchange: (event) => { draft.model = event.target.value; refreshEfforts() } })
  const effortSelect = h('select', { onchange: (event) => { draft.effort = event.target.value } })
  const cwdNote = h('div', { class: 'file-path', text: settings.cwd ?? cache.thread?.cwd ?? '' })
  let models = app.models ?? []

  function refreshEfforts() {
    const model = models.find((item) => (item.model ?? item.id) === draft.model)
    const efforts = model?.supportedReasoningEfforts ?? []
    effortSelect.replaceChildren()
    effortSelect.appendChild(h('option', { value: '', text: '默认' }))
    for (const effort of efforts) {
      const value = effort.reasoningEffort ?? effort
      const option = h('option', { value, text: `${value}${effort.description ? ` · ${effort.description}` : ''}` })
      if (value === draft.effort) option.selected = true
      effortSelect.appendChild(option)
    }
  }

  function populate() {
    modelSelect.replaceChildren()
    modelSelect.appendChild(h('option', { value: '', text: '默认模型' }))
    for (const model of models) {
      if (model.hidden) continue
      const value = model.model ?? model.id
      const option = h('option', { value, text: model.displayName ?? value })
      if (value === draft.model) option.selected = true
      modelSelect.appendChild(option)
    }
    refreshEfforts()
  }

  const content = h('div', { class: 'view-pad', style: { padding: '0' } },
    h('div', { class: 'field' }, h('label', { text: '工作目录' }), cwdNote),
    h('div', { class: 'field' }, h('label', { text: '模型' }), h('div', { class: 'field-row' }, modelSelect)),
    h('div', { class: 'field' }, h('label', { text: '推理强度' }), h('div', { class: 'field-row' }, effortSelect)),
    selectField('审批策略', APPROVAL_POLICIES, draft.approvalPolicy, (value) => { draft.approvalPolicy = value }),
    selectField('沙箱模式', [{ value: '', label: '保持当前' }, ...SANDBOX_MODES], draft.sandbox, (value) => { draft.sandbox = value }))

  app.openSheet({
    title: '会话设置',
    content,
    actions: [
      { label: '取消', onClick: () => app.closeSheet() },
      {
        label: '保存',
        kind: 'primary',
        onClick: async () => {
          app.closeSheet()
          const patch = {}
          patch.model = draft.model === '' ? null : draft.model
          patch.effort = draft.effort === '' ? null : draft.effort
          patch.approvalPolicy = draft.approvalPolicy
          const policy = sandboxPolicyForMode(draft.sandbox)
          if (policy !== undefined) patch.sandboxPolicy = policy
          await app.updateThreadSettings(patch)
        },
      },
    ],
  })
  void app.loadModels().then((loaded) => {
    models = loaded
    populate()
  }).catch(() => populate())
}

async function openDiffSheet(app, threadId) {
  const cache = app.ensureCache(threadId)
  if (!cache.loaded) await app.syncThread(threadId, { silent: true })
  let diff = cache.diff
  if (!diff) {
    const parts = []
    for (const turn of cache.turns) {
      for (const item of turn.items ?? []) {
        if (item.type === 'fileChange' && Array.isArray(item.changes)) {
          for (const change of item.changes) {
            if (typeof change.diff === 'string' && change.diff.trim() !== '') {
              parts.push(`diff --git a/${change.path} b/${change.path}\n${change.diff}`)
            }
          }
        }
      }
    }
    diff = parts.join('\n')
  }
  const content = diff.trim() === ''
    ? h('div', { class: 'empty', text: '当前会话还没有文件修改 Diff。' })
    : h('div', { class: 'copy-wrap', dataset: { copyText: diff } },
      h('div', { class: 'code-head' },
        h('span', { class: 'code-lang', text: 'diff' }),
        h('button', {
          type: 'button',
          class: 'code-copy',
          dataset: { copy: 'true' },
          'aria-label': '复制 Diff',
          text: '复制',
        })),
      h('pre', { class: 'diff', html: renderDiff(diff) }))
  app.openSheet({
    title: '会话 Diff',
    content,
    actions: [{ label: '关闭', onClick: () => app.closeSheet() }],
  })
}

function openReviewSheet(app, threadId) {
  const options = [
    { label: '审查未提交改动', run: () => app.startReview(threadId, { type: 'uncommittedChanges' }) },
    {
      label: '与某个分支比较',
      run: () => promptSheet(app, {
        title: '相对分支审查',
        label: '分支名',
        placeholder: 'main',
        onConfirm: (branch) => branch.trim() === '' ? undefined : app.startReview(threadId, { type: 'baseBranch', branch: branch.trim() }),
      }),
    },
    {
      label: '审查指定提交',
      run: () => promptSheet(app, {
        title: '审查指定提交',
        label: '提交 SHA',
        onConfirm: (sha) => sha.trim() === '' ? undefined : app.startReview(threadId, { type: 'commit', sha: sha.trim() }),
      }),
    },
    {
      label: '按自定义指令审查',
      run: () => promptSheet(app, {
        title: '自定义审查',
        label: '审查要求',
        onConfirm: (instructions) => instructions.trim() === '' ? undefined : app.startReview(threadId, { type: 'custom', instructions: instructions.trim() }),
      }),
    },
  ]
  app.openSheet({
    title: '发起代码审查',
    content: h('div', { class: 'option-list' }, options.map((option) => h('button', {
      text: option.label,
      onclick: () => {
        app.closeSheet()
        void option.run()
      },
    }))),
  })
}

async function openRevertSheet(app, threadId) {
  const cache = app.ensureCache(threadId)
  if (!cache.loaded) await app.syncThread(threadId, { silent: true })
  if (cache.turns.length === 0) {
    app.toast('当前会话没有可回滚的轮次')
    return
  }
  const list = h('div', { class: 'option-list' })
  cache.turns.forEach((turn, index) => {
    const firstUser = (turn.items ?? []).find((item) => item.type === 'userMessage')
    const summary = firstUser?.content?.find((part) => part.type === 'text')?.text ?? `第 ${index + 1} 轮`
    list.appendChild(h('button', {
      text: `${index + 1}. ${summary.slice(0, 48)}`,
      onclick: () => {
        app.closeSheet()
        confirmSheet(app, {
          title: '回滚会话',
          message: `将移除该轮次及之后的全部历史：${summary.slice(0, 60)}`,
          confirmLabel: '回滚',
          onConfirm: () => app.revertThread(threadId, turn.id),
        })
      },
    }))
  })
  app.openSheet({ title: '回滚到某一轮之前', content: list })
}

// ---------------------------------------------------------------- terminal

const TERMINAL_MAX_CHARS = 300_000

function ensureTerminalSink(app) {
  if (app.terminalSink) return
  app.terminalSink = {
    onDelta(params) {
      const term = app.terminal
      if (params.processHandle !== term.handle) return
      if (term.decoder === null) term.decoder = new TextDecoder()
      let text
      try {
        text = term.decoder.decode(base64ToBytes(params.deltaBase64 ?? ''), { stream: true })
      } catch {
        return
      }
      text = stripAnsi(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      appendTerminalOutput(app, text)
    },
    onExit(params) {
      const term = app.terminal
      if (params.processHandle !== term.handle) return
      term.running = false
      appendTerminalOutput(app, `\n[进程退出：${params.exitCode ?? '?'}]\n`)
      updateTerminalStatus(app)
    },
  }
}

function appendTerminalOutput(app, text) {
  if (text === '') return
  const term = app.terminal
  term.output = (term.output + text).slice(-TERMINAL_MAX_CHARS)
  term.pending = (term.pending + text).slice(-TERMINAL_MAX_CHARS)
  if (term.flushQueued) return
  term.flushQueued = true
  requestAnimationFrame(() => {
    term.flushQueued = false
    flushTerminalOutput(app)
  })
}

function flushTerminalOutput(app) {
  const term = app.terminal
  const output = document.getElementById('terminal-output')
  const pending = term.pending
  term.pending = ''
  if (output === null || pending === '') return
  const atBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 60
  output.appendChild(document.createTextNode(pending))
  let total = 0
  for (const node of output.childNodes) {
    total += node.nodeType === Node.TEXT_NODE ? node.nodeValue.length : (node.textContent?.length ?? 0)
  }
  while (total > TERMINAL_MAX_CHARS && output.childNodes.length > 1) {
    const first = output.firstChild
    total -= first.nodeType === Node.TEXT_NODE ? first.nodeValue.length : (first.textContent?.length ?? 0)
    output.removeChild(first)
  }
  if (total > TERMINAL_MAX_CHARS && output.firstChild !== null) {
    const first = output.firstChild
    const excess = total - TERMINAL_MAX_CHARS
    if (first.nodeType === Node.TEXT_NODE) first.nodeValue = first.nodeValue.slice(excess)
    else first.textContent = (first.textContent ?? '').slice(excess)
  }
  if (atBottom) output.scrollTop = output.scrollHeight
}

function updateTerminalStatus(app, text) {
  const badge = document.getElementById('terminal-status')
  if (badge !== null) {
    const term = app.terminal
    badge.textContent = text ?? (term.busy ? '启动中…' : term.attaching ? '连接中…' : term.running ? '运行中' : '未运行')
    badge.className = `badge ${term.running ? 'green' : term.busy || term.attaching ? 'amber' : ''}`
  }
  const shellBadge = document.getElementById('terminal-shell')
  if (shellBadge !== null) {
    const shell = app.terminal.shell || ''
    shellBadge.textContent = shell
    shellBadge.style.display = shell === '' ? 'none' : ''
  }
  const start = document.getElementById('terminal-btn-start')
  const kill = document.getElementById('terminal-btn-kill')
  if (start) {
    start.disabled = app.terminal.busy || app.terminal.attaching
    start.textContent = app.terminal.running ? '重启终端' : '启动终端'
  }
  if (kill) kill.disabled = !app.terminal.running
}

function terminalHandleOf(entry) {
  if (entry === null || typeof entry !== 'object') return null
  const handle = entry.processHandle ?? entry.handle ?? entry.id ?? entry.terminalId
  return typeof handle === 'string' && handle !== '' ? handle : null
}

function terminalListOf(result) {
  if (Array.isArray(result)) return result
  if (Array.isArray(result?.terminals)) return result.terminals
  if (Array.isArray(result?.processes)) return result.processes
  if (Array.isArray(result?.data)) return result.data
  return []
}

function shellLabelOf(value) {
  if (typeof value === 'string') return value
  if (value === null || typeof value !== 'object') return ''
  if (typeof value.label === 'string' && value.label !== '') return value.label
  const shell = value.shell ?? value.command ?? value.executable ?? value.path
  if (Array.isArray(shell)) return shell.filter((part) => typeof part === 'string').join(' ')
  if (typeof shell === 'string') {
    const args = Array.isArray(value.args) ? value.args.filter((part) => typeof part === 'string') : []
    return [shell, ...args].join(' ').trim()
  }
  return ''
}

function decodeBase64Chunks(result) {
  const chunks = Array.isArray(result?.chunks)
    ? result.chunks
    : Array.isArray(result?.data)
      ? result.data
      : typeof result?.dataBase64 === 'string'
        ? [result.dataBase64]
        : []
  const decoder = new TextDecoder()
  let text = ''
  for (const chunk of chunks) {
    const encoded = typeof chunk === 'string'
      ? chunk
      : chunk?.deltaBase64 ?? chunk?.dataBase64 ?? chunk?.base64 ?? chunk?.data ?? ''
    if (typeof encoded !== 'string' || encoded === '') continue
    try {
      text += decoder.decode(base64ToBytes(encoded), { stream: true })
    } catch {
      // Skip a malformed chunk and keep the remaining output.
    }
  }
  text += decoder.decode()
  return stripAnsi(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

async function attachRunningTerminal(app, entries) {
  const term = app.terminal
  const entry = entries
    .filter((candidate) => candidate !== null && typeof candidate === 'object'
      && candidate.running !== false && terminalHandleOf(candidate) !== null)
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))[0]
  if (entry === undefined) return false
  const handle = terminalHandleOf(entry)
  term.handle = handle
  term.running = entry.running !== false
  if (typeof entry.cwd === 'string' && entry.cwd !== '') term.cwd = entry.cwd
  const shell = shellLabelOf(entry)
  if (shell !== '') term.shell = shell
  term.decoder = new TextDecoder()
  term.pending = ''
  try {
    const read = await rpc('easyremote/process/read', { processHandle: handle })
    let text = decodeBase64Chunks(read)
    if (read?.truncated === true) text = `[较早的输出已截断]\n${text}`
    if (typeof read?.running === 'boolean') term.running = read.running
    term.output = text.slice(-TERMINAL_MAX_CHARS)
    const output = document.getElementById('terminal-output')
    if (output !== null) {
      output.textContent = term.output
      output.scrollTop = output.scrollHeight
    }
  } catch (error) {
    app.toast(`读取终端输出失败：${error.message}`, 'error')
  }
  updateTerminalStatus(app)
  return true
}

async function ensureTerminalSession(app, requestedCwd) {
  const term = app.terminal
  if (term.handle !== null || term.busy || term.attaching) return
  const fallbackCwd = isAbsolutePath(requestedCwd)
    ? requestedCwd
    : (app.state?.userHome ?? '')
  term.attaching = true
  updateTerminalStatus(app)
  try {
    let entries = []
    try {
      entries = terminalListOf(await rpc('easyremote/process/list', {}))
    } catch {
      entries = []
    }
    if (await attachRunningTerminal(app, entries)) return
    if (!isAbsolutePath(fallbackCwd)) {
      app.toast('请填写绝对路径的工作目录', 'error')
      return
    }
    term.attaching = false
    updateTerminalStatus(app)
    await startTerminal(app, fallbackCwd)
  } finally {
    term.attaching = false
    updateTerminalStatus(app)
  }
}

async function startTerminal(app, cwd) {
  const term = app.terminal
  if (term.busy) return
  term.busy = true
  term.output = ''
  term.pending = ''
  term.handle = null
  const existingOutput = document.getElementById('terminal-output')
  if (existingOutput !== null) existingOutput.textContent = ''
  updateTerminalStatus(app)
  term.decoder = new TextDecoder()
  try {
    const size = term.size ?? { cols: 80, rows: 24 }
    const result = await rpc('easyremote/process/spawn', { cwd, size })
    const handle = result?.processHandle ?? result?.handle ?? result?.terminal?.processHandle ?? result?.terminal?.handle
    if (typeof handle !== 'string' || handle === '') throw new Error('未返回终端句柄')
    term.handle = handle
    term.running = result?.running !== false
    term.cwd = typeof result?.cwd === 'string' && result.cwd !== '' ? result.cwd : cwd
    let shell = shellLabelOf(result) || shellLabelOf(result?.terminal)
    if (shell === '') {
      try {
        shell = shellLabelOf(await rpc('easyremote/process/shell', {}))
      } catch {
        shell = ''
      }
    }
    term.shell = shell
    resizeTerminal(app)
    appendTerminalOutput(app, `已启动终端${shell === '' ? '' : `（${shell}）`}，目录：${term.cwd}\n`)
  } catch (error) {
    term.running = false
    term.handle = null
    app.toast(`启动终端失败：${error.message}`, 'error')
  } finally {
    term.busy = false
    updateTerminalStatus(app)
  }
}

async function resizeTerminal(app) {
  const term = app.terminal
  const output = document.getElementById('terminal-output')
  if (!term.running || output === null) return
  const cols = Math.max(32, Math.min(200, Math.floor((output.clientWidth - 16) / 8)))
  const rows = Math.max(10, Math.min(80, Math.floor((output.clientHeight - 12) / 17)))
  if (term.size?.cols === cols && term.size?.rows === rows) return
  term.size = { cols, rows }
  try {
    await rpc('process/resizePty', { processHandle: term.handle, size: term.size })
  } catch {
    // Resizing is best-effort; the PTY keeps its previous dimensions.
  }
}

async function sendTerminalInput(app, text, { newline = true } = {}) {
  const term = app.terminal
  if (!term.running || term.handle === null) return
  const bytes = new TextEncoder().encode(newline ? `${text}\n` : text)
  try {
    await rpc('process/writeStdin', { processHandle: term.handle, deltaBase64: bytesToBase64(bytes) })
  } catch (error) {
    app.toast(`写入终端失败：${error.message}`, 'error')
  }
}

async function killTerminal(app) {
  const term = app.terminal
  if (term.handle === null) return false
  try {
    await rpc('easyremote/process/kill', { processHandle: term.handle })
    term.running = false
    updateTerminalStatus(app)
    return true
  } catch (error) {
    app.toast(`终止终端失败：${error.message}`, 'error')
    return false
  }
}

export function renderTerminalView(app) {
  ensureTerminalSink(app)
  app.terminalObserver?.disconnect()
  const term = app.terminal
  const view = h('section', { class: 'view terminal-view' })
  const output = h('div', { class: 'terminal-output', id: 'terminal-output', text: term.output })
  term.pending = ''
  const cwdInput = h('input', {
    value: term.cwd || app.state?.userHome || '',
    placeholder: '工作目录（绝对路径）',
    'aria-label': '终端工作目录',
  })
  const input = h('input', {
    placeholder: '输入命令或输入内容，回车发送',
    autocomplete: 'off',
    autocapitalize: 'off',
    autocorrect: 'off',
    spellcheck: false,
  })
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      const value = input.value
      input.value = ''
      void sendTerminalInput(app, value)
    }
  })
  const keyButton = (label, text) => h('button', {
    class: 'btn small',
    text: label,
    onclick: () => void sendTerminalInput(app, text, { newline: false }),
  })
  const startButton = h('button', {
    class: 'btn small primary',
    id: 'terminal-btn-start',
    text: term.running ? '重启终端' : '启动终端',
    onclick: () => {
      const cwd = cwdInput.value.trim()
      if (!isAbsolutePath(cwd)) {
        app.toast('请填写绝对路径的工作目录', 'error')
        return
      }
      if (term.running) void killTerminal(app).then((killed) => { if (killed) void startTerminal(app, cwd) })
      else void startTerminal(app, cwd)
    },
  })
  const killButton = h('button', {
    class: 'btn small danger',
    id: 'terminal-btn-kill',
    text: '终止',
    onclick: () => void killTerminal(app),
  })
  const clearButton = h('button', {
    class: 'btn small',
    text: '清屏',
    onclick: () => {
      term.output = ''
      term.pending = ''
      output.textContent = ''
    },
  })
  const status = h('span', {
    class: 'badge',
    id: 'terminal-status',
    text: term.busy ? '启动中…' : term.attaching ? '连接中…' : term.running ? '运行中' : '未运行',
  })
  const shellBadge = h('span', { class: 'badge', id: 'terminal-shell', text: term.shell || '' })
  if (!term.shell) shellBadge.style.display = 'none'
  view.appendChild(output)
  view.appendChild(h('div', { class: 'terminal-bar' },
    h('div', { class: 'terminal-keys' }, status, shellBadge, startButton, killButton, clearButton),
    cwdInput,
    h('div', { class: 'terminal-keys' },
      keyButton('Ctrl-C', '\u0003'),
      keyButton('Tab', '\t'),
      keyButton('Esc', '\u001b'),
      keyButton('↑', '\u001b[A'),
      keyButton('↓', '\u001b[B')),
    input))
  output.scrollTop = output.scrollHeight
  if (typeof ResizeObserver === 'function') {
    app.terminalObserver = new ResizeObserver(() => void resizeTerminal(app))
    app.terminalObserver.observe(output)
  }
  setTimeout(() => {
    updateTerminalStatus(app)
    if (term.handle === null && !term.busy && !term.attaching) {
      void ensureTerminalSession(app, cwdInput.value.trim())
    }
  }, 0)
  return view
}

// ---------------------------------------------------------------- files

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.heic', '.heif'])
const FILE_PREVIEW_LIMIT = 2_000_000
const FILE_EDIT_LIMIT = 1_000_000

function fileExtension(path) {
  const name = basename(path).toLowerCase()
  const index = name.lastIndexOf('.')
  return index === -1 ? '' : name.slice(index)
}

function formatFileSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} 字节`
}

async function loadDirectory(app, path) {
  const token = ++app.files.requestToken
  app.files.loading = true
  app.render()
  try {
    const result = await rpc('fs/readDirectory', { path })
    if (token !== app.files.requestToken) return
    const entries = Array.isArray(result?.entries) ? result.entries : []
    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      return String(a.fileName).localeCompare(String(b.fileName))
    })
    app.files.path = path
    app.files.entries = entries
    app.files.open = null
    app.files.editing = false
    app.files.editText = ''
    app.files.savedText = ''
    app.files.results = []
    app.files.query = ''
  } catch (error) {
    if (token !== app.files.requestToken) return
    app.toast(`读取目录失败：${error.message}`, 'error')
  } finally {
    if (token === app.files.requestToken) app.files.loading = false
  }
  if (token === app.files.requestToken) app.render()
}

async function openFile(app, path) {
  const token = ++app.files.requestToken
  app.files.loading = false
  if (IMAGE_EXTENSIONS.has(fileExtension(path))) {
    app.files.open = { path, kind: 'image' }
    app.files.editing = false
    app.files.editText = ''
    app.files.savedText = ''
    app.render()
    return
  }
  try {
    const stat = await getJson(`/api/stat?path=${encodeURIComponent(path)}`)
    if (token !== app.files.requestToken) return
    const size = typeof stat?.size === 'number' ? stat.size : 0
    if (stat?.isFile !== true || size > FILE_PREVIEW_LIMIT) {
      app.files.open = {
        path,
        kind: 'large',
        size,
        reason: stat?.isFile !== true ? 'not-file' : 'too-large',
      }
      app.files.editing = false
      app.files.editText = ''
      app.files.savedText = ''
      app.render()
      return
    }
    const result = await rpc('fs/readFile', { path })
    if (token !== app.files.requestToken) return
    const bytes = base64ToBytes(result?.dataBase64 ?? '')
    let file
    if (bytes.includes(0)) {
      file = { path, kind: 'binary', size: bytes.length }
    } else {
      let text
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        file = { path, kind: 'binary', size: bytes.length }
      }
      if (file === undefined) {
        file = { path, kind: 'text', text, editable: size <= FILE_EDIT_LIMIT }
      }
    }
    app.files.open = file
    app.files.editing = false
    if (file.kind === 'text') {
      app.files.editText = file.text ?? ''
      app.files.savedText = file.text ?? ''
    } else {
      app.files.editText = ''
      app.files.savedText = ''
    }
  } catch (error) {
    if (token !== app.files.requestToken) return
    app.toast(`打开文件失败：${error.message}`, 'error')
  }
  if (token === app.files.requestToken) app.render()
}

async function saveFile(app) {
  const open = app.files.open
  if (open === null || open.kind !== 'text') return
  try {
    const bytes = new TextEncoder().encode(app.files.editText)
    await rpc('fs/writeFile', { path: open.path, dataBase64: bytesToBase64(bytes) })
    open.text = app.files.editText
    app.files.savedText = app.files.editText
    app.files.editing = false
    app.toast('已保存')
  } catch (error) {
    app.toast(`保存失败：${error.message}`, 'error')
  }
  app.render()
}

async function searchFiles(app) {
  const query = app.files.query.trim()
  if (query === '') return
  try {
    const result = await rpc('fuzzyFileSearch', { query, roots: [app.files.path] })
    app.files.results = Array.isArray(result?.files) ? result.files : []
  } catch (error) {
    app.toast(`搜索失败：${error.message}`, 'error')
  }
  app.render()
}

function closeOpenFile(app) {
  app.files.open = null
  app.files.editing = false
  app.files.editText = ''
  app.files.savedText = ''
  app.render()
}

function discardFileEdit(app, action) {
  if (!app.hasUnsavedFileEdit?.()) {
    action()
    return
  }
  confirmSheet(app, {
    title: '放弃未保存的修改？',
    message: '当前文件有未保存的修改，继续后这些修改将丢失。',
    confirmLabel: '放弃修改',
    onConfirm: action,
  })
}

export function renderFilesView(app) {
  if (app.files.path === '') {
    const home = app.state?.userHome ?? '/'
    app.files.path = home
    setTimeout(() => void loadDirectory(app, home), 0)
  }
  const files = app.files
  const view = h('section', { class: 'view' })
  const pathInput = h('input', { value: files.path, placeholder: '/absolute/path', 'aria-label': '目录路径' })
  const searchInput = h('input', {
    type: 'search',
    value: files.query,
    placeholder: '快速搜索文件…',
    oninput: (event) => {
      files.query = event.target.value
    },
  })
  const top = h('div', { class: 'view-pad' },
    h('div', { class: 'field-row' },
      h('button', {
        class: 'btn small',
        text: '上一级',
        onclick: () => discardFileEdit(app, () => void loadDirectory(app, parentPath(files.path))),
      }),
      pathInput,
      h('button', {
        class: 'btn small primary',
        text: '打开',
        onclick: () => {
          const path = pathInput.value.trim()
          if (isAbsolutePath(path)) discardFileEdit(app, () => void loadDirectory(app, path))
          else app.toast('请输入绝对路径', 'error')
        },
      })),
    h('div', { class: 'field-row' },
      searchInput,
      h('button', {
        class: 'btn small',
        text: '搜索',
        onclick: () => {
          files.query = searchInput.value
          void searchFiles(app)
        },
      })),
    files.loading ? h('div', { class: 'banner', text: '加载中…' }) : null)
  view.appendChild(top)

  const body = h('div', { class: 'view-pad', style: { paddingTop: '0' } })
  if (files.results.length > 0) {
    body.appendChild(h('div', { class: 'section-title', text: `搜索结果（${files.results.length}）` }))
    body.appendChild(h('div', { class: 'list-card' }, files.results.slice(0, 50).map((result) =>
      h('button', {
        class: 'list-row',
        onclick: () => discardFileEdit(app, () => void openFile(app, joinPath(result.root ?? files.path, result.path ?? ''))),
      },
      h('div', { class: 'grow' },
        h('div', { class: 'name', text: basename(result.path ?? '') || result.path }),
        h('div', { class: 'desc', text: result.path ?? '' }))))))
  }

  if (files.open !== null) {
    const open = files.open
    const card = h('div', { class: 'card' })
    card.appendChild(h('div', { class: 'card-head' },
      h('span', { class: 'label file-path', text: open.path }),
      h('button', {
        class: 'btn small',
        text: '关闭',
        onclick: () => discardFileEdit(app, () => closeOpenFile(app)),
      })))
    if (open.kind === 'image') {
      card.appendChild(h('img', { src: app.fileUrl(open.path), alt: basename(open.path), style: { maxWidth: '100%', borderRadius: '8px' } }))
    } else if (open.kind === 'binary') {
      card.appendChild(h('div', { class: 'note', text: `二进制文件（${open.size} 字节），请在终端中处理。` }))
    } else if (open.kind === 'large') {
      const sizeText = formatFileSize(open.size) || `${open.size} 字节`
      const message = open.reason === 'not-file'
        ? `不是普通文件（${sizeText}），无法预览。`
        : `文件过大（${sizeText}，超过 2MB 预览上限），已停止读取；请在终端中处理。`
      card.appendChild(h('div', { class: 'banner warn', text: message }))
    } else if (files.editing) {
      const textarea = h('textarea', {
        value: files.editText,
        rows: 16,
        style: { width: '100%', fontFamily: 'ui-monospace, Menlo, monospace' },
        oninput: (event) => { files.editText = event.target.value },
      })
      card.appendChild(textarea)
      card.appendChild(h('div', { class: 'field-row' },
        h('button', {
          class: 'btn small',
          text: '取消',
          onclick: () => discardFileEdit(app, () => {
            files.editing = false
            files.editText = open.text ?? ''
            files.savedText = open.text ?? ''
            app.render()
          }),
        }),
        h('button', { class: 'btn small primary', text: '保存', onclick: () => void saveFile(app) })))
    } else {
      card.appendChild(h('pre', { class: 'file-viewer', text: open.text }))
      if (open.editable) {
        card.appendChild(h('div', { class: 'field-row' },
          h('button', {
            class: 'btn small',
            text: '编辑',
            onclick: () => {
              files.editText = open.text
              files.savedText = open.text
              files.editing = true
              app.render()
            },
          })))
      }
    }
    body.appendChild(card)
  }

  body.appendChild(h('div', { class: 'section-title', text: files.path }))
  const entries = files.entries
  if (entries.length === 0 && !files.loading) {
    body.appendChild(h('div', { class: 'empty', text: '空目录' }))
  } else {
    body.appendChild(h('div', { class: 'list-card' }, entries.map((entry) =>
      h('button', {
        class: 'list-row',
        onclick: () => {
          const path = joinPath(files.path, entry.fileName)
          if (entry.isDirectory) discardFileEdit(app, () => void loadDirectory(app, path))
          else discardFileEdit(app, () => void openFile(app, path))
        },
      },
      h('div', { class: 'grow' },
        h('div', { class: 'name', text: `${entry.isDirectory ? '📁' : '📄'} ${entry.fileName}` }))))))
  }
  view.appendChild(body)
  return view
}

// ---------------------------------------------------------------- settings

function settingsRow(app, { title, value, onClick, danger }) {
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
    const codex = state.codex ?? {}
    const body = h('div', { class: 'view-pad', style: { paddingBottom: '28px' } })
    if (codex.error) {
      body.appendChild(h('div', { class: 'banner error', text: `Codex 不可用：${codex.error}` }))
    }
    if (app.bridge.state && app.bridge.state !== 'ready') {
      body.appendChild(h('div', { class: 'banner warn', text: `Codex app-server：${app.bridge.lastError || app.bridge.state}` }))
    }
    body.appendChild(h('div', { class: 'section-title', text: '远程访问' }))
    body.appendChild(h('div', { class: 'list-card' },
      settingsRow(app, {
        title: 'Cloudflare 远程访问',
        value: remote.enabled ? `https://${remote.publicHostname}` : '未启用',
        onClick: () => openPanel(app, 'remote'),
      })))
    body.appendChild(h('div', { class: 'section-title', text: '提醒' }))
    body.appendChild(h('div', { class: 'list-card' },
      settingsRow(app, {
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
    body.appendChild(h('div', { class: 'section-title', text: 'Codex' }))
    body.appendChild(h('div', { class: 'list-card' },
      settingsRow(app, { title: '账户', value: state.accountSummary ?? '查看登录状态与额度', onClick: () => openPanel(app, 'account') }),
      settingsRow(app, { title: '模型与提供商', onClick: () => openPanel(app, 'models') }),
      settingsRow(app, { title: '配置（config.toml）', onClick: () => openPanel(app, 'config') }),
      settingsRow(app, { title: 'MCP 服务器', onClick: () => openPanel(app, 'mcp') }),
      settingsRow(app, { title: '技能', onClick: () => openPanel(app, 'skills') }),
      settingsRow(app, { title: '插件', onClick: () => openPanel(app, 'plugins') }),
      settingsRow(app, { title: '钩子', onClick: () => openPanel(app, 'hooks') }),
      settingsRow(app, { title: '项目', onClick: () => openPanel(app, 'projects') }),
      settingsRow(app, { title: '关于与诊断', onClick: () => openPanel(app, 'about') })))
    container.appendChild(body)
    return container
  }
  const panel = app.settingsPanel
  const renderers = {
    remote: renderRemotePanel,
    account: renderAccountPanel,
    models: renderModelsPanel,
    config: renderConfigPanel,
    mcp: renderMcpPanel,
    skills: renderSkillsPanel,
    plugins: renderPluginsPanel,
    hooks: renderHooksPanel,
    projects: renderProjectsPanel,
    about: renderAboutPanel,
    notifications: renderNotificationsPanel,
  }
  const renderer = renderers[panel]
  if (renderer === undefined) {
    app.settingsPanel = 'main'
    return renderSettingsView(app)
  }
  const body = renderer(app)
  container.appendChild(body)
  return container
}

// ---- notifications panel

function notificationSummary(app) {
  const notify = app.notifications
  if (notify === undefined) return ''
  if (!notify.supported()) return '当前浏览器不支持系统通知'
  const permission = notify.permission()
  if (permission === 'denied') return '系统通知权限已被拒绝'
  if (permission !== 'granted') return '未开启'
  return notify.enabled() ? '已开启' : '已关闭'
}

function renderNotificationsPanel(app) {
  const notify = app.notifications
  const body = h('div', { class: 'view-pad', style: { paddingBottom: '32px' } })
  body.appendChild(h('div', {
    class: 'banner',
    text: '页面在后台或非当前会话收到审批请求、任务完成时，可通过系统通知、提示音和标题闪烁提醒你。',
  }))
  if (notify === undefined) return body
  const supported = notify.supported()
  const permission = notify.permission()
  const enabled = notify.enabled()
  const sound = notify.sound()
  const statusText = !supported
    ? '当前浏览器不支持系统通知'
    : permission === 'granted'
      ? (enabled ? '已开启' : '已关闭（系统权限已授予）')
      : permission === 'denied'
        ? '系统通知权限已被浏览器拒绝'
        : '系统通知权限尚未授予'
  body.appendChild(h('div', { class: 'section-title', text: '状态' }))
  body.appendChild(h('div', { class: 'list-card' },
    h('div', { class: 'list-row' },
      h('div', { class: 'grow' },
        h('div', { class: 'name', text: '系统通知权限' }),
        h('div', { class: 'desc', text: statusText })))))
  if (supported && permission === 'default') {
    body.appendChild(h('div', { class: 'card' },
      h('button', {
        class: 'btn primary block',
        text: '开启系统通知',
        onclick: async () => {
          const result = await notify.request()
          if (result === 'granted') app.toast('已开启系统通知')
          else if (result === 'denied') app.toast('浏览器已拒绝通知权限，可在浏览器站点设置中重新允许', 'error')
          app.render()
        },
      })))
  }
  if (supported && permission === 'denied') {
    body.appendChild(h('div', {
      class: 'banner warn',
      text: '系统通知被浏览器拒绝。请在浏览器的站点设置中允许通知，或仅使用提示音与标题闪烁。',
    }))
  }
  body.appendChild(h('div', { class: 'section-title', text: '偏好' }))
  body.appendChild(h('div', { class: 'list-card', style: { padding: '12px' } },
    h('div', { class: 'switch-row' },
      h('label', { text: '启用提醒（审批请求与任务完成）' }),
      h('input', {
        type: 'checkbox',
        checked: enabled,
        disabled: !supported || permission !== 'granted',
        'aria-label': '启用提醒',
        onchange: (event) => {
          notify.setEnabled(event.target.checked)
          app.toast(event.target.checked ? '已开启提醒' : '已关闭提醒')
          app.render()
        },
      })),
    h('div', { class: 'switch-row' },
      h('label', { text: '提示音' }),
      h('input', {
        type: 'checkbox',
        checked: sound,
        'aria-label': '提示音',
        onchange: (event) => {
          notify.setSound(event.target.checked)
          app.toast(event.target.checked ? '已开启提示音' : '已关闭提示音')
        },
      })),
    h('div', {
      class: 'help',
      text: supported && permission === 'granted'
        ? '关闭“启用提醒”后将不再显示系统通知或播放提示音。'
        : '提示音在部分浏览器中需要先与页面交互后才能播放。',
    })))
  return body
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
    codexPath: app.state?.config?.codexPath ?? '',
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

function renderRemotePanel(app) {
  const state = app.state ?? {}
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
    body.appendChild(h('div', { class: 'banner', text: '远程访问未启用。配置后可通过固定公网域名经 Cloudflare Access 登录，在手机上操作本机 Codex。' }))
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
          placeholder: 'codex.example.com',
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
          placeholder: 'codex.example.com',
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
        fieldInput('Codex 可执行文件（可选）', form.codexPath, {
          placeholder: '留空则从 PATH 查找',
          onInput: (value) => { form.codexPath = value },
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
        if (result.state) {
          app.state = { ...app.state, ...result.state, local: app.local }
          app.bridge = result.state.bridge ?? app.bridge
          app.tunnel = result.state.tunnel ?? {}
        }
        app.remoteForm = buildRemoteForm(app)
        app.threadCache.clear()
        app.settingsCache = {}
        app.pending = new Map()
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
    if (result.state) {
      app.state = { ...app.state, ...result.state, local: app.local }
      app.bridge = result.state.bridge ?? app.bridge
      app.tunnel = result.state.tunnel ?? {}
    }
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
      codexPath: form.codexPath,
      cloudflaredPath: form.cloudflaredPath,
    }
    if (form.tunnelToken.trim() !== '') payload.tunnelToken = form.tunnelToken
    if (form.apiToken.trim() !== '') payload.apiToken = form.apiToken
    const result = await postJson('/api/setup/save', payload)
    if (result.state) {
      app.state = { ...app.state, ...result.state, local: app.local }
      app.bridge = result.state.bridge ?? app.bridge
      app.tunnel = result.state.tunnel ?? {}
    }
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
    if (result.state) {
      app.state = { ...app.state, ...result.state, local: app.local }
      app.bridge = result.state.bridge ?? app.bridge
      app.tunnel = result.state.tunnel ?? {}
    }
    app.remoteForm = buildRemoteForm(app)
    app.toast('已清除凭据')
  } catch (error) {
    app.toast(error.message, 'error')
  } finally {
    app.remoteBusy = false
    app.render()
  }
}

// ---- generic settings data loading

function panelState(app, panel, loader, render) {
  const cache = app.settingsCache[panel]
  if (cache === undefined) {
    const entry = { loading: true, data: null, error: '' }
    app.settingsCache[panel] = entry
    void loader().then((data) => {
      entry.data = data
      entry.loading = false
      if (app.route.view === 'settings' && app.settingsPanel === panel) render()
    }).catch((error) => {
      entry.loading = false
      entry.error = error.message
      if (app.route.view === 'settings' && app.settingsPanel === panel) render()
    })
    return entry
  }
  return cache
}

function invalidatePanel(app, panel) {
  delete app.settingsCache[panel]
}

function panelContainer(app, panel, render) {
  const entry = panelState(app, panel, async () => {
    if (panel === 'account') {
      const account = await rpc('account/read', { refreshToken: true })
      let rateLimits = null
      try {
        rateLimits = await rpc('account/rateLimits/read', {})
      } catch {
        rateLimits = null
      }
      return { account, rateLimits }
    }
    if (panel === 'models') {
      const [models, providers, config] = await Promise.all([
        app.loadModels(true),
        rpc('modelProvider/list', {}),
        rpc('config/read', { includeLayers: false }),
      ])
      return { models, providers, config: config?.config ?? {} }
    }
    if (panel === 'config') return rpc('config/read', { includeLayers: false })
    if (panel === 'mcp') return rpc('mcpServerStatus/list', { detail: 'full' })
    if (panel === 'skills') return rpc('skills/list', { forceReload: true })
    if (panel === 'plugins') return rpc('plugin/list', { forceRefetch: true })
    if (panel === 'hooks') return rpc('hooks/list', {})
    if (panel === 'projects') return rpc('project/list', {})
    return null
  }, render)
  const body = h('div', { class: 'view-pad', style: { paddingBottom: '32px' } })
  if (entry.loading) {
    body.appendChild(h('div', { class: 'empty', text: '加载中…' }))
    return body
  }
  if (entry.error) {
    body.appendChild(h('div', { class: 'banner error', text: entry.error }))
    body.appendChild(h('button', {
      class: 'btn block',
      text: '重试',
      onclick: () => {
        invalidatePanel(app, panel)
        app.render()
      },
    }))
    return body
  }
  body.appendChild(renderPanelBody(app, panel, entry.data))
  return body
}

function renderPanelBody(app, panel, data) {
  if (panel === 'account') return accountBody(app, data)
  if (panel === 'models') return modelsBody(app, data)
  if (panel === 'config') return configBody(app, data)
  if (panel === 'mcp') return mcpBody(app, data)
  if (panel === 'skills') return skillsBody(app, data)
  if (panel === 'plugins') return pluginsBody(app, data)
  if (panel === 'hooks') return hooksBody(app, data)
  if (panel === 'projects') return projectsBody(app, data)
  return h('div', { class: 'empty', text: '暂无数据' })
}

function renderAccountPanel(app) {
  return panelContainer(app, 'account', () => app.render())
}

function accountBody(app, data) {
  const container = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } })
  const accountRead = data?.account
  const account = accountRead && typeof accountRead === 'object' && 'account' in accountRead
    ? accountRead.account
    : accountRead ?? null
  const card = h('div', { class: 'card' })
  if (account === null || account === undefined) {
    card.appendChild(h('div', { class: 'note', text: '当前未登录 Codex 账户。可以直接在下方登录 ChatGPT，或使用 API Key。' }))
  } else if (account.type === 'chatgpt') {
    card.appendChild(h('div', { class: 'name', text: account.email ?? 'ChatGPT 账户' }))
    card.appendChild(h('div', { class: 'note', text: `套餐：${account.planType ?? '?'}${account.workspaceName ? ` · 工作区：${account.workspaceName}` : ''}` }))
  } else if (account.type === 'apiKey') {
    card.appendChild(h('div', { class: 'name', text: 'API Key 登录' }))
  } else {
    card.appendChild(h('div', { class: 'name', text: `账户类型：${account.type ?? '未知'}` }))
  }
  container.appendChild(card)

  const startLogin = async (type) => {
    try {
      const result = await rpc('account/login/start', { type })
      if (type === 'apiKey') {
        invalidatePanel(app, 'account')
        app.toast('API Key 登录成功')
        app.render()
        return
      }
      if (result?.authUrl) {
        const authUrl = safeExternalUrl(result.authUrl)
        const link = authUrl !== ''
          ? h('a', {
            href: authUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
            text: '打开 ChatGPT 登录页面',
          })
          : h('div', { class: 'note', text: '登录地址无效（仅支持 http/https），已阻止打开。' })
        app.openSheet({
          title: '登录 ChatGPT',
          content: h('div', { class: 'field' },
            h('div', { class: 'note', text: '在浏览器完成登录后，本页面会自动刷新账户状态。手机远程操作时若浏览器回调无法回到本机，请改用「设备码登录」。' }),
            link),
          actions: [
            {
              label: '取消登录',
              onClick: async () => {
                try {
                  await rpc('account/login/cancel', { loginId: result.loginId })
                } catch {
                  // The login may already have completed.
                }
                app.closeSheet()
              },
            },
            { label: '关闭', onClick: () => app.closeSheet() },
          ],
        })
        return
      }
      if (result?.verificationUrl && result?.userCode) {
        const verificationUrl = safeExternalUrl(result.verificationUrl)
        app.openSheet({
          title: '设备码登录',
          content: h('div', { class: 'field' },
            h('div', { class: 'note', text: `验证码：${result.userCode}` }),
            h('button', {
              class: 'btn small',
              text: '复制验证码',
              onclick: async () => {
                try {
                  await navigator.clipboard.writeText(result.userCode)
                  app.toast('验证码已复制')
                } catch {
                  app.toast('复制失败，请长按验证码手动复制', 'error')
                }
              },
            }),
            verificationUrl !== ''
              ? h('a', {
                href: verificationUrl,
                target: '_blank',
                rel: 'noopener noreferrer',
                text: '打开验证页面',
              })
              : h('div', { class: 'note', text: '验证地址无效（仅支持 http/https），已阻止打开。' })),
          actions: [
            {
              label: '取消登录',
              onClick: async () => {
                try {
                  await rpc('account/login/cancel', { loginId: result.loginId })
                } catch {
                  // The login may already have completed.
                }
                app.closeSheet()
              },
            },
            { label: '关闭', onClick: () => app.closeSheet() },
          ],
        })
        return
      }
      invalidatePanel(app, 'account')
      app.render()
    } catch (error) {
      app.toast(`登录失败：${error.message}`, 'error')
    }
  }

  const loginRow = h('div', { class: 'field-row' })
  if (account === null || account === undefined) {
    loginRow.appendChild(h('button', {
      class: 'btn primary',
      text: '浏览器登录（建议电脑）',
      onclick: () => void startLogin('chatgpt'),
    }))
    loginRow.appendChild(h('button', {
      class: 'btn',
      text: '设备码登录',
      onclick: () => void startLogin('chatgptDeviceCode'),
    }))
    loginRow.appendChild(h('button', {
      class: 'btn',
      text: 'API Key 登录',
      onclick: () => promptSheet(app, {
        title: 'API Key 登录',
        label: 'API Key（只发送给本机 Codex，不会写入 Easy Remote 文件）',
        type: 'password',
        confirmLabel: '登录',
        onConfirm: async (apiKey) => {
          const trimmed = apiKey.trim()
          if (trimmed === '') {
            app.toast('请填写 API Key', 'error')
            return
          }
          try {
            await rpc('account/login/start', { type: 'apiKey', apiKey: trimmed })
            invalidatePanel(app, 'account')
            app.toast('API Key 登录成功')
            app.render()
          } catch (error) {
            app.toast(`登录失败：${error.message}`, 'error')
          }
        },
      }),
    }))
  }

  const limits = data?.rateLimits?.rateLimits ?? data?.rateLimits ?? null
  if (limits !== null && typeof limits === 'object') {
    const cardLimits = h('div', { class: 'card' })
    cardLimits.appendChild(h('div', { class: 'card-head' }, h('span', { class: 'label', text: '额度' })))
    for (const [key, label] of [['primary', '主窗口'], ['secondary', '次窗口']]) {
      const window = limits[key]
      if (window && typeof window.usedPercent === 'number') {
        const reset = window.resetsAt ? new Date(window.resetsAt * 1000).toLocaleString() : ''
        cardLimits.appendChild(h('div', { class: 'note', text: `${label}：已用 ${window.usedPercent}%${reset ? ` · 重置 ${reset}` : ''}` }))
      }
    }
    if (limits.credits) {
      cardLimits.appendChild(h('div', { class: 'note', text: `Credits：${limits.credits.balance ?? (limits.credits.unlimited ? '无限' : limits.credits.hasCredits ? '有' : '无')}` }))
    }
    container.appendChild(cardLimits)
  }

  const actionRow = h('div', { class: 'field-row' },
    h('button', {
      class: 'btn',
      text: '刷新',
      onclick: () => {
        invalidatePanel(app, 'account')
        app.render()
      },
    }),
    account !== null && account !== undefined
      ? h('button', {
        class: 'btn danger',
        text: '退出登录',
        onclick: () => confirmSheet(app, {
          title: '退出 Codex 登录',
          message: '会清除本机 Codex 的登录凭据，远程将无法继续使用，直到重新登录。',
          confirmLabel: '退出登录',
          onConfirm: async () => {
            try {
              await rpc('account/logout', {})
              invalidatePanel(app, 'account')
              app.toast('已退出登录')
            } catch (error) {
              app.toast(`退出登录失败：${error.message}`, 'error')
            }
            app.render()
          },
        }),
      })
      : null)
  if (loginRow.childElementCount > 0) container.appendChild(loginRow)
  container.appendChild(actionRow)
  return container
}

function renderModelsPanel(app) {
  return panelContainer(app, 'models', () => app.render())
}

function modelsBody(app, data) {
  const container = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } })
  const providers = data?.providers?.data ?? []
  const defaultProvider = data?.providers?.defaultProviderId ?? ''
  container.appendChild(h('div', { class: 'section-title', text: '提供商' }))
  const providerCard = h('div', { class: 'list-card' })
  for (const provider of providers) {
    providerCard.appendChild(h('div', { class: 'list-row' },
      h('div', { class: 'grow' },
        h('div', { class: 'name', text: provider.name ?? provider.id }),
        h('div', { class: 'desc', text: `${provider.id}${provider.baseUrl ? ` · ${provider.baseUrl}` : ''}` })),
      provider.id === defaultProvider
        ? h('span', { class: 'badge green', text: '默认' })
        : h('button', {
          class: 'btn small',
          text: '设为默认',
          disabled: data?.providers?.canChangeDefault === false,
          onclick: async () => {
            try {
              await rpc('modelProvider/default/set', { providerId: provider.id })
              invalidatePanel(app, 'models')
              app.toast('已切换默认提供商')
            } catch (error) {
              app.toast(`设置失败：${error.message}`, 'error')
            }
            app.render()
          },
        })))
  }
  container.appendChild(providerCard)

  container.appendChild(h('div', { class: 'section-title', text: '模型' }))
  const defaultModel = data?.config?.model ?? ''
  const modelCard = h('div', { class: 'list-card' })
  for (const model of data?.models ?? []) {
    if (model.hidden) continue
    const slug = model.model ?? model.id
    modelCard.appendChild(h('div', { class: 'list-row' },
      h('div', { class: 'grow' },
        h('div', { class: 'name', text: `${model.displayName ?? slug}${model.isDefault ? '（内置默认）' : ''}` }),
        h('div', { class: 'desc', text: `${slug}${model.description ? ` · ${model.description}` : ''}` })),
      defaultModel === slug
        ? h('span', { class: 'badge green', text: '当前' })
        : h('button', {
          class: 'btn small',
          text: '设为默认',
          onclick: async () => {
            try {
              await rpc('config/value/write', { keyPath: 'model', value: slug, mergeStrategy: 'replace' })
              invalidatePanel(app, 'models')
              app.toast(`默认模型已设为 ${slug}`)
            } catch (error) {
              app.toast(`设置失败：${error.message}`, 'error')
            }
            app.render()
          },
        })))
  }
  container.appendChild(modelCard)
  return container
}

const CONFIG_EDITABLE = [
  { key: 'model', label: '默认模型', type: 'text' },
  { key: 'approval_policy', label: '默认审批策略', type: 'select', options: ['untrusted', 'on-request', 'never'] },
  { key: 'sandbox_mode', label: '默认沙箱模式', type: 'select', options: ['read-only', 'workspace-write', 'danger-full-access'] },
  { key: 'model_reasoning_effort', label: '默认推理强度', type: 'text' },
  { key: 'model_verbosity', label: '输出详略（model_verbosity）', type: 'text' },
  { key: 'web_search', label: '网页搜索', type: 'select', options: ['true', 'false'] },
]

function renderConfigPanel(app) {
  return panelContainer(app, 'config', () => app.render())
}

function configBody(app, data) {
  const config = data?.config ?? {}
  const container = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } })
  container.appendChild(h('div', { class: 'banner', text: '这里修改本机 ~/.codex/config.toml 中的常用项；写入前请确认值符合 Codex 配置语法。' }))
  for (const field of CONFIG_EDITABLE) {
    let value = config[field.key]
    if (value === null || value === undefined) value = ''
    if (field.key === 'web_search' && typeof value === 'boolean') value = String(value)
    const input = field.type === 'select'
      ? (() => {
        const select = h('select')
        select.appendChild(h('option', { value: '', text: '未设置（使用默认）' }))
        for (const option of field.options) {
          const node = h('option', { value: option, text: option })
          if (option === String(value)) node.selected = true
          select.appendChild(node)
        }
        return select
      })()
      : h('input', { value: String(value), placeholder: '留空表示不修改' })
    const card = h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('span', { class: 'label', text: field.label }), h('span', { class: 'note', text: field.key })),
      h('div', { class: 'field-row' }, input, h('button', {
        class: 'btn small primary',
        text: '写入',
        onclick: async () => {
          let raw = input.value.trim()
          if (raw === '') {
            app.toast('请填写要写入的值', 'error')
            return
          }
          let parsed = raw
          if (field.key === 'web_search') parsed = raw === 'true'
          try {
            await rpc('config/value/write', { keyPath: field.key, value: parsed, mergeStrategy: 'replace' })
            invalidatePanel(app, 'config')
            app.toast(`${field.key} 已更新`)
          } catch (error) {
            app.toast(`写入失败：${error.message}`, 'error')
          }
          app.render()
        },
      })))
    container.appendChild(card)
  }
  container.appendChild(h('div', { class: 'section-title', text: '完整配置（只读）' }))
  container.appendChild(h('pre', { text: JSON.stringify(config, null, 2) }))
  const keyInput = h('input', { placeholder: '键路径，例如 model 或 mcp_servers.demo.command' })
  const valueInput = h('input', { placeholder: 'JSON 值，例如 "gpt-5"、true、42' })
  container.appendChild(h('div', { class: 'section-title', text: '写入任意配置项' }))
  container.appendChild(h('div', { class: 'card' },
    h('div', { class: 'note', text: '值按 JSON 解析；字符串需要带双引号。将写入本机 ~/.codex/config.toml。' }),
    h('div', { class: 'field' }, h('label', { text: 'keyPath' }), keyInput),
    h('div', { class: 'field' }, h('label', { text: 'value' }), valueInput),
    h('button', {
      class: 'btn primary',
      text: '写入任意配置项',
      onclick: async () => {
        const keyPath = keyInput.value.trim()
        if (keyPath === '') {
          app.toast('请填写 keyPath', 'error')
          return
        }
        let parsed
        try {
          parsed = JSON.parse(valueInput.value)
        } catch {
          app.toast('值必须是有效 JSON（字符串请加双引号）', 'error')
          return
        }
        try {
          await rpc('config/value/write', { keyPath, value: parsed, mergeStrategy: 'replace' })
          invalidatePanel(app, 'config')
          app.toast(`${keyPath} 已更新`)
        } catch (error) {
          app.toast(`写入失败：${error.message}`, 'error')
        }
        app.render()
      },
    })))
  container.appendChild(h('button', {
    class: 'btn',
    text: '重新加载',
    onclick: () => {
      invalidatePanel(app, 'config')
      app.render()
    },
  }))
  return container
}

function renderMcpPanel(app) {
  return panelContainer(app, 'mcp', () => app.render())
}

function mcpBody(app, data) {
  const servers = Array.isArray(data?.data) ? data.data : []
  const container = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } })
  container.appendChild(h('div', { class: 'field-row' },
    h('button', {
      class: 'btn',
      text: '刷新',
      onclick: async () => {
        try {
          await rpc('config/mcpServer/reload', {})
        } catch {
          // reload may be unavailable; the status refresh below still applies
        }
        invalidatePanel(app, 'mcp')
        app.render()
      },
    })))
  if (servers.length === 0) {
    container.appendChild(h('div', { class: 'empty', text: '没有配置 MCP 服务器。' }))
    return container
  }
  for (const server of servers) {
    const tools = server.tools && typeof server.tools === 'object' ? Object.keys(server.tools) : []
    const card = h('div', { class: 'card' })
    card.appendChild(h('div', { class: 'card-head' },
      h('span', { class: 'label', text: server.name ?? 'MCP 服务器' }),
      h('span', { class: 'badge', text: String(server.runtimeStatus ?? server.authStatus ?? '') })))
    const meta = []
    if (typeof server.authStatus === 'string') meta.push(`认证：${server.authStatus}`)
    if (server.runtimeStatus) meta.push(`状态：${server.runtimeStatus}`)
    meta.push(`工具：${tools.length}`)
    card.appendChild(h('div', { class: 'note', text: meta.join(' · ') }))
    if (server.httpUrl) card.appendChild(h('div', { class: 'file-path', text: server.httpUrl }))
    card.appendChild(h('div', { class: 'field-row' },
      h('button', {
        class: 'btn small',
        text: 'OAuth 登录',
        onclick: async () => {
          try {
            const result = await rpc('mcpServer/oauth/login', { name: server.name })
            const url = result?.authorizationUrl
            if (typeof url === 'string' && url !== '') {
              const safeUrl = safeExternalUrl(url)
              app.openSheet({
                title: `MCP OAuth：${server.name}`,
                content: h('div', { class: 'field' },
                  safeUrl !== ''
                    ? h('a', { href: safeUrl, target: '_blank', rel: 'noopener noreferrer', text: '打开授权页面' })
                    : h('div', { class: 'note', text: '授权地址无效（仅支持 http/https），已阻止打开。' }),
                  h('div', { class: 'help', text: '请在本机浏览器完成授权，完成后点刷新。' })),
                actions: [{ label: '关闭', onClick: () => app.closeSheet() }],
              })
            } else {
              app.toast('未返回授权地址')
            }
          } catch (error) {
            app.toast(`OAuth 登录失败：${error.message}`, 'error')
          }
        },
      }),
      h('button', {
        class: 'btn small',
        text: '查看工具',
        onclick: () => app.openSheet({
          title: `工具：${server.name}`,
          content: h('pre', { text: tools.join('\n') || '无' }),
          actions: [{ label: '关闭', onClick: () => app.closeSheet() }],
        }),
      })))
    container.appendChild(card)
  }
  return container
}

function renderSkillsPanel(app) {
  return panelContainer(app, 'skills', () => app.render())
}

function skillsBody(app, data) {
  const groups = Array.isArray(data?.data) ? data.data : []
  const container = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } })
  for (const group of groups) {
    if (group.cwd) container.appendChild(h('div', { class: 'section-title', text: group.cwd }))
    const skills = Array.isArray(group.skills) ? group.skills : []
    if (skills.length === 0) {
      container.appendChild(h('div', { class: 'empty', text: '没有技能' }))
      continue
    }
    const card = h('div', { class: 'list-card' })
    for (const skill of skills) {
      card.appendChild(h('div', { class: 'list-row' },
        h('div', { class: 'grow' },
          h('div', { class: 'name', text: skill.name ?? '技能' }),
          h('div', { class: 'desc', text: (skill.shortDescription ?? skill.description ?? '').slice(0, 140) })),
        h('button', {
          class: 'btn small',
          text: skill.enabled ? '已启用' : '已停用',
          onclick: async () => {
            try {
              await rpc('skills/config/write', { name: skill.name, path: skill.path ?? null, enabled: !skill.enabled })
              invalidatePanel(app, 'skills')
              app.toast(`${skill.name} 已${skill.enabled ? '停用' : '启用'}`)
            } catch (error) {
              app.toast(`操作失败：${error.message}`, 'error')
            }
            app.render()
          },
        })))
    }
    container.appendChild(card)
    if (Array.isArray(group.errors) && group.errors.length > 0) {
      container.appendChild(h('div', { class: 'banner warn', text: `加载问题：${JSON.stringify(group.errors).slice(0, 200)}` }))
    }
  }
  if (groups.length === 0) container.appendChild(h('div', { class: 'empty', text: '没有找到技能。' }))
  return container
}

function renderPluginsPanel(app) {
  return panelContainer(app, 'plugins', () => app.render())
}

function pluginsBody(app, data) {
  const marketplaces = Array.isArray(data?.marketplaces) ? data.marketplaces : []
  const container = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } })
  container.appendChild(h('div', { class: 'field-row' },
    h('button', {
      class: 'btn',
      text: '刷新',
      onclick: () => {
        invalidatePanel(app, 'plugins')
        app.render()
      },
    })))
  for (const marketplace of marketplaces) {
    container.appendChild(h('div', { class: 'section-title', text: marketplace.name ?? '插件市场' }))
    const plugins = Array.isArray(marketplace.plugins) ? marketplace.plugins : []
    if (plugins.length === 0) {
      container.appendChild(h('div', { class: 'empty', text: '没有插件' }))
      continue
    }
    const card = h('div', { class: 'list-card' })
    for (const plugin of plugins) {
      const id = plugin.id ?? plugin.name ?? ''
      card.appendChild(h('div', { class: 'list-row' },
        h('div', { class: 'grow' },
          h('div', { class: 'name', text: `${plugin.name ?? id}${plugin.installed ? ' · 已安装' : ''}` }),
          h('div', { class: 'desc', text: (plugin.description ?? plugin.summary ?? id).slice(0, 140) })),
        plugin.installed
          ? h('button', {
            class: 'btn small',
            text: '卸载',
            onclick: () => confirmSheet(app, {
              title: `卸载插件：${plugin.name ?? id}`,
              message: '卸载后该插件提供的技能与工具将不可用。',
              confirmLabel: '卸载',
              onConfirm: async () => {
                try {
                  await rpc('plugin/uninstall', { pluginId: id })
                  invalidatePanel(app, 'plugins')
                  app.toast('已卸载')
                } catch (error) {
                  app.toast(`卸载失败：${error.message}`, 'error')
                }
                app.render()
              },
            }),
          })
          : h('button', {
            class: 'btn small primary',
            text: '安装',
            onclick: async () => {
              try {
                await rpc('plugin/install', {
                  pluginName: plugin.name ?? id,
                  marketplacePath: marketplace.path ?? null,
                  remoteMarketplaceName: marketplace.path ? null : marketplace.name ?? null,
                })
                invalidatePanel(app, 'plugins')
                app.toast('已安装')
              } catch (error) {
                app.toast(`安装失败：${error.message}`, 'error')
              }
              app.render()
            },
          })))
    }
    container.appendChild(card)
  }
  if (marketplaces.length === 0) {
    container.appendChild(h('div', { class: 'empty', text: '没有可用的插件市场。' }))
  }
  return container
}

function renderHooksPanel(app) {
  return panelContainer(app, 'hooks', () => app.render())
}

function hooksBody(app, data) {
  const groups = Array.isArray(data?.data) ? data.data : []
  const container = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } })
  for (const group of groups) {
    container.appendChild(h('div', { class: 'section-title', text: group.cwd ?? '' }))
    const hooks = Array.isArray(group.hooks) ? group.hooks : []
    if (hooks.length === 0) {
      container.appendChild(h('div', { class: 'note', text: '没有钩子' }))
    } else {
      for (const hook of hooks) {
        const card = h('div', { class: 'card' })
        card.appendChild(h('div', { class: 'card-head' }, h('span', { class: 'label', text: hook.name ?? hook.event ?? '钩子' })))
        card.appendChild(h('details', {}, h('summary', { text: '详情' }), h('pre', { text: JSON.stringify(hook, null, 2) })))
        container.appendChild(card)
      }
    }
    if (Array.isArray(group.errors) && group.errors.length > 0) {
      container.appendChild(h('div', { class: 'banner warn', text: JSON.stringify(group.errors).slice(0, 200) }))
    }
  }
  if (groups.length === 0) container.appendChild(h('div', { class: 'empty', text: '没有钩子。' }))
  return container
}

function renderProjectsPanel(app) {
  return panelContainer(app, 'projects', () => app.render())
}

function projectsBody(app, data) {
  const projects = Array.isArray(data?.data) ? data.data : []
  const container = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } })
  const nameInput = h('input', { placeholder: '项目名称' })
  const rootInput = h('input', { placeholder: '根目录绝对路径' })
  container.appendChild(h('div', { class: 'card' },
    h('div', { class: 'card-head' }, h('span', { class: 'label', text: '创建项目' })),
    nameInput,
    rootInput,
    h('button', {
      class: 'btn primary',
      text: '创建',
      onclick: async () => {
        const name = nameInput.value.trim()
        const root = rootInput.value.trim()
        if (name === '' || !isAbsolutePath(root)) {
          app.toast('请填写项目名称与绝对路径根目录', 'error')
          return
        }
        try {
          await rpc('project/create', {
            idempotencyKey: crypto.randomUUID(),
            name,
            roots: [{ path: root }],
          })
          invalidatePanel(app, 'projects')
          app.toast('项目已创建')
        } catch (error) {
          app.toast(`创建失败：${error.message}`, 'error')
        }
        app.render()
      },
    })))
  if (projects.length === 0) {
    container.appendChild(h('div', { class: 'empty', text: '还没有项目。' }))
  }
  for (const project of projects) {
    const card = h('div', { class: 'card' })
    card.appendChild(h('div', { class: 'card-head' },
      h('span', { class: 'label', text: project.name ?? project.id }),
      h('button', {
        class: 'btn small danger',
        text: '删除',
        onclick: () => confirmSheet(app, {
          title: `删除项目：${project.name ?? ''}`,
          message: '删除项目不会删除磁盘文件与会话记录。',
          confirmLabel: '删除',
          onConfirm: async () => {
            try {
              await rpc('project/delete', { projectId: project.id })
              invalidatePanel(app, 'projects')
              app.toast('项目已删除')
            } catch (error) {
              app.toast(`删除失败：${error.message}`, 'error')
            }
            app.render()
          },
        }),
      })))
    for (const root of project.roots ?? []) {
      card.appendChild(h('div', { class: 'file-path', text: root.path ?? String(root) }))
    }
    container.appendChild(card)
  }
  return container
}

function renderAboutPanel(app) {
  stopSettingsPolling(app)
  const state = app.state ?? {}
  const codex = state.codex ?? {}
  const body = h('div', { class: 'view-pad', style: { paddingBottom: '32px' } })
  const liveNodes = new Map()
  const liveValue = (key) => {
    if (key === 'app-server') return `${app.bridge.state ?? '?'}${app.bridge.lastError ? ` · ${app.bridge.lastError}` : ''}`
    if (key === 'subscribed') return String(app.bridge.subscribedThreads ?? 0)
    if (key === 'pending') return String(app.bridge.pendingRequests ?? 0)
    if (key === 'cloudflared') return `${app.tunnel?.phase ?? 'disabled'}${app.tunnel?.lastError ? ` · ${app.tunnel.lastError}` : ''}`
    return ''
  }
  const rows = [
    ['版本', state.version ?? '?'],
    ['状态目录', state.home ?? ''],
    ['访问方式', app.local ? '本机 127.0.0.1（可修改设置）' : '公网 Cloudflare Access（设置只读）'],
    ['Codex 可执行文件', codex.binary || codex.configuredPath || '未找到'],
    ['Codex 失败原因', codex.error || '无'],
    ['app-server 状态', '', 'app-server'],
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
      app.bridge = next.bridge ?? app.bridge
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
        text: '重启 Codex app-server',
        onclick: () => confirmSheet(app, {
          title: '重启 Codex app-server',
          message: '正在运行的轮次会中断，重连后自动恢复会话订阅。',
          confirmLabel: '重启',
          kind: 'primary',
          onConfirm: async () => {
            try {
              await postJson('/api/setup/restart-codex', {})
              app.toast('已请求重启 Codex')
            } catch (error) {
              app.toast(error.message, 'error')
            }
          },
        }),
      })
      : null))
  body.appendChild(h('div', { class: 'help', text: 'Easy Remote 通过本机 Codex CLI 的 app-server 协议工作；公网访问由 Cloudflare Access 保护。' }))
  body.appendChild(h('div', { class: 'section-title', text: '高级：调用 Codex app-server 方法' }))
  const methodInput = h('input', { value: 'model/list', placeholder: '例如 thread/list' })
  const paramsInput = h('textarea', { rows: 4, placeholder: 'JSON 参数，例如 {}' })
  paramsInput.value = '{}'
  const result = h('pre', { class: 'code', text: '' })
  body.appendChild(h('div', { class: 'card' },
    h('div', { class: 'note', text: '直接调用 Codex app-server 协议方法；参数必须是 JSON 对象。仅用于界面尚未覆盖的高级功能。' }),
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
