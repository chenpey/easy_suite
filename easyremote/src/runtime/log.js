/**
 * Minimal stderr logger. Callers never pass tokens or request bodies here.
 * When `file` is set, lines are appended synchronously and rotated by size
 * (active file plus `maxFiles - 1` numbered backups). A failed file write or
 * rotation keeps falling back to stderr while retrying the file after a
 * bounded exponential backoff.
 */
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024
const DEFAULT_MAX_FILES = 3
// shortcut: 1s–30s retry window; revisit if disk errors need faster recovery
const WRITE_RETRY_BASE_MS = 1000
const WRITE_RETRY_MAX_MS = 30_000

function formatValue(item) {
  if (item instanceof Error) return item.message !== '' ? item.message : item.name
  if (typeof item === 'string') return item
  if (typeof item === 'bigint') return `${item}n`
  if (typeof item === 'symbol') return item.toString()
  if (typeof item === 'function') return item.name === '' ? '[Function]' : `[Function ${item.name}]`
  if (item === undefined) return 'undefined'
  if (item === null || typeof item !== 'object') return String(item)
  const seen = new WeakSet()
  try {
    const text = JSON.stringify(item, (_key, value) => {
      if (typeof value === 'bigint') return `${value}n`
      if (value instanceof Error) return { name: value.name, message: value.message }
      if (value !== null && typeof value === 'object') {
        if (seen.has(value)) return '[Circular]'
        seen.add(value)
      }
      return value
    })
    return text === undefined ? String(item) : text
  } catch {
    try {
      return Object.prototype.toString.call(item)
    } catch {
      return '[unserializable]'
    }
  }
}

export function createLogger({
  stream = process.stderr,
  prefix = 'easyremote',
  file = '',
  maxBytes = DEFAULT_MAX_BYTES,
  maxFiles = DEFAULT_MAX_FILES,
} = {}) {
  let target = ''
  let size = 0
  let failures = 0
  let retryAt = 0
  let needsSizeRefresh = false
  const requested = typeof file === 'string' ? file.trim() : ''
  if (requested !== '') {
    try {
      mkdirSync(dirname(requested), { recursive: true, mode: 0o700 })
      try {
        const info = statSync(requested)
        if (!info.isFile()) throw new Error('log path is not a regular file')
        size = info.size
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        size = 0
      }
      target = requested
    } catch {
      target = ''
    }
  }

  const rotate = () => {
    const backups = Math.max(0, Math.floor(maxFiles) - 1)
    if (backups <= 0) {
      rmSync(target, { force: true })
      return
    }
    rmSync(`${target}.${backups}`, { force: true })
    for (let index = backups - 1; index >= 1; index -= 1) {
      try {
        renameSync(`${target}.${index}`, `${target}.${index + 1}`)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }
    try {
      renameSync(target, `${target}.1`)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }

  const write = (level, args) => {
    const time = new Date().toISOString()
    let text
    try {
      text = args.map(formatValue).join(' ')
    } catch {
      text = '[unformattable]'
    }
    let line
    try {
      line = `${time} ${level} ${prefix}: ${text}\n`
    } catch {
      line = `${time} ${level} easyremote: ${text}\n`
    }
    const writeStream = () => {
      try {
        stream.write(line)
      } catch {
        // Logging must never break the caller.
      }
    }
    if (target === '') {
      writeStream()
      return
    }
    const now = Date.now()
    if (now < retryAt) {
      writeStream()
      return
    }
    try {
      if (needsSizeRefresh) {
        try {
          const info = statSync(target)
          if (!info.isFile()) throw new Error('log path is not a regular file')
          size = info.size
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
          size = 0
        }
        needsSizeRefresh = false
      }
      const bytes = Buffer.byteLength(line)
      if (maxBytes > 0 && size > 0 && size + bytes > maxBytes) {
        rotate()
        size = 0
      }
      appendFileSync(target, line, { mode: 0o600 })
      size += bytes
      failures = 0
      retryAt = 0
    } catch {
      failures += 1
      retryAt = now + Math.min(WRITE_RETRY_BASE_MS * 2 ** (failures - 1), WRITE_RETRY_MAX_MS)
      needsSizeRefresh = true
      writeStream()
    }
  }
  return {
    debug: (...args) => {
      if (process.env.EASYREMOTE_DEBUG === '1') write('debug', args)
    },
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
  }
}

export const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}
