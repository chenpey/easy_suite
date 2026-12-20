/**
 * PTY terminal view and SSE output sink.
 */
import { base64ToBytes, bytesToBase64, rpc } from '../api.js'
import { h, isAbsolutePath, stripAnsi } from '../render.js'

const TERMINAL_MAX_CHARS = 300_000

export function createTerminalState() {
  return {
    handle: null,
    output: '',
    pending: '',
    flushQueued: false,
    running: false,
    cwd: '',
    shell: '',
    busy: false,
    attaching: false,
    decoder: null,
  }
}

export function handleTerminalNotification(app, method, params) {
  if (method === 'process/outputDelta') {
    const term = app.terminal
    if (params.processHandle !== term.handle) return true
    if (term.decoder === null) term.decoder = new TextDecoder()
    let text
    try {
      text = term.decoder.decode(base64ToBytes(params.deltaBase64 ?? ''), { stream: true })
    } catch {
      return true
    }
    text = stripAnsi(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    appendTerminalOutput(app, text)
    return true
  }
  if (method === 'process/exited') {
    const term = app.terminal
    if (params.processHandle !== term.handle) return true
    term.running = false
    appendTerminalOutput(app, `\n[进程退出：${params.exitCode ?? '?'}]\n`)
    updateTerminalStatus(app)
    return true
  }
  return false
}

export function stopTerminalObserver(app) {
  app.terminalObserver?.disconnect()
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
