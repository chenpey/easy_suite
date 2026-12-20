/**
 * Protocol bridge between Easy Remote's HTTP/SSE clients and the single
 * Codex app-server connection.
 *
 * - One app-server connection serves every browser tab and phone.
 * - Threads are subscribed once on demand so notifications keep flowing while
 *   any client watches or reconnects.
 * - Server-initiated requests (approvals, user input, elicitations) are cached
 *   until a human answers them and replayed to reconnecting clients.
 */
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { RpcError } from './codex-app-server.js'
import { errorMessage } from '../../core/errors.js'

const HUMAN_REQUEST_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
  'execCommandApproval',
  'applyPatchApproval',
])

const REQUEST_TIMEOUT_MS = 120_000
const COMMAND_EXEC_TIMEOUT_MS = 30 * 60 * 1000
const MAX_SUBSCRIPTIONS = 200
const MAX_WORKSPACE_ROOTS = 200
const MAX_TERMINALS = 16
const TERMINAL_BUFFER_BYTES = 2_000_000
const RESUBSCRIBE_CONCURRENCY = 6

export function detectShell(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const comspec = typeof env?.COMSPEC === 'string' && env.COMSPEC !== '' ? env.COMSPEC : 'powershell.exe'
    return [comspec]
  }
  const raw = typeof env?.SHELL === 'string' ? env.SHELL : ''
  const shell = raw !== '' && raw.startsWith('/') && !/\s/.test(raw) ? raw : '/bin/bash'
  return [shell, '-l']
}

const THREAD_SCOPED_METHODS = new Set([
  'thread/read',
  'thread/name/set',
  'thread/compact/start',
  'thread/revert',
  'thread/settings/update',
  'thread/queue/add',
  'thread/queue/list',
  'thread/queue/delete',
  'thread/queue/update',
  'thread/queue/reorder',
  'thread/queue/start',
  'thread/fork',
  'review/start',
  'turn/start',
  'turn/steer',
  'turn/interrupt',
])

export class Bridge extends EventEmitter {
  #appServer
  #logger
  #env
  #platform
  #subscribed = new Set()
  #subscribeInflight = new Map()
  #pending = new Map()
  #terminals = new Map()
  #workspaceRoots = new Set()
  #lastError = ''
  #resubscribeToken = 0

