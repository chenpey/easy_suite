/**
 * EasyDSH complete uninstaller core (`scripts/uninstall-core.mjs`).
 *
 * `dsh plugin remove` only drops the dependency; EasyDSH also leaves a profile
 * `cordis.patch.yml` row, its `connection.trustedHosts` entry, two DSH
 * Credentials refs, Cloudflare resources and (from renamed releases) stale
 * build approvals. `--apply` removes all of them:
 *  1. Cloudflare resources for each owned hostname (managed Access app, CNAME,
 *     shared-Tunnel ingress rule) via `cleanupCloudflare`; the shared Tunnel
 *     itself is kept. Cloud failures abort before any local change.
 *  2. profile `cordis.patch.yml`: owned rows and the trusted-host entries they
 *     added; every other row, comment and blank line is kept byte for byte.
 *  3. DSH Credentials: `CLOUDFLARE_TUNNEL_TOKEN` and `CLOUDFLARE_API_TOKEN`.
 *  4. Stale `allowBuilds` approvals in `pnpm-workspace.yaml`.
 *  5. The dependency itself (`pnpm remove`, with a direct manifest +
 *     `node_modules` fallback), its `.bin` shims and its
 *     `dsh.profile.bundles` entry.
 *  6. Stale pnpm state entries in `node_modules/.modules.yaml` and
 *     `node_modules/.pnpm-workspace-state-v1.json` (after `pnpm remove`).
 *
 * Usage (cwd = the profile directory, as `dsh plugin exec` provides):
 *   easydsh-uninstall [--check | --apply] [--skip-cloud] [--profile-dir <dir>]
 * `--check` (default) only prints the plan; it makes no network request and
 * changes no file. Restart DSH afterwards.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, closeSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { cleanupCloudflare, normalizePublicHostname } from '../dist/cloudflare.js'
import { PACKAGE_NAME, PNPM_JS_ENTRY_RE, readInstalledVersion } from './lifecycle-core.mjs'

const LEGACY_PACKAGE_NAME = 'dsh-cloudflare-remote'
const OWNED_ROW_IDS = Object.freeze(['easydsh', 'easydsh-admin', 'easydsh-client'])
const LEGACY_ROW_IDS = Object.freeze(['cloudflare-remote'])
const KNOWN_BIN_NAMES = Object.freeze(['easydsh', 'easydsh-update', 'easydsh-uninstall'])
const CREDENTIAL_REFS = Object.freeze(['CLOUDFLARE_TUNNEL_TOKEN', 'CLOUDFLARE_API_TOKEN'])
const API_TOKEN_REF = 'CLOUDFLARE_API_TOKEN'
const API_TOKEN_ENV = 'CLOUDFLARE_API_TOKEN'
const CONNECTION_NAME = '@deepseek-ai/dsh-client-connection'
const PNPM_BINARY_RE = /^pnpm(?:\.exe)?$/iu
const PNPM_CMD_LAUNCHER_RE = /^pnpm\.cmd$/iu
/** pnpm build approvals recorded for this package (current or renamed). */
const CURRENT_BUILD_APPROVAL_RE = /^easydsh@[^#\s]*chenpey\/easy_suite[^#\s]*#path:\/easydsh$/u
const LEGACY_BUILD_APPROVAL_RE = /^dsh-cloudflare-remote@[^#\s]*chenpey\/easy_suite[^#\s]*#path:\/easydsh$/u
/** Any pnpm state entry that belongs to one of this package's instances. */
const CURRENT_STATE_RE = /^easydsh@/u
const LEGACY_STATE_RE = /^dsh-cloudflare-remote@/u

function ownedBuildApproval(key, legacyRemovable) {
  return CURRENT_BUILD_APPROVAL_RE.test(key) || (legacyRemovable && LEGACY_BUILD_APPROVAL_RE.test(key))
}

function ownedStateKey(key, legacyRemovable) {
  return CURRENT_STATE_RE.test(key) || (legacyRemovable && LEGACY_STATE_RE.test(key))
}
const USAGE = 'usage: easydsh-uninstall [--check | --apply] [--skip-cloud] [--profile-dir <dir>]'

function lstatOrUndefined(path) {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}

function readTextOrUndefined(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function realpathOrSelf(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function pathWithin(rootDir, value, { allowSame = false } = {}) {
  const rel = relative(rootDir, value)
  if (rel === '') return allowSame
  return !rel.startsWith('..') && !isAbsolute(rel)
}

function isLexicallyInside(parentDir, childPath) {
  return pathWithin(parentDir, childPath)
}

function isStrictlyInside(parentDir, childPath) {
  return pathWithin(realpathOrSelf(parentDir), realpathOrSelf(childPath))
}

function expandHome(value, home) {
  if (value === '~') return home
  if (value.startsWith('~/')) return join(home, value.slice(2))
  return value
}

/** `<profileDir>` = `$DSH_HOME/profiles/<name>`; fall back to `$DSH_HOME` or `~/.dsh`. */
function deriveDshHome(profileDir, env, home) {
  const parent = dirname(profileDir)
  if (basename(parent) === 'profiles') return dirname(parent)
  const configured = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return configured === '' ? join(home, '.dsh') : resolve(expandHome(configured, home))
}

function eolOf(text) {
  return text.includes('\r\n') ? '\r\n' : '\n'
}

/** Write a file atomically next to its target, preserving the existing mode. */
function writeFileAtomicSync(path, text, fallbackMode = 0o600) {
  let mode = fallbackMode
  try {
    mode = lstatSync(path).mode & 0o777
  } catch {}
  const temp = join(dirname(path), `.${basename(path)}.easydsh-uninstall-${process.pid}-${Date.now()}.tmp`)
  writeFileSync(temp, text, { mode, flag: 'wx' })
  try {
    chmodSync(temp, mode)
    renameSync(temp, path)
  } catch (error) {
    try {
      unlinkSync(temp)
    } catch {}
    throw error
  }
}

/**
 * Read the file, transform its text and write it back atomically. When the file
 * changed between the read and the write (another writer), recompute up to
 * `retries` times instead of overwriting the other change.
 */
function editTextFile(path, transform, { retries = 2 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let stat
    try {
      stat = lstatSync(path)
    } catch (error) {
      if (error?.code === 'ENOENT') return { changed: false }
      throw error
    }
    if (stat.isSymbolicLink() || !stat.isFile()) return { changed: false, skipped: 'not a regular file' }
    const before = readFileSync(path, 'utf8')
    const result = transform(before)
    if (result.changed !== true) return result
    const after = lstatOrUndefined(path)
    if (after === undefined || after.ino !== stat.ino || after.mtimeMs !== stat.mtimeMs || after.size !== stat.size) continue
    writeFileAtomicSync(path, result.text)
    return result
  }
  return { changed: false, conflict: true }
}

function lockHolderExited(lockPath) {
  let record
  try {
    record = readFileSync(lockPath, 'utf8')
  } catch {
    return false
  }
  const pid = Number(record.trim())
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}

/**
 * Take the same `<file>.lock` sibling DSH's `withFileLock` uses. Returns
 * `{ acquired: false }` instead of waiting when another writer holds it, so an
 * uninstall never blocks on a live DSH process.
 */
function withFileLockSync(lockPath, task) {
  let fd
  for (let attempt = 0; attempt < 2 && fd === undefined; attempt += 1) {
    try {
      fd = openSync(lockPath, 'wx', 0o600)
    } catch (error) {
      if (error?.code !== 'EEXIST') return { acquired: false, error: errorText(error) }
      if (attempt === 0 && lockHolderExited(lockPath)) {
        try {
          unlinkSync(lockPath)
        } catch {}
        continue
      }
      return { acquired: false }
    }
    try {
      writeFileSync(fd, `${process.pid}\n`)
    } catch (error) {
      try {
        closeSync(fd)
      } catch {}
      fd = undefined
      try {
        unlinkSync(lockPath)
      } catch {}
      return { acquired: false, error: errorText(error) }
    }
  }
  if (fd === undefined) return { acquired: false }
  try {
    return { acquired: true, value: task() }
  } finally {
    try {
      closeSync(fd)
    } catch {}
    try {
      unlinkSync(lockPath)
    } catch {}
  }
}

// --- profile manifest --------------------------------------------------------

function packageInstalled(profileDir, manifest, name) {
  const dependencies = isPlainObject(manifest?.dependencies) ? manifest.dependencies : {}
  const nodeModules = join(profileDir, 'node_modules')
  return Object.keys(dependencies).some((key) => {
    if (key === name) return true
    const installed = join(nodeModules, key)
    return isLexicallyInside(nodeModules, installed) && readJson(join(installed, 'package.json'))?.name === name
  })
}

function ownedDependencyKeys(profileDir, manifest) {
  const dependencies = isPlainObject(manifest?.dependencies) ? manifest.dependencies : {}
  const nodeModules = join(profileDir, 'node_modules')
  return Object.keys(dependencies).filter((key) => {
    if (key === PACKAGE_NAME) return true
    const installed = join(nodeModules, key)
    return isLexicallyInside(nodeModules, installed) && readJson(join(installed, 'package.json'))?.name === PACKAGE_NAME
  })
}

function removableOrphanInstall(profileDir, depKeys) {
  if (depKeys.length > 0) return false
  const nodeModules = join(profileDir, 'node_modules')
  const installed = join(nodeModules, PACKAGE_NAME)
  const stat = lstatOrUndefined(installed)
  if (stat === undefined || !isLexicallyInside(nodeModules, installed)) return false
  if (stat.isSymbolicLink()) return true
  return stat.isDirectory() && isStrictlyInside(nodeModules, installed)
    && readJson(join(installed, 'package.json'))?.name === PACKAGE_NAME
}

function ownedBundleEntries(manifest, depKeys) {
  const bundles = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return []
  return bundles.filter((name) => name === PACKAGE_NAME || depKeys.includes(name))
}

function dropDependency(profileDir, keys) {
  const manifestPath = join(profileDir, 'package.json')
  const manifest = readJson(manifestPath)
  if (isPlainObject(manifest?.dependencies)) {
    let changed = false
    for (const key of keys) {
      if (Object.hasOwn(manifest.dependencies, key)) {
        delete manifest.dependencies[key]
        changed = true
      }
    }
    if (changed) writeFileAtomicSync(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`, 0o600)
  }
  const nodeModules = join(profileDir, 'node_modules')
  const skipped = []
  for (const key of keys) {
    const installed = join(nodeModules, key)
    if (!isLexicallyInside(nodeModules, installed)) {
      skipped.push(installed)
      continue
    }
    const stat = lstatOrUndefined(installed)
    if (stat === undefined) continue
    if (stat.isSymbolicLink()) {
      if (!pathWithin(realpathOrSelf(nodeModules), realpathOrSelf(dirname(installed)), { allowSame: true })) {
        skipped.push(installed)
        continue
      }
      unlinkSync(installed)
      continue
    }
    if (!stat.isDirectory() || !isStrictlyInside(nodeModules, installed)
      || readJson(join(installed, 'package.json'))?.name !== PACKAGE_NAME) {
      skipped.push(installed)
      continue
    }
    rmSync(installed, { recursive: true, force: true })
  }
  return skipped
}

function dropBundleEntries(profileDir, names) {
  const manifestPath = join(profileDir, 'package.json')
  const manifest = readJson(manifestPath)
  const bundles = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return []
  const removed = bundles.filter((name) => names.includes(name))
  if (removed.length === 0) return []
  manifest.dsh.profile.bundles = bundles.filter((name) => !names.includes(name))
  writeFileAtomicSync(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`, 0o600)
  return removed
}

/** `node_modules/.bin` entries that point at (or wrap) this package's install. */
function planBinShims(profileDir, depKeys) {
  const nodeModules = join(profileDir, 'node_modules')
  const names = [...new Set([PACKAGE_NAME, ...depKeys])]
  const roots = names.map((name) => join(nodeModules, name))
  const realRoots = roots.map((root) => realpathOrSelf(root))
  const segment = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|')
  const wrapperRe = new RegExp(`(?:^|[\\s"'\`=(/])(?:\\.\\./|node_modules/)(?:${segment})/`, 'u')
  const binNames = new Set(KNOWN_BIN_NAMES)
  const installed = readJson(join(nodeModules, PACKAGE_NAME, 'package.json'))
  for (const name of Object.keys(installed?.bin ?? {})) binNames.add(name)
  const shims = []
  for (const name of binNames) {
    for (const candidate of [name, `${name}.cmd`, `${name}.ps1`]) {
      const shim = join(nodeModules, '.bin', candidate)
      const stat = lstatOrUndefined(shim)
      if (stat === undefined) continue
      if (stat.isSymbolicLink()) {
        let link
        try {
          link = readlinkSync(shim)
        } catch {
          continue
        }
        const target = resolve(dirname(shim), link)
        const realTarget = realpathOrSelf(target)
        const inside = (list, value) => list.some((root) => pathWithin(root, value, { allowSame: true }))
        if (inside(roots, target) || inside(realRoots, realTarget)) shims.push(shim)
      } else if (stat.isFile()) {
        const text = readTextOrUndefined(shim)
        if (text !== undefined && wrapperRe.test(text.replaceAll('\\', '/'))) shims.push(shim)
      }
    }
  }
  return shims
}

// --- profile patch layer -----------------------------------------------------

function scalarValue(raw) {
  const value = raw.trim()
  if (value.length === 0 || value.startsWith('#')) return ''
  const single = /^'((?:[^']|'')*)'/u.exec(value)
  if (single !== null) return single[1].replaceAll("''", "'")
  const double = /^"((?:[^"\\]|\\.)*)"/u.exec(value)
  if (double !== null) return double[1]
  const comment = /\s#/u.exec(value)
  return (comment === null ? value : value.slice(0, comment.index)).trim()
}

