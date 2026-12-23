/**
 * cloudflared invocation builder and supervised child process.
 *
 * Raw cloudflared output stays in this process's memory only; DSH logs get
 * state transitions and exit facts, never request headers or tunnel tokens.
 */
import { performance } from 'node:perf_hooks'
import { errorMessage } from './errors.js'
import { buildChildEnv } from './cloudflared-env.js'

export { buildChildEnv }

const MAX_BACKOFF_MS = 30_000
const OUTPUT_RING_BYTES = 8 * 1024
const CONNECTED_PATTERN = /Registered tunnel connection/i

function defaultClock() {
  return performance.now()
}

function defaultSetTimer(fn, ms) {
  const timer = setTimeout(fn, ms)
  timer.unref?.()
  return timer
}

function defaultClearTimer(timer) {
  if (timer !== undefined && timer !== null) clearTimeout(timer)
}

/**
 * @param params - executable and one-click Tunnel Token.
 * @returns argv and the environment additions (token only in env, never argv).
 */
export function buildInvocation({ executable, token }) {
  if (typeof token !== 'string' || token === '') throw new Error('缺少 tunnel token')
  return {
    argv: [executable, 'tunnel', '--no-autoupdate', 'run'],
    env: { TUNNEL_TOKEN: token },
  }
}

const CLOUDFLARED_FALLBACK_PATHS = ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared']

/**
 * Resolve the cloudflared executable. PATH lookup is followed by the common
 * macOS install locations, since a desktop-launched DSH process often has a
 * restricted PATH.
 */
