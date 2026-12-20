/**
 * In-process and cross-process file lock used to serialize shared Cloudflare
 * Tunnel ingress updates across adapters running on the same machine.
 */
import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'

const DEFAULT_LOCK_FILE = 'cloudflare-ingress.lock'
// shortcut: 75s stale takeover, refresh if per-request timeouts grow past 15s
const DEFAULT_STALE_MS = 75_000
const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_POLL_MS = 50

let memoryQueue = Promise.resolve()

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function withMemoryLock(task) {
  const run = memoryQueue.then(task, task)
  memoryQueue = run.then(() => undefined, () => undefined)
  return run
}

async function readLockSnapshot(lockPath) {
  try {
    const handle = await fs.open(lockPath, 'r')
    try {
      const raw = await handle.readFile('utf8')
      const mtimeMs = (await handle.stat()).mtimeMs
      return { raw, mtimeMs }
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

function lockCreatedAt(raw, mtimeMs) {
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed?.createdAt === 'number' && Number.isFinite(parsed.createdAt)) return parsed.createdAt
  } catch {
    // Corrupt lock content falls back to its mtime for staleness.
  }
  return mtimeMs
}

function isLockStale(raw, mtimeMs, staleMs) {
  return Date.now() - lockCreatedAt(raw, mtimeMs) > staleMs
}

async function restoreClaimedLock(claimPath, lockPath) {
  try {
    await fs.link(claimPath, lockPath)
  } catch (error) {
    if (error?.code === 'EEXIST' || error?.code === 'ENOENT') return
    try {
      await fs.copyFile(claimPath, lockPath, fsConstants.COPYFILE_EXCL)
    } catch (copyError) {
      if (copyError?.code !== 'EEXIST' && copyError?.code !== 'ENOENT') throw copyError
    }
  }
}

async function stealStaleLock(lockPath, staleMs) {
  const snapshot = await readLockSnapshot(lockPath)
  if (snapshot === undefined) return false
  if (!isLockStale(snapshot.raw, snapshot.mtimeMs, staleMs)) return false
  const claimPath = `${lockPath}.${randomBytes(8).toString('hex')}.stale`
  try {
    try {
      await fs.rename(lockPath, claimPath)
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      throw error
    }
    // Re-check the lock actually claimed: another process may have released
    // the stale lock and acquired a fresh one between our read and rename.
    const claimed = await readLockSnapshot(claimPath)
    if (claimed === undefined) return false
    if (claimed.raw !== snapshot.raw || !isLockStale(claimed.raw, claimed.mtimeMs, staleMs)) {
      await restoreClaimedLock(claimPath, lockPath)
      return false
    }
    return true
  } finally {
    try {
      await fs.rm(claimPath, { force: true })
    } catch {
      // Unique claim paths are harmless if removal fails.
    }
  }
}

async function acquireFileLock(lockPath, { staleMs, timeoutMs, pollMs, onTimeout }) {
  await fs.mkdir(dirname(lockPath), { recursive: true, mode: 0o700 })
  const token = randomBytes(12).toString('hex')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), 'utf8')
      } finally {
        await handle.close()
      }
      return token
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
    await stealStaleLock(lockPath, staleMs)
    if (Date.now() >= deadline) {
      throw onTimeout()
    }
    await sleep(pollMs)
  }
}

async function releaseFileLock(lockPath, token) {
  try {
    const current = await readLockSnapshot(lockPath)
    if (current === undefined) return
    if (JSON.parse(current.raw)?.token !== token) return
  } catch {
    // Best-effort release; never remove a lock whose ownership cannot be confirmed.
    return
  }
  const claimPath = `${lockPath}.${randomBytes(8).toString('hex')}.release`
  try {
    try {
      await fs.rename(lockPath, claimPath)
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    const snapshot = await readLockSnapshot(claimPath)
    if (snapshot === undefined) return
    let parsed
    try {
      parsed = JSON.parse(snapshot.raw)
    } catch {
      await restoreClaimedLock(claimPath, lockPath)
      return
    }
    if (parsed?.token !== token) await restoreClaimedLock(claimPath, lockPath)
  } catch {
    // Best-effort release; never mask the task result.
  } finally {
    try {
      await fs.rm(claimPath, { force: true })
    } catch {
      // Ignore cleanup failures.
    }
  }
}

/**
 * Serialize `task` via a lock file in `lockDir` (falling back to an in-process
 * queue when `lockDir` is omitted).
 */
export async function withFileLock(lockDir, task, {
  lockFile = DEFAULT_LOCK_FILE,
  staleMs = DEFAULT_STALE_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pollMs = DEFAULT_POLL_MS,
  onTimeout = () => new Error('等待文件锁超时'),
} = {}) {
  const directory = typeof lockDir === 'string' ? lockDir.trim() : ''
  if (directory === '') return withMemoryLock(task)
  const lockPath = join(directory, lockFile)
  const token = await acquireFileLock(lockPath, { staleMs, timeoutMs, pollMs, onTimeout })
  try {
    return await task()
  } finally {
    await releaseFileLock(lockPath, token)
  }
}
