/**
 * JSON-RPC client for `codex app-server` over stdio.
 *
 * The app-server is the single source of truth for threads, turns, approvals
 * and terminals. This class owns the child process lifecycle, request
 * correlation, initialization handshake and capped restart backoff.
 */
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { errorMessage } from '../../core/errors.js'

const MAX_LINE_BYTES = 128 * 1024 * 1024
const INITIALIZE_TIMEOUT_MS = 30_000
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000
const MAX_BACKOFF_MS = 15_000
const STDERR_RING_BYTES = 4 * 1024

export class RpcError extends Error {
  constructor(message, { code = -32000, data } = {}) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    if (data !== undefined) this.data = data
  }

  toJSON() {
    return this.data === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, data: this.data }
  }
}

/**
 * Incremental newline-delimited JSON reader. Buffers chunks until a newline,
 * caps buffered bytes immediately on every chunk, and after an oversized line
 * discards only through the next newline before resuming with later lines.
 */
export class JsonLineReader {
  #chunks = []
  #bufferedBytes = 0
  #discarding = false
  #maxLineBytes
  #onLine
  #onOverflow

  constructor({ maxLineBytes = MAX_LINE_BYTES, onLine, onOverflow } = {}) {
    this.#maxLineBytes = maxLineBytes
    this.#onLine = onLine
    this.#onOverflow = onOverflow
  }

  reset() {
    this.#chunks = []
    this.#bufferedBytes = 0
    this.#discarding = false
  }

  push(chunk) {
    let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    while (buffer.length > 0) {
      if (this.#discarding) {
        const newline = buffer.indexOf(0x0a)
        if (newline === -1) return
        this.#discarding = false
        buffer = buffer.subarray(newline + 1)
        continue
      }
      const newline = buffer.indexOf(0x0a)
      if (newline === -1) {
        const nextBytes = this.#bufferedBytes + buffer.length
        if (nextBytes > this.#maxLineBytes) {
          this.#chunks = []
          this.#bufferedBytes = 0
          this.#discarding = true
          this.#onOverflow?.()
          return
        }
        this.#chunks.push(Buffer.from(buffer))
        this.#bufferedBytes = nextBytes
        return
      }
      if (this.#bufferedBytes + newline > this.#maxLineBytes) {
        this.#chunks = []
        this.#bufferedBytes = 0
        this.#onOverflow?.()
        buffer = buffer.subarray(newline + 1)
        continue
      }
      const tail = buffer.subarray(0, newline)
      const lineBuffer = this.#chunks.length === 0 ? tail : Buffer.concat([...this.#chunks, tail])
      this.#chunks = []
      this.#bufferedBytes = 0
      const line = lineBuffer.toString('utf8').trim()
      if (line !== '') this.#onLine?.(line)
      buffer = buffer.subarray(newline + 1)
    }
  }
}

export class CodexAppServer extends EventEmitter {
  #binary
  #logger
  #version
  #env
  #platform
  #state = 'stopped'
  #child
  #generation = 0
  #nextId = 1
  #pending = new Map()
  #ready = false
  #stopped = true
  #retryTimer
  #restarts = 0
  #startedAt = 0
  #stderrRing = ''
  #reader
  #lastError = ''
  #lifecycle = Promise.resolve()

