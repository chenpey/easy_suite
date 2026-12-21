/**
 * Cross-process lease coordinator so multiple Easy Remote adapters on the same
 * machine (e.g. DSH plugin + standalone Codex gateway) share a single
 * `cloudflared` process when they target the same Cloudflare Tunnel token.
 *
 * Raw tunnel tokens are never written to disk; only a short SHA-256 digest is
 * used to namespace the lease file and lock file.
 *
 * Liveness combines PID checks with a leader heartbeat TTL and optional POSIX
 * command-name verification (respecting custom `cloudflaredPath` basenames) so
 * OS PID reuse after a crash or reboot never strands the shared tunnel.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { withFileLock } from './file-lock.js'

const runExecFile = promisify(execFile)
const LEASE_PREFIX = 'cloudflared-lease-'

export const LEASE_HEARTBEAT_INTERVAL_MS = 15_000
export const DEFAULT_LEASE_TTL_MS = 45_000
const SPAWN_CLAIM_TTL_MS = 30_000

/** Deterministic 16-char hex digest of a tunnel token (safe for filenames and logs). */
export function tunnelTokenHash(token) {
  if (typeof token !== 'string' || token.trim() === '') return ''
  return createHash('sha256').update(token.trim()).digest('hex').slice(0, 16)
}

/** Check whether a local PID is still alive. */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function normalizeExecutableName(name) {
  if (typeof name !== 'string' || name.trim() === '') return 'cloudflared'
  const base = basename(name.trim()).toLowerCase()
  return base || 'cloudflared'
}

/** Best-effort check that a running PID on POSIX is the expected tunnel binary/wrapper. */
export async function isCloudflaredCommand(pid, expectedName = 'cloudflared') {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (process.platform === 'win32') return true
  try {
    const { stdout } = await runExecFile('ps', ['-p', String(pid), '-o', 'command='], { timeout: 2000 })
    const line = stdout.trim().toLowerCase()
    if (line === '') return false
    const expected = normalizeExecutableName(expectedName)
    if (line.includes('cloudflared') || line.includes(expected)) return true
    return line.includes('tunnel') && line.includes('--no-autoupdate')
  } catch {
    // If `ps` is unavailable in a restricted sandbox, rely on PID + heartbeat TTL.
    return true
  }
}

function leaseFilePath(stateDir, hash) {
  return join(stateDir, `${LEASE_PREFIX}${hash}.json`)
}

function leaseLockName(hash) {
  return `${LEASE_PREFIX}${hash}.lock`
}

async function readLeaseRaw(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') return undefined
    return parsed
  } catch {
    return undefined
  }
}

