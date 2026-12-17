/**
 * Host admin half of the Cloudflare remote access plugin.
 *
 * It outlives the main plugin's config reloads and serves the settings page's
 * JSON API: read state, save configuration, store or clear the Tunnel token in
 * DSH Credentials, and add the public hostname to connection.trustedHosts.
 * Saving is allowed only on a direct (non-Cloudflare) request because a main
 * plugin reload restarts cloudflared and would cut a request arriving through
 * the tunnel.
 */
import { randomUUID } from 'node:crypto'
import { constants as fsConstants, promises as fs } from 'node:fs'
import { isAbsolute } from 'node:path'
import { expandHome, normalizeConfig, TUNNEL_TOKEN_REF } from './config.js'

export const name = 'cloudflare-remote-admin'
export const inject = ['webServer', 'configEditor', 'credentials']

/** Route prefix of the settings page API. */
export const API_PREFIX = '/cloudflare-remote/api'
const MAX_BODY_BYTES = 64 * 1024
const MAX_TOKEN_LENGTH = 16 * 1024

class AdminError extends Error {
  constructor(message, statusCode = 400, code = 'invalid-request', extra = {}) {
    super(message)
    this.name = 'AdminError'
    this.statusCode = statusCode
    this.code = code
    Object.assign(this, extra)
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** @param peer - admitted DSH Peer; only the owner principal may manage settings. */
export function isOwnerPeer(peer) {
  return peer !== null && typeof peer === 'object' && peer.principal?.kind === 'owner'
}

/**
 * Whether the request arrived through the Cloudflare edge (or names the public
 * hostname). Saving then would terminate the tunnel carrying this request.
 * @param headers - request headers object.
 * @param publicHostname - configured public hostname, if known.
 */
export function isViaCloudflare(headers, publicHostname = '') {
  const h = isRecord(headers) ? headers : {}
  if (h['cf-ray'] !== undefined || h['cf-connecting-ip'] !== undefined || h['cf-access-jwt-assertion'] !== undefined) return true
  const host = typeof h.host === 'string' ? h.host.trim().toLowerCase() : ''
  const name = typeof publicHostname === 'string' ? publicHostname.trim().toLowerCase() : ''
  return name !== '' && (host === name || host.startsWith(`${name}:`))
}

/**
 * Whether DSH's Host fence already accepts this public hostname through one of
 * its trusted authorities. This mirrors DSH's own bare-authority comparison:
 * case is insignificant, a port-less entry matches any port, while an explicit
 * port is judged under the Web profile's plain-HTTP protocol.
 * @param trustedHosts - effective connection.trustedHosts.
 * @param publicHostname - configured bare public hostname.
 */
export function isPublicHostTrusted(trustedHosts, publicHostname) {
  const target = typeof publicHostname === 'string' ? publicHostname.trim().toLowerCase() : ''
  if (target === '' || !Array.isArray(trustedHosts)) return false
  let hostUrl
  try {
    hostUrl = new URL(`http://${target}`)
  } catch {
    return false
  }
  if (hostUrl.hostname !== target) return false
  return trustedHosts.some((entry) => {
    if (typeof entry !== 'string') return false
    let entryUrl
    try {
      entryUrl = new URL(`http://${entry.trim()}`)
    } catch {
      return false
    }
    if (entryUrl.username !== '' || entryUrl.password !== '' || entryUrl.pathname !== '/' || entryUrl.search !== '' || entryUrl.hash !== '') return false
    let alternate
    try {
      alternate = new URL(`${entryUrl.protocol === 'http:' ? 'https:' : 'http:'}//${entry.trim()}`)
    } catch {
      return false
    }
    const hasExplicitPort = entryUrl.port !== '' || alternate.port !== ''
    return hasExplicitPort ? entryUrl.host === hostUrl.host : entryUrl.hostname === hostUrl.hostname
  })
}

/**
 * Safely project a raw config into the values the form consumes. Bad types
 * never escape: they fall back to defaults so a broken YAML can be repaired
 * from the settings page.
 * @param source - raw or effective plugin config.
 */
export function projectConfig(source) {
  const src = isRecord(source) ? source : {}
  const string = (key) => (typeof src[key] === 'string' ? src[key] : '')
  const allowedIdentities = Array.isArray(src.allowedIdentities)
    ? src.allowedIdentities.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
    : []
  return {
    enabled: src.enabled === true,
    publicHostname: string('publicHostname'),
    teamDomain: string('teamDomain'),
    audience: string('audience'),
    allowedIdentities,
    tunnelMode: src.tunnelMode === 'local' ? 'local' : 'token',
    tunnelId: string('tunnelId'),
    credentialsFile: string('credentialsFile'),
    cloudflaredPath: string('cloudflaredPath'),
    clockSkewSeconds: typeof src.clockSkewSeconds === 'number' && Number.isFinite(src.clockSkewSeconds) ? src.clockSkewSeconds : 30,
  }
}

/**
 * Validate and normalize the form payload (a complete replacement of the
 * editable fields). Returns only fields the form owns.
 * @param input - body.config from the settings page.
 */
export function sanitizeUiConfig(input) {
  if (!isRecord(input)) throw new AdminError('config 必须是对象', 400, 'invalid-config')
  if (typeof input.enabled !== 'boolean') throw new AdminError('enabled 必须是布尔值', 400, 'invalid-config')
  const strings = ['publicHostname', 'teamDomain', 'audience', 'tunnelId', 'credentialsFile', 'cloudflaredPath']
  for (const key of strings) {
    if (input[key] !== undefined && typeof input[key] !== 'string') {
      throw new AdminError(`${key} 必须是字符串`, 400, 'invalid-config')
    }
  }
  if (!Array.isArray(input.allowedIdentities) || input.allowedIdentities.some((item) => typeof item !== 'string')) {
    throw new AdminError('allowedIdentities 必须是字符串数组', 400, 'invalid-config')
  }
  if (input.tunnelMode !== undefined && input.tunnelMode !== 'token' && input.tunnelMode !== 'local') {
    throw new AdminError('tunnelMode 只能是 token 或 local', 400, 'invalid-config')
  }
  const skew = input.clockSkewSeconds === undefined ? 30 : input.clockSkewSeconds
  if (typeof skew !== 'number' || !Number.isFinite(skew)) throw new AdminError('clockSkewSeconds 必须是数字', 400, 'invalid-config')
  return {
    enabled: input.enabled,
    publicHostname: typeof input.publicHostname === 'string' ? input.publicHostname.trim() : '',
    teamDomain: typeof input.teamDomain === 'string' ? input.teamDomain.trim() : '',
    audience: typeof input.audience === 'string' ? input.audience.trim() : '',
    allowedIdentities: [...new Set(input.allowedIdentities.map((item) => item.trim()).filter(Boolean))],
    tunnelMode: input.tunnelMode === 'local' ? 'local' : 'token',
    tunnelId: typeof input.tunnelId === 'string' ? input.tunnelId.trim() : '',
    credentialsFile: typeof input.credentialsFile === 'string' ? input.credentialsFile.trim() : '',
    cloudflaredPath: typeof input.cloudflaredPath === 'string' ? input.cloudflaredPath.trim() : '',
    clockSkewSeconds: skew,
  }
}

function entryConfig(entry) {
  if (entry === undefined) return {}
  const effective = entry.fiber?.effectiveConfig
  if (isRecord(effective)) return effective
  return isRecord(entry.options?.config) ? entry.options.config : {}
}

function rawConfig(entry) {
  return isRecord(entry?.options?.config) ? entry.options.config : {}
}

function effectiveTrustedHosts(connection) {
  const value = connection?.fiber?.effectiveConfig?.trustedHosts
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : undefined
}

function findEntries(ctx) {
  let entries = []
  try {
    entries = ctx.configEditor.entries()
  } catch {
    entries = []
  }
  const main = entries.find((entry) => entry.options?.id === 'cloudflare-remote' && entry.options?.name === 'dsh-cloudflare-remote')
    ?? entries.find((entry) => entry.options?.id === 'cloudflare-remote')
  const connection = entries.find((entry) => entry.options?.id === 'connection' && entry.options?.name === '@deepseek-ai/dsh-client-connection')
    ?? entries.find((entry) => entry.options?.id === 'connection')
  return { main, connection }
}

async function readableNonEmptyFile(path) {
  if (typeof path !== 'string' || path.trim() === '') return false
  const expanded = expandHome(path.trim())
  if (!isAbsolute(expanded)) return false
  try {
    const stat = await fs.stat(expanded)
    if (!stat.isFile()) return false
    await fs.access(expanded, fsConstants.R_OK)
    return (await fs.readFile(expanded, 'utf8')).trim() !== ''
  } catch {
    return false
  }
}

function sourceFromDescribe(info) {
  if (info?.configured !== true) return null
  if (info.source === 'file') return 'stored'
  return typeof info.source === 'string' && info.source !== '' ? info.source : 'env'
}

/**
 * Read whether a Tunnel token is available and where it comes from.
 * @param credentials - DSH credentials service.
 * @param tunnelTokenFile - optional legacy token file path.
 * @returns tokenSource: stored/env/project-env/user-env/token-file/null.
 */
export async function getTokenState(credentials, tunnelTokenFile = '') {
  let info
  try {
    info = await credentials.describe(TUNNEL_TOKEN_REF)
  } catch (error) {
    throw new AdminError(`读取 DSH Credentials 失败：${errorMessage(error)}`, 500, 'credentials-error')
  }
  const described = sourceFromDescribe(info)
  if (described !== null) return { tokenConfigured: true, tokenSource: described }
  const fileOk = await readableNonEmptyFile(tunnelTokenFile)
  return fileOk ? { tokenConfigured: true, tokenSource: 'token-file' } : { tokenConfigured: false, tokenSource: null }
}

async function describeState(ctx, headers) {
  const { main, connection } = findEntries(ctx)
  if (main === undefined) throw new AdminError('找不到 cloudflare-remote 配置行（插件未安装或未正确加载）', 404, 'missing-entry')
  const effective = entryConfig(main)
  const config = projectConfig(effective)
  const token = await getTokenState(ctx.credentials, typeof effective.tunnelTokenFile === 'string' ? effective.tunnelTokenFile : '')
  const trusted = effectiveTrustedHosts(connection)
  const hostTrusted = isPublicHostTrusted(trusted, config.publicHostname)
  const viaCloudflare = headers === undefined ? false : isViaCloudflare(headers, config.publicHostname)
  return {
    ok: true,
    config,
    tokenConfigured: token.tokenConfigured,
    tokenSource: token.tokenSource,
    hostTrusted,
    viaCloudflare,
    canSave: !viaCloudflare,
    localOrigin: ctx.webServer.getOrigin(),
  }
}

async function readJsonBody(req) {
  const contentType = req.headers['content-type'] ?? ''
  if (!/^application\/json(?:\s*;|$)/i.test(String(contentType))) {
    throw new AdminError('Content-Type 必须是 application/json', 415, 'unsupported-media-type')
  }
  let size = 0
  let tooLarge = false
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      tooLarge = true
      continue
    }
    chunks.push(chunk)
  }
  if (tooLarge) throw new AdminError('请求体过大（上限 64 KiB）', 413, 'body-too-large')
  if (size === 0) throw new AdminError('请求体为空', 400, 'invalid-json')
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new AdminError('请求体不是有效 JSON', 400, 'invalid-json')
  }
  if (!isRecord(parsed)) throw new AdminError('请求体必须是 JSON 对象', 400, 'invalid-json')
  return parsed
}

