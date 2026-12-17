/**
 * Dependency-light validation for the plugin config. The Cordis Config schema
 * lives in src/index.js so the admin entry does not bundle Schemastery.
 */
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { isAllowedIdentityEntry, normalizeIssuer } from './access-jwt.js'

/** DSH Credentials key used by the settings page and the Host plugin for the Tunnel token. */
export const TUNNEL_TOKEN_REF = 'CLOUDFLARE_TUNNEL_TOKEN'

/** DSH Credentials key for the optional Cloudflare API token used by one-click setup. */
export const CLOUDFLARE_API_TOKEN_REF = 'CLOUDFLARE_API_TOKEN'

export const MAX_CLOCK_SKEW_SECONDS = 120
const TUNNEL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const TUNNEL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Expand a leading `~` to the current user's home directory.
 * @param value - configured path.
 */
export function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/**
 * Whether a URL hostname denotes loopback (localhost, *.localhost, 127/8 or ::1).
 * @param hostname - URL hostname or configured bare host.
 */
export function isLoopbackHostname(hostname) {
  const value = (typeof hostname === 'string' ? hostname.toLowerCase() : '').replace(/\.$/, '')
  return value === 'localhost' || value.endsWith('.localhost') || value === '[::1]' || value === '::1'
    || /^127(?:\.\d{1,3}){3}$/.test(value)
}

/**
 * Validate and normalize a bare public hostname.
 * A full http(s) URL with only a root path (as copied from the browser) is
 * accepted and reduced to its hostname, so pasting the address works too.
 * @param raw - configured hostname.
 * @returns lower-case hostname without scheme, port or path.
 */
export function normalizePublicHostname(raw) {
  let value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (value === '') throw new Error('publicHostname 必填（例如 dsh.example.com）')
  if (value.includes('\\')) throw new Error('publicHostname 不能包含反斜杠')
  if (value.includes('://')) {
    let parsed
    try {
      parsed = new URL(value)
    } catch {
      throw new Error('publicHostname 不是有效的主机名')
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('publicHostname 必须是主机名或 http(s) 网址')
    }
    if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
      throw new Error('publicHostname 只能包含主机名，例如 https://dsh.example.com')
    }
    if (parsed.pathname !== '/' && parsed.pathname !== '') {
      throw new Error('publicHostname 必须不带路径，例如 https://dsh.example.com')
    }
    let alternate
    try {
      alternate = new URL(value.replace(/^[a-z][a-z0-9+.-]*:/i, parsed.protocol === 'https:' ? 'http:' : 'https:'))
    } catch {
      throw new Error('publicHostname 不是有效的主机名')
    }
    if (parsed.port !== '' || alternate.port !== '') {
      throw new Error('publicHostname 必须是不带端口、路径的裸主机名')
    }
    value = parsed.hostname
  }
  if (value.includes('://') || /[\s/?#@*:\\]/.test(value)) {
    throw new Error('publicHostname 必须是不带协议、端口、路径的裸主机名')
  }
  let url
  try {
    url = new URL(`http://${value}`)
  } catch {
    throw new Error('publicHostname 不是有效的主机名')
  }
  if (url.port !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== ''
    || url.username !== '' || url.password !== '') {
    throw new Error('publicHostname 必须是不带端口、路径的裸主机名')
  }
  const hostname = url.hostname
  if (hostname.includes(':') || /^\d+(?:\.\d+){3}$/.test(hostname)) {
    throw new Error('publicHostname 必须是 DNS 域名，不能是 IP 地址')
  }
  if (isLoopbackHostname(hostname)) {
    throw new Error('publicHostname 不能是 loopback 主机名')
  }
  if (!hostname.includes('.') || hostname.endsWith('.')) {
    throw new Error('publicHostname 必须是带点的完整域名（例如 dsh.example.com）')
  }
  if (hostname.length > 253) throw new Error('publicHostname 过长（域名上限 253 个字符）')
  const labels = hostname.split('.')
  if (labels.some((label) => label.length === 0 || label.length > 63
    || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) {
    throw new Error('publicHostname 包含无效的 DNS 标签（不允许前导点、连续点、空标签或超长标签）')
  }
  return hostname
}

function requireAudience(raw) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value === '') throw new Error('audience 必填：Cloudflare Access 应用的 Application Audience (AUD) Tag')
  if (/\s/.test(value)) throw new Error('audience 不能包含空白字符')
  return value
}

