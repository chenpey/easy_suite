/**
 * Dependency-light validation for the DSH adapter config. The Cordis Config
 * schema lives in src/index.js so the admin entry does not bundle Schemastery.
 */
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { normalizeIssuer } from '../../../core/access-jwt.js'
import {
  MAX_CLOCK_SKEW_SECONDS,
  expandHome,
  isLoopbackHostname,
  normalizePublicHostname,
  requireAllowedIdentities,
  requireAudience,
  requireClockSkew,
} from '../../../core/config.js'

export {
  CLOUDFLARE_API_TOKEN_REF,
  MAX_CLOCK_SKEW_SECONDS,
  TUNNEL_TOKEN_REF,
  expandHome,
  isLoopbackHostname,
  normalizePublicHostname,
} from '../../../core/config.js'

const TUNNEL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const TUNNEL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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

  if (config.credentialsFile !== undefined && typeof config.credentialsFile !== 'string') {
    throw new Error('credentialsFile 必须是字符串')
  }

  let tunnelId = ''
  let credentialsFile = ''
  if (tunnelMode === 'local') {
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
    tunnelId,
    credentialsFile,
    cloudflaredPath: rawExecutable === '' ? '' : expandHome(rawExecutable),
  }
}