  constructor({ binary, logger, version = '0.0.0', env = process.env, platform = process.platform }) {
    super()
    this.#binary = binary
    this.#logger = logger
    this.#version = version
    this.#env = env
    this.#platform = platform
    this.#reader = new JsonLineReader({
      maxLineBytes: MAX_LINE_BYTES,
      onLine: (line) => this.#onLine(line),
      onOverflow: () => this.#logger?.warn?.('easyremote: Codex app-server 单行输出过大，已丢弃该行'),
    })
  }

  get state() {
    return this.#state
  }

  get ready() {
    return this.#ready
  }

  status() {
    return { state: this.#state, ready: this.#ready, restarts: this.#restarts, lastError: this.#lastError }
  }

  start() {
    if (!this.#stopped) return
    this.#stopped = false
    this.#restarts = 0
    this.#clearRetry()
    this.#generation += 1
    const generation = this.#generation
    void this.#enqueueLifecycle(async () => {
      await this.#stopChild()
      if (generation !== this.#generation || this.#stopped) return
      void this.#spawnLoop(generation)
    })
  }

  /** Switch to a different executable and reconnect immediately. */
  setBinary(binary) {
    if (binary === this.#binary) return Promise.resolve()
    this.#binary = binary
    this.#restarts = 0
    return this.#recycle(new RpcError('Codex app-server 正在切换可执行文件', { code: -32000 }))
  }

  /** Force a reconnect with the current executable. */
  restart() {
    this.#restarts = 0
    return this.#recycle(new RpcError('Codex app-server 正在重启', { code: -32000 }))
  }

  #recycle(error) {
    this.#clearRetry()
    this.#generation += 1
    const generation = this.#generation
    this.#ready = false
    this.#rejectAll(error)
    return this.#enqueueLifecycle(async () => {
      await this.#stopChild(error)
      if (generation !== this.#generation || this.#stopped) return
      void this.#spawnLoop(generation)
    })
  }

  async stop() {
    this.#stopped = true
    this.#generation += 1
    this.#clearRetry()
    this.#ready = false
    this.#setState('stopped')
    const error = new RpcError('Codex app-server 已停止', { code: -32000 })
    this.#rejectAll(error)
    await this.#enqueueLifecycle(() => this.#stopChild(error))
  }

  /**
   * Send a JSON-RPC request and resolve with its result.
   * `timeoutMs: 0` disables the deadline (used for long-running commands).
   */
  request(method, params, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    if (!this.#ready || this.#child === undefined) {
      return Promise.reject(new RpcError('Codex app-server 尚未就绪', { code: -32002 }))
    }
    return this.#rawRequest(method, params, { timeoutMs })
  }

  notify(method, params) {
    if (this.#child === undefined || this.#child.stdin.destroyed) return
    this.#write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  /** Answer a server-initiated request (approval, user input, elicitation). */
  respond(id, { result, error } = {}) {
    if (this.#child === undefined || this.#child.stdin.destroyed) {
      throw new RpcError('Codex app-server 尚未就绪', { code: -32002 })
    }
    if (error !== undefined) {
      this.#write({ jsonrpc: '2.0', id, error: { code: error.code ?? -32000, message: error.message ?? 'error', ...(error.data !== undefined ? { data: error.data } : {}) } })
    } else {
      this.#write({ jsonrpc: '2.0', id, result: result === undefined ? null : result })
    }
  }

  #setState(state, error = '') {
    this.#state = state
    if (error !== '') this.#lastError = error
    this.emit('state', { state, error: error === '' ? undefined : error })
  }

  #write(message) {
    try {
      this.#child?.stdin.write(`${JSON.stringify(message)}\n`)
    } catch (error) {
      this.#logger?.warn?.(`easyremote: 写入 Codex app-server 失败（${errorMessage(error)}）`)
    }
  }

  #rawRequest(method, params, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    const id = this.#nextId
    this.#nextId += 1
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: undefined, method }
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.#pending.get(id) !== entry) return
          this.#pending.delete(id)
          reject(new RpcError(`Codex 请求超时：${method}`, { code: -32001 }))
        }, timeoutMs)
        entry.timer.unref?.()
      }
      this.#pending.set(id, entry)
      this.#write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
    })
  }

  #rejectAll(error) {
    for (const entry of this.#pending.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.#pending.clear()
  }

  #clearRetry() {
    if (this.#retryTimer !== undefined) {
      clearTimeout(this.#retryTimer)
      this.#retryTimer = undefined
    }
  }

  #enqueueLifecycle(task) {
    const run = this.#lifecycle.then(task, task)
    this.#lifecycle = run.catch(() => undefined)
    return run
  }

  #stopChild(error) {
    if (error !== undefined) this.#rejectAll(error)
    const child = this.#child
    if (child === undefined) return Promise.resolve()
    if (child.exitCode !== null || child.signalCode !== null) {
      if (this.#child === child) this.#child = undefined
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      let settled = false
      let killTimer
      let fallbackTimer
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        clearTimeout(fallbackTimer)
        child.off('exit', finish)
        if (this.#child === child) this.#child = undefined
        resolve()
      }
      child.once('exit', finish)
      try {
        child.kill('SIGTERM')
      } catch {
        finish()
        return
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
        fallbackTimer = setTimeout(finish, 400)
        fallbackTimer.unref?.()
      }, 4000)
      killTimer.unref?.()
    })
  }

  async #spawnLoop(generation) {
    if (generation !== this.#generation || this.#stopped) return
    this.#ready = false
    this.#reader.reset()
    this.#stderrRing = ''
    this.#setState('starting')

    let child
    try {
      child = spawn(this.#binary, ['app-server'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: this.#env,
      })
    } catch (error) {
      if (generation !== this.#generation || this.#stopped) return
      this.#lastError = `无法启动 Codex：${errorMessage(error)}`
      this.#logger?.warn?.(`easyremote: ${this.#lastError}`)
      this.#setState('error', this.#lastError)
      this.#backoff(generation)
      return
    }
    this.#child = child
    this.#startedAt = performance.now()

    child.stdout.on('data', (chunk) => this.#onStdout(chunk, generation))
    child.stdout.on('error', () => {})
    child.stderr.on('data', (chunk) => {
      if (generation !== this.#generation) return
      this.#stderrRing = (this.#stderrRing + chunk.toString('utf8')).slice(-STDERR_RING_BYTES)
    })
    child.stderr.on('error', () => {})
    child.stdin.on('error', () => {})
    child.once('error', (error) => {
      if (generation !== this.#generation || this.#stopped) return
      this.#logger?.warn?.(`easyremote: Codex app-server 进程错误（${errorMessage(error)}）`)
      this.#lastError = errorMessage(error)
    })
    child.once('exit', (code, signal) => {
      if (this.#child === child) this.#child = undefined
      if (generation !== this.#generation) return
      this.#ready = false
      this.#rejectAll(new RpcError('Codex app-server 已退出', { code: -32000 }))
      if (this.#stopped) return
      if (performance.now() - this.#startedAt >= 60_000) this.#restarts = 0
      const tail = this.#stderrRing.trim().split('\n').slice(-1)[0]?.slice(0, 300) ?? ''
      this.#lastError = `Codex app-server 退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）${tail === '' ? '' : `：${tail}`}`
      this.#logger?.warn?.(`easyremote: ${this.#lastError}`)
      this.#setState('error', this.#lastError)
      this.#backoff(generation)
    })

    try {
      const init = await this.#rawRequest('initialize', {
        clientInfo: { name: 'easyremote', title: 'Easy Remote', version: this.#version },
        capabilities: { experimentalApi: true, requiredHumanApproval: true },
      }, { timeoutMs: INITIALIZE_TIMEOUT_MS })
      if (generation !== this.#generation || this.#stopped) return
      this.#write({ jsonrpc: '2.0', method: 'initialized' })
      this.#ready = true
      this.#setState('ready')
      this.emit('ready', init)
    } catch (error) {
      if (generation !== this.#generation || this.#stopped) return
      this.#lastError = `Codex app-server 初始化失败：${errorMessage(error)}`
      this.#logger?.warn?.(`easyremote: ${this.#lastError}`)
      this.#setState('error', this.#lastError)
      this.#generation += 1
      const nextGeneration = this.#generation
      this.#clearRetry()
      void this.#enqueueLifecycle(async () => {
        await this.#stopChild()
        if (nextGeneration !== this.#generation || this.#stopped) return
        this.#backoff(nextGeneration)
      })
    }
  }

  #onStdout(chunk, generation) {
    if (generation !== this.#generation) return
    this.#reader.push(chunk)
  }

  #onLine(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
        this.#logger?.warn?.('easyremote: 收到无法解析的 Codex app-server 输出行')
      return
    }
    if (message === null || typeof message !== 'object') return
    const hasId = Object.hasOwn(message, 'id')
    const hasMethod = typeof message.method === 'string'
    if (hasMethod && hasId) {
      this.emit('serverRequest', message.id, message.method, message.params)
      return
    }
    if (hasMethod) {
      this.emit('notification', message.method, message.params)
      return
    }
    if (!hasId) return
    const entry = this.#pending.get(message.id)
    if (entry === undefined) return
    this.#pending.delete(message.id)
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    if (message.error !== undefined && message.error !== null) {
      const error = message.error
      entry.reject(new RpcError(typeof error.message === 'string' ? error.message : 'Codex 请求失败', {
        code: typeof error.code === 'number' ? error.code : -32000,
        data: error.data,
      }))
    } else {
      entry.resolve(message.result)
    }
  }

  #backoff(generation) {
    if (generation !== this.#generation || this.#stopped) return
    const base = Math.min(1000 * 2 ** Math.min(this.#restarts, 4), MAX_BACKOFF_MS)
    const delay = Math.round(base * (0.8 + Math.random() * 0.4))
    this.#restarts += 1
    this.#clearRetry()
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined
      void this.#spawnLoop(generation)
    }, delay)
    this.#retryTimer.unref?.()
  }
}
