/**
 * cloudflared invocation builders and the supervised child process.
 *
 * Raw cloudflared output stays in this process's memory only; DSH logs get
 * state transitions and exit facts, never request headers or tunnel tokens.
 */
import { promises as fs } from 'node:fs'

const MAX_BACKOFF_MS = 30_000
const OUTPUT_RING_BYTES = 8 * 1024
const CONNECTED_PATTERN = /Registered tunnel connection/i

/**
 * Locally-managed tunnel configuration. Host is preserved (no httpHostHeader).
 * @param params - tunnel identity, credentials path, public hostname and live DSH origin.
 */
export function buildIngressConfig({ tunnelId, credentialsFile, publicHostname, origin }) {
  const q = (value) => JSON.stringify(value)
  return [
    `tunnel: ${q(tunnelId)}`,
    `credentials-file: ${q(credentialsFile)}`,
    'ingress:',
    `  - hostname: ${q(publicHostname)}`,
    `    service: ${q(origin)}`,
    '  - service: http_status:404',
    '',
  ].join('\n')
}

/**
 * @param params - mode, executable and the mode-specific tunnel details.
 * @returns argv and the environment additions (token only for token mode).
 */
export function buildInvocation({ mode, executable, configPath, tunnelId, token }) {
  if (mode === 'local') {
    if (typeof configPath !== 'string' || configPath === '' || typeof tunnelId !== 'string' || tunnelId === '') {
      throw new Error('local 模式缺少 configPath 或 tunnelId')
    }
    return {
      argv: [executable, 'tunnel', '--no-autoupdate', '--config', configPath, 'run', tunnelId],
      env: {},
    }
  }
  if (mode === 'token') {
    if (typeof token !== 'string' || token === '') throw new Error('token 模式缺少 tunnel token')
    return {
      argv: [executable, 'tunnel', '--no-autoupdate', 'run'],
      env: { TUNNEL_TOKEN: token },
    }
  }
  throw new Error(`未知 tunnelMode: ${String(mode)}`)
}

/**
 * Environment merged over DSH's scrubbed child environment. Every ambient
 * TUNNEL_* knob is tombstoned so an inherited debug loglevel, logfile or
 * credentials variable cannot change what the child sees or where it logs.
 * @param ambient - the DSH process environment.
 * @param options - token to inject for token mode.
 */