/**
 * Apply one settings save with preflight validation and compensating rollback.
 * @param ctx - admin plugin Context.
 * @param headers - request headers (used for the remote-save guard).
 * @param body - parsed POST body: { config, tunnelToken?, clearTunnelToken? }.
 */
const saveQueues = new WeakMap()

/**
 * Serialize saves per admin instance. Reading the old token/trustedHosts,
 * writing three stores and compensating must not interleave with another save
 * that could otherwise be rolled back by this one.
 */
export async function saveConfig(ctx, headers, body) {
  const previous = saveQueues.get(ctx) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(() => saveConfigLocked(ctx, headers, body))
  saveQueues.set(ctx, current.catch(() => {}))
  return current
}

async function saveConfigLocked(ctx, headers, body) {
  const { main, connection } = findEntries(ctx)
  if (main === undefined) throw new AdminError('找不到 cloudflare-remote 配置行（插件未安装或未正确加载）', 404, 'missing-entry')
  const effective = entryConfig(main)
  const current = projectConfig(effective)
  if (isViaCloudflare(headers, current.publicHostname)) {
    throw new AdminError('正在经 Cloudflare 公网访问：保存会重启隧道并断开当前连接，此处只读。请在本机 DSH 页面（localOrigin）的 Plugins 配置页修改并保存。', 403, 'remote-save-disabled')
  }
  if (!isRecord(body)) throw new AdminError('请求体必须是 JSON 对象', 400, 'invalid-json')
  const patch = sanitizeUiConfig(body.config)
  if (body.tunnelToken !== undefined && typeof body.tunnelToken !== 'string') throw new AdminError('tunnelToken 必须是字符串', 400, 'invalid-config')
  const tunnelToken = typeof body.tunnelToken === 'string' ? body.tunnelToken.trim() : ''
  if (typeof body.tunnelToken === 'string' && body.tunnelToken !== '' && tunnelToken === '') throw new AdminError('tunnelToken 不能只包含空白', 400, 'invalid-config')
  if (tunnelToken.length > MAX_TOKEN_LENGTH) throw new AdminError('tunnelToken 过长', 400, 'invalid-config')
  if (tunnelToken !== '' && /\s/.test(tunnelToken)) throw new AdminError('tunnelToken 不能包含空白字符', 400, 'invalid-config')
  const clearTunnelToken = body.clearTunnelToken === true
  if (clearTunnelToken && tunnelToken !== '') throw new AdminError('不能同时设置和清除 Tunnel Token', 400, 'invalid-config')
  const tokenAction = tunnelToken !== '' ? 'set' : clearTunnelToken ? 'clear' : 'none'

  let tokenState
  try {
    tokenState = await getTokenState(ctx.credentials, typeof effective.tunnelTokenFile === 'string' ? effective.tunnelTokenFile : '')
  } catch (error) {
    if (error instanceof AdminError) throw error
    throw new AdminError(`读取 DSH Credentials 失败：${errorMessage(error)}`, 500, 'credentials-error')
  }
  if (tokenAction === 'clear' && tokenState.tokenSource !== 'stored') {
    throw new AdminError('只有保存在 DSH Credentials 中的 Tunnel Token 才能在这里清除；当前来源无法在界面清除。', 400, 'token-not-stored')
  }

  let normalized
  try {
    normalized = normalizeConfig({
      ...current,
      ...patch,
      // The form does not edit this legacy fallback, but the preflight must
      // know whether a token file can still supply the token after a clear.
      tunnelTokenFile: typeof effective.tunnelTokenFile === 'string' ? effective.tunnelTokenFile : '',
    })
  } catch (error) {
    throw new AdminError(errorMessage(error), 400, 'invalid-config')
  }
  if (normalized !== undefined && normalized.tunnelMode === 'token') {
    let available = tokenAction === 'set' ? true : tokenAction === 'clear' ? false : tokenState.tokenConfigured
    if (!available) {
      available = await readableNonEmptyFile(normalized.tunnelTokenFile)
      if (!available) {
        throw new AdminError('Tunnel Token 不可用：请在设置页填写并保存 Tunnel Token，或先在 tunnelTokenFile 提供可读的非空文件。', 400, 'token-missing')
      }
    }
  }

  let oldStoredToken
  if (tokenState.tokenSource === 'stored') {
    try {
      const hit = await ctx.credentials.resolve(TUNNEL_TOKEN_REF)
      oldStoredToken = typeof hit?.value === 'string' ? hit.value : undefined
    } catch {
      oldStoredToken = undefined
    }
    if (oldStoredToken === undefined) throw new AdminError('无法读取已保存的 Tunnel Token，不能安全修改', 500, 'credentials-error')
  }

  const trustedBefore = effectiveTrustedHosts(connection)
  const needTrust = patch.enabled && patch.publicHostname !== ''
    && !isPublicHostTrusted(trustedBefore, patch.publicHostname)
  if (needTrust) {
    if (connection === undefined) {
      throw new AdminError('找不到 connection 配置行，无法自动把公网主机名加入 trustedHosts。请确认 @deepseek-ai/dsh-client-connection 已加载。', 409, 'connection-missing')
    }
    if (!Array.isArray(trustedBefore)) {
      throw new AdminError('无法读取 connection 的 trustedHosts（connection 行未激活或格式未知），不能自动加入公网主机名。', 409, 'trusted-hosts-unavailable')
    }
  }
  const oldConnectionRaw = needTrust ? structuredClone(rawConfig(connection)) : undefined

  let credentialChanged = false
  let connectionChanged = false
  try {
    if (tokenAction === 'set') {
      await ctx.credentials.set(TUNNEL_TOKEN_REF, tunnelToken)
      credentialChanged = true
    } else if (tokenAction === 'clear') {
      await ctx.credentials.unset(TUNNEL_TOKEN_REF)
      credentialChanged = true
    }
    if (needTrust) {
      await ctx.configEditor.edit(connection, (currentConnection) => ({
        ...currentConnection,
        trustedHosts: [...trustedBefore, patch.publicHostname],
      }))
      connectionChanged = true
    }
    const finalPatch = { ...patch }
    if (tokenAction !== 'none') finalPatch.credentialRevision = randomUUID()
    await ctx.configEditor.editRow(main, (currentMain) => ({ ...currentMain, ...finalPatch }))
  } catch (error) {
    const rollbackErrors = []
    if (connectionChanged && oldConnectionRaw !== undefined) {
      try {
        await ctx.configEditor.edit(connection, () => oldConnectionRaw)
      } catch (rollbackError) {
        rollbackErrors.push(`connection.trustedHosts: ${errorMessage(rollbackError)}`)
      }
    }
    if (credentialChanged) {
      try {
        if (oldStoredToken !== undefined) await ctx.credentials.set(TUNNEL_TOKEN_REF, oldStoredToken)
        else await ctx.credentials.unset(TUNNEL_TOKEN_REF)
      } catch (rollbackError) {
        rollbackErrors.push(`credentials: ${errorMessage(rollbackError)}`)
      }
    }
    if (credentialChanged) {
      // Connection rollback may already have reloaded the main plugin with the
      // new token; force one more reload after the credential is restored.
      try {
        await ctx.configEditor.editRow(main, (currentMain) => ({ ...currentMain, credentialRevision: randomUUID() }))
      } catch (rollbackError) {
        rollbackErrors.push(`reload: ${errorMessage(rollbackError)}`)
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AdminError(
        `保存失败，且补偿未完全成功：${errorMessage(error)}；${rollbackErrors.join('；')}`,
        500,
        'partial-save',
        { partial: true, partialDetails: rollbackErrors },
      )
    }
    if (error instanceof AdminError) throw error
    throw new AdminError(errorMessage(error), 400, 'save-failed')
  }
  return describeState(ctx, headers)
}

function sendJson(res, statusCode, payload, extraHeaders) {
  if (res.headersSent || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...(extraHeaders ?? {}),
  })
  res.end(body)
}

