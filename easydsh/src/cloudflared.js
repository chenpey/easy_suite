/**
 * cloudflared invocation builders and the supervised child process.
 *
 * Raw cloudflared output stays in this process's memory only; DSH logs get
 * state transitions and exit facts, never request headers or tunnel tokens.
 */
import { promises as fs } from 'node:fs'
import { errorMessage } from './errors.js'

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
 * TUNNEL_* and CLOUDFLARE_* knob is tombstoned (case-insensitively, since
 * Windows env names are case-insensitive) so an inherited debug loglevel,
 * logfile, credentials or API-token variable cannot reach cloudflared.
 * @param ambient - the DSH process environment.
 * @param options - token to inject for token mode.
 */
export function buildChildEnv(ambient = process.env, { token } = {}) {
  const env = {}
  for (const key of Object.keys(ambient)) {
    if (/^(?:TUNNEL_|CLOUDFLARE_)/i.test(key)) env[key] = undefined
  }
  env.TUNNEL_LOGLEVEL = 'info'
  if (token !== undefined) env.TUNNEL_TOKEN = token
  return env
}

const CLOUDFLARED_FALLBACK_PATHS = ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared']

/**
 * Resolve the cloudflared executable. An explicit legacy path wins; otherwise
 * PATH lookup is followed by the common macOS install locations, since a
 * desktop-launched DSH process often has a restricted PATH.
 */
export async function resolveCloudflaredExecutable(subprocess, configuredPath = '') {
  if (configuredPath !== '') return subprocess.resolveExecutable(configuredPath)
  let firstError
  for (const candidate of ['cloudflared', ...CLOUDFLARED_FALLBACK_PATHS]) {
    try {
      return await subprocess.resolveExecutable(candidate)
    } catch (error) {
      if (firstError === undefined) firstError = error
    }
  }
  throw firstError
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
  #started = false
  #stopPromise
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
    if (this.#started || this.#stopped) return
    this.#started = true
    void this.#spawnLoop().catch((error) => {
      if (this.#stopped) return
      this.#logger?.warn?.(`cloudflare-remote: cloudflared 监督循环异常（${errorMessage(error)}）`)
      this.#backoff()
    })
  }

  /**
   * Stop supervising and terminate the child. Resolves only after the child is
   * confirmed exited (state directory removed) or the warning above was logged.
   * Concurrent callers share the same stop operation.
   */
  stop() {
    if (this.#stopPromise !== undefined) return this.#stopPromise
    this.#stopped = true
    this.#stopPromise = this.#doStop()
    return this.#stopPromise
  }

  async #doStop() {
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
        this.#logger?.warn?.(`cloudflare-remote: 终止 cloudflared 失败（${errorMessage(error)}）`)
      }
      let exited = await waitForExit(handle, 6000)
      if (!exited) {
        try {
          handle.terminate()
        } catch (error) {
          this.#logger?.warn?.(`cloudflare-remote: 再次终止 cloudflared 失败（${errorMessage(error)}）`)
        }
        exited = await waitForExit(handle, 3000)
      }
      if (!exited) {
        let signaled = false
        if (typeof handle.kill === 'function') {
          try {
            handle.kill('SIGKILL')
            signaled = true
          } catch (error) {
            if (error?.code !== 'ESRCH') {
              this.#logger?.warn?.(`cloudflare-remote: SIGKILL 终止 cloudflared 失败（${errorMessage(error)}）`)
            }
          }
        }
        // Even when kill() reports ESRCH the child may have just exited, so
        // always re-check exit status before deciding to keep the directory.
        exited = await waitForExit(handle, signaled ? 2000 : 500)
        if (!exited) {
          this.#logger?.warn?.(`cloudflare-remote: cloudflared 未在期限内退出；保留临时目录 ${this.#tempDir}`)
          return
        }
      }
    }
    try {
      await fs.rm(this.#tempDir, { recursive: true, force: true })
    } catch (error) {
      this.#logger?.warn?.(`cloudflare-remote: 清理临时目录失败（${errorMessage(error)}）`)
    }
  }

  async #spawnLoop() {
    if (this.#stopped) return
    let executable
    try {
      executable = await resolveCloudflaredExecutable(this.#subprocess, this.#config.cloudflaredPath)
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
    this.#startedAt = performance.now()
    this.#connected = false
    this.#watch(handle)
    const onEnd = () => {
      if (this.#handle === handle) this.#handle = undefined
      if (this.#stopped) return
      if (performance.now() - this.#startedAt >= 60_000) this.#restarts = 0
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
        if (this.#connected) return
        ring = (ring + chunk.toString('utf8')).slice(-OUTPUT_RING_BYTES)
        if (CONNECTED_PATTERN.test(ring)) {
          this.#connected = true
          ring = ''
          this.#logger?.info?.('cloudflare-remote: cloudflared 已连接 Cloudflare 边缘')
        }
      })
      stream.on('error', (error) => {
        this.#logger?.warn?.(`cloudflare-remote: cloudflared 输出流错误（${errorMessage(error)}）`)
      })
    }
    consume(handle.stdout)
    consume(handle.stderr)
  }

  #backoff() {
    if (this.#stopped) return
    const base = Math.min(1000 * 2 ** Math.min(this.#restarts, 5), MAX_BACKOFF_MS)
    const delay = Math.round(base * (0.8 + Math.random() * 0.4))
    this.#restarts += 1
    if (this.#retryTimer !== undefined) clearTimeout(this.#retryTimer)
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined
      void this.#spawnLoop().catch((error) => {
        if (this.#stopped) return
        this.#logger?.warn?.(`cloudflare-remote: cloudflared 监督循环异常（${errorMessage(error)}）`)
        this.#backoff()
      })
    }, delay)
    this.#retryTimer.unref?.()
  }
}