function splitPatchItems(lines) {
  const head = []
  const items = []
  let pending = []
  let current = null
  for (const line of lines) {
    if (/^-\s/u.test(line) || line === '-') {
      if (current === null) head.push(...pending)
      current = { lead: current === null ? [] : pending, body: [line] }
      items.push(current)
      pending = []
    } else if (/^(?:#|\s*$|---|\.\.\.\s*$)/u.test(line)) {
      pending.push(line)
    } else if (current === null) {
      head.push(...pending, line)
      pending = []
    } else {
      current.body.push(...pending, line)
      pending = []
    }
  }
  return { head, items, tail: pending }
}

function inlineItemPrefix(firstLine) {
  const inline = /^-\s+/u.exec(firstLine)
  return inline !== null && firstLine.slice(inline[0].length).trim().length > 0 ? inline[0] : undefined
}

/** Body lines with the `- ` prefix of the first line replaced by spaces. */
function normalizeItemLines(body) {
  const prefix = inlineItemPrefix(body[0] ?? '')
  if (prefix === undefined) return [...body]
  return [`${' '.repeat(prefix.length)}${body[0].slice(prefix.length)}`, ...body.slice(1)]
}

function itemKeyIndent(body) {
  if (body.length === 0) return undefined
  const prefix = inlineItemPrefix(body[0])
  if (prefix !== undefined) return prefix.length
  if (body[0].trim() === '-') {
    const next = body.slice(1).find((line) => line.trim().length > 0 && !line.trim().startsWith('#'))
    return next === undefined ? 2 : /^\s*/u.exec(next)[0].length
  }
  return undefined
}

function keyMatch(line) {
  const match = /^(\s*)(?:"([^"]+)"|'([^']+)'|([A-Za-z_][\w-]*)):(?:\s*(.*))?$/u.exec(line)
  if (match === null) return undefined
  return { indent: match[1].length, key: match[2] ?? match[3] ?? match[4], raw: match[5] ?? '' }
}