export async function resolveCloudflaredExecutable(subprocess) {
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

/**
 * Starts cloudflared, restarts it with capped backoff, and stops the child
 * when the plugin unloads. Only one DSH Desktop instance is expected to run.
 */
export class CloudflaredSupervisor {
  #subprocess
  #logger
  #token
  #cwd
  #clock
  #setTimer
  #clearTimer
  #retryTimer
  #record
  #stopped = false
  #started = false
  #restarts = 0
  #connected = false

  constructor({
    subprocess,
    logger,
    token,
    cwd = process.cwd(),
    clock = defaultClock,
    setTimer = defaultSetTimer,
    clearTimer = defaultClearTimer,
  }) {
    this.#subprocess = subprocess
    this.#logger = logger
    this.#token = token
    this.#cwd = cwd
    this.#clock = clock
    this.#setTimer = setTimer
    this.#clearTimer = clearTimer
  }

  /** Begin supervising cloudflared. Never throws to the caller; failures retry with backoff. */
  start() {
    if (this.#started || this.#stopped) return
    this.#started = true
    void this.#spawnLoop().catch((error) => {
      if (this.#stopped) return
      this.#logger?.warn?.(`easydsh: cloudflared 监督循环异常（${errorMessage(error)}）`)
      this.#backoff()
    })
  }

  /**
   * Stop supervising and terminate the child. Concurrent callers share the
   * same stop operation; a subsequent stop() retries a lingering child.
   */
  stop() {
    if (this.#stopPromise !== undefined) return this.#stopPromise
    this.#stopped = true
    this.#stopPromise = this.#doStop()
    return this.#stopPromise
  }

  #stopPromise

  async #doStop() {
    this.#clearRetryTimer()
    const record = this.#record
    if (record === undefined || record.exited) return
    try {
      await this.#terminateRecord(record)
    } catch (error) {
      this.#logger?.warn?.(`easydsh: 终止 cloudflared 失败（${errorMessage(error)}）`)
    }
    if (this.#record !== undefined && !this.#record.exited) {
      // Allow a subsequent stop() call to retry terminating the lingering child.
      this.#stopPromise = undefined
      this.#logger?.warn?.('easydsh: cloudflared 未在期限内退出')
    }
  }

  #clearRetryTimer() {
    if (this.#retryTimer !== undefined) {
      this.#clearTimer(this.#retryTimer)
      this.#retryTimer = undefined
    }
  }

  #registerHandle(handle) {
    const record = {
      handle,
      startedAt: this.#clock(),
      exited: false,
      terminationPromise: undefined,
      exitResolve: undefined,
    }
    record.exitPromise = new Promise((resolve) => {
      record.exitResolve = resolve
    })
    this.#record = record
    Promise.resolve(handle.done).then(
      (outcome) => { this.#confirmExit(record, { outcome }) },
      (error) => { this.#confirmExit(record, { error }) },
    ).catch((error) => {
      this.#logger?.warn?.(`easydsh: cloudflared 退出确认处理异常（${errorMessage(error)}）`)
    })
    return record
  }

  #confirmExit(record, info) {
    if (record.exited) return
    record.exited = true
    record.exitResolve?.(true)
    if (this.#record === record) this.#record = undefined
    if (this.#stopped) return
    if (this.#clock() - record.startedAt >= 60_000) this.#restarts = 0
    this.#connected = false
    if (info.error !== undefined) {
      this.#logger?.warn?.(`easydsh: cloudflared 进程失败（${errorMessage(info.error)}）`)
    } else {
      const outcome = info.outcome ?? {}
      this.#logger?.warn?.(`easydsh: cloudflared 退出（code=${outcome.exitCode} signal=${outcome.signal}）`)
    }
    this.#backoff()
  }

  async #waitRecordDone(record, timeoutMs) {
    if (record.exited) return true
    return await new Promise((resolve) => {
      let settled = false
      const timer = this.#setTimer(() => {
        if (settled) return
        settled = true
        resolve(false)
      }, timeoutMs)
      record.exitPromise.then(() => {
        if (settled) return
        settled = true
        this.#clearTimer(timer)
        resolve(true)
      })
    })
  }

  async #waitRecordExit(record, timeoutMs) {
    const deadline = this.#clock() + timeoutMs
    const remaining = () => Math.max(0, deadline - this.#clock())
    if (record.exited) return true
    // `done` is the only source of exit confirmation for DSH handles; when the
    // handle has no waitForExit probe (or it fails), wait on `done` instead of
    // immediately escalating to SIGKILL.
    if (typeof record.handle.waitForExit !== 'function') {
      return await this.#waitRecordDone(record, remaining())
    }
    let probe = false
    try {
      probe = await record.handle.waitForExit(AbortSignal.timeout(timeoutMs))
    } catch {
      if (record.exited) return true
      return await this.#waitRecordDone(record, remaining())
    }
    if (record.exited) return true
    // A false probe means this stage's budget was already consumed.
    if (!probe) return false
    // Share the stage deadline with the done wait so the probe cannot double it.
    return await this.#waitRecordDone(record, remaining())
  }

  #terminateRecord(record) {
    if (record.exited) return Promise.resolve(true)
    if (record.terminationPromise !== undefined) return record.terminationPromise
    const promise = this.#doTerminateRecord(record).finally(() => {
      if (record.terminationPromise === promise) record.terminationPromise = undefined
    })
    record.terminationPromise = promise
    return promise
  }

  async #doTerminateRecord(record) {
    if (record.exited) return true
    try {
      record.handle.terminate()
    } catch (error) {
      this.#logger?.warn?.(`easydsh: 终止 cloudflared 失败（${errorMessage(error)}）`)
    }
    let exited = await this.#waitRecordExit(record, 6000)
    if (exited || record.exited) return true
    try {
      record.handle.terminate()
    } catch (error) {
      this.#logger?.warn?.(`easydsh: 再次终止 cloudflared 失败（${errorMessage(error)}）`)
    }
    exited = await this.#waitRecordExit(record, 3000)
    if (exited || record.exited) return true
    let signaled = false
    if (typeof record.handle.kill === 'function') {
      try {
        record.handle.kill('SIGKILL')
        signaled = true
      } catch (error) {
        if (error?.code !== 'ESRCH') {
          this.#logger?.warn?.(`easydsh: SIGKILL 终止 cloudflared 失败（${errorMessage(error)}）`)
        }
      }
    }
    // Even when kill() reports ESRCH the child may have just exited.
    exited = await this.#waitRecordExit(record, signaled ? 2000 : 500)
    return exited || record.exited
  }

  async #spawnLoop() {
    if (this.#stopped || this.#record !== undefined) return
    await this.#runSpawnLoop()
  }

  async #runSpawnLoop() {
    if (this.#stopped || this.#record !== undefined) return

    let executable
    try {
      executable = await resolveCloudflaredExecutable(this.#subprocess)
    } catch (error) {
      if (this.#stopped) return
      this.#logger?.warn?.('easydsh: 找不到可执行的 cloudflared', error)
      this.#backoff()
      return
    }
    if (this.#stopped) return

    let invocation
    try {
      invocation = buildInvocation({ executable, token: this.#token })
    } catch (error) {
      this.#logger?.warn?.(`easydsh: cloudflared 参数无效（${errorMessage(error)}）`)
      return
    }

    let childEnv
    try {
      childEnv = buildChildEnv(process.env, { token: invocation.env.TUNNEL_TOKEN })
    } catch (error) {
      this.#logger?.warn?.(`easydsh: cloudflared 环境准备失败（${errorMessage(error)}）`)
      return
    }
    if (this.#stopped) return

    let handle
    try {
      handle = this.#subprocess.spawn({
        argv: invocation.argv,
        cwd: this.#cwd,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 5000,
        env: childEnv,
      })
    } catch (error) {
      if (this.#stopped) return
      this.#logger?.warn?.(`easydsh: cloudflared 启动失败（${errorMessage(error)}）`)
      this.#backoff()
      return
    }

    const record = this.#registerHandle(handle)
    this.#connected = false
    this.#watch(record)
    if (this.#stopped) {
      void this.#terminateRecord(record).catch(() => {})
    }
  }

  #watch(record) {
    const { handle } = record
    const consume = (stream) => {
      if (stream === undefined || stream === null) return
      // Each stream keeps its own partial-line ring so stdout and stderr
      // fragments are never concatenated into a false connection signal.
      let ring = ''
      stream.on('data', (chunk) => {
        if (this.#stopped || this.#record !== record || record.exited || this.#connected) return
        ring = (ring + chunk.toString('utf8')).slice(-OUTPUT_RING_BYTES)
        if (CONNECTED_PATTERN.test(ring)) {
          this.#connected = true
          ring = ''
          this.#logger?.info?.('easydsh: cloudflared 已连接 Cloudflare 边缘')
        }
      })
      stream.on('error', (error) => {
        this.#logger?.warn?.(`easydsh: cloudflared 输出流错误（${errorMessage(error)}）`)
      })
    }
    consume(handle.stdout)
    consume(handle.stderr)
  }

  #backoff() {
    if (this.#stopped || this.#record !== undefined) return
    const base = Math.min(1000 * 2 ** Math.min(this.#restarts, 5), MAX_BACKOFF_MS)
    const delay = Math.round(base * (0.8 + Math.random() * 0.4))
    this.#restarts += 1
    this.#clearRetryTimer()
    this.#retryTimer = this.#setTimer(() => {
      this.#retryTimer = undefined
      void this.#spawnLoop().catch((error) => {
        if (this.#stopped) return
        this.#logger?.warn?.(`easydsh: cloudflared 监督循环异常（${errorMessage(error)}）`)
        this.#backoff()
      })
    }, delay)
  }
}