export async function handleApi(ctx, req, res, peer) {
  try {
    if (!isOwnerPeer(peer)) throw new AdminError('只有 DSH owner 才能读取或修改此配置', 403, 'owner-only')
    const url = new URL(req.url ?? '/', 'http://localhost')
    const sub = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : url.pathname
    if (sub !== '/config') {
      sendJson(res, 404, { ok: false, code: 'not-found', error: '未找到该接口' })
      return
    }
    if (req.method === 'GET') {
      sendJson(res, 200, await describeState(ctx, req.headers))
      return
    }
    if (req.method === 'POST') {
      const body = await readJsonBody(req)
      sendJson(res, 200, await saveConfig(ctx, req.headers, body))
      return
    }
    sendJson(res, 405, { ok: false, code: 'method-not-allowed', error: '只支持 GET 和 POST' }, { allow: 'GET, POST' })
  } catch (error) {
    if (error instanceof AdminError) {
      const payload = { ok: false, code: error.code, error: error.message }
      if (error.partial === true) {
        payload.partial = true
        payload.partialDetails = error.partialDetails
      }
      sendJson(res, error.statusCode, payload)
      return
    }
    ctx.logger?.warn?.('cloudflare-remote: 配置接口内部错误', error)
    sendJson(res, 500, { ok: false, code: 'internal', error: '配置接口内部错误' })
  }
}

/**
 * Register the owner-only configuration API.
 * @param ctx - plugin Context.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    auth: 'required',
    handler: (req, res, peer) => handleApi(ctx, req, res, peer),
  }), 'cloudflare-remote: admin api')
}