function itemTopKeys(body) {
  const keys = new Map()
  const keyIndent = itemKeyIndent(body)
  if (keyIndent === undefined) return keys
  for (const line of normalizeItemLines(body)) {
    const match = keyMatch(line)
    if (match === undefined || match.indent !== keyIndent) continue
    if (!keys.has(match.key)) keys.set(match.key, match.raw)
  }
  return keys
}

/** Exclusive end index of the nested block opened at `startIndex`. */
function nestedRange(lines, startIndex, parentIndent) {
  let end = startIndex + 1
  while (end < lines.length) {
    const line = lines[end]
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) {
      end += 1
      continue
    }
    if (/^\s*/u.exec(line)[0].length <= parentIndent) break
    end += 1
  }
  return end
}

function valueAfterKey(raw) {
  const trimmed = raw.trim()
  return trimmed.startsWith('#') ? '' : trimmed
}

/** Exclusive end of a block sequence that may sit at its key's own indent. */
function sequenceBlockEnd(lines, keyIndex, parentIndent) {
  let end = keyIndex + 1
  while (end < lines.length) {
    const line = lines[end]
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) {
      end += 1
      continue
    }
    const indent = /^\s*/u.exec(line)[0].length
    if (indent > parentIndent || (indent === parentIndent && /^-(?:\s|$)/u.test(trimmed))) {
      end += 1
      continue
    }
    break
  }
  return end
}

function findChildIndent(lines, from, to, parentIndent) {
  for (let i = from; i < to; i += 1) {
    const match = keyMatch(lines[i])
    if (match !== undefined && match.indent > parentIndent) return match.indent
  }
  return undefined
}

function splitFlowItems(inner) {
  const items = []
  let current = ''
  let quote = ''
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (quote !== '') {
      current += ch
      if (quote === '"' && ch === '\\' && i + 1 < inner.length) {
        current += inner[i + 1]
        i += 1
        continue
      }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === '[' || ch === ']' || ch === '{' || ch === '}') return undefined
    if (ch === ',') {
      const part = current.trim()
      if (part === '') return undefined
      items.push(part)
      current = ''
      continue
    }
    current += ch
  }
  if (quote !== '') return undefined
  const tail = current.trim()
  if (tail !== '') items.push(tail)
  return items
}

