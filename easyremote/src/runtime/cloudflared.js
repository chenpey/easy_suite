/**
 * cloudflared supervision for a token-managed Cloudflare Tunnel.
 * Output stays in memory only; logs carry state transitions and exit facts,
 * never the tunnel token.
 *
 * Uses a shared cross-process lease (`src/core/cloudflared-lease.js`) so DSH
 * and the standalone gateway share a single `cloudflared` process when they
 * run on the same machine against the same tunnel token.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename } from 'node:path'
import { buildChildEnv } from '../core/cloudflared-env.js'
import {
  LEASE_HEARTBEAT_INTERVAL_MS,
  inspectCloudflaredLease,
  refreshCloudflaredLease,
  releaseCloudflaredLease,
  tryClaimCloudflaredLease,
  updateCloudflaredLeasePid,
} from '../core/cloudflared-lease.js'
import { errorMessage } from '../core/errors.js'
import { resolveExecutable } from '../core/executable.js'

export { buildChildEnv, resolveExecutable }

const MAX_BACKOFF_MS = 30_000
const OUTPUT_RING_BYTES = 8 * 1024
const FOLLOWER_POLL_MS = 10_000
const CONNECTED_PATTERN = /Registered tunnel connection/i

/** Copy ambient env with every TUNNEL_* / CLOUDFLARE_* key removed for harness child trees. */
export function sanitizeChildEnv(ambient = process.env) {
  const env = {}
  for (const [key, value] of Object.entries(ambient ?? {})) {
    if (!/^(?:TUNNEL_|CLOUDFLARE_)/i.test(key)) env[key] = value
  }
  return env
}

export async function resolveCloudflaredExecutable(configuredPath = '') {
  return resolveExecutable('cloudflared', configuredPath)
}