function requireAllowedIdentities(raw) {
  if (!Array.isArray(raw)) throw new Error('allowedIdentities 必须是字符串数组')
  const identities = []
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new Error('allowedIdentities 必须是字符串数组（不支持非字符串项）')
    }
    const value = item.trim()
    if (value === '') continue
    if (!isAllowedIdentityEntry(value)) {
      throw new Error(`allowedIdentities 项 ${JSON.stringify(value)} 无效：应为完整邮箱、@域名 或 sub:<subject>`)
    }
    if (!identities.includes(value)) identities.push(value)
  }
  return identities
}

function requireClockSkew(raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > MAX_CLOCK_SKEW_SECONDS) {
    throw new Error('clockSkewSeconds 必须是 0–120 之间的数字')
  }
  return raw
}

function requireAbsolutePath(raw, field) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value === '') throw new Error(`${field} 必填`)
  const expanded = expandHome(value)
  if (!isAbsolute(expanded)) throw new Error(`${field} 必须是绝对路径（或 ~/ 开头）`)
  return expanded
}

/**
 * Validate a plugin config. Returns undefined when disabled (no further checks).
 * @param raw - config after the Config schema's defaults.
 */
export function normalizeConfig(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  if (config.enabled !== true) return undefined

  const publicHostname = normalizePublicHostname(config.publicHostname)
  const issuer = normalizeIssuer(config.teamDomain)
  const audience = requireAudience(config.audience)
  const allowedIdentities = requireAllowedIdentities(config.allowedIdentities)
  const clockSkewSeconds = requireClockSkew(config.clockSkewSeconds)

  let tunnelMode
  if (config.tunnelMode === 'token' || config.tunnelMode === 'local') {
    tunnelMode = config.tunnelMode
  } else {
    throw new Error('tunnelMode 只能是 token 或 local')
  }

  if (config.tunnelTokenFile !== undefined && typeof config.tunnelTokenFile !== 'string') {
    throw new Error('tunnelTokenFile 必须是字符串')
  }
  if (config.credentialsFile !== undefined && typeof config.credentialsFile !== 'string') {
    throw new Error('credentialsFile 必须是字符串')
  }

  let tunnelTokenFile = ''
  let tunnelId = ''
  let credentialsFile = ''
  if (tunnelMode === 'token') {
    const rawTokenFile = typeof config.tunnelTokenFile === 'string' ? config.tunnelTokenFile.trim() : ''
    tunnelTokenFile = rawTokenFile === '' ? '' : requireAbsolutePath(rawTokenFile, 'tunnelTokenFile')
  } else {
    const rawId = typeof config.tunnelId === 'string' ? config.tunnelId.trim() : ''
    if (!TUNNEL_ID.test(rawId)) {
      throw new Error('tunnelId 必填：cloudflared Tunnel 的 UUID 或名称（1–64 位字母、数字、下划线、连字符）')
    }
    tunnelId = rawId
    const rawCredentials = typeof config.credentialsFile === 'string' ? config.credentialsFile.trim() : ''
    if (rawCredentials === '') {
      if (!TUNNEL_UUID.test(rawId)) {
        throw new Error('credentialsFile 必填：tunnelId 不是 UUID 时无法推断 cloudflared 的凭据文件路径（通常为 ~/.cloudflared/<UUID>.json）')
      }
      credentialsFile = join(homedir(), '.cloudflared', `${rawId.toLowerCase()}.json`)
    } else {
      credentialsFile = requireAbsolutePath(rawCredentials, 'credentialsFile')
    }
  }

  if (config.cloudflaredPath !== undefined && typeof config.cloudflaredPath !== 'string') {
    throw new Error('cloudflaredPath 必须是字符串')
  }
  const rawExecutable = typeof config.cloudflaredPath === 'string' ? config.cloudflaredPath.trim() : ''

  return {
    publicHostname,
    issuer,
    audience,
    allowedIdentities,
    clockSkewSeconds,
    tunnelMode,
    tunnelTokenFile,
    tunnelId,
    credentialsFile,
    cloudflaredPath: rawExecutable === '' ? '' : expandHome(rawExecutable),
  }
}