function parseFlowList(raw) {
  const trimmed = raw.trim()
  if (trimmed.startsWith('!')) return undefined
  const match = /^\[(.*)\]\s*(#.*)?$/u.exec(trimmed)
  if (match === null) return undefined
  return splitFlowItems(match[1])
}

function parseStringList(lines, keyIndex, blockEnd, key, parentIndent) {
  const raw = valueAfterKey(key.raw)
  if (raw !== '') {
    const flow = parseFlowList(raw)
    if (flow === undefined) return undefined
    return flow.map((item) => scalarValue(item))
  }
  const end = Math.min(sequenceBlockEnd(lines, keyIndex, parentIndent), blockEnd)
  const values = []
  for (let i = keyIndex + 1; i < end; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const item = /^(\s*)-\s*(.*)$/u.exec(line)
    if (item !== null && item[1].length >= parentIndent) {
      values.push(scalarValue(item[2]))
      continue
    }
    return undefined
  }
  return values
}

function parseRowConfig(body) {
  const info = { publicHostname: undefined, publicHostnameExpression: false, managedAccessAppId: '', managedTrustedHosts: [], notes: [] }
  const keyIndent = itemKeyIndent(body)
  if (keyIndent === undefined) return info
  const lines = normalizeItemLines(body)
  const configIndex = lines.findIndex((line) => {
    const match = keyMatch(line)
    return match !== undefined && match.indent === keyIndent && match.key === 'config'
  })
  if (configIndex === -1) return info
  const configKey = keyMatch(lines[configIndex])
  const configValue = valueAfterKey(configKey.raw)
  if (configValue !== '') {
    if (!/^\{\s*\}$/u.test(configValue)) info.notes.push('config 使用行内写法，未解析；该行的云端资源与 trustedHosts 未自动清理')
    return info
  }
  const end = nestedRange(lines, configIndex, keyIndent)
  const childIndent = findChildIndent(lines, configIndex + 1, end, keyIndent)
  if (childIndent === undefined) return info
  for (let i = configIndex + 1; i < end; i += 1) {
    const match = keyMatch(lines[i])
    if (match === undefined || match.indent !== childIndent) continue
    if (match.key === 'publicHostname' || match.key === 'managedAccessAppId') {
      const raw = valueAfterKey(match.raw)
      if (raw.startsWith('!')) {
        if (match.key === 'publicHostname') info.publicHostnameExpression = true
        else info.notes.push('managedAccessAppId 是表达式，已忽略')
        continue
      }
      const value = scalarValue(match.raw)
      if (match.key === 'publicHostname') info.publicHostname = value
      else info.managedAccessAppId = value
    } else if (match.key === 'managedTrustedHosts') {
      const parsed = parseStringList(lines, i, end, match, childIndent)
      if (parsed === undefined) info.notes.push('managedTrustedHosts 格式无法识别，已忽略')
      else info.managedTrustedHosts = parsed
    }
  }
  return info
}

function classifyPatchItem(body, legacyRemovable) {
  const keys = itemTopKeys(body)
  if (keys.has('insert')) return { kind: 'other' }
  if (!keys.has('id')) return { kind: 'other' }
  const id = scalarValue(keys.get('id'))
  const name = keys.has('name') ? scalarValue(keys.get('name')) : undefined
  if (name !== undefined) {
    if (name === PACKAGE_NAME || name.startsWith(`${PACKAGE_NAME}/`)) return { kind: 'owned', id, name }
    if (name === LEGACY_PACKAGE_NAME || name.startsWith(`${LEGACY_PACKAGE_NAME}/`)) {
      return legacyRemovable ? { kind: 'owned', id, name, legacy: true } : { kind: 'kept-legacy', id, name }
    }
    return { kind: 'other' }
  }
  if (OWNED_ROW_IDS.includes(id)) return { kind: 'owned', id, name }
  if (LEGACY_ROW_IDS.includes(id)) return legacyRemovable ? { kind: 'owned', id, name, legacy: true } : { kind: 'kept-legacy', id, name }
  return { kind: 'other' }
}

function isConnectionItem(body) {
  const keys = itemTopKeys(body)
  if (scalarValue(keys.get('id') ?? '') !== 'connection') return false
  if (!keys.has('name')) return true
  return scalarValue(keys.get('name')) === CONNECTION_NAME
}

/** Only a bare hostname entry can have been added by the plugin. */
function hostEntryKey(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (value === '' || value.includes(':') || value.includes('/')) return ''
  return value.endsWith('.') ? value.slice(0, -1) : value
}

function rewriteConnectionTrustedHosts(body, removalKeys) {
  const result = { body, changed: false, removed: [], notes: [] }
  const keyIndent = itemKeyIndent(body)
  if (keyIndent === undefined) return result
  const lines = normalizeItemLines(body)
  const configIndex = lines.findIndex((line) => {
    const match = keyMatch(line)
    return match !== undefined && match.indent === keyIndent && match.key === 'config'
  })
  if (configIndex === -1) return result
  const configEnd = nestedRange(lines, configIndex, keyIndent)
  const childIndent = findChildIndent(lines, configIndex + 1, configEnd, keyIndent)
  if (childIndent === undefined) return result
  const index = lines.findIndex((line, i) => {
    if (i <= configIndex || i >= configEnd) return false
    const match = keyMatch(line)
    return match !== undefined && match.indent === childIndent && match.key === 'trustedHosts'
  })
  if (index === -1 || index === 0) return result
  const key = keyMatch(lines[index])
  const indent = /^\s*/u.exec(lines[index])[0]
  const raw = valueAfterKey(key.raw)
  if (raw.startsWith('!')) {
    result.notes.push('connection.trustedHosts 使用表达式，保持原样')
    return result
  }
  if (raw !== '') {
    const flow = /^\[(.*)\]\s*(#.*)?$/u.exec(raw)
    if (flow === null) {
      result.notes.push('connection.trustedHosts 格式无法识别，保持原样')
      return result
    }
    const pieces = splitFlowItems(flow[1])
    if (pieces === undefined) {
      result.notes.push('connection.trustedHosts 格式无法识别，保持原样')
      return result
    }
    const kept = []
    for (const piece of pieces) {
      const host = hostEntryKey(scalarValue(piece))
      if (host !== '' && removalKeys.has(host)) result.removed.push(host)
      else kept.push(piece)
    }
    if (result.removed.length === 0) return result
    const comment = flow[2] === undefined ? '' : ` ${flow[2]}`
    const next = [...lines]
    next[index] = `${indent}trustedHosts: [${kept.join(', ')}]${comment}`
    next[0] = body[0]
    return { ...result, body: next, changed: true }
  }
  const blockEnd = sequenceBlockEnd(lines, index, childIndent)
  const keptLines = []
  for (let i = index + 1; i < blockEnd; i += 1) {
    const line = lines[i]
    const item = /^(\s*)-\s*(.*)$/u.exec(line)
    if (item !== null && item[1].length >= childIndent) {
      const host = hostEntryKey(scalarValue(item[2]))
      if (host !== '' && removalKeys.has(host)) {
        result.removed.push(host)
        continue
      }
    }
    keptLines.push(line)
  }
  if (result.removed.length === 0) return result
  const hasKeptEntry = keptLines.some((line) => /^\s*-\s*/u.test(line))
  const keyLine = hasKeptEntry ? lines[index] : `${indent}trustedHosts: []`
  const next = [...lines.slice(0, index), keyLine, ...keptLines, ...lines.slice(blockEnd)]
  next[0] = body[0]
  return { ...result, body: next, changed: true }
}

/**
 * Drop owned profile patch rows and the trusted-host entries they added.
 * Every other line — rows, comments, blank lines — is kept byte for byte.
 */
export function rewriteProfilePatch(text, { legacyRemovable = true } = {}) {
  const eol = eolOf(text)
  const lines = text.split(/\r?\n/u)
  const trailing = lines.at(-1) === ''
  if (trailing) lines.pop()
  const { head, items, tail } = splitPatchItems(lines)
  const result = {
    text,
    changed: false,
    removedRows: [],
    keptLegacyRows: [],
    hostnames: [],
    removalHosts: [],
    trustedHostsRemoved: [],
    notes: [],
  }
  const classified = items.map((item) => ({ item, cls: classifyPatchItem(item.body, legacyRemovable) }))
  const owned = classified.filter((entry) => entry.cls.kind === 'owned')
  for (const { cls } of classified) {
    if (cls.kind === 'kept-legacy') result.keptLegacyRows.push({ id: cls.id, name: cls.name })
  }
  if (result.keptLegacyRows.length > 0) {
    result.notes.push('保留历史插件包的行（该包仍在 profile dependencies 中）')
  }
  if (owned.length === 0) return result
  const hosts = new Map()
  const removalKeys = new Set()
  for (const { item, cls } of owned) {
    result.removedRows.push({ id: cls.id, name: cls.name, legacy: cls.legacy === true })
    const config = parseRowConfig(item.body)
    for (const note of config.notes) result.notes.push(`行 ${cls.id}: ${note}`)
    if (config.publicHostnameExpression) {
      result.notes.push(`行 ${cls.id} 的 publicHostname 是表达式，跳过云端清理`)
    } else if (typeof config.publicHostname === 'string' && config.publicHostname.trim() !== '') {
      try {
        const hostname = normalizePublicHostname(config.publicHostname)
        removalKeys.add(hostname)
        const appId = typeof config.managedAccessAppId === 'string' ? config.managedAccessAppId.trim() : ''
        const candidate = { hostname, managedAccessAppId: appId, legacy: cls.legacy === true }
        const existing = hosts.get(hostname)
        if (existing === undefined) {
          hosts.set(hostname, candidate)
        } else if (candidate.legacy === false && candidate.managedAccessAppId !== ''
          && (existing.legacy === true || existing.managedAccessAppId === '')) {
          hosts.set(hostname, candidate)
        } else if (candidate.legacy === false && existing.legacy === false
          && candidate.managedAccessAppId !== '' && existing.managedAccessAppId !== ''
          && candidate.managedAccessAppId !== existing.managedAccessAppId) {
          result.notes.push(`行 ${cls.id} 与前面的 EasyDSH 行对 ${hostname} 记录了不同的 managedAccessAppId，采用先出现的记录`)
        }
      } catch (error) {
        result.notes.push(`行 ${cls.id} 的 publicHostname 无效，跳过云端清理：${errorText(error)}`)
      }
    }
    for (const value of config.managedTrustedHosts) {
      const host = hostEntryKey(value)
      if (host !== '') removalKeys.add(host)
      else if (value.trim() !== '') result.notes.push(`managedTrustedHosts 条目 ${value} 不是裸主机名，已忽略`)
    }
  }
  result.hostnames = [...hosts.values()].map(({ hostname, managedAccessAppId }) => ({ hostname, managedAccessAppId }))
  result.removalHosts = [...removalKeys].sort()
  const out = [...head]
  let keptItems = 0
  for (const { item, cls } of classified) {
    out.push(...item.lead)
    if (cls.kind === 'owned') continue
    keptItems += 1
    let body = item.body
    if (removalKeys.size > 0 && cls.kind === 'other' && isConnectionItem(item.body)) {
      const rewrite = rewriteConnectionTrustedHosts(item.body, removalKeys)
      if (rewrite.changed) {
        body = rewrite.body
        result.trustedHostsRemoved.push(...rewrite.removed)
      }
      for (const note of rewrite.notes) result.notes.push(note)
    }
    out.push(...body)
  }
  out.push(...tail)
  if (keptItems === 0 && !out.some((line) => line.trim() === '[]')) out.push('[]')
  result.changed = result.removedRows.length > 0 || result.trustedHostsRemoved.length > 0
  if (result.changed) result.text = `${out.join(eol)}${trailing ? eol : ''}`
  return result
}

// --- DSH Credentials ---------------------------------------------------------

function unquoteKey(raw) {
  const value = raw.trim()
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'")
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\])/gu, '$1')
  }
  return value
}

/** Locate the top-level `refs:` block ranges; undefined when no block exists. */
function locateRefsBlock(lines) {
  const start = lines.findIndex((line) => /^refs:\s*(?:#.*)?$/u.test(line))
  if (start === -1) return undefined
  let end = start + 1
  while (end < lines.length) {
    const line = lines[end]
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) {
      end += 1
      continue
    }
    if (!/^\s/u.test(line)) break
    end += 1
  }
  let entryIndent
  for (let i = start + 1; i < end; i += 1) {
    const trimmed = lines[i].trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    entryIndent = /^\s*/u.exec(lines[i])[0].length
    break
  }
  return { start, end, entryIndent }
}

function refEntries(lines, block) {
  if (block.entryIndent === undefined) return []
  const entries = []
  for (let i = block.start + 1; i < block.end; ) {
    const line = lines[i]
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) {
      i += 1
      continue
    }
    const indent = /^\s*/u.exec(line)[0].length
    const match = keyMatch(line)
    if (indent !== block.entryIndent || match === undefined) {
      i += 1
      continue
    }
    let end = i + 1
    while (end < block.end) {
      const next = lines[end]
      const nextTrimmed = next.trim()
      if (nextTrimmed === '' || nextTrimmed.startsWith('#')) break
      if (/^\s*/u.exec(next)[0].length <= block.entryIndent) break
      end += 1
    }
    entries.push({ start: i, end, key: match.key })
    i = end
  }
  return entries
}

