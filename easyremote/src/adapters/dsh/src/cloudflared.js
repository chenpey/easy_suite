/**
 * cloudflared invocation builders and the supervised child process.
 *
 * Raw cloudflared output stays in this process's memory only; DSH logs get
 * state transitions and exit facts, never request headers or tunnel tokens.
 *
 * In `token` mode with a `sharedStateDir`, cooperates with the standalone
 * Easy Remote gateway via `cloudflared-lease.js` so only one `cloudflared`
 * process runs per shared tunnel token on the same machine.
 */
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename } from 'node:path'
import { errorMessage } from '../../../core/errors.js'
import { buildChildEnv } from '../../../core/cloudflared-env.js'
import {
  LEASE_HEARTBEAT_INTERVAL_MS,
  inspectCloudflaredLease,
  refreshCloudflaredLease,
  releaseCloudflaredLease,
  tryClaimCloudflaredLease,
  updateCloudflaredLeasePid,
} from '../../../core/cloudflared-lease.js'

export { buildChildEnv }

const MAX_BACKOFF_MS = 30_000
const OUTPUT_RING_BYTES = 8 * 1024
const FOLLOWER_POLL_MS = 10_000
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

const CLOUDFLARED_FALLBACK_PATHS = ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared']

/**
 * Resolve the cloudflared executable. An explicit path wins; otherwise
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
  #sharedStateDir
  #leaseOwnerId = ''
  #leaseOps = new Set()
  #heartbeatTimer
  #followerTimer
  #stopped = false
  #started = false
  #stopPromise
  #fencingPromise
  #lingeringHandles = new Set()
  #handle
  #retryTimer
  #restarts = 0
  #startedAt = 0
  #connected = false

  constructor({ subprocess, logger, config, token, tempDir, configPath, sharedStateDir = '' }) {
    this.#subprocess = subprocess
    this.#logger = logger
    this.#config = config
    this.#token = token
    this.#tempDir = tempDir
    this.#configPath = configPath
    this.#sharedStateDir = typeof sharedStateDir === 'string' ? sharedStateDir : ''
  }

  /** Begin supervising cloudflared. Never throws to the caller; failures retry with backoff. */
  start() {
    if (this.#started || this.#stopped) return
    this.#started = true
    void this.#spawnLoop().catch((error) => {
      if (this.#stopped) return
      this.#logger?.warn?.(`easy-remote: cloudflared 监督循环异常（${errorMessage(error)}）`)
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

  #clearFollowerPoll() {
    if (this.#followerTimer !== undefined) {
      clearInterval(this.#followerTimer)
      this.#followerTimer = undefined
    }
  }

  #clearHeartbeat() {
    if (this.#heartbeatTimer !== undefined) {
      clearInterval(this.#heartbeatTimer)
      this.#heartbeatTimer = undefined
    }
  }

  #usesSharedLease() {
    return this.#config?.tunnelMode === 'token'
      && typeof this.#token === 'string' && this.#token !== ''
      && this.#sharedStateDir !== ''
  }

  #trackLeaseOp(promise) {
    this.#leaseOps.add(promise)
    const done = () => this.#leaseOps.delete(promise)
    promise.then(done, done)
    return promise
  }

  async #settleLeaseOps() {
    while (this.#leaseOps.size > 0) {
      await Promise.allSettled([...this.#leaseOps])
    }
  }

  async #releaseAttemptLease(ownerId) {
    if (ownerId === '') return
    if (this.#leaseOwnerId === ownerId) {
      this.#leaseOwnerId = ''
      this.#clearHeartbeat()
    }
    if (this.#usesSharedLease()) {
      await releaseCloudflaredLease({
        stateDir: this.#sharedStateDir,
        token: this.#token,
        ownerId,
      })
    }
  }

  async #terminateHandle(handle) {
    try {
      handle.terminate()
    } catch (error) {
      this.#logger?.warn?.(`easy-remote: 终止 cloudflared 失败（${errorMessage(error)}）`)
    }
    let exited = await waitForExit(handle, 6000)
    if (!exited) {
      try {
        handle.terminate()
      } catch (error) {
        this.#logger?.warn?.(`easy-remote: 再次终止 cloudflared 失败（${errorMessage(error)}）`)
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
            this.#logger?.warn?.(`easy-remote: SIGKILL 终止 cloudflared 失败（${errorMessage(error)}）`)
          }
        }
      }
      // Even when kill() reports ESRCH the child may have just exited, so
      // always re-check exit status before deciding to keep the directory.
      exited = await waitForExit(handle, signaled ? 2000 : 500)
    }
    return exited
  }

  async #doStop() {
    if (this.#retryTimer !== undefined) {
      clearTimeout(this.#retryTimer)
      this.#retryTimer = undefined
    }
    this.#clearFollowerPoll()
    this.#clearHeartbeat()
    if (this.#leaseOps.size > 0) await this.#settleLeaseOps()
    let allExited = true
    if (this.#fencingPromise !== undefined) {
      // Any handle that failed to exit during fencing stays in #lingeringHandles
      // and will be retried below; do not poison allExited before that retry.
      await this.#fencingPromise
    }
    const handle = this.#handle
    if (handle !== undefined) {
      const exited = await this.#terminateHandle(handle)
      if (exited) {
        if (this.#handle === handle) this.#handle = undefined
      } else {
        this.#lingeringHandles.add(handle)
        allExited = false
      }
    }
    for (const lingering of [...this.#lingeringHandles]) {
      if (lingering === handle) continue
      const exited = await this.#terminateHandle(lingering)
      if (exited) this.#lingeringHandles.delete(lingering)
      else allExited = false
    }
    if (!allExited) {
      // Allow a subsequent stop() call to retry terminating lingering handles.
      this.#stopPromise = undefined
      this.#leaseOwnerId = ''
      this.#logger?.warn?.(`easy-remote: cloudflared 未在期限内退出；保留临时目录 ${this.#tempDir} 且暂不释放共享租约`)
      return
    }
    await this.#releaseAttemptLease(this.#leaseOwnerId)
    try {
      await fs.rm(this.#tempDir, { recursive: true, force: true })
    } catch (error) {
      this.#logger?.warn?.(`easy-remote: 清理临时目录失败（${errorMessage(error)}）`)
    }
  }

  async #spawnLoop() {
    if (this.#stopped) return

    let ownerId = ''
    if (this.#usesSharedLease()) {
      ownerId = randomUUID()
      let claim
      try {
        claim = await tryClaimCloudflaredLease({
          stateDir: this.#sharedStateDir,
          token: this.#token,
          ownerId,
        })
      } catch (error) {
        if (this.#stopped) return
        this.#logger?.warn?.(`easy-remote: 检查共享 cloudflared 租约失败，将退避重试（${errorMessage(error)}）`)
        this.#backoff()
        return
      }
      if (this.#stopped) {
        if (claim.role === 'leader') {
          await releaseCloudflaredLease({
            stateDir: this.#sharedStateDir,
            token: this.#token,
            ownerId,
          })
        }
        return
      }
      if (claim.role === 'follower') {
        this.#connected = claim.childPid > 0
        this.#logger?.info?.(`easy-remote: 检测到同隧道 cloudflared 已在运行（PID ${claim.holderPid}），复用共享隧道进程`)
        this.#watchFollower()
        return
      }
      this.#leaseOwnerId = ownerId
    }

    let executable
    try {
      executable = await resolveCloudflaredExecutable(this.#subprocess, this.#config.cloudflaredPath)
    } catch (error) {
      await this.#releaseAttemptLease(ownerId)
      if (this.#stopped) return
      this.#logger?.warn?.('easy-remote: 找不到可执行的 cloudflared', error)
      this.#backoff()
      return
    }
    if (this.#stopped) {
      await this.#releaseAttemptLease(ownerId)
      return
    }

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
      await this.#releaseAttemptLease(ownerId)
      this.#logger?.warn?.(`easy-remote: cloudflared 参数无效（${errorMessage(error)}）`)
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
      await this.#releaseAttemptLease(ownerId)
      if (this.#stopped) return
      this.#logger?.warn?.(`easy-remote: cloudflared 启动失败（${errorMessage(error)}）`)
      this.#backoff()
      return
    }

    const executableName = basename(executable)
    this.#handle = handle
    this.#startedAt = performance.now()
    this.#connected = false
    let fenced = false
    const onLeaseLost = () => {
      if (fenced || this.#stopped || this.#leaseOwnerId !== ownerId) return
      fenced = true
      this.#clearHeartbeat()
      this.#leaseOwnerId = ''
      this.#connected = false
      this.#logger?.warn?.('easy-remote: 共享 cloudflared 租约已被其他实例接管，正在停止本地旧进程并切换为跟随模式')
      if (this.#handle === handle) this.#handle = undefined
      this.#lingeringHandles.add(handle)
      const termination = this.#terminateHandle(handle)
      this.#fencingPromise = termination
      void termination.then((exited) => {
        if (this.#fencingPromise === termination) this.#fencingPromise = undefined
        if (exited) this.#lingeringHandles.delete(handle)
        if (this.#stopped) return
        if (!exited) {
          this.#logger?.warn?.('easy-remote: 共享 cloudflared 失租后旧进程未能退出，已暂停切换以避免重复进程')
          void handle.done.then(() => {
            this.#lingeringHandles.delete(handle)
            if (this.#stopped) return
            void this.#spawnLoop().catch((error) => {
              if (this.#stopped) return
              this.#logger?.warn?.(`easy-remote: cloudflared 延迟切换异常（${errorMessage(error)}）`)
              this.#backoff()
            })
          }, () => {
            this.#lingeringHandles.delete(handle)
          })
          return
        }
        void this.#spawnLoop().catch((error) => {
          if (this.#stopped) return
          this.#logger?.warn?.(`easy-remote: cloudflared 租约切换异常（${errorMessage(error)}）`)
          this.#backoff()
        })
      })
    }
    if (ownerId !== '') {
      const childPid = Number.isInteger(handle?.pid) && handle.pid > 0 ? handle.pid : process.pid
      void this.#trackLeaseOp(
        updateCloudflaredLeasePid({
          stateDir: this.#sharedStateDir,
          token: this.#token,
          ownerId,
          pid: childPid,
          executableName,
        }).then((ok) => {
          if (!ok) onLeaseLost()
        }).catch((error) => {
          this.#logger?.warn?.(`easy-remote: 更新共享 cloudflared 租约 PID 失败（${errorMessage(error)}）`)
        }),
      )
      this.#startHeartbeat(ownerId, childPid, executableName, onLeaseLost)
    }
    this.#watch(handle)
    const onEnd = () => {
      if (this.#handle === handle) this.#handle = undefined
      if (this.#stopped || fenced) return
      void this.#trackLeaseOp(this.#releaseAttemptLease(ownerId))
      if (performance.now() - this.#startedAt >= 60_000) this.#restarts = 0
    }
    handle.done.then((outcome) => {
      onEnd()
      if (this.#stopped || fenced) return
      this.#logger?.warn?.(`easy-remote: cloudflared 退出（code=${outcome.exitCode} signal=${outcome.signal}）`)
      this.#backoff()
    }, (error) => {
      onEnd()
      if (this.#stopped || fenced) return
      this.#logger?.warn?.(`easy-remote: cloudflared 进程失败（${errorMessage(error)}）`)
      this.#backoff()
    })
  }

  #startHeartbeat(ownerId, pid, executableName, onLeaseLost) {
    this.#clearHeartbeat()
    this.#heartbeatTimer = setInterval(() => {
      if (this.#stopped || this.#leaseOwnerId !== ownerId) {
        this.#clearHeartbeat()
        return
      }
      void this.#trackLeaseOp(
        refreshCloudflaredLease({
          stateDir: this.#sharedStateDir,
          token: this.#token,
          ownerId,
          pid,
          executableName,
        }).then((ok) => {
          if (!ok) onLeaseLost()
        }).catch((error) => {
          this.#logger?.warn?.(`easy-remote: 刷新共享 cloudflared 租约心跳失败（${errorMessage(error)}）`)
        }),
      )
    }, LEASE_HEARTBEAT_INTERVAL_MS)
    this.#heartbeatTimer.unref?.()
  }

  #watchFollower() {
    this.#clearFollowerPoll()
    let checking = false
    this.#followerTimer = setInterval(() => {
      if (this.#stopped) {
        this.#clearFollowerPoll()
        return
      }
      if (checking) return
      checking = true
      void inspectCloudflaredLease({
        stateDir: this.#sharedStateDir,
        token: this.#token,
      }).then((info) => {
        checking = false
        if (this.#stopped) return
        if (info.active) {
          this.#connected = info.childPid > 0
          return
        }
        this.#clearFollowerPoll()
        this.#connected = false
        this.#logger?.info?.('easy-remote: 共享 cloudflared 进程已失效，正在接管启动隧道')
        void this.#spawnLoop().catch((error) => {
          if (this.#stopped) return
          this.#logger?.warn?.(`easy-remote: cloudflared 接管异常（${errorMessage(error)}）`)
          this.#backoff()
        })
      }).catch(() => {
        checking = false
      })
    }, FOLLOWER_POLL_MS)
    this.#followerTimer.unref?.()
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
          this.#logger?.info?.('easy-remote: cloudflared 已连接 Cloudflare 边缘')
        }
      })
      stream.on('error', (error) => {
        this.#logger?.warn?.(`easy-remote: cloudflared 输出流错误（${errorMessage(error)}）`)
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
        this.#logger?.warn?.(`easy-remote: cloudflared 监督循环异常（${errorMessage(error)}）`)
        this.#backoff()
      })
    }, delay)
    this.#retryTimer.unref?.()
  }
}