export function buildChildEnv(ambient = process.env, { token } = {}) {
  const env = {}
  for (const key of Object.keys(ambient)) {
    if (key.startsWith('TUNNEL_')) env[key] = undefined
  }
  env.TUNNEL_LOGLEVEL = 'info'
  if (token !== undefined) env.TUNNEL_TOKEN = token
  return env
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

async function waitForExit(handle, timeoutMs) {
  try {
    return await handle.waitForExit(AbortSignal.timeout(timeoutMs))
  } catch {
    return false
  }
}

/**
 * Starts cloudflared, restarts it with capped backoff, and stops it with its
 * temporary state directory when the plugin unloads.
 */
export class CloudflaredSupervisor {
  #subprocess
  #logger
  #config
  #token
  #tempDir
  #configPath
  #stopped = false
  #handle
  #retryTimer
  #restarts = 0
  #startedAt = 0
  #connected = false

  constructor({ subprocess, logger, config, token, tempDir, configPath }) {
    this.#subprocess = subprocess
    this.#logger = logger
    this.#config = config
    this.#token = token
    this.#tempDir = tempDir
    this.#configPath = configPath
  }

  /** Begin supervising cloudflared. Never throws to the caller; failures retry with backoff. */
  start() {
    void this.#spawnLoop().catch((error) => {
      if (this.#stopped) return
      this.#logger?.warn?.('cloudflare-remote: cloudflared 监督循环异常', error)
      this.#backoff()
    })
  }

  /**
   * Stop supervising and terminate the child. Resolves only after the child is
   * confirmed exited (state directory removed) or the warning above was logged.
   */
  async stop() {
    this.#stopped = true
    if (this.#retryTimer !== undefined) {
      clearTimeout(this.#retryTimer)
      this.#retryTimer = undefined
    }
    const handle = this.#handle
    this.#handle = undefined
    if (handle !== undefined) {
      try {
        handle.terminate()
      } catch (error) {
        this.#logger?.warn?.('cloudflare-remote: 终止 cloudflared 失败', error)
      }
      let exited = await waitForExit(handle, 6000)
      if (!exited) {
        try {
          handle.terminate()
        } catch (error) {
          this.#logger?.warn?.('cloudflare-remote: 再次终止 cloudflared 失败', error)
        }
        exited = await waitForExit(handle, 3000)
      }
      if (!exited) {
        this.#logger?.warn?.(`cloudflare-remote: cloudflared 未在期限内退出；保留临时目录 ${this.#tempDir}`)
        return
      }
    }
    try {
      await fs.rm(this.#tempDir, { recursive: true, force: true })
    } catch (error) {
      this.#logger?.warn?.('cloudflare-remote: 清理临时目录失败', error)
    }
  }

  async #spawnLoop() {
    if (this.#stopped) return
    let executable
    try {
      executable = await this.#subprocess.resolveExecutable(this.#config.cloudflaredPath || 'cloudflared')
    } catch (error) {
      if (this.#stopped) return
      this.#logger?.warn?.('cloudflare-remote: 找不到可执行的 cloudflared', error)
      this.#backoff()
      return
    }
    if (this.#stopped) return

    let invocation
    try {
      invocation = buildInvocation({
        mode: this.#config.tunnelMode,
        executable,
        configPath: this.#configPath,
        tunnelId: this.#config.tunnelId,
        token: this.#token,
      })
    } catch (error) {
      this.#logger?.warn?.(`cloudflare-remote: cloudflared 参数无效（${errorMessage(error)}）`)
      return
    }

    let handle
    try {
      handle = this.#subprocess.spawn({
        argv: invocation.argv,
        cwd: this.#tempDir,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 5000,
        env: buildChildEnv(process.env, { token: invocation.env.TUNNEL_TOKEN }),
      })
    } catch (error) {
      if (this.#stopped) return
      this.#logger?.warn?.(`cloudflare-remote: cloudflared 启动失败（${errorMessage(error)}）`)
      this.#backoff()
      return
    }

    this.#handle = handle
    this.#startedAt = Date.now()
    this.#connected = false
    this.#watch(handle)
    const onEnd = () => {
      if (this.#handle === handle) this.#handle = undefined
      if (this.#stopped) return
      if (Date.now() - this.#startedAt >= 60_000) this.#restarts = 0
    }
    handle.done.then((outcome) => {
      onEnd()
      if (this.#stopped) return
      this.#logger?.warn?.(`cloudflare-remote: cloudflared 退出（code=${outcome.exitCode} signal=${outcome.signal}）`)
      this.#backoff()
    }, (error) => {
      onEnd()
      if (this.#stopped) return
      this.#logger?.warn?.(`cloudflare-remote: cloudflared 进程失败（${errorMessage(error)}）`)
      this.#backoff()
    })
  }

  #watch(handle) {
    let ring = ''
    const consume = (stream) => {
      if (stream === undefined || stream === null) return
      stream.on('data', (chunk) => {
        ring = (ring + chunk.toString('utf8')).slice(-OUTPUT_RING_BYTES)
        if (!this.#connected && CONNECTED_PATTERN.test(ring)) {
          this.#connected = true
          this.#logger?.info?.('cloudflare-remote: cloudflared 已连接 Cloudflare 边缘')
        }
      })
      stream.on('error', (error) => {
        this.#logger?.warn?.('cloudflare-remote: cloudflared 输出流错误', error)
      })
    }
    consume(handle.stdout)
    consume(handle.stderr)
  }

  #backoff() {
    if (this.#stopped) return
    const delay = Math.min(1000 * 2 ** Math.min(this.#restarts, 5), MAX_BACKOFF_MS)
    this.#restarts += 1
    if (this.#retryTimer !== undefined) clearTimeout(this.#retryTimer)
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined
      void this.#spawnLoop().catch((error) => {
        if (this.#stopped) return
        this.#logger?.warn?.('cloudflare-remote: cloudflared 监督循环异常', error)
        this.#backoff()
      })
    }, delay)
  }
}