/**
 * Remove the given reference keys from a DSH credentials document. Only the
 * matching lines are deleted; other refs, records, comments and the file's EOL
 * stay as they are. Unknown layouts leave the text untouched.
 */
export function rewriteCredentialRefs(text, keys = CREDENTIAL_REFS) {
  const eol = eolOf(text)
  const lines = text.split(/\r?\n/u)
  const trailing = lines.at(-1) === ''
  if (trailing) lines.pop()
  const result = { text, changed: false, removedKeys: [], notes: [] }
  const block = locateRefsBlock(lines)
  if (block === undefined) {
    const flat = lines.some((line) => keys.some((key) => new RegExp(`^${key}:`, 'u').test(line)))
    if (flat) result.notes.push('DSH Credentials 使用旧版扁平布局，跳过自动清理')
    return result
  }
  const entries = refEntries(lines, block)
  const removable = entries.filter((entry) => keys.includes(entry.key))
  if (removable.length === 0) return result
  const drop = new Set()
  for (const entry of removable) {
    result.removedKeys.push(entry.key)
    for (let i = entry.start; i < entry.end; i += 1) drop.add(i)
  }
  let keptInsideRefs = false
  for (let i = block.start + 1; i < block.end; i += 1) {
    if (drop.has(i)) continue
    const trimmed = lines[i].trim()
    if (trimmed !== '' && !trimmed.startsWith('#')) {
      keptInsideRefs = true
      break
    }
  }
  const out = []
  for (let i = 0; i < lines.length; i += 1) {
    if (drop.has(i)) continue
    if (i === block.start && !keptInsideRefs) {
      const headerComment = /^refs:\s*(#.*)$/u.exec(lines[i])
      out.push(headerComment === null ? 'refs: {}' : `refs: {} ${headerComment[1]}`)
      continue
    }
    out.push(lines[i])
  }
  result.changed = true
  result.text = `${out.join(eol)}${trailing ? eol : ''}`
  return result
}

/** The stored value for one credentials ref, or '' when absent/unreadable. */
function readCredentialRef(text, key) {
  const lines = text.split(/\r?\n/u)
  const block = locateRefsBlock(lines)
  if (block === undefined) return ''
  for (const entry of refEntries(lines, block)) {
    if (entry.key !== key) continue
    const match = keyMatch(lines[entry.start])
    if (match === undefined) return ''
    const raw = match.raw.trim()
    if (raw.startsWith('!') || raw.startsWith('|') || raw.startsWith('>')) return ''
    return scalarValue(match.raw)
  }
  return ''
}

// --- pnpm build approvals & state files ---------------------------------------

export function rewriteWorkspaceAllowBuilds(text, { legacyRemovable = true } = {}) {
  const eol = eolOf(text)
  const lines = text.split(/\r?\n/u)
  const trailing = lines.at(-1) === ''
  if (trailing) lines.pop()
  const result = { text, changed: false, removedKeys: [], notes: [] }
  const out = []
  let changed = false
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^allowBuilds:\s*(.*)$/u.exec(lines[i])
    if (match === null) {
      out.push(lines[i])
      continue
    }
    const after = match[1].trim()
    if (after !== '' && !after.startsWith('#')) {
      if (!after.startsWith('{}')) result.notes.push('pnpm-workspace.yaml 的 allowBuilds 使用行内写法，保持原样')
      out.push(lines[i])
      continue
    }
    let end = i + 1
    while (end < lines.length) {
      const trimmed = lines[end].trim()
      if (trimmed === '' || trimmed.startsWith('#')) {
        end += 1
        continue
      }
      if (!/^\s/u.test(lines[end])) break
      end += 1
    }
    const kept = []
    const removed = []
    for (let j = i + 1; j < end; j += 1) {
      const line = lines[j]
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('#')) {
        kept.push(line)
        continue
      }
      const entry = /^(\s+)(.+?):(?:\s+.*)?$/u.exec(line)
      if (entry === null) {
        kept.push(line)
        continue
      }
      const key = unquoteKey(entry[2])
      if (ownedBuildApproval(key, legacyRemovable)) removed.push(key)
      else kept.push(line)
    }
    if (removed.length === 0) {
      out.push(lines[i], ...kept)
    } else {
      changed = true
      result.removedKeys.push(...removed)
      const hasEntries = kept.some((line) => line.trim() !== '' && !line.trim().startsWith('#'))
      if (hasEntries) out.push(lines[i], ...kept)
      else for (const line of kept) if (line.trim().startsWith('#')) out.push(line)
    }
    i = end - 1
  }
  if (changed) result.text = `${out.join(eol)}${trailing ? eol : ''}`
  result.changed = changed
  return result
}

function rewriteStateDocument(text, mutate) {
  const trailing = text.endsWith('\n')
  let data
  try {
    data = JSON.parse(text)
  } catch {
    return { changed: false, notes: ['状态文件无法解析，保持原样'] }
  }
  const removed = mutate(data)
  if (removed.length === 0) return { changed: false, removed: [], removedKeys: [] }
  return { changed: true, removed, removedKeys: removed, text: `${JSON.stringify(data, undefined, 2)}${trailing ? '\n' : ''}`, notes: [] }
}

export function rewriteModulesState(text, { legacyRemovable = true } = {}) {
  return rewriteStateDocument(text, (data) => {
    if (!isPlainObject(data)) return []
    const removed = []
    if (isPlainObject(data.allowBuilds)) {
      for (const key of Object.keys(data.allowBuilds)) {
        if (ownedBuildApproval(key, legacyRemovable)) {
          delete data.allowBuilds[key]
          removed.push(key)
        }
      }
    }
    if (isPlainObject(data.hoistedLocations)) {
      for (const key of Object.keys(data.hoistedLocations)) {
        if (ownedStateKey(key, legacyRemovable)) {
          delete data.hoistedLocations[key]
          removed.push(key)
        }
      }
    }
    return removed
  })
}

export function rewriteWorkspaceState(text, { legacyRemovable = true } = {}) {
  return rewriteStateDocument(text, (data) => {
    if (!isPlainObject(data)) return []
    const removed = []
    if (isPlainObject(data.settings?.allowBuilds)) {
      for (const key of Object.keys(data.settings.allowBuilds)) {
        if (ownedBuildApproval(key, legacyRemovable)) {
          delete data.settings.allowBuilds[key]
          removed.push(key)
        }
      }
    }
    if (isPlainObject(data.hoistedLocations)) {
      for (const key of Object.keys(data.hoistedLocations)) {
        if (ownedStateKey(key, legacyRemovable)) {
          delete data.hoistedLocations[key]
          removed.push(key)
        }
      }
    }
    return removed
  })
}

// --- Cloudflare token & pnpm invocation --------------------------------------

function readCloudflareApiToken(credentialsPath, env) {
  if (credentialsPath !== undefined) {
    const text = readTextOrUndefined(credentialsPath)
    if (text !== undefined) {
      const stored = readCredentialRef(text, API_TOKEN_REF).trim()
      if (stored !== '') return { token: stored, source: 'stored' }
    }
  }
  const fromEnv = typeof env[API_TOKEN_ENV] === 'string' ? env[API_TOKEN_ENV].trim() : ''
  if (fromEnv !== '') return { token: fromEnv, source: 'env' }
  return undefined
}

function pnpmRemoveInvocation(keys, env) {
  const npmExecPath = env.npm_execpath
  if (typeof npmExecPath !== 'string' || npmExecPath === '') return undefined
  const name = basename(npmExecPath)
  if (PNPM_JS_ENTRY_RE.test(name)) return { command: process.execPath, args: [npmExecPath, 'remove', ...keys] }
  if (PNPM_BINARY_RE.test(name)) return { command: npmExecPath, args: ['remove', ...keys] }
  return undefined
}

