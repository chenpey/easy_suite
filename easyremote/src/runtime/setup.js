/**
 * Remote-access setup operations: describe state, save settings, one-click
 * Cloudflare provisioning and credential clearing. Writes are only reachable
 * through the local loopback listener (enforced by the gateway).
 */
import { isAbsolute } from 'node:path'
import { CloudflareApiError, normalizeCloudflareApiToken, provisionCloudflare } from '../core/cloudflare-api.js'
import { HttpError, errorMessage } from '../core/errors.js'
import { getHarnessDescriptor } from '../harnesses/registry.js'
import { maskWebhookUrl, normalizeNotificationsConfig } from './notify.js'
import {
  CLOUDFLARE_API_TOKEN_REF,
  MAX_CLOCK_SKEW_SECONDS,
  TUNNEL_TOKEN_REF,
  expandHome,
  normalizeAllowedIdentities,
  normalizeAppConfig,
  normalizeHarnessName,
  normalizePort,
  normalizePublicHostname,
  normalizeRemoteConfig,
  saveConfig,
} from './config.js'

const MAX_TOKEN_LENGTH = 4096
const TUNNEL_TOKEN_REF_NAME = TUNNEL_TOKEN_REF

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Public (secret-free) view of the app config for the API and UI. */
export function publicConfig(config) {
  const normalized = normalizeAppConfig(config)
  return {
    port: normalized.port,
    cloudflaredPath: normalized.cloudflaredPath,
    harness: {
      name: normalized.harness.name,
      binaryPath: normalized.harness.binaryPath,
    },
    remote: {
      enabled: normalized.remote.enabled,
      publicHostname: normalized.remote.publicHostname,
      teamDomain: normalized.remote.teamDomain,
      audience: normalized.remote.audience,
      allowedIdentities: normalized.remote.allowedIdentities,
      clockSkewSeconds: normalized.remote.clockSkewSeconds,
      tunnelId: normalized.remote.tunnelId,
    },
    notifications: {
      configured: normalized.notifications.webhookUrl !== '',
      webhookUrlMasked: maskWebhookUrl(normalized.notifications.webhookUrl),
      events: normalized.notifications.events,
    },
  }
}

async function credentialFlags(credentials) {
  const [apiToken, tunnelToken] = await Promise.all([
    credentials.has(CLOUDFLARE_API_TOKEN_REF),
    credentials.has(TUNNEL_TOKEN_REF_NAME),
  ])
  return { apiToken, tunnelToken }
}

export async function describeSetup({ home, config, credentials, version, harness }) {
  let remoteError
  let normalizedRemote
  try {
    normalizedRemote = normalizeRemoteConfig(config.remote)
  } catch (error) {
    remoteError = errorMessage(error)
  }
  return {
    version,
    home,
    config: publicConfig(config),
    remoteError,
    remote: {
      active: normalizedRemote !== undefined && remoteError === undefined,
      publicHostname: normalizedRemote?.publicHostname ?? config.remote.publicHostname,
    },
    credentials: await credentialFlags(credentials),
    harness,
  }
}

function readTokenInput(body, key) {
  const raw = body?.[key]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new HttpError(`${key} 必须是字符串`, 400)
  const value = raw.trim()
  if (value === '') return undefined
  if (value.length > MAX_TOKEN_LENGTH) throw new HttpError(`${key} 过长`, 400)
  return value
}

function optionalString(value, field) {
  if (value === undefined) return undefined
  if (value === null) return ''
  if (typeof value !== 'string') throw new HttpError(`${field} 必须是字符串`, 400)
  return value.trim()
}

function optionalAbsolutePath(value, field) {
  if (value === undefined) return undefined
  if (value === '') return ''
  const expanded = expandHome(value)
  if (!isAbsolute(expanded)) throw new HttpError(`${field} 必须是绝对路径（或 ~/ 开头）`, 400)
  return expanded
}