export class CloudflaredSupervisor {
  #logger
  #home
  #lease = { token: '', ownerId: '' }
  #leaseOps = new Set()
  #heartbeatTimer
  #sharedPid = 0
  #followerTimer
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
    this.#clearFollowerPoll()
    this.#clearHeartbeat()
    this.#restarts = 0
    this.#connected = false
    this.#sharedPid = 0
    this.#lastError = ''
    const start = enabled && token !== ''
    this.#phase = start ? 'starting' : 'disabled'
    return this.#enqueueLifecycle(async () => {
      await this.#stopChildAndReleaseLease()
      if (generation !== this.#generation) return
      if (!start) return
      void this.#spawnLoop(generation)
    })
  }

  async stop() {
    this.#generation += 1
    this.#desired = { enabled: false, token: '', executablePath: '' }
    this.#clearRetry()
    this.#clearFollowerPoll()
    this.#clearHeartbeat()
    this.#phase = 'disabled'
    this.#connected = false
    this.#sharedPid = 0
    await this.#enqueueLifecycle(() => this.#stopChildAndReleaseLease())
  }

  status() {
    return {
      phase: this.#phase,
      connected: this.#connected,
      restarts: this.#restarts,
      lastError: this.#lastError,
      ...(this.#sharedPid > 0 ? { sharedPid: this.#sharedPid } : {}),
    }
  }

  #clearRetry() {
    if (this.#retryTimer !== undefined) {
      clearTimeout(this.#retryTimer)
      this.#retryTimer = undefined
    }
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

  #enqueueLifecycle(task) {
    const run = this.#lifecycle.then(task, task)
    this.#lifecycle = run.catch(() => undefined)
    return run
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

  async #stopChildAndReleaseLease() {
    this.#clearHeartbeat()
    const exited = await this.#stopChild()
    if (this.#leaseOps.size > 0) await this.#settleLeaseOps()
    const { token, ownerId } = this.#lease
    this.#lease = { token: '', ownerId: '' }
    if (!exited) {
      this.#logger?.warn?.('easyremote: cloudflared 未在期限内退出，暂不释放共享租约以避免重复拉起')
      return
    }
    if (token !== '' && ownerId !== '') {
      await releaseCloudflaredLease({ stateDir: this.#home, token, ownerId })
    }
  }

  #stopChild() {
    const child = this.#child
    if (child === undefined) return Promise.resolve(true)
    if (child.exitCode !== null || child.signalCode !== null) {
      if (this.#child === child) this.#child = undefined
      return Promise.resolve(true)
    }
    return new Promise((resolve) => {
      let settled = false
      let killTimer
      let fallbackTimer
      const finish = (exited) => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        clearTimeout(fallbackTimer)
        child.off('exit', onExit)
        if (exited && this.#child === child) this.#child = undefined
        resolve(exited)
      }
      const onExit = () => finish(true)
      child.once('exit', onExit)
      try {
        child.kill('SIGTERM')
      } catch (error) {
        const alreadyDead = error?.code === 'ESRCH' || child.exitCode !== null || child.signalCode !== null
        finish(alreadyDead)
        return
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // The child may have exited between the timeout and kill.
        }
        fallbackTimer = setTimeout(() => {
          finish(child.exitCode !== null || child.signalCode !== null)
        }, 500)
        fallbackTimer.unref?.()
      }, 5000)
      killTimer.unref?.()
    })
  }

  async #spawnLoop(generation) {
    if (generation !== this.#generation) return
    const { token, executablePath } = this.#desired
    const ownerId = randomUUID()

    let claim
    try {
      claim = await tryClaimCloudflaredLease({
        stateDir: this.#home,
        token,
        ownerId,
      })
    } catch (error) {
      if (generation !== this.#generation) return
      this.#phase = 'error'
      this.#lastError = `检查共享 cloudflared 租约失败：${errorMessage(error)}`
      this.#logger?.warn?.(`easyremote: ${this.#lastError}`)
      this.#backoff(generation)
      return
    }
    if (generation !== this.#generation) {
      if (claim.role === 'leader') {
        void releaseCloudflaredLease({ stateDir: this.#home, token, ownerId })
      }
      return
    }
    if (claim.role === 'follower') {
      this.#sharedPid = claim.childPid || 0
      this.#connected = claim.childPid > 0
      this.#phase = 'shared'
      this.#lastError = ''
      this.#logger?.info?.(`easyremote: 检测到同隧道 cloudflared 已在运行（PID ${claim.holderPid}），复用共享隧道进程`)
      this.#watchFollower(generation, token)
      return
    }
    this.#lease = { token, ownerId }
    this.#sharedPid = 0

    let executable
    try {
      executable = await resolveCloudflaredExecutable(executablePath)
    } catch (error) {
      if (generation !== this.#generation) return
      await this.#releaseAttemptLease(token, ownerId)
      this.#phase = 'error'
      this.#lastError = errorMessage(error)
      this.#logger?.warn?.(`easyremote: ${this.#lastError}`)
      this.#backoff(generation)
      return
    }
    if (generation !== this.#generation) {
      await this.#releaseAttemptLease(token, ownerId)
      return
    }

    const executableName = basename(executable)
    let child
    try {
      child = spawn(executable, ['tunnel', '--no-autoupdate', 'run'], {
        cwd: this.#home,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildChildEnv(process.env, { token }),
      })
    } catch (error) {
      if (generation !== this.#generation) return
      await this.#releaseAttemptLease(token, ownerId)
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
    if (Number.isInteger(child.pid) && child.pid > 0) {
      void this.#trackLeaseOp(
        updateCloudflaredLeasePid({
          stateDir: this.#home,
          token,
          ownerId,
          pid: child.pid,
          executableName,
        }).then((ok) => {
          if (!ok) this.#handleLeaseLost(generation, ownerId)
        }).catch((error) => {
          this.#logger?.warn?.(`easyremote: 更新共享 cloudflared 租约 PID 失败（${errorMessage(error)}）`)
        }),
      )
      this.#startHeartbeat(generation, token, ownerId, child.pid, executableName)
    }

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

    let childSettled = false
    const onChildExited = (reason) => {
      if (childSettled) return
      childSettled = true
      if (this.#child === child) this.#child = undefined
      if (this.#lease.ownerId === ownerId) this.#clearHeartbeat()
      void this.#trackLeaseOp(this.#releaseAttemptLease(token, ownerId))
      if (generation !== this.#generation) return
      if (performance.now() - this.#startedAt >= 60_000) this.#restarts = 0
      this.#connected = false
      this.#phase = 'error'
      this.#lastError = reason
      this.#logger?.warn?.(`easyremote: ${reason}`)
      this.#backoff(generation)
    }
    child.once('error', (error) => {
      const reason = `cloudflared 进程错误（${errorMessage(error)}）`
      const neverSpawned = !(Number.isInteger(child.pid) && child.pid > 0)
      const alreadyExited = child.exitCode !== null || child.signalCode !== null
      if (neverSpawned || alreadyExited) {
        onChildExited(reason)
        return
      }
      // Child still has a live PID (e.g. async kill() EPERM error): do not
      // release the shared lease or clear #child until 'exit' confirms exit.
      this.#logger?.warn?.(`easyremote: ${reason}`)
      if (generation === this.#generation) this.#lastError = reason
    })
    child.once('exit', (code, signal) => {
      onChildExited(`cloudflared 退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）`)
    })
  }

  #handleLeaseLost(generation, ownerId) {
    if (generation !== this.#generation || this.#lease.ownerId !== ownerId) return
    this.#logger?.warn?.('easyremote: 共享 cloudflared 租约已被其他实例接管，正在停止本地旧进程并切换为跟随模式')
    this.#generation += 1
    const nextGeneration = this.#generation
    const oldChild = this.#child
    this.#clearRetry()
    this.#clearFollowerPoll()
    this.#clearHeartbeat()
    this.#lease = { token: '', ownerId: '' }
    this.#connected = false
    this.#sharedPid = 0
    this.#phase = 'starting'
    void this.#enqueueLifecycle(async () => {
      const exited = await this.#stopChild()
      if (nextGeneration !== this.#generation) return
      if (!this.#desired.enabled || this.#desired.token === '') return
      if (!exited) {
        this.#phase = 'error'
        this.#lastError = '共享 cloudflared 失租后旧进程未能退出，已暂停切换以避免重复进程'
        this.#logger?.warn?.(`easyremote: ${this.#lastError}`)
        oldChild?.once('exit', () => {
          if (nextGeneration !== this.#generation) return
          if (!this.#desired.enabled || this.#desired.token === '') return
          void this.#spawnLoop(nextGeneration)
        })
        return
      }
      void this.#spawnLoop(nextGeneration)
    })
  }

  async #releaseAttemptLease(token, ownerId) {
    if (this.#lease.ownerId === ownerId) {
      this.#lease = { token: '', ownerId: '' }
    }
    await releaseCloudflaredLease({ stateDir: this.#home, token, ownerId })
  }

  #startHeartbeat(generation, token, ownerId, pid, executableName) {
    this.#clearHeartbeat()
    this.#heartbeatTimer = setInterval(() => {
      if (generation !== this.#generation || this.#lease.ownerId !== ownerId) {
        this.#clearHeartbeat()
        return
      }
      void this.#trackLeaseOp(
        refreshCloudflaredLease({
          stateDir: this.#home,
          token,
          ownerId,
          pid,
          executableName,
        }).then((ok) => {
          if (!ok) this.#handleLeaseLost(generation, ownerId)
        }).catch((error) => {
          this.#logger?.warn?.(`easyremote: 刷新共享 cloudflared 租约心跳失败（${errorMessage(error)}）`)
        }),
      )
    }, LEASE_HEARTBEAT_INTERVAL_MS)
    this.#heartbeatTimer.unref?.()
  }

  #watchFollower(generation, token) {
    this.#clearFollowerPoll()
    let checking = false
    this.#followerTimer = setInterval(() => {
      if (generation !== this.#generation) {
        this.#clearFollowerPoll()
        return
      }
      if (checking) return
      checking = true
      void inspectCloudflaredLease({ stateDir: this.#home, token }).then((info) => {
        checking = false
        if (generation !== this.#generation) return
        if (info.active) {
          this.#sharedPid = info.childPid || 0
          this.#connected = info.childPid > 0
          return
        }
        this.#clearFollowerPoll()
        this.#sharedPid = 0
        this.#connected = false
        this.#phase = 'starting'
        this.#logger?.info?.('easyremote: 共享 cloudflared 进程已失效，正在接管启动隧道')
        void this.#spawnLoop(generation)
      }).catch(() => {
        checking = false
      })
    }, FOLLOWER_POLL_MS)
    this.#followerTimer.unref?.()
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