function defaultRunPnpm(profileDir, keys, env) {
  const invocation = pnpmRemoveInvocation(keys, env)
  if (invocation === undefined) {
    const launcher = basename(env.npm_execpath ?? '')
    return {
      ok: false,
      skipped: true,
      reason: PNPM_CMD_LAUNCHER_RE.test(launcher)
        ? 'pnpm.cmd 是 shell 包装脚本，无法在不经 shell 的情况下启动'
        : '未在 dsh plugin 环境中运行',
    }
  }
  const result = spawnSync(invocation.command, invocation.args, { cwd: profileDir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (result.error !== undefined) return { ok: false, output: result.error.message }
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

function accessAppSkippedNote(hostname, reason) {
  const explanations = {
    'multi-destination': 'Access 应用对应多个目标主机名或包含子路径',
    'ambiguous-destinations': 'Access 应用目标域名无法唯一确认',
    'not-managed': 'Access 应用并非 EasyDSH 受管创建',
    'not-managed-or-ambiguous': '无法确认 Access 应用归属',
  }
  const detail = explanations[reason] ?? String(reason)
  return `保留 ${hostname} 的 Access 应用（${detail}），如需删除请前往 Cloudflare Zero Trust → Access → Applications 手工处理`
}

// --- plan --------------------------------------------------------------------

function planProfileFiles(profileDir, dshHome, manifest, env) {
  const legacyRemovable = !packageInstalled(profileDir, manifest, LEGACY_PACKAGE_NAME)
  const emptyPatch = { exists: false, changed: false, removedRows: [], keptLegacyRows: [], hostnames: [], removalHosts: [], trustedHostsRemoved: [], notes: [] }
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const patchStat = lstatOrUndefined(patchPath)
  let patch
  if (patchStat === undefined) {
    patch = emptyPatch
  } else if (patchStat.isSymbolicLink() || !patchStat.isFile()) {
    patch = { ...emptyPatch, notes: ['cordis.patch.yml 不是普通文件，已跳过'] }
  } else {
    const patchText = readTextOrUndefined(patchPath)
    patch = patchText === undefined
      ? { ...emptyPatch, notes: ['cordis.patch.yml 无法读取，已跳过'] }
      : { exists: true, ...rewriteProfilePatch(patchText, { legacyRemovable }) }
  }
  const credentialsPath = join(dshHome, '.credentials.yaml')
  const credentialsStat = lstatOrUndefined(credentialsPath)
  const credentials = { path: credentialsPath, exists: false, removedKeys: [], notes: [], skipped: undefined, apiToken: 'none' }
  if (credentialsStat !== undefined) {
    if (credentialsStat.isSymbolicLink() || !credentialsStat.isFile()) {
      credentials.skipped = 'DSH Credentials 不是普通文件，已跳过'
    } else if (!isStrictlyInside(dshHome, credentialsPath)) {
      credentials.skipped = 'DSH Credentials 路径位于 DSH_HOME 之外，已跳过'
    } else {
      const text = readTextOrUndefined(credentialsPath)
      if (text === undefined) {
        credentials.skipped = 'DSH Credentials 无法读取，已跳过'
      } else {
        credentials.exists = true
        const rewrite = rewriteCredentialRefs(text)
        credentials.removedKeys = rewrite.removedKeys
        credentials.notes = rewrite.notes
        if (readCredentialRef(text, API_TOKEN_REF).trim() !== '') credentials.apiToken = 'stored'
      }
    }
  }
  if (credentials.apiToken === 'none') {
    const fromEnv = typeof env[API_TOKEN_ENV] === 'string' ? env[API_TOKEN_ENV].trim() : ''
    if (fromEnv !== '') credentials.apiToken = 'env'
  }
  const emptyWorkspace = { exists: false, changed: false, removedKeys: [], notes: [] }
  const workspacePath = join(profileDir, 'pnpm-workspace.yaml')
  const workspaceStat = lstatOrUndefined(workspacePath)
  let workspace
  if (workspaceStat === undefined) {
    workspace = emptyWorkspace
  } else if (workspaceStat.isSymbolicLink() || !workspaceStat.isFile()) {
    workspace = { ...emptyWorkspace, notes: ['pnpm-workspace.yaml 不是普通文件，已跳过'] }
  } else {
    const workspaceText = readTextOrUndefined(workspacePath)
    workspace = workspaceText === undefined
      ? { ...emptyWorkspace, notes: ['pnpm-workspace.yaml 无法读取，已跳过'] }
      : { exists: true, ...rewriteWorkspaceAllowBuilds(workspaceText, { legacyRemovable }) }
  }
  const stateFiles = []
  for (const [name, rewrite] of [
    ['node_modules/.modules.yaml', rewriteModulesState],
    ['node_modules/.pnpm-workspace-state-v1.json', rewriteWorkspaceState],
  ]) {
    const path = join(profileDir, name)
    const stat = lstatOrUndefined(path)
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) continue
    const text = readTextOrUndefined(path)
    if (text === undefined) continue
    const result = rewrite(text, { legacyRemovable })
    if (result.changed) stateFiles.push({ path, keys: result.removedKeys ?? result.removed ?? [] })
  }
  return { patch, credentials, workspace, stateFiles, legacyRemovable }
}

/**
 * Work out everything an uninstall removes, without touching the filesystem or
 * network. `--check` prints this plan.
 */
export function planUninstall(options = {}) {
  const cwd = options.cwd ?? process.cwd()
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const profileDir = resolve(options.profileDir ?? cwd)
  const manifest = readJson(join(profileDir, 'package.json'))
  if (!isPlainObject(manifest) || !isPlainObject(manifest?.dsh?.profile) || manifest.name === PACKAGE_NAME) {
    return { ok: false, error: `not a DSH profile directory: ${profileDir}`, profileDir }
  }
  const dshHome = options.dshHome !== undefined ? resolve(options.dshHome) : deriveDshHome(profileDir, env, home)
  const depKeys = ownedDependencyKeys(profileDir, manifest)
  const bundleEntries = ownedBundleEntries(manifest, depKeys)
  const binShims = planBinShims(profileDir, depKeys)
  const orphanNodeModules = removableOrphanInstall(profileDir, depKeys)
  const files = planProfileFiles(profileDir, dshHome, manifest, env)
  const hostnames = files.patch.hostnames
  const skipCloud = options.skipCloud === true
  const cloud = {
    hostnames,
    skipped: skipCloud,
    tokenSource: files.credentials.apiToken,
    needsToken: !skipCloud && hostnames.length > 0,
  }
  cloud.blocked = cloud.needsToken && cloud.tokenSource === 'none'
  return {
    ok: true,
    profileDir,
    dshHome,
    installedVersion: readInstalledVersion(profileDir),
    depKeys,
    orphanNodeModules,
    bundleEntries,
    binShims,
    files,
    cloud,
    skipCloud,
  }
}

// --- apply -------------------------------------------------------------------

function credentialCleanup(credentialsPath, dshHome) {
  const lockPath = `${credentialsPath}.lock`
  const outcome = withFileLockSync(lockPath, () => {
    const stat = lstatOrUndefined(credentialsPath)
    if (stat === undefined) return { changed: false, removedKeys: [], notes: [] }
    if (stat.isSymbolicLink() || !stat.isFile()) return { changed: false, removedKeys: [], notes: [], skipped: 'DSH Credentials 不是普通文件，已跳过' }
    if (!isStrictlyInside(dshHome, credentialsPath)) return { changed: false, removedKeys: [], notes: [], skipped: 'DSH Credentials 路径位于 DSH_HOME 之外，已跳过' }
    const text = readTextOrUndefined(credentialsPath)
    if (text === undefined) return { changed: false, removedKeys: [], notes: [], skipped: 'DSH Credentials 无法读取，已跳过' }
    const result = rewriteCredentialRefs(text)
    if (result.changed) writeFileAtomicSync(credentialsPath, result.text)
    return result
  })
  if (!outcome.acquired) {
    return { changed: false, removedKeys: [], notes: [], skipped: outcome.error ?? 'DSH Credentials 正被其它进程写入，已跳过该文件清理' }
  }
  return outcome.value
}

function editLocalFile(path, transform, label) {
  const result = editTextFile(path, transform)
  if (result.conflict === true) {
    return { changed: false, failure: `${label} 被其它进程同时修改，未写入` }
  }
  if (result.skipped !== undefined) {
    return { changed: false, notes: [`${label}：${result.skipped}`] }
  }
  return result
}

function sanitizeCloudError(error, token) {
  const message = errorText(error)
  return token === '' ? message : message.split(token).join('***')
}

/**
 * Apply the plan. Cloudflare cleanup runs first: any failure there aborts the
 * whole run before a single local file is touched, so a retry finds an intact
 * installation (already-deleted cloud resources are tolerated as not found).
 */
export async function applyUninstall(options = {}) {
  const env = options.env ?? process.env
  const plan = planUninstall(options)
  if (!plan.ok) return { ok: false, exitCode: 2, error: plan.error, notes: [], plan }
  const notes = []
  const failures = []
  const cloudNotes = []

  // 1. Cloudflare resources (hostname-scoped; the shared Tunnel is kept).
  if (plan.cloud.hostnames.length > 0 && !plan.cloud.skipped) {
    const credentialsPath = plan.files.credentials.skipped === undefined ? plan.files.credentials.path : undefined
    const apiToken = readCloudflareApiToken(credentialsPath, env)
    if (apiToken === undefined) {
      return {
        ok: false,
        exitCode: 1,
        error: '未找到 Cloudflare API Token（DSH Credentials 或环境变量 CLOUDFLARE_API_TOKEN）；请补齐后重试，或加 --skip-cloud 仅清理本地。',
        notes: [...cloudNotes],
        plan,
      }
    }
    const cleanup = options.cleanupCloudflare ?? cleanupCloudflare
    let cloudFailed = false
    for (const target of plan.cloud.hostnames) {
      let result
      try {
        result = await cleanup({
          token: apiToken.token,
          hostname: target.hostname,
          managedAccessAppId: target.managedAccessAppId,
          displayName: 'EasyDSH',
          ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
        })
      } catch (error) {
        cloudFailed = true
        failures.push(`云端清理 ${target.hostname} 失败：${sanitizeCloudError(error, apiToken.token)}`)
        continue
      }
      if (Array.isArray(result?.errors) && result.errors.length > 0) {
        cloudFailed = true
        for (const item of result.errors) failures.push(`${target.hostname}：${sanitizeCloudError(item, apiToken.token)}`)
        continue
      }
      const parts = []
      if (result?.accessAppDeleted === true) parts.push('Access 应用已删除')
      if (typeof result?.dnsRecordsDeleted === 'number' && result.dnsRecordsDeleted > 0) parts.push(`DNS 记录已删除 ${result.dnsRecordsDeleted} 条`)
      if (result?.ingressRemoved === true) parts.push('ingress 规则已移除')
      if (parts.length > 0) cloudNotes.push(`${target.hostname}：${parts.join('，')}（共享 Tunnel 保留）`)
      if (result?.accessAppSkipped !== undefined) {
        cloudNotes.push(accessAppSkippedNote(target.hostname, result.accessAppSkipped))
      }
    }
    if (cloudFailed) {
      return {
        ok: false,
        exitCode: 1,
        error: `Cloudflare 云端清理未完成，本地未做任何改动：\n${failures.join('\n')}\n修复后可重试，或加 --skip-cloud 仅清理本地。`,
        notes: [...cloudNotes, ...notes],
        failures,
        plan,
      }
    }
    notes.push(...cloudNotes)
  } else if (plan.cloud.hostnames.length > 0 && plan.cloud.skipped) {
    notes.push('按 --skip-cloud 跳过 Cloudflare 云端资源清理（本地配置与凭据仍会删除）')
  }

  const legacyRemovable = plan.files.legacyRemovable
  try {
    // 2. Profile patch rows + connection.trustedHosts.
    const patchPath = join(plan.profileDir, 'cordis.patch.yml')
    if (plan.files.patch.exists) {
      const edited = editLocalFile(patchPath, (text) => rewriteProfilePatch(text, { legacyRemovable }), 'profile cordis.patch.yml')
      if (edited.failure !== undefined) failures.push(edited.failure)
      for (const note of edited.notes ?? []) notes.push(note)
      if (edited.changed === true) {
        if (edited.removedRows.length > 0) notes.push(`已从 cordis.patch.yml 移除行：${edited.removedRows.map((row) => row.id).join(', ')}`)
        if (edited.trustedHostsRemoved.length > 0) notes.push(`已从 connection.trustedHosts 移除：${[...new Set(edited.trustedHostsRemoved)].join(', ')}`)
      }
    } else {
      for (const note of plan.files.patch.notes ?? []) notes.push(note)
    }

    // 3. DSH Credentials refs. Only touch an existing regular file so a missing
    // credentials file never creates a stray lock.
    if (plan.files.credentials.skipped !== undefined) {
      notes.push(plan.files.credentials.skipped)
    } else if (plan.files.credentials.exists) {
      const credentials = credentialCleanup(plan.files.credentials.path, plan.dshHome)
      if (credentials.skipped !== undefined) notes.push(credentials.skipped)
      for (const note of credentials.notes ?? []) notes.push(note)
      if (credentials.changed === true) notes.push(`已从 DSH Credentials 移除：${credentials.removedKeys.join(', ')}`)
    }

    // 4. pnpm build approvals in pnpm-workspace.yaml, before `pnpm remove` so
    // pnpm does not carry the stale entries forward into its state files.
    const workspacePath = join(plan.profileDir, 'pnpm-workspace.yaml')
    if (plan.files.workspace.exists) {
      const edited = editLocalFile(workspacePath, (text) => rewriteWorkspaceAllowBuilds(text, { legacyRemovable }), 'pnpm-workspace.yaml')
      if (edited.failure !== undefined) failures.push(edited.failure)
      for (const note of edited.notes ?? []) notes.push(note)
      if (edited.changed === true) notes.push(`已从 pnpm-workspace.yaml 移除 ${edited.removedKeys.length} 条构建许可`)
    } else {
      for (const note of plan.files.workspace.notes ?? []) notes.push(note)
    }

    // 5. Dependency, shims and the bundle entry.
    if (plan.depKeys.length > 0) {
      const runPnpm = options.runPnpm ?? ((profileDir, keys) => defaultRunPnpm(profileDir, keys, env))
      const result = runPnpm(plan.profileDir, plan.depKeys)
      const manifestNow = readJson(join(plan.profileDir, 'package.json'))
      const residue = plan.depKeys.filter((key) => manifestNow?.dependencies?.[key] !== undefined
        || lstatOrUndefined(join(plan.profileDir, 'node_modules', key)) !== undefined)
      if (residue.length > 0) {
        const skipped = dropDependency(plan.profileDir, residue)
        const reason = result?.ok === true
          ? 'pnpm remove left residue'
          : result?.skipped === true
            ? `pnpm remove skipped: ${result.reason ?? '未在 dsh plugin 环境中运行'}`
            : `pnpm remove failed: ${result?.output || 'unknown error'}`
        notes.push(`${reason}；已直接移除依赖声明与 node_modules 副本`)
        notes.push('pnpm-lock.yaml 未同步，下次 pnpm install 会收敛')
        for (const path of skipped) notes.push(`保留 ${path}：不是可移除的 ${PACKAGE_NAME} 副本`)
      } else if (result?.ok !== true && result?.skipped !== true) {
        notes.push(`pnpm remove failed: ${result?.output || 'unknown error'}`)
      }
    } else if (lstatOrUndefined(join(plan.profileDir, 'node_modules', PACKAGE_NAME)) !== undefined) {
      const skipped = dropDependency(plan.profileDir, [PACKAGE_NAME])
      if (skipped.length === 0) notes.push(`已移除残留的 node_modules/${PACKAGE_NAME}`)
      for (const path of skipped) notes.push(`保留 ${path}：不是可移除的 ${PACKAGE_NAME} 副本`)
    }
    for (const shim of plan.binShims) {
      if (lstatOrUndefined(shim) !== undefined) {
        rmSync(shim, { force: true })
        notes.push(`已移除 bin shim：${shim}`)
      }
    }
    const removedBundles = dropBundleEntries(plan.profileDir, [...new Set([...plan.depKeys, PACKAGE_NAME])])
    if (removedBundles.length > 0) notes.push(`已从 dsh.profile.bundles 移除：${removedBundles.join(', ')}`)

    // 6. pnpm state files after `pnpm remove` refreshed them (best effort; DSH
    // ships pnpm 11 whose `.modules.yaml`/workspace state are JSON documents —
    // an older YAML layout is left untouched with a note).
    for (const [name, rewrite] of [
      ['node_modules/.modules.yaml', rewriteModulesState],
      ['node_modules/.pnpm-workspace-state-v1.json', rewriteWorkspaceState],
    ]) {
      const path = join(plan.profileDir, name)
      if (lstatOrUndefined(path) === undefined) continue
      const edited = editLocalFile(path, (text) => rewrite(text, { legacyRemovable }), name)
      if (edited.failure !== undefined) failures.push(edited.failure)
      for (const note of edited.notes ?? []) notes.push(note)
      if (edited.changed === true) notes.push(`已清理 ${name} 中 ${edited.removedKeys.length} 条本包状态记录`)
    }
  } catch (error) {
    failures.push(`本地清理中断：${errorText(error)}`)
  }

  if (failures.length > 0) {
    return { ok: false, exitCode: 1, error: `本地清理存在未完成的步骤：\n${failures.join('\n')}`, notes, failures, plan }
  }
  const versionText = plan.installedVersion !== '' ? `（${plan.installedVersion}）` : ''
  return { ok: true, exitCode: 0, notes, failures: [], plan, summary: `EasyDSH 已完全卸载${versionText}，重启 DSH 生效。` }
}

// --- CLI ---------------------------------------------------------------------

export function parseUninstallArgs(rawArgs) {
  const VALUE_FLAGS = { '--profile-dir': 'profileDir' }
  const options = {}
  let mode
  let skipCloud = false
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index]
    if (Object.hasOwn(VALUE_FLAGS, arg)) {
      const value = rawArgs[index + 1]
      if (value === undefined || value.length === 0 || value.startsWith('--')) return { ok: false, error: `invalid argument: ${arg}` }
      options[VALUE_FLAGS[arg]] = value
      index += 1
    } else if (arg === '--check' || arg === '--apply') {
      if (mode !== undefined && mode !== arg.slice(2)) return { ok: false, error: `invalid argument: ${arg}` }
      mode = arg.slice(2)
    } else if (arg === '--skip-cloud') {
      skipCloud = true
    } else {
      return { ok: false, error: `invalid argument: ${arg}` }
    }
  }
  const apply = mode === 'apply'
  if (skipCloud && !apply) return { ok: false, error: '--skip-cloud requires --apply' }
  return { ok: true, apply, skipCloud, options }
}

