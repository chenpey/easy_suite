/**
 * cloudflared supervision for a token-managed Cloudflare Tunnel.
 * Output stays in memory only; logs carry state transitions and exit facts,
 * never the tunnel token.
 */
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { errorMessage } from './errors.js'

const MAX_BACKOFF_MS = 30_000
const OUTPUT_RING_BYTES = 8 * 1024
const CONNECTED_PATTERN = /Registered tunnel connection/i
const FALLBACK_PATHS = ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared']

export function buildChildEnv(ambient = process.env, { token } = {}) {
  const env = { ...ambient }
  for (const key of Object.keys(env)) {
    // Intentional undefined tombstones: DSH merges this env over the host env,
    // so deleting the key would let the host's TUNNEL_*/CLOUDFLARE_* value leak through.
    if (/^(?:TUNNEL_|CLOUDFLARE_)/i.test(key)) env[key] = undefined
  }
  env.TUNNEL_LOGLEVEL = 'info'
  if (token !== undefined) env.TUNNEL_TOKEN = token
  return env
}

/** Copy ambient env with every TUNNEL_* / CLOUDFLARE_* key removed for the Codex child tree. */
export function sanitizeChildEnv(ambient = process.env) {
  const env = {}
  for (const [key, value] of Object.entries(ambient ?? {})) {
    if (!/^(?:TUNNEL_|CLOUDFLARE_)/i.test(key)) env[key] = value
  }
  return env
}

async function isExecutable(path) {
  if (path === '') return false
  try {
    await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function resolveExecutable(name, configuredPath = '', extraDirs = []) {
  if (configuredPath !== '') {
    if (await isExecutable(configuredPath)) return configuredPath
    throw new Error(`指定的可执行文件不存在或不可执行：${configuredPath}`)
  }
  const dirs = [
    ...(typeof process.env.PATH === 'string' ? process.env.PATH.split(delimiter) : []),
    ...extraDirs,
    ...FALLBACK_PATHS.map((item) => item.slice(0, item.lastIndexOf('/'))),
  ]
  const seen = new Set()
  for (const dir of dirs) {
    if (dir === '' || seen.has(dir)) continue
    seen.add(dir)
    const candidate = join(dir, name)
    if (await isExecutable(candidate)) return candidate
  }
  throw new Error(`找不到可执行的 ${name}；请在设置中填写绝对路径，或确认它已加入 PATH`)
}

export async function resolveCloudflaredExecutable(configuredPath = '') {
  return resolveExecutable('cloudflared', configuredPath)
}

export class CloudflaredSupervisor {
  #logger
  #home
  #generation = 0
  #child
  #retryTimer
  #restarts = 0
  #startedAt = 0
  #connected = false
  #desired = { enabled: false, token: '', executablePath: '' }
  #phase = 'disabled'
  #lastError = ''
  #lifecycle = Promise.resolve()

  constructor({ logger, home = homedir() }) {
    this.#logger = logger
    this.#home = home
  }

  /** Reconcile the running child with the desired remote state. */
  apply({ enabled, token = '', configuredPath = '' }) {
    const same = enabled && token !== ''
      && this.#desired.enabled === enabled
      && this.#desired.token === token
      && this.#desired.executablePath === configuredPath
    this.#desired = { enabled, token, executablePath: configuredPath }
    if (same) return Promise.resolve()
    this.#generation += 1
    const generation = this.#generation
    this.#clearRetry()
    this.#restarts = 0
    this.#connected = false
    this.#lastError = ''
    const start = enabled && token !== ''
    this.#phase = start ? 'starting' : 'disabled'
    return this.#enqueueLifecycle(async () => {
      await this.#stopChild()
      if (generation !== this.#generation) return
      if (!start) return
      void this.#spawnLoop(generation)
    })
  }

  async stop() {
    this.#generation += 1
    this.#desired = { enabled: false, token: '', executablePath: '' }
    this.#clearRetry()
    this.#phase = 'disabled'
    this.#connected = false
    await this.#enqueueLifecycle(() => this.#stopChild())
  }

  status() {
    return {
      phase: this.#phase,
      connected: this.#connected,
      restarts: this.#restarts,
      lastError: this.#lastError,
    }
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

  #stopChild() {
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
          // The child may have exited between the timeout and kill.
        }
        fallbackTimer = setTimeout(finish, 500)
        fallbackTimer.unref?.()
      }, 5000)
      killTimer.unref?.()
    })
  }

  async #spawnLoop(generation) {
    if (generation !== this.#generation) return
    const { token, executablePath } = this.#desired
    let executable
    try {
      executable = await resolveCloudflaredExecutable(executablePath)
    } catch (error) {
      if (generation !== this.#generation) return
      this.#phase = 'error'
      this.#lastError = errorMessage(error)
      this.#logger?.warn?.(`easyremote: ${this.#lastError}`)
      this.#backoff(generation)
      return
    }
    if (generation !== this.#generation) return

    let child
    try {
      child = spawn(executable, ['tunnel', '--no-autoupdate', 'run'], {
        cwd: this.#home,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildChildEnv(process.env, { token }),
      })
    } catch (error) {
      if (generation !== this.#generation) return
      this.#phase = 'error'
      this.#lastError = errorMessage(error)
      this.#logger?.warn?.(`easyremote: cloudflared 启动失败（${this.#lastError}）`)
      this.#backoff(generation)
      return
    }

    this.#child = child
    this.#startedAt = performance.now()
    this.#connected = false
    this.#phase = 'running'
    this.#lastError = ''
    let ring = ''
    const consume = (stream) => {
      stream?.on('data', (chunk) => {
        if (this.#connected || generation !== this.#generation) return
        ring = (ring + chunk.toString('utf8')).slice(-OUTPUT_RING_BYTES)
        if (CONNECTED_PATTERN.test(ring)) {
          this.#connected = true
          this.#phase = 'connected'
          ring = ''
          this.#logger?.info?.('easyremote: cloudflared 已连接 Cloudflare 边缘')
        }
      })
      stream?.on('error', () => {})
    }
    consume(child.stdout)
    consume(child.stderr)

    child.once('error', (error) => {
      if (generation !== this.#generation) return
      this.#lastError = errorMessage(error)
      this.#logger?.warn?.(`easyremote: cloudflared 进程错误（${this.#lastError}）`)
    })
    child.once('exit', (code, signal) => {
      if (this.#child === child) this.#child = undefined
      if (generation !== this.#generation) return
      if (performance.now() - this.#startedAt >= 60_000) this.#restarts = 0
      this.#connected = false
      this.#phase = 'error'
      this.#lastError = `cloudflared 退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）`
      this.#logger?.warn?.(`easyremote: ${this.#lastError}`)
      this.#backoff(generation)
    })
  }

  #backoff(generation) {
    if (generation !== this.#generation) return
    const base = Math.min(1000 * 2 ** Math.min(this.#restarts, 5), MAX_BACKOFF_MS)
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
