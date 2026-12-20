/**
 * CodeX adapter configuration: paths, loopback listener port and the optional
 * Cloudflare remote-access block. Tokens never live in this file.
 */
import { promises as fs } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, isAbsolute, join } from 'node:path'
import { normalizeIssuer } from '../../core/access-jwt.js'
import {
  CLOUDFLARE_API_TOKEN_REF,
  MAX_CLOCK_SKEW_SECONDS,
  TUNNEL_TOKEN_REF,
  expandHome,
  normalizeAllowedIdentities,
  normalizePublicHostname,
  resolveSharedStateDir,
  requireAudience,
  requireClockSkew,
} from '../../core/config.js'

export {
  CLOUDFLARE_API_TOKEN_REF,
  MAX_CLOCK_SKEW_SECONDS,
  TUNNEL_TOKEN_REF,
  expandHome,
  normalizeAllowedIdentities,
  normalizePublicHostname,
  resolveSharedStateDir,
}

export const DEFAULT_PORT = 4780
const saveQueues = new Map()

/** Resolve Easy Remote's state directory (`EASYREMOTE_HOME` overrides `~/.easyremote`). */
export function resolveHome(env = process.env) {
  return resolveSharedStateDir(env)
}

export function configPath(home) {
  return join(home, 'config.json')
}

export function normalizePort(raw) {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port 必须是 1–65535 之间的整数')
  return port
}

function optionalPath(raw, field) {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') throw new Error(`${field} 必须是字符串`)
  const value = raw.trim()
  if (value === '') return ''
  const expanded = expandHome(value)
  if (!isAbsolute(expanded)) throw new Error(`${field} 必须是绝对路径（或 ~/ 开头）`)
  return expanded
}

function pickRemoteFields(raw) {
  const remote = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    enabled: remote.enabled === true,
    publicHostname: typeof remote.publicHostname === 'string' ? remote.publicHostname.trim() : '',
    teamDomain: typeof remote.teamDomain === 'string' ? remote.teamDomain.trim() : '',
    audience: typeof remote.audience === 'string' ? remote.audience.trim() : '',
    allowedIdentities: Array.isArray(remote.allowedIdentities)
      ? remote.allowedIdentities.filter((item) => typeof item === 'string').map((item) => item.trim()).filter((item) => item !== '')
      : [],
    clockSkewSeconds: typeof remote.clockSkewSeconds === 'number' ? remote.clockSkewSeconds : 30,
    tunnelId: typeof remote.tunnelId === 'string' ? remote.tunnelId.trim() : '',
  }
}

/** Lenient full-config normalization used when reading the config file. */
export function normalizeAppConfig(raw) {
  const config = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    port: normalizePort(config.port ?? DEFAULT_PORT),
    codexPath: optionalPath(config.codexPath, 'codexPath'),
    cloudflaredPath: optionalPath(config.cloudflaredPath, 'cloudflaredPath'),
    remote: pickRemoteFields(config.remote),
  }
}

/**
 * Strictly validate the remote-access block. Returns undefined when disabled.
 * @param raw - `config.remote`.
 */
export function normalizeRemoteConfig(raw) {
  const remote = pickRemoteFields(raw)
  if (!remote.enabled) return undefined
  return {
    publicHostname: normalizePublicHostname(remote.publicHostname),
    issuer: normalizeIssuer(remote.teamDomain),
    audience: requireAudience(remote.audience),
    allowedIdentities: normalizeAllowedIdentities(remote.allowedIdentities),
    clockSkewSeconds: requireClockSkew(remote.clockSkewSeconds),
    tunnelId: /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(remote.tunnelId) ? remote.tunnelId : '',
  }
}

export function defaultConfig() {
  return normalizeAppConfig({})
}

export async function loadConfig(home) {
  const target = configPath(home)
  let text
  try {
    text = await fs.readFile(target, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return defaultConfig()
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`配置文件不是有效 JSON：${target}`)
  }
  return normalizeAppConfig(parsed)
}

export async function saveConfig(home, config) {
  const normalized = normalizeAppConfig(config)
  const target = configPath(home)
  const previous = saveQueues.get(home) ?? Promise.resolve()
  const run = previous.then(async () => {
    await fs.mkdir(dirname(target), { recursive: true, mode: 0o700 })
    const temp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    await fs.writeFile(temp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 })
    if (process.platform !== 'win32') await fs.chmod(temp, 0o600)
    await fs.rename(temp, target)
    return normalized
  })
  const tail = run.then(() => undefined, () => undefined)
  saveQueues.set(home, tail)
  void tail.then(() => {
    if (saveQueues.get(home) === tail) saveQueues.delete(home)
  })
  return run
}