function renderPlan(plan) {
  const lines = []
  const prefix = '[check] '
  const push = (text) => lines.push(`${prefix}${text}`)
  const { files } = plan
  if (plan.cloud.hostnames.length > 0) {
    if (plan.cloud.skipped) {
      push(`skip    Cloudflare 云端资源（--skip-cloud）：${plan.cloud.hostnames.map((target) => target.hostname).join(', ')}`)
    } else {
      push(`remove  Cloudflare 云端资源：${plan.cloud.hostnames.map((target) => `${target.hostname}（Access 应用 / DNS CNAME / ingress 规则）`).join('，')}`)
      push('keep    共享 Tunnel（不删除，可能承载其它主机名）')
      if (plan.cloud.tokenSource === 'none') {
        push('note    --apply 需要 Cloudflare API Token：DSH Credentials 的 CLOUDFLARE_API_TOKEN 或环境变量同名变量；缺失时加 --skip-cloud 仅清理本地')
      } else {
        push(`token   Cloudflare API Token 来源：${plan.cloud.tokenSource === 'stored' ? 'DSH Credentials' : '环境变量 CLOUDFLARE_API_TOKEN'}`)
      }
    }
  }
  for (const row of files.patch.removedRows) {
    push(`remove  profile cordis.patch.yml 行：${row.id}${row.name === undefined ? '' : `（${row.name}）`}${row.legacy ? '（历史包名）' : ''}`)
  }
  for (const row of files.patch.keptLegacyRows) {
    push(`keep    profile cordis.patch.yml 行：${row.id}（${row.name}）——该包仍在 dependencies 中`)
  }
  if (files.patch.trustedHostsRemoved.length > 0) {
    const hosts = [...new Set(files.patch.trustedHostsRemoved)]
    push(`remove  connection.trustedHosts：${hosts.join(', ')}`)
  }
  for (const note of files.patch.notes) push(`note    ${note}`)
  if (files.credentials.skipped !== undefined) push(`keep    ${files.credentials.skipped}`)
  if (files.credentials.removedKeys.length > 0) {
    push(`remove  DSH Credentials：${files.credentials.removedKeys.join(', ')}`)
  }
  for (const note of files.credentials.notes) push(`note    ${note}`)
  if (files.workspace.removedKeys.length > 0) {
    push(`remove  pnpm-workspace.yaml allowBuilds：${files.workspace.removedKeys.length} 条历史条目`)
  }
  for (const note of files.workspace.notes) push(`note    ${note}`)
  for (const stateFile of files.stateFiles) {
    push(`remove  ${relative(plan.profileDir, stateFile.path)}：${stateFile.keys.length} 条本包记录`)
  }
  if (plan.depKeys.length > 0) push(`remove  dependency ${plan.depKeys.join(', ')}（pnpm remove）与 node_modules 副本`)
  else if (plan.orphanNodeModules) push(`remove  残留的 node_modules/${PACKAGE_NAME} 与 .bin 命令链接`)
  if (plan.binShims.length > 0) push(`remove  node_modules/.bin shims：${plan.binShims.join(', ')}`)
  if (plan.bundleEntries.length > 0) push(`remove  dsh.profile.bundles：${plan.bundleEntries.join(', ')}`)
  if (lines.length === 0) push('nothing to remove.')
  return lines
}