async function writeLeaseAtomic(filePath, record) {
  const temp = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`
  await fs.writeFile(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  if (process.platform !== 'win32') await fs.chmod(temp, 0o600).catch(() => {})
  await fs.rename(temp, filePath)
}

async function isLeaseRecordAlive(record, {
  isAlive = isProcessAlive,
  verifyCloudflared = isCloudflaredCommand,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  now = Date.now(),
} = {}) {
  if (!record || typeof record !== 'object') return false
  const updatedAt = Number(record.updatedAt ?? 0)
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false
  const age = now - updatedAt
  const childPid = Number(record.pid)
  const ownerPid = Number(record.ownerPid)

  if (Number.isInteger(childPid) && childPid > 0) {
    if (age > ttlMs) return false
    if (!isAlive(childPid)) return false
    if (Number.isInteger(ownerPid) && ownerPid > 0 && !isAlive(ownerPid)) return false
    // When childPid differs from ownerPid (real spawned cloudflared), confirm
    // the PID was not reused by an unrelated process.
    if (childPid !== ownerPid && typeof verifyCloudflared === 'function') {
      return await verifyCloudflared(childPid, normalizeExecutableName(record.executableName))
    }
    return true
  }

  // While the leader is mid-spawn (pid === 0), consider the claim alive only if
  // the claiming owner process is still alive and the claim is recent.
  if (Number.isInteger(ownerPid) && ownerPid > 0 && isAlive(ownerPid)) {
    return age >= 0 && age < SPAWN_CLAIM_TTL_MS
  }
  return false
}

/**
 * Attempt to become the leader that spawns `cloudflared` for `token`.
 * Returns `{ role: 'leader' }` when this caller should spawn the child, or
 * `{ role: 'follower', holderPid, holderOwnerPid }` when another live adapter
 * already supervises `cloudflared` for the same tunnel.
 */
export async function tryClaimCloudflaredLease({
  stateDir,
  token,
  ownerId,
  isAlive = isProcessAlive,
  verifyCloudflared = isCloudflaredCommand,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  now,
}) {
  const hash = tunnelTokenHash(token)
  if (typeof stateDir !== 'string' || stateDir.trim() === '' || hash === '') {
    return { role: 'leader' }
  }
  const filePath = leaseFilePath(stateDir, hash)
  return withFileLock(stateDir, async () => {
    const existing = await readLeaseRaw(filePath)
    const alive = existing !== undefined
      && existing.ownerId !== ownerId
      && await isLeaseRecordAlive(existing, {
        isAlive,
        verifyCloudflared,
        ttlMs,
        now: now ?? Date.now(),
      })
    if (alive) {
      const childPid = Number.isInteger(existing.pid) && existing.pid > 0 ? existing.pid : 0
      return {
        role: 'follower',
        holderPid: childPid || Number(existing.ownerPid) || 0,
        childPid,
        holderOwnerPid: Number(existing.ownerPid) || 0,
      }
    }
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 })
    await writeLeaseAtomic(filePath, {
      pid: 0,
      ownerPid: process.pid,
      ownerId,
      tokenHash: hash,
      executableName: 'cloudflared',
      updatedAt: now ?? Date.now(),
    })
    return { role: 'leader' }
  }, { lockFile: leaseLockName(hash) })
}

/** Record the spawned `cloudflared` PID (and executable basename) on a lease owned by `ownerId`. */
export async function updateCloudflaredLeasePid({
  stateDir,
  token,
  ownerId,
  pid,
  executableName,
  now,
}) {
  const hash = tunnelTokenHash(token)
  if (typeof stateDir !== 'string' || stateDir.trim() === '' || hash === '') return false
  if (!Number.isInteger(pid) || pid <= 0) return false
  const filePath = leaseFilePath(stateDir, hash)
  return withFileLock(stateDir, async () => {
    const existing = await readLeaseRaw(filePath)
    if (existing?.ownerId !== ownerId) return false
    await writeLeaseAtomic(filePath, {
      ...existing,
      pid,
      ownerPid: process.pid,
      executableName: executableName !== undefined
        ? normalizeExecutableName(executableName)
        : normalizeExecutableName(existing.executableName),
      updatedAt: now ?? Date.now(),
    })
    return true
  }, { lockFile: leaseLockName(hash) })
}

/** Refresh the heartbeat timestamp of an active lease owned by `ownerId`. Returns false if lease was lost. */
export async function refreshCloudflaredLease({
  stateDir,
  token,
  ownerId,
  pid,
  executableName,
  now,
}) {
  return updateCloudflaredLeasePid({ stateDir, token, ownerId, pid, executableName, now })
}

/** Release the lease if still owned by `ownerId`. */
export async function releaseCloudflaredLease({ stateDir, token, ownerId }) {
  const hash = tunnelTokenHash(token)
  if (typeof stateDir !== 'string' || stateDir.trim() === '' || hash === '') return
  const filePath = leaseFilePath(stateDir, hash)
  await withFileLock(stateDir, async () => {
    const existing = await readLeaseRaw(filePath)
    if (existing?.ownerId !== ownerId) return
    await fs.rm(filePath, { force: true })
  }, { lockFile: leaseLockName(hash) }).catch(() => {})
}

/** Read-only inspection of the current shared lease state. */
export async function inspectCloudflaredLease({
  stateDir,
  token,
  isAlive = isProcessAlive,
  verifyCloudflared = isCloudflaredCommand,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  now,
}) {
  const hash = tunnelTokenHash(token)
  if (typeof stateDir !== 'string' || stateDir.trim() === '' || hash === '') {
    return { active: false, pid: 0, ownerPid: 0, ownerId: '' }
  }
  const existing = await readLeaseRaw(leaseFilePath(stateDir, hash))
  const alive = await isLeaseRecordAlive(existing, {
    isAlive,
    verifyCloudflared,
    ttlMs,
    now: now ?? Date.now(),
  })
  if (!alive) {
    return { active: false, pid: 0, childPid: 0, ownerPid: 0, ownerId: '' }
  }
  const childPid = Number.isInteger(existing.pid) && existing.pid > 0 ? existing.pid : 0
  return {
    active: true,
    pid: childPid || Number(existing.ownerPid) || 0,
    childPid,
    ownerPid: Number(existing.ownerPid) || 0,
    ownerId: typeof existing.ownerId === 'string' ? existing.ownerId : '',
  }
}
