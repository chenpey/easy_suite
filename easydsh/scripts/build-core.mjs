import { chmod, copyFile, mkdtemp, open, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { buildDist } from './esbuild-loader.mjs'

export const SIGNAL_EXIT_CODES = Object.freeze({ SIGINT: 130, SIGTERM: 143 })
const SIGNALS = ['SIGINT', 'SIGTERM']
const LOCK_NAME = '.easydsh-build.lock'
const STAGE_PREFIX = '.easydsh-stage-'

/**
 * Build and atomically publish `dist/`.
 *
 * Signal handlers only record the first signal; every filesystem action
 * (staging cleanup, backup restore/removal, lock release) happens once in the
 * single `finally` owned by this main flow. Returns the process exit code:
 * 0 success, 130/143 when interrupted at a safe boundary, 1 build/publish/lock
 * failure.
 */
export async function runBuild({
  root,
  esbuild,
  build = buildDist,
  proc = process,
  hooks = {},
  log = (...args) => console.log(...args),
  warn = (...args) => console.error(...args),
} = {}) {
  if (typeof root !== 'string' || root.length === 0) throw new TypeError('runBuild requires a root directory')
  const distDir = join(root, 'dist')
  const lockPath = join(root, LOCK_NAME)

  const state = { signal: null }
  const recordSignal = (signal) => {
    if (state.signal === null) state.signal = signal
  }
  const handlers = {
    SIGINT: () => recordSignal('SIGINT'),
    SIGTERM: () => recordSignal('SIGTERM'),
  }
  for (const signal of SIGNALS) proc.on(signal, handlers[signal])

  let lock
  let stageDir
  let backupDir
  let published = false
  let failure = null
  const hookContext = () => ({ root, distDir, lockPath, stageDir, backupDir, published, state })

  try {
    try {
      try {
        lock = await open(lockPath, 'wx')
        // Best-effort ownership info for diagnosing a stale lock; never auto-healed.
        try {
          await lock.writeFile(`${process.pid} ${new Date().toISOString()}\n`)
        } catch {}
      } catch (error) {
        if (error?.code === 'EEXIST') {
          throw new Error(`Another build is already running (lock: ${lockPath}). If no build is active, remove the stale lock file and retry.`)
        }
        throw error
      }

      stageDir = await mkdtemp(join(root, STAGE_PREFIX))
      await build(stageDir, esbuild, root)
      // The browser script already carries its ModuleLoader wrapper and only requires baseline React.
      await copyFile(join(root, 'src', 'client.js'), join(stageDir, 'client.js'))
      for (const name of ['index.js', 'admin.js', 'client.js', 'cloudflare.js']) {
        await chmod(join(stageDir, name), 0o644)
      }
      // mkdtemp creates a 0700 directory; normalize to 0755 before publishing.
      await chmod(stageDir, 0o755)

      await hooks.afterBuildStage?.(hookContext())

      // Safe boundary 1: pre-publish interrupt discards the stage and keeps the old dist.
      if (state.signal === null) {
        let hasPrevious = false
        try {
          await stat(distDir)
          hasPrevious = true
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }

        // Critical publish section: never interrupted between the two renames,
        // so dist is always either the complete old tree or the complete new one.
        if (hasPrevious) {
          const previous = `${distDir}.bak-${process.pid}-${Date.now()}`
          await rename(distDir, previous)
          backupDir = previous
          await hooks.afterBackupRename?.(hookContext())
        }

        await hooks.beforePublishRename?.(hookContext())
        await rename(stageDir, distDir)
        stageDir = undefined
        published = true
        await hooks.afterPublishRename?.(hookContext())

        log('built dist/index.js, dist/admin.js, dist/client.js, dist/cloudflare.js')
      }
    } catch (error) {
      failure = error
    }
  } finally {
    // Safe boundary 2: the single cleanup/recovery pass for success, interrupt and failure.
    if (stageDir !== undefined) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {})
      stageDir = undefined
    }
    if (backupDir !== undefined) {
      if (published) {
        try {
          await rm(backupDir, { recursive: true, force: true })
          backupDir = undefined
        } catch (error) {
          warn(`warning: published new dist but failed to remove backup ${backupDir}: ${error?.message ?? error}`)
        }
      } else {
        try {
          await stat(distDir)
          await rm(backupDir, { recursive: true, force: true })
          backupDir = undefined
        } catch (error) {
          if (error?.code === 'ENOENT') {
            try {
              await rename(backupDir, distDir)
              backupDir = undefined
            } catch (rollbackError) {
              const message = `Failed to publish dist and to restore the previous artifacts; they remain at ${backupDir}.`
              warn(`warning: failed to restore previous artifacts from ${backupDir}: ${rollbackError?.message ?? rollbackError}`)
              failure = failure === null ? rollbackError : new AggregateError([failure, rollbackError], message)
            }
          } else {
            warn(`warning: could not inspect ${distDir} while cleaning up backup ${backupDir}: ${error?.message ?? error}`)
          }
        }
      }
    }
    if (lock !== undefined) {
      await lock.close().catch(() => {})
      await rm(lockPath, { force: true }).catch(() => {})
      lock = undefined
    }
    for (const signal of SIGNALS) proc.removeListener(signal, handlers[signal])
  }

  if (failure !== null) {
    warn(failure?.stack ?? String(failure))
    return 1
  }
  if (state.signal !== null) return SIGNAL_EXIT_CODES[state.signal]
  return 0
}