/**
 * `easydsh-uninstall [--check | --apply] [--skip-cloud] [--profile-dir <dir>]`
 * @returns process exit code (0 ok, 1 apply failure, 2 usage/invalid profile).
 */
export async function runUninstallCli(argv = [], options = {}) {
  const parsed = parseUninstallArgs(argv)
  const stderr = options.stderr ?? ((...args) => console.error(...args))
  const stdout = options.stdout ?? ((...args) => console.log(...args))
  if (!parsed.ok) {
    stderr(`${USAGE}\n${parsed.error}`)
    return 2
  }
  const merged = { ...options, ...parsed.options, skipCloud: parsed.skipCloud }
  if (!parsed.apply) {
    const plan = planUninstall(merged)
    if (!plan.ok) {
      stderr(`easydsh-uninstall: ${plan.error}`)
      stderr('请在 DSH profile 目录中运行，或通过 `dsh plugin --profile <name> exec easydsh-uninstall` 运行。')
      return 2
    }
    for (const line of renderPlan(plan)) stdout(line)
    stdout('easydsh-uninstall: 仅预览，未做任何改动。加上 --apply 执行完全卸载。')
    return 0
  }
  const outcome = await applyUninstall(merged)
  for (const note of outcome.notes ?? []) stdout(`note: ${note}`)
  if (!outcome.ok) {
    stderr(`easydsh-uninstall: ${outcome.error}`)
    return outcome.exitCode ?? 1
  }
  stdout(outcome.summary)
  return 0
}