async function updateCredentialsWithRollback(credentials, updates, commit) {
  if (updates.length === 0) return commit()
  const previous = []
  for (const update of updates) {
    previous.push({ ref: update.ref, value: await credentials.get(update.ref) })
  }
  const applied = []
  try {
    for (let index = 0; index < updates.length; index += 1) {
      await credentials.set(updates[index].ref, updates[index].value)
      applied.push(previous[index])
    }
    return await commit()
  } catch (error) {
    for (let index = applied.length - 1; index >= 0; index -= 1) {
      const { ref, value } = applied[index]
      try {
        if (value === undefined) await credentials.delete(ref)
        else await credentials.set(ref, value)
      } catch {
        // Best-effort rollback; keep the original failure.
      }
    }
    throw error
  }
}

function buildRemoteCandidate(currentRemote, body) {
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
    throw new HttpError('enabled 必须是布尔值', 400)
  }
  let allowedIdentities = currentRemote.allowedIdentities
  if (body.allowedIdentities !== undefined) {
    try {
      allowedIdentities = normalizeAllowedIdentities(body.allowedIdentities)
    } catch (error) {
      throw new HttpError(errorMessage(error), 400)
    }
  }
  const remote = {
    enabled: body.enabled === undefined ? currentRemote.enabled : body.enabled,
    publicHostname: optionalString(body.publicHostname, 'publicHostname') ?? currentRemote.publicHostname,
    teamDomain: optionalString(body.teamDomain, 'teamDomain') ?? currentRemote.teamDomain,
    audience: optionalString(body.audience, 'audience') ?? currentRemote.audience,
    allowedIdentities,
    clockSkewSeconds: body.clockSkewSeconds === undefined
      ? currentRemote.clockSkewSeconds
      : body.clockSkewSeconds,
    tunnelId: optionalString(body.tunnelId, 'tunnelId') ?? currentRemote.tunnelId,
  }
  if (typeof remote.clockSkewSeconds !== 'number' || !Number.isFinite(remote.clockSkewSeconds)
    || remote.clockSkewSeconds < 0 || remote.clockSkewSeconds > MAX_CLOCK_SKEW_SECONDS) {
    throw new HttpError(`clockSkewSeconds 必须是 0–${MAX_CLOCK_SKEW_SECONDS} 之间的数字`, 400)
  }
  return remote
}

export async function saveSetup({ home, current, credentials, body }) {
  if (!isRecord(body)) throw new HttpError('请求体必须是 JSON 对象', 400)
  const config = normalizeAppConfig(current)
  const remote = buildRemoteCandidate(config.remote, body)

  if (body.port !== undefined) {
    try {
      config.port = normalizePort(body.port)
    } catch (error) {
      throw new HttpError(errorMessage(error), 400)
    }
  }
  if (body.harness !== undefined) {
    if (!isRecord(body.harness)) throw new HttpError('harness 必须是 JSON 对象', 400)
    if (body.harness.name !== undefined) {
      try {
        const name = normalizeHarnessName(body.harness.name)
        getHarnessDescriptor(name)
        config.harness.name = name
      } catch (error) {
        throw new HttpError(errorMessage(error), 400)
      }
    }
    const binaryPath = optionalAbsolutePath(optionalString(body.harness.binaryPath, 'harness.binaryPath'), 'harness.binaryPath')
    if (binaryPath !== undefined) config.harness.binaryPath = binaryPath
  }
  const cloudflaredPath = optionalAbsolutePath(optionalString(body.cloudflaredPath, 'cloudflaredPath'), 'cloudflaredPath')
  if (cloudflaredPath !== undefined) config.cloudflaredPath = cloudflaredPath

  if (body.notifications !== undefined) {
    if (!isRecord(body.notifications)) throw new HttpError('notifications 必须是 JSON 对象', 400)
    try {
      config.notifications = normalizeNotificationsConfig({
        webhookUrl: body.notifications.webhookUrl === undefined
          ? config.notifications.webhookUrl
          : body.notifications.webhookUrl,
        events: body.notifications.events === undefined
          ? config.notifications.events
          : body.notifications.events,
      })
    } catch (error) {
      throw new HttpError(errorMessage(error), 400)
    }
  }

  const apiTokenInput = readTokenInput(body, 'apiToken')
  const tunnelTokenInput = readTokenInput(body, 'tunnelToken')
  let apiToken
  if (apiTokenInput !== undefined) {
    try {
      apiToken = normalizeCloudflareApiToken(apiTokenInput)
    } catch (error) {
      throw new HttpError(errorMessage(error), 400)
    }
  }

  if (remote.enabled) {
    let normalized
    try {
      normalized = normalizeRemoteConfig(remote)
    } catch (error) {
      throw new HttpError(errorMessage(error), 400)
    }
    const tunnelToken = tunnelTokenInput ?? await credentials.get(TUNNEL_TOKEN_REF_NAME)
    if (tunnelToken === undefined || tunnelToken === '') {
      throw new HttpError('启用远程访问前需要 Tunnel Token：请点击「自动配置并启用」，或粘贴已有的 Tunnel Token 后保存', 400)
    }
    config.remote = {
      enabled: true,
      publicHostname: normalized.publicHostname,
      teamDomain: normalized.issuer,
      audience: normalized.audience,
      allowedIdentities: normalized.allowedIdentities,
      clockSkewSeconds: normalized.clockSkewSeconds,
      tunnelId: remote.tunnelId,
    }
  } else {
    config.remote = { ...remote, enabled: false }
  }

  const updates = []
  if (apiToken !== undefined) updates.push({ ref: CLOUDFLARE_API_TOKEN_REF, value: apiToken })
  if (tunnelTokenInput !== undefined) updates.push({ ref: TUNNEL_TOKEN_REF_NAME, value: tunnelTokenInput })
  const saved = await updateCredentialsWithRollback(credentials, updates, () => saveConfig(home, config))
  return { config: saved }
}

