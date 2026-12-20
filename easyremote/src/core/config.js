/**
 * Shared remote-access configuration helpers: paths, hostname validation and
 * Cloudflare Access identity/clock-skew checks. Each adapter owns its own
 * config file shape and strictness on top of these primitives.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isAllowedIdentityEntry } from './access-jwt.js'

export const TUNNEL_TOKEN_REF = 'CLOUDFLARE_TUNNEL_TOKEN'
export const CLOUDFLARE_API_TOKEN_REF = 'CLOUDFLARE_API_TOKEN'
export const MAX_CLOCK_SKEW_SECONDS = 120

/** Expand a leading `~` to the current user's home directory. */
export function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/** Resolve the shared state directory (`EASYREMOTE_HOME` overrides `~/.easyremote`). */
export function resolveSharedStateDir(env = process.env) {
  const override = typeof env?.EASYREMOTE_HOME === 'string' ? env.EASYREMOTE_HOME.trim() : ''
  return override === '' ? join(homedir(), '.easyremote') : expandHome(override)
}

/** Whether a hostname denotes loopback (localhost, *.localhost, 127/8 or ::1). */
export function isLoopbackHostname(hostname) {
  const value = (typeof hostname === 'string' ? hostname.toLowerCase() : '').replace(/\.$/, '')
  return value === 'localhost' || value.endsWith('.localhost') || value === '[::1]' || value === '::1'
    || /^127(?:\.\d{1,3}){3}$/.test(value)
}

/** Validate and normalize a bare public hostname (a full http(s) URL is accepted too). */
export function normalizePublicHostname(raw) {
  let value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (value === '') throw new Error('publicHostname 必填（例如 app.example.com）')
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
      throw new Error('publicHostname 只能包含主机名，例如 https://app.example.com')
    }
    if (parsed.pathname !== '/' && parsed.pathname !== '') {
      throw new Error('publicHostname 必须不带路径，例如 https://app.example.com')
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
  if (isLoopbackHostname(hostname)) throw new Error('publicHostname 不能是 loopback 主机名')
  if (!hostname.includes('.') || hostname.endsWith('.')) {
    throw new Error('publicHostname 必须是带点的完整域名（例如 app.example.com）')
  }
  if (hostname.length > 253) throw new Error('publicHostname 过长（域名上限 253 个字符）')
  const labels = hostname.split('.')
  if (labels.some((label) => label.length === 0 || label.length > 63
    || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) {
    throw new Error('publicHostname 包含无效的 DNS 标签（不允许前导点、连续点、空标签或超长标签）')
  }
  return hostname
}

export function requireAudience(raw) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value === '') throw new Error('audience 必填：Cloudflare Access 应用的 Application Audience (AUD) Tag')
  if (/\s/.test(value)) throw new Error('audience 不能包含空白字符')
  return value
}

/** Strict allowlist validation: the value must already be an array. */
export function requireAllowedIdentities(raw) {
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

/** Lenient allowlist normalization used by config files with optional fields. */
export function normalizeAllowedIdentities(raw) {
  if (raw === undefined || raw === null) return []
  return requireAllowedIdentities(raw)
}

export function requireClockSkew(raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > MAX_CLOCK_SKEW_SECONDS) {
    throw new Error('clockSkewSeconds 必须是 0–120 之间的数字')
  }
  return raw
}