  constructor({ appServer, logger, env = process.env, platform = process.platform }) {
    super()
    this.setMaxListeners(0)
    this.#appServer = appServer
    this.#logger = logger
    this.#env = env
    this.#platform = platform

    appServer.on('state', ({ state, error }) => {
      if (state === 'ready') this.#lastError = ''
      else if (error !== undefined) this.#lastError = error
      if (state !== 'ready') {
        this.#resubscribeToken += 1
        for (const terminal of this.#terminals.values()) {
          if (terminal.running) {
            terminal.running = false
            terminal.updatedAt = Date.now()
          }
        }
      }
      if (state !== 'ready' && this.#pending.size > 0) {
        // The app-server dropped these unanswered requests; hide them so
        // clients do not keep showing approval cards after a crash.
        for (const key of [...this.#pending.keys()]) {
          this.#pending.delete(key)
          this.emit('event', { type: 'serverRequestResolved', requestId: key })
        }
      }
      this.#emitStatus()
    })
    appServer.on('ready', () => {
      // Re-subscribe threads this bridge was watching before a restart so
      // turn/approval notifications resume and clients can refresh state.
      this.#resubscribeThreads()
    })
    appServer.on('notification', (method, params) => this.#onNotification(method, params))
    appServer.on('serverRequest', (rawId, method, params) => this.#onServerRequest(rawId, method, params))
  }

  status() {
    return {
      ...this.#appServer.status(),
      subscribedThreads: this.#subscribed.size,
      pendingRequests: this.#pending.size,
      lastError: this.#lastError || this.#appServer.status().lastError,
    }
  }

  getPendingRequests() {
    return [...this.#pending.values()].map(({ requestId, method, params, receivedAt }) => ({
      requestId,
      method,
      params,
      receivedAt,
    }))
  }

  getWorkspaceRoots() {
    return [...this.#workspaceRoots]
  }

  #addSubscribed(threadId) {
    if (this.#subscribed.has(threadId)) return
    // shortcut: 200 watched threads, raise if users routinely watch more at once
    if (this.#subscribed.size >= MAX_SUBSCRIPTIONS) {
      const oldest = this.#subscribed.values().next().value
      if (oldest !== undefined) this.#subscribed.delete(oldest)
    }
    this.#subscribed.add(threadId)
  }

  #resubscribeThreads() {
    const token = (this.#resubscribeToken += 1)
    const threadIds = [...this.#subscribed]
    let cursor = 0
    const worker = async () => {
      while (token === this.#resubscribeToken) {
        const threadId = threadIds[cursor]
        cursor += 1
        if (threadId === undefined) return
        if (!this.#subscribed.has(threadId)) continue
        try {
          await this.#appServer.request('thread/resume', { threadId, excludeTurns: true })
        } catch (error) {
          if (token !== this.#resubscribeToken) return
          this.#logger?.warn?.(`easyremote: 重启后恢复会话 ${threadId} 失败（${errorMessage(error)}）`)
        }
      }
    }
    // shortcut: 6 concurrent resumes per reconnect, raise if 200 watched threads become routine
    const workerCount = Math.min(RESUBSCRIBE_CONCURRENCY, threadIds.length)
    for (let index = 0; index < workerCount; index += 1) void worker()
  }

  #recordWorkspaceRoot(raw) {
    if (typeof raw !== 'string' || raw === '' || !isAbsolute(raw)) return
    if (this.#workspaceRoots.has(raw)) return
    // shortcut: 200 workspace roots, raise if one run opens more projects
    if (this.#workspaceRoots.size >= MAX_WORKSPACE_ROOTS) {
      const oldest = this.#workspaceRoots.values().next().value
      if (oldest !== undefined) this.#workspaceRoots.delete(oldest)
    }
    this.#workspaceRoots.add(raw)
  }

  #recordThreadResult(result) {
    if (result === null || typeof result !== 'object') return
    if (Array.isArray(result.data)) {
      for (const thread of result.data) this.#recordWorkspaceRoot(thread?.cwd)
    }
    if (Array.isArray(result.threads)) {
      for (const thread of result.threads) this.#recordWorkspaceRoot(thread?.cwd)
    }
    this.#recordWorkspaceRoot(result.thread?.cwd ?? result.cwd)
  }

  #reserveTerminalSlot() {
    if (this.#terminals.size < MAX_TERMINALS) return
    for (const [handle, terminal] of this.#terminals) {
      if (this.#terminals.size < MAX_TERMINALS) break
      if (!terminal.running) this.#terminals.delete(handle)
    }
    if (this.#terminals.size >= MAX_TERMINALS) {
      throw new RpcError(`终端数量已达上限（${MAX_TERMINALS}），请先终止不再使用的终端`, { code: -32000 })
    }
  }

  #recordTerminal({ handle, command, cwd }) {
    if (typeof handle !== 'string' || handle === '') return undefined
    const now = Date.now()
    const entry = {
      handle,
      command: Array.isArray(command) ? command.map(String) : [],
      cwd: typeof cwd === 'string' ? cwd : '',
      chunks: [],
      head: 0,
      bytes: 0,
      running: true,
      exitCode: null,
      truncated: false,
      createdAt: now,
      updatedAt: now,
    }
    this.#terminals.set(handle, entry)
    return entry
  }

  #appendTerminalOutput(params) {
    const handle = typeof params?.processHandle === 'string' ? params.processHandle : ''
    const entry = handle === '' ? undefined : this.#terminals.get(handle)
    if (entry === undefined) return
    const encoded = typeof params.deltaBase64 === 'string' ? params.deltaBase64 : ''
    if (encoded === '') return
    const buffer = Buffer.from(encoded, 'base64')
    if (buffer.length === 0) return
    entry.updatedAt = Date.now()
    if (buffer.length > TERMINAL_BUFFER_BYTES) {
      entry.chunks = [Buffer.from(buffer.subarray(buffer.length - TERMINAL_BUFFER_BYTES))]
      entry.head = 0
      entry.bytes = TERMINAL_BUFFER_BYTES
      entry.truncated = true
      return
    }
    entry.chunks.push(buffer)
    entry.bytes += buffer.length
    while (entry.bytes > TERMINAL_BUFFER_BYTES && entry.head < entry.chunks.length) {
      entry.bytes -= entry.chunks[entry.head].length
      entry.head += 1
      entry.truncated = true
    }
    if (entry.head === entry.chunks.length) {
      entry.chunks = []
      entry.head = 0
    } else if (entry.head >= 64 || entry.head * 2 >= entry.chunks.length) {
      entry.chunks = entry.chunks.slice(entry.head)
      entry.head = 0
    }
  }

  /** Ensure notifications for this thread reach the bridge (idempotent). */
  async subscribeThread(threadId) {
    if (typeof threadId !== 'string' || threadId === '') {
      throw new RpcError('threadId 必填', { code: -32602 })
    }
    if (this.#subscribed.has(threadId)) return { subscribed: true }
    const inflight = this.#subscribeInflight.get(threadId)
    if (inflight !== undefined) return inflight
    const promise = (async () => {
      await this.#appServer.request('thread/resume', { threadId, excludeTurns: true })
      this.#addSubscribed(threadId)
      return { subscribed: true }
    })()
    this.#subscribeInflight.set(threadId, promise)
    try {
      return await promise
    } finally {
      if (this.#subscribeInflight.get(threadId) === promise) this.#subscribeInflight.delete(threadId)
    }
  }

  /**
   * Handle one client RPC. Thread lifecycle bookkeeping happens here; every
   * other method is forwarded verbatim so the whole app-server surface stays
   * reachable as the protocol grows.
   */
  async rpc(method, params) {
    if (typeof method !== 'string' || method === '') {
      throw new RpcError('method 必填', { code: -32602 })
    }
    if (method === 'easyremote/thread/subscribe') {
      return this.subscribeThread(params?.threadId)
    }
    if (method === 'thread/unsubscribe') {
      throw new RpcError('Easy Remote 统一管理会话订阅，无需客户端退订', { code: -32601 })
    }
    if (method === 'easyremote/process/shell') {
      const command = detectShell(this.#env, this.#platform)
      return { command, label: command.join(' ') }
    }
    if (method === 'easyremote/process/list') {
      return [...this.#terminals.values()].map((entry) => ({
        handle: entry.handle,
        command: entry.command,
        cwd: entry.cwd,
        bytes: entry.bytes,
        running: entry.running,
        exitCode: entry.exitCode,
        truncated: entry.truncated,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      }))
    }
    if (method === 'easyremote/process/read') {
      const handle = typeof params?.processHandle === 'string' ? params.processHandle : ''
      if (handle === '') throw new RpcError('processHandle 必填', { code: -32602 })
      const entry = this.#terminals.get(handle)
      if (entry === undefined) throw new RpcError('终端不存在', { code: -32602 })
      return {
        processHandle: entry.handle,
        chunks: entry.chunks.slice(entry.head).map((chunk) => chunk.toString('base64')),
        bytes: entry.bytes,
        running: entry.running,
        exitCode: entry.exitCode,
        truncated: entry.truncated,
      }
    }
    if (method === 'easyremote/process/spawn') {
      const cwd = typeof params?.cwd === 'string' ? params.cwd : ''
      const processHandle = randomUUID()
      // shortcut: 16 mirrored terminals, raise if users keep many concurrent shells
      this.#reserveTerminalSlot()
      const command = detectShell(this.#env, this.#platform)
      const entry = this.#recordTerminal({ handle: processHandle, command, cwd })
      try {
        await this.#appServer.request('process/spawn', {
          processHandle,
          command,
          ...(cwd === '' ? {} : { cwd }),
          tty: true,
          streamStdin: true,
          streamStdoutStderr: true,
          size: params?.size,
          outputBytesCap: TERMINAL_BUFFER_BYTES,
        })
      } catch (error) {
        if (entry !== undefined && this.#terminals.get(entry.handle) === entry) {
          this.#terminals.delete(entry.handle)
        }
        throw error
      }
      return { processHandle, command, label: command.join(' '), cwd }
    }
    if (method === 'easyremote/process/kill') {
      const handle = typeof params?.processHandle === 'string' ? params.processHandle : ''
      if (handle === '') throw new RpcError('processHandle 必填', { code: -32602 })
      const result = await this.#appServer.request('process/kill', { processHandle: handle })
      const entry = this.#terminals.get(handle)
      if (entry !== undefined) {
        entry.running = false
        entry.updatedAt = Date.now()
      }
      return result
    }
    if (method === 'thread/list' || method === 'thread/search') {
      const result = await this.#appServer.request(method, params ?? {})
      if (method === 'thread/list') this.#recordThreadResult(result)
      return result
    }
    if (method === 'thread/resume') {
      const result = await this.#appServer.request(method, params ?? {})
      const id = result?.thread?.id ?? params?.threadId
      if (typeof id === 'string' && id !== '') this.#addSubscribed(id)
      this.#recordThreadResult(result)
      return result
    }
    if (method === 'thread/start' || method === 'thread/fork') {
      const result = await this.#appServer.request(method, params ?? {})
      const id = result?.thread?.id
      if (typeof id === 'string' && id !== '') this.#addSubscribed(id)
      this.#recordThreadResult(result)
      return result
    }

    const threadId = typeof params?.threadId === 'string' ? params.threadId : ''
    if (threadId !== '' && THREAD_SCOPED_METHODS.has(method) && !this.#subscribed.has(threadId)) {
      // Best-effort: a read-only lookup (e.g. an ephemeral thread that cannot
      // resume) still proceeds to the real method and reports its own error.
      await this.subscribeThread(threadId).catch(() => undefined)
    }

    if (method === 'process/spawn') {
      const handle = typeof params?.processHandle === 'string' ? params.processHandle : ''
      if (handle !== '' && !this.#terminals.has(handle)) this.#reserveTerminalSlot()
      const entry = this.#recordTerminal({ handle, command: params?.command, cwd: params?.cwd })
      try {
        return await this.#appServer.request(method, params ?? {}, { timeoutMs: REQUEST_TIMEOUT_MS })
      } catch (error) {
        if (entry !== undefined && this.#terminals.get(entry.handle) === entry) {
          this.#terminals.delete(entry.handle)
        }
        throw error
      }
    }

    const timeoutMs = method === 'command/exec' ? COMMAND_EXEC_TIMEOUT_MS : REQUEST_TIMEOUT_MS
    const result = await this.#appServer.request(method, params ?? {}, { timeoutMs })

    if (method === 'thread/read') this.#recordThreadResult(result)
    if (method === 'fs/readDirectory' && typeof params?.path === 'string') {
      // Directories the user explicitly browses become allowed /api/file and
      // /api/stat roots, so files outside Codex thread workspaces still open.
      this.#recordWorkspaceRoot(params.path)
    }
    if (method === 'thread/archive' || method === 'thread/delete') {
      this.#subscribed.delete(threadId)
    }
    return result
  }

  /** Answer a pending server request. First answer wins. */
  respondToServerRequest(requestId, payload) {
    const key = String(requestId ?? '')
    const entry = this.#pending.get(key)
    if (entry === undefined) {
      const error = new RpcError('该请求不存在或已处理', { code: 409 })
      error.statusCode = 409
      throw error
    }
    const { result, error } = payload ?? {}
    if (error !== undefined) {
      if (error === null || typeof error !== 'object') {
        throw new RpcError('error 必须是对象', { code: -32602 })
      }
      this.#appServer.respond(entry.rawId, { error })
    } else {
      this.#appServer.respond(entry.rawId, { result: result === undefined ? null : result })
    }
    this.#pending.delete(key)
    this.emit('event', { type: 'serverRequestResolved', requestId: key })
    return { ok: true }
  }

  #emitStatus() {
    this.emit('event', { type: 'status', bridge: this.status() })
  }

  #onNotification(method, params) {
    if (method === 'serverRequest/resolved') {
      const key = String(params?.requestId ?? '')
      if (this.#pending.delete(key)) {
        this.emit('event', { type: 'serverRequestResolved', requestId: key })
      }
    }
    if (method === 'thread/started' && typeof params?.thread?.id === 'string') {
      this.#addSubscribed(params.thread.id)
      this.#recordWorkspaceRoot(params.thread.cwd)
    }
    if (method === 'thread/deleted') {
      const id = typeof params?.threadId === 'string' ? params.threadId : params?.thread?.id
      if (typeof id === 'string' && id !== '') this.#subscribed.delete(id)
    }
    if (method === 'process/outputDelta') {
      this.#appendTerminalOutput(params)
    }
    if (method === 'process/exited') {
      const handle = typeof params?.processHandle === 'string' ? params.processHandle : ''
      const entry = handle === '' ? undefined : this.#terminals.get(handle)
      if (entry !== undefined) {
        entry.running = false
        entry.exitCode = typeof params.exitCode === 'number' ? params.exitCode : null
        entry.updatedAt = Date.now()
      }
    }
    this.emit('event', { type: 'notification', method, params })
  }

  #onServerRequest(rawId, method, params) {
    if (!HUMAN_REQUEST_METHODS.has(method)) {
      this.#logger?.warn?.(`easyremote: 自动拒绝不支持的客户端请求 ${method}`)
      try {
        this.#appServer.respond(rawId, {
          error: { code: -32601, message: `Easy Remote 不支持客户端请求 ${method}` },
        })
      } catch (error) {
        this.#logger?.warn?.(`easyremote: 回复客户端请求失败（${errorMessage(error)}）`)
      }
      return
    }
    const requestId = String(rawId)
    const entry = { rawId, requestId, method, params, receivedAt: Date.now() }
    this.#pending.set(requestId, entry)
    this.emit('event', {
      type: 'serverRequest',
      requestId,
      method,
      params,
      receivedAt: entry.receivedAt,
    })
  }
}