export async function clearCredential({ current, credentials, body }) {
  const which = body?.which
  if (which !== 'apiToken' && which !== 'tunnelToken') {
    throw new HttpError('which 只能是 apiToken 或 tunnelToken', 400)
  }
  if (which === 'tunnelToken' && normalizeAppConfig(current).remote.enabled) {
    throw new HttpError('请先取消勾选「启用远程访问」并保存，再清除 Tunnel Token', 400)
  }
  await credentials.delete(which === 'apiToken' ? CLOUDFLARE_API_TOKEN_REF : TUNNEL_TOKEN_REF_NAME)
  return {}
}

export async function provisionSetup({
  home,
  current,
  credentials,
  body,
  service,
  fetchImpl = globalThis.fetch,
}) {
  if (!isRecord(body)) throw new HttpError('请求体必须是 JSON 对象', 400)
  let apiToken = readTokenInput(body, 'apiToken') ?? await credentials.get(CLOUDFLARE_API_TOKEN_REF)
  if (apiToken === undefined || apiToken === '') {
    throw new HttpError('请粘贴 Cloudflare API Token 后再点击自动配置', 400)
  }
  try {
    apiToken = normalizeCloudflareApiToken(apiToken)
  } catch (error) {
    throw new HttpError(errorMessage(error), 400)
  }
  let hostname
  try {
    hostname = normalizePublicHostname(body.publicHostname)
  } catch (error) {
    throw new HttpError(errorMessage(error), 400)
  }
  let identities
  try {
    identities = normalizeAllowedIdentities(body.allowedIdentities ?? [])
  } catch (error) {
    throw new HttpError(errorMessage(error), 400)
  }

  let result
  try {
    result = await provisionCloudflare({ token: apiToken, hostname, service, identities, fetchImpl, lockDir: home })
  } catch (error) {
    if (error instanceof CloudflareApiError) {
      throw new HttpError(errorMessage(error), error.code === 'dns-conflict' ? 409 : 400, error.code)
    }
    throw new HttpError(`Cloudflare 自动配置失败：${errorMessage(error)}`, 502, 'cloudflare-unreachable')
  }

  const config = normalizeAppConfig(current)
  config.remote = {
    enabled: true,
    publicHostname: result.publicHostname,
    teamDomain: result.teamDomain,
    audience: result.audience,
    allowedIdentities: identities,
    clockSkewSeconds: config.remote.clockSkewSeconds,
    tunnelId: result.tunnelId,
  }
  const saved = await updateCredentialsWithRollback(
    credentials,
    [
      { ref: CLOUDFLARE_API_TOKEN_REF, value: apiToken },
      { ref: TUNNEL_TOKEN_REF_NAME, value: result.tunnelToken },
    ],
    () => saveConfig(home, config),
  )

  const { tunnelToken: _discarded, ...summary } = result
  return { config: saved, provisioned: summary }
}
