/**
 * Plugin Config schema (shown in `--dump-config` and validated by Cordis) plus
 * the stricter validation that only runs when the plugin is enabled.
 */
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { isAllowedIdentityEntry, normalizeIssuer } from './access-jwt.js'

/** DSH Credentials key used by the settings page and the Host plugin for the Tunnel token. */
export const TUNNEL_TOKEN_REF = 'CLOUDFLARE_TUNNEL_TOKEN'

export const Config = z.object({
  enabled: z.boolean().default(false)
    .description('是否启用 Cloudflare Access 远程访问；默认关闭，关闭时不注册任何东西也不启动 cloudflared。'),
  publicHostname: z.string().default('')
    .description('公网主机名（裸主机名，如 dsh.example.com；不含协议、端口、路径）。'),
  teamDomain: z.string().default('')
    .description('Cloudflare Zero Trust 团队域，如 https://your-team.cloudflareaccess.com（可省 https://）。'),
  audience: z.string().default('')
    .description('Access 应用的 Application Audience (AUD) Tag。'),
  allowedIdentities: z.array(String).default([])
    .description('允许的身份：完整邮箱、@域名，或 sub:<subject>（用户 token）；至少一项。Access service token 不支持。'),
  tunnelMode: z.union(['token', 'local']).default('token')
    .description('token：控制台创建的 Tunnel + Tunnel Token；local：插件生成 ingress 配置并指向 DSH 实际监听地址。'),
  tunnelTokenFile: z.string().default('')
    .description('可选（旧方式）：保存 Tunnel token 的文件路径（绝对路径，权限 0600）；一般请改用设置页保存的 Tunnel Token。'),
  tunnelId: z.string().default('')
    .description('local 模式必填：cloudflared Tunnel 的 UUID 或名称。'),
  credentialsFile: z.string().default('')
    .description('local 模式：cloudflared credentials JSON 路径；留空仅当 tunnelId 是 UUID 时默认 ~/.cloudflared/<UUID>.json。'),
  cloudflaredPath: z.string().default('')
    .description('cloudflared 可执行文件路径；留空则从 PATH 查找。macOS 桌面启动建议填绝对路径。'),
  clockSkewSeconds: z.number().default(30)
    .description('JWT 的 exp / nbf / iat 允许的时钟偏差（0–120 秒）。'),
  credentialRevision: z.string().default('')
    .description('内部字段：设置页保存/清除 Tunnel Token 时更新以触发插件重载；请勿手改。'),
})

const MAX_TIMER_SAFE_SECONDS = 120
const TUNNEL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const TUNNEL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Expand a leading `~` to the current user's home directory.
 * @param value - configured path.
 */
export function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return value
}

/**
 * Validate and normalize a bare public hostname.
 * @param raw - configured hostname.
 * @returns lower-case hostname without scheme, port or path.
 */
export function normalizePublicHostname(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (value === '') throw new Error('publicHostname 必填（例如 dsh.example.com）')
  if (value.includes('://') || /[\s/?#@*]/.test(value)) {
    throw new Error('publicHostname 必须是不带协议、端口、路径的裸主机名')
  }
  let url
  try {
    url = new URL(`http://${value}`)
  } catch {
    throw new Error('publicHostname 不是有效的主机名')
  }
  if (url.port !== '') throw new Error('publicHostname 必须是不带端口、路径的裸主机名')
  if (url.host !== value) throw new Error('publicHostname 必须是不带端口、路径的裸主机名')
  const hostname = url.hostname
  if (hostname.includes(':') || /^\d+(?:\.\d+){3}$/.test(hostname)) {
    throw new Error('publicHostname 必须是 DNS 域名，不能是 IP 地址')
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new Error('publicHostname 不能是 loopback 主机名')
  }
  if (!hostname.includes('.') || hostname.endsWith('.')) {
    throw new Error('publicHostname 必须是带点的完整域名（例如 dsh.example.com）')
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
    const value = typeof item === 'string' ? item.trim() : ''
    if (value === '') continue
    if (!isAllowedIdentityEntry(value)) {
      throw new Error(`allowedIdentities 项 ${JSON.stringify(value)} 无效：应为完整邮箱、@域名 或 sub:<subject>`)
    }
    if (!identities.includes(value)) identities.push(value)
  }
  if (identities.length === 0) {
    throw new Error('allowedIdentities 至少需要一项（完整邮箱、@域名 或 sub:<subject>）')
  }
  return identities
}

function requireClockSkew(raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > MAX_TIMER_SAFE_SECONDS) {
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
    cloudflaredPath: rawExecutable,
  }
}
