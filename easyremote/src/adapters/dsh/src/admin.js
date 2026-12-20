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
import {
  CLOUDFLARE_API_TOKEN_REF,
  MAX_CLOCK_SKEW_SECONDS,
  normalizeConfig,
  normalizePublicHostname,
  TUNNEL_TOKEN_REF,
} from './config.js'
import { resolveSharedStateDir } from '../../../core/config.js'
import {
  cleanupCloudflare,
  CloudflareApiError,
  createCloudflareClient,
  normalizeCloudflareApiToken,
  provisionCloudflare,
} from '../../../core/cloudflare-api.js'
import { errorMessage } from '../../../core/errors.js'

export const name = 'easy-remote-admin'
export const inject = ['webServer', 'configEditor', 'credentials']

/** Route prefix of the settings page API. */
export const API_PREFIX = '/easy-remote/api'
const MAX_BODY_BYTES = 64 * 1024
const MAX_TOKEN_LENGTH = 16 * 1024
const MAX_API_TOKEN_LENGTH = 4096
// Cordis FiberState.ACTIVE; DSH's config-editor uses the same numeric check.
const FIBER_STATE_ACTIVE = 2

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

/** @param peer - admitted DSH Peer; only the owner principal may manage settings. */
export function isOwnerPeer(peer) {
  return peer !== null && typeof peer === 'object' && peer.principal?.kind === 'owner'
}

/**
 * Whether the request arrived through the Cloudflare edge (or names the public
 * hostname). Saving then would terminate the tunnel carrying this request.
 * @param headers - request headers object.
 * @param publicHostname - configured public hostname, if known.
 * @param remoteAddress - socket peer address, if known.
 */
function bareHost(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  const withoutPort = raw.replace(/:\d+$/, '')
  return withoutPort.endsWith('.') ? withoutPort.slice(0, -1) : withoutPort
}

function isLoopbackAddress(address) {
  const raw = typeof address === 'string' ? address.trim().toLowerCase() : ''
  if (raw === '' || raw === 'localhost' || raw === '::1' || raw === '[::1]') return true
  return /^127(?:\.\d{1,3}){3}$/.test(raw) || /^::ffff:127(?:\.\d{1,3}){3}$/.test(raw)
}

export function isViaCloudflare(headers, publicHostname = '', remoteAddress = '') {
  const h = isRecord(headers) ? headers : {}
  if (h['cf-ray'] !== undefined || h['cf-connecting-ip'] !== undefined || h['cf-access-jwt-assertion'] !== undefined) return true
  const host = bareHost(h.host)
  const name = bareHost(publicHostname)
  if (name !== '' && host === name) return true
  return typeof remoteAddress === 'string' && remoteAddress.trim() !== '' && !isLoopbackAddress(remoteAddress)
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
    return !hasExplicitPort && entryUrl.hostname === hostUrl.hostname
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
  if (typeof skew !== 'number' || !Number.isFinite(skew) || skew < 0 || skew > MAX_CLOCK_SKEW_SECONDS) {
    throw new AdminError('clockSkewSeconds 必须是 0–120 之间的数字', 400, 'invalid-config')
  }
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
  const main = entries.find((entry) => entry.options?.id === 'easy-remote')
  const connection = entries.find((entry) => entry.options?.id === 'connection' && entry.options?.name === '@deepseek-ai/dsh-client-connection')
    ?? entries.find((entry) => entry.options?.id === 'connection')
  return { main, connection }
}

function sourceFromDescribe(info) {
  if (info?.configured !== true) return null
  if (info.source === 'file') return 'stored'
  return typeof info.source === 'string' && info.source !== '' ? info.source : 'env'
}

/**
 * Read whether a Tunnel token is available and where it comes from.
 * @param credentials - DSH credentials service.
 * @returns tokenSource: stored/env/project-env/user-env/null.
 */
export async function getTokenState(credentials) {
  let info
  try {
    info = await credentials.describe(TUNNEL_TOKEN_REF)
  } catch (error) {
    throw new AdminError(`读取 DSH Credentials 失败：${errorMessage(error)}`, 500, 'credentials-error')
  }
  const described = sourceFromDescribe(info)
  return described !== null
    ? { tokenConfigured: true, tokenSource: described }
    : { tokenConfigured: false, tokenSource: null }
}

async function getApiTokenState(credentials, { strict = false } = {}) {
  try {
    const info = await credentials.describe(CLOUDFLARE_API_TOKEN_REF)
    const described = sourceFromDescribe(info)
    return { configured: described !== null, stored: described === 'stored', source: described }
  } catch (error) {
    if (strict) {
      throw new AdminError(`读取 DSH Credentials 失败：${errorMessage(error)}`, 500, 'credentials-error')
    }
    // The API token is optional state for the UI; a describe failure must not
    // make the main config endpoint or a successful save response unreadable.
    return { configured: false, stored: false, source: null }
  }
}

async function snapshotStoredApiToken(ctx) {
  const state = await getApiTokenState(ctx.credentials, { strict: true })
  if (!state.stored) return { stored: false, value: undefined }
  let hit
  try {
    hit = await ctx.credentials.resolve(CLOUDFLARE_API_TOKEN_REF)
  } catch (error) {
    throw new AdminError(`读取 DSH Credentials 中的 Cloudflare API Token 失败：${errorMessage(error)}`, 500, 'credentials-error')
  }
  const value = typeof hit?.value === 'string' ? hit.value : undefined
  if (value === undefined) {
    throw new AdminError('无法读取已保存的 Cloudflare API Token，不能安全修改', 500, 'credentials-error')
  }
  return { stored: true, value }
}

async function describeState(ctx, headers, remoteAddress = '', { strictApiToken = false } = {}) {
  const { main, connection } = findEntries(ctx)
  if (main === undefined) throw new AdminError('找不到 easy-remote 配置行（插件未安装或未正确加载）', 404, 'missing-entry')
  const effective = entryConfig(main)
  const config = projectConfig(effective)
  const apiTokenState = await getApiTokenState(ctx.credentials, { strict: strictApiToken })
  const token = await getTokenState(ctx.credentials)
  const trusted = effectiveTrustedHosts(connection)
  const hostTrusted = isPublicHostTrusted(trusted, config.publicHostname)
  const viaCloudflare = isViaCloudflare(headers, config.publicHostname, remoteAddress)
  return {
    ok: true,
    config,
    tokenConfigured: token.tokenConfigured,
    tokenSource: token.tokenSource,
    hostTrusted,
    viaCloudflare,
    canSave: !viaCloudflare,
    apiTokenConfigured: apiTokenState.configured,
    apiTokenSource: apiTokenState.source,
    localOrigin: ctx.webServer.getOrigin(),
  }
}

async function readJsonBody(req) {
  const contentType = req.headers['content-type'] ?? ''
  if (!/^application\/json(?:\s*;|$)/i.test(String(contentType))) {
    throw new AdminError('Content-Type 必须是 application/json', 415, 'unsupported-media-type')
  }
  const declaredLength = Number(req.headers?.['content-length'])
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    throw new AdminError('请求体过大（上限 64 KiB）', 413, 'body-too-large')
  }
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) {
      throw new AdminError('请求体过大（上限 64 KiB）', 413, 'body-too-large')
    }
    chunks.push(buffer)
  }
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
const writeQueues = new WeakMap()

/**
 * Serialize every settings write (save and one-click provisioning) per admin
 * instance. Provisioning takes tens of seconds; a concurrent save must not
 * interleave with its snapshot or credential writes.
 */
function enqueueWrite(ctx, task) {
  const previous = writeQueues.get(ctx) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(task)
  writeQueues.set(ctx, current.catch(() => {}))
  return current
}

export async function saveConfig(ctx, headers, body, options = {}) {
  return enqueueWrite(ctx, () => saveConfigLocked(ctx, headers, body, options))
}

async function prepareSavePlan(ctx, headers, body, { remoteAddress = '', forceCredentialRevision = false } = {}) {
  const { main, connection } = findEntries(ctx)
  if (main === undefined) throw new AdminError('找不到 easy-remote 配置行（插件未安装或未正确加载）', 404, 'missing-entry')
  const effective = entryConfig(main)
  const current = projectConfig(effective)
  if (isViaCloudflare(headers, current.publicHostname, remoteAddress)) {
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

  const apiTokenInput = readApiTokenInput(body)
  const clearApiToken = body.clearApiToken === true
  if (clearApiToken && apiTokenInput !== '') {
    throw new AdminError('不能同时设置和清除 Cloudflare API Token', 400, 'invalid-config')
  }
  if (clearApiToken) {
    const apiState = await getApiTokenState(ctx.credentials, { strict: true })
    if (!apiState.stored) {
      throw new AdminError('只有保存在 DSH Credentials 中的 Cloudflare API Token 才能在这里清除；当前来源无法在界面清除。', 400, 'api-token-not-stored')
    }
  }

  let tokenState
  try {
    tokenState = await getTokenState(ctx.credentials)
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
    })
  } catch (error) {
    throw new AdminError(errorMessage(error), 400, 'invalid-config')
  }
  if (normalized !== undefined) {
    // Store the canonical forms so the trusted-host check and the next page
    // load see exactly the hostname/issuer that verification will use.
    patch.publicHostname = normalized.publicHostname
    patch.teamDomain = normalized.issuer
  }
  if (normalized !== undefined && normalized.tunnelMode === 'token') {
    const available = tokenAction === 'set' ? true : tokenAction === 'clear' ? false : tokenState.tokenConfigured
    if (!available) {
      const message = tokenAction === 'clear'
        ? '当前已启用 token 模式的远程访问，不能清除 Tunnel Token。请先取消勾选「启用远程访问」并保存，再清除已保存的 Tunnel Token；清除不会修改其它配置。'
        : 'Tunnel Token 不可用：请在设置页填写并保存 Tunnel Token。'
      throw new AdminError(message, 400, 'token-missing')
    }
  }

  let oldStoredToken
  if (tokenAction !== 'none' && tokenState.tokenSource === 'stored') {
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
  const connectionRaw = needTrust ? rawConfig(connection) : undefined
  const oldTrustedHostsPresent = connectionRaw !== undefined && Object.hasOwn(connectionRaw, 'trustedHosts')
  const oldTrustedHostsRaw = oldTrustedHostsPresent ? structuredClone(connectionRaw.trustedHosts) : undefined
  const mainConfigBefore = main.fiber?.config
  return {
    main,
    connection,
    patch,
    tokenAction,
    tunnelToken,
    oldStoredToken,
    trustedBefore,
    needTrust,
    oldTrustedHostsPresent,
    oldTrustedHostsRaw,
    clearApiToken,
    apiToken: apiTokenInput,
    mainConfigBefore,
    forceCredentialRevision,
  }
}

async function executeSavePlan(ctx, plan) {
  const {
    main,
    connection,
    patch,
    tokenAction,
    tunnelToken,
    oldStoredToken,
    trustedBefore,
    needTrust,
    oldTrustedHostsPresent,
    oldTrustedHostsRaw,
    mainConfigBefore,
    forceCredentialRevision,
  } = plan
  let credentialChanged = false
  let connectionChanged = false
  try {
    if (tokenAction === 'set') {
      try {
        await ctx.credentials.set(TUNNEL_TOKEN_REF, tunnelToken)
      } catch (error) {
        throw new AdminError(`保存 Tunnel Token 到 DSH Credentials 失败：${errorMessage(error)}`, 500, 'credentials-error')
      }
      credentialChanged = true
    } else if (tokenAction === 'clear') {
      try {
        await ctx.credentials.unset(TUNNEL_TOKEN_REF)
      } catch (error) {
        throw new AdminError(`从 DSH Credentials 清除 Tunnel Token 失败：${errorMessage(error)}`, 500, 'credentials-error')
      }
      credentialChanged = true
    }
    if (needTrust) {
      let appended = false
      await ctx.configEditor.edit(connection, (currentConnection) => {
        const base = Array.isArray(currentConnection?.trustedHosts)
          ? currentConnection.trustedHosts
          : trustedBefore
        if (base.includes(patch.publicHostname)) return currentConnection
        appended = true
        return {
          ...currentConnection,
          trustedHosts: [...base, patch.publicHostname],
        }
      })
      connectionChanged = appended
    }
    const finalPatch = { ...patch }
    if (tokenAction !== 'none' || forceCredentialRevision) finalPatch.credentialRevision = randomUUID()
    await ctx.configEditor.editRow(main, (currentMain) => ({ ...currentMain, ...finalPatch }))
  } catch (error) {
    const rollbackErrors = []
    if (connectionChanged) {
      try {
        await ctx.configEditor.edit(connection, (currentConnection) => {
          const next = { ...currentConnection }
          if (!oldTrustedHostsPresent) {
            delete next.trustedHosts
          } else if (!Array.isArray(oldTrustedHostsRaw)) {
            next.trustedHosts = structuredClone(oldTrustedHostsRaw)
          } else {
            const existing = Array.isArray(currentConnection?.trustedHosts) ? currentConnection.trustedHosts : []
            next.trustedHosts = existing.filter((entry) => entry !== patch.publicHostname)
          }
          return next
        })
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
      // DSH's rejected editRow reconciles the prior patches again. If that
      // rollback (or a connection rollback) restarted the active main plugin,
      // it may hold the new token; reload once after restoring credentials. A
      // schema-rejected edit never touched the fiber's raw config, so it does
      // not need a second activation attempt (which could mask a clean 400
      // with a redundant reload failure).
      const currentMain = findEntries(ctx).main
      const mayHoldNewToken = connectionChanged
        || (currentMain !== undefined && currentMain.fiber?.config !== mainConfigBefore)
      if (mayHoldNewToken && currentMain?.fiber?.state === FIBER_STATE_ACTIVE) {
        try {
          await ctx.configEditor.editRow(currentMain, (config) => ({ ...config, credentialRevision: randomUUID() }))
        } catch (rollbackError) {
          rollbackErrors.push(`reload: ${errorMessage(rollbackError)}`)
        }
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
    const systemError = typeof error?.code === 'string' && /^(?:E[A-Z0-9]+|ERR_[A-Z0-9_]+)$/.test(error.code)
    throw new AdminError(errorMessage(error), systemError ? 500 : 400, 'save-failed')
  }
}

async function describeStateAfterWrite(ctx, headers, remoteAddress = '') {
  try {
    return await describeState(ctx, headers, remoteAddress, { strictApiToken: true })
  } catch (error) {
    throw new AdminError(
      '远程访问配置已保存，但读取最新状态失败。请刷新页面确认已保存状态。',
      500,
      'state-read-failed',
      { partial: true, partialDetails: [`state: ${errorMessage(error)}`] },
    )
  }
}

async function saveConfigLocked(ctx, headers, body, { readState = true, remoteAddress = '', forceCredentialRevision = false } = {}) {
  const plan = await prepareSavePlan(ctx, headers, body, { remoteAddress, forceCredentialRevision })
  return persistSavePlan(ctx, headers, plan, { readState, remoteAddress })
}

async function persistSavePlan(ctx, headers, plan, { readState = true, remoteAddress = '' } = {}) {
  const apiToken = plan.apiToken
  await executeSavePlan(ctx, plan)
  if (plan.clearApiToken) {
    try {
      await ctx.credentials.unset(CLOUDFLARE_API_TOKEN_REF)
    } catch (error) {
      throw new AdminError(
        `远程访问配置已保存，但 Cloudflare API Token 未能从 DSH Credentials 清除：${errorMessage(error)}。`,
        500,
        'api-token-clear-failed',
        { partial: true, partialDetails: [`credentials: ${errorMessage(error)}`] },
      )
    }
  } else if (apiToken !== '') {
    try {
      await ctx.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiToken)
    } catch (error) {
      throw new AdminError(
        `远程访问配置已保存，但 Cloudflare API Token 未能保存到 DSH Credentials：${errorMessage(error)}。请重新粘贴 Token 后保存。`,
        500,
        'api-token-save-failed',
        { partial: true, partialDetails: [`credentials: ${errorMessage(error)}`] },
      )
    }
  }
  return readState ? describeStateAfterWrite(ctx, headers, remoteAddress) : undefined
}

function readApiTokenInput(body) {
  if (body.apiToken === undefined) return ''
  if (typeof body.apiToken !== 'string') throw new AdminError('apiToken 必须是字符串', 400, 'invalid-config')
  const value = body.apiToken.trim()
  if (body.apiToken !== '' && value === '') throw new AdminError('apiToken 不能只包含空白', 400, 'invalid-config')
  if (value === '') return ''
  return normalizeApiTokenForAdmin(value)
}

function normalizeApiTokenForAdmin(raw, { source = 'input' } = {}) {
  if (typeof raw === 'string' && raw.trim().length > MAX_API_TOKEN_LENGTH) {
    throw new AdminError(
      source === 'stored'
        ? '已保存的 Cloudflare API Token 无效（长度超过限制），请重新填写 Cloudflare API Token 覆盖保存。'
        : 'apiToken 过长',
      400,
      source === 'stored' ? 'invalid-token-format' : 'invalid-config',
    )
  }
  try {
    return normalizeCloudflareApiToken(raw)
  } catch (error) {
    if (error instanceof CloudflareApiError) {
      if (source === 'stored') {
        throw new AdminError(
          `已保存的 Cloudflare API Token 无效，请重新填写 Cloudflare API Token 覆盖保存：${error.message}`,
          400,
          error.code,
        )
      }
      throw new AdminError(error.message, 400, error.code)
    }
    throw error
  }
}

async function resolveCloudflareApiToken(ctx, input) {
  const provided = typeof input === 'string' ? input.trim() : ''
  if (provided !== '') return normalizeApiTokenForAdmin(provided)
  try {
    const hit = await ctx.credentials.resolve(CLOUDFLARE_API_TOKEN_REF)
    const stored = typeof hit?.value === 'string' ? hit.value.trim() : ''
    if (stored !== '') return normalizeApiTokenForAdmin(stored, { source: 'stored' })
  } catch (error) {
    if (error instanceof AdminError) throw error
    throw new AdminError(`读取 DSH Credentials 中的 Cloudflare API Token 失败：${errorMessage(error)}`, 500, 'credentials-error')
  }
  throw new AdminError('请填写 Cloudflare API Token。', 400, 'api-token-missing')
}

/**
 * One-click setup: use a Cloudflare API token to find-or-create the Access
 * application/policy, tunnel, ingress rule and DNS record, then save the
 * resulting plugin config through the normal validated save path.
 * @param ctx - admin plugin Context.
 * @param headers - request headers (remote-save guard).
 * @param body - { config, apiToken? }.
 */
/**
 * Serialize provisioning per admin instance so two tabs cannot race the
 * find-or-create Cloudflare calls for the same hostname.
 */
export async function provisionFromUi(ctx, headers, body, options = {}) {
  return enqueueWrite(ctx, () => provisionFromUiLocked(ctx, headers, body, options))
}

async function provisionFromUiLocked(ctx, headers, body, options = {}) {
  const { main } = findEntries(ctx)
  if (main === undefined) throw new AdminError('找不到 easy-remote 配置行（插件未安装或未正确加载）', 404, 'missing-entry')
  const current = projectConfig(entryConfig(main))
  const remoteAddress = typeof options.remoteAddress === 'string' ? options.remoteAddress : ''
  if (isViaCloudflare(headers, current.publicHostname, remoteAddress)) {
    throw new AdminError('正在经 Cloudflare 公网访问：保存会重启隧道并断开当前连接，此处只读。请在本机 DSH 页面（localOrigin）的 Plugins 配置页修改并保存。', 403, 'remote-save-disabled')
  }
  if (!isRecord(body)) throw new AdminError('请求体必须是 JSON 对象', 400, 'invalid-json')
  const patch = sanitizeUiConfig(body.config)
  const apiTokenInput = readApiTokenInput(body)
  const apiToken = await resolveCloudflareApiToken(ctx, apiTokenInput)
  let hostname = patch.publicHostname.trim()
  if (hostname === '') {
    try {
      const zones = await createCloudflareClient({ token: apiToken, ...options }).listZones()
      if (zones.length === 1) {
        hostname = `dsh.${zones[0].name.toLowerCase()}`
      } else if (zones.length === 0) {
        throw new CloudflareApiError(
          '没有找到可用的 Cloudflare Zone。请确认 Token 具有 Zone Read 权限，且资源范围包含目标域名。',
          { code: 'zone-not-found' },
        )
      } else {
        throw new CloudflareApiError(
          `检测到多个 Cloudflare Zone（${zones.map((zone) => zone.name).join('、')}）。请在「公网主机名」里填一个，例如 dsh.${zones[0].name}。`,
          { code: 'zone-ambiguous' },
        )
      }
    } catch (error) {
      if (error instanceof CloudflareApiError) throw new AdminError(error.message, 502, error.code)
      throw error
    }
  }
  try {
    hostname = normalizePublicHostname(hostname)
  } catch (error) {
    throw new AdminError(errorMessage(error), 400, 'invalid-config')
  }
  try {
    // Validate the form, trustedHosts availability and the save preconditions
    // before any Cloudflare resource is created. The real values arrive after
    // provisioning and go through saveConfig again.
    await prepareSavePlan(ctx, headers, {
      config: {
        ...patch,
        enabled: true,
        publicHostname: hostname,
        teamDomain: 'https://preflight.cloudflareaccess.com',
        audience: 'preflight',
        tunnelMode: 'token',
      },
      tunnelToken: 'preflight-token',
    }, { remoteAddress })
  } catch (error) {
    if (error instanceof AdminError) throw error
    throw new AdminError(errorMessage(error), 400, 'invalid-config')
  }
  const apiTokenRollback = apiTokenInput !== '' ? await snapshotStoredApiToken(ctx) : undefined
  let provisioned
  try {
    provisioned = await provisionCloudflare({
      token: apiToken,
      hostname,
      service: ctx.webServer.getOrigin(),
      identities: patch.allowedIdentities,
      ...options,
      lockDir: resolveSharedStateDir(),
    })
  } catch (error) {
    if (error instanceof CloudflareApiError) {
      throw new AdminError(error.message, error.code === 'unsupported-identity' ? 400 : 502, error.code)
    }
    throw error
  }
  const nextConfig = {
    ...patch,
    enabled: true,
    publicHostname: hostname,
    teamDomain: provisioned.teamDomain,
    audience: provisioned.audience,
    tunnelMode: 'token',
  }
  const savePlan = await prepareSavePlan(ctx, headers, {
    config: nextConfig,
    tunnelToken: provisioned.tunnelToken,
  }, { remoteAddress })
  // Persist a pasted API token before the main config save triggers a plugin
  // reload, so the reloaded plugin can sync Tunnel ingress with it. A token
  // resolved from the environment or DSH Credentials is never copied to disk.
  // null means no write was attempted; true/false reflects the write result.
  let apiTokenSaved = null
  if (apiTokenInput !== '') {
    apiTokenSaved = false
    try {
      await ctx.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiToken)
      apiTokenSaved = true
    } catch (error) {
      ctx.logger?.warn?.('easy-remote: 保存 Cloudflare API Token 失败', error)
    }
  }
  try {
    await persistSavePlan(ctx, headers, savePlan, { readState: false, remoteAddress })
  } catch (error) {
    if (apiTokenSaved === true) {
      try {
        if (apiTokenRollback.stored) await ctx.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiTokenRollback.value)
        else await ctx.credentials.unset(CLOUDFLARE_API_TOKEN_REF)
      } catch (rollbackError) {
        const details = [
          ...(error instanceof AdminError && Array.isArray(error.partialDetails) ? error.partialDetails : [errorMessage(error)]),
          `credentials: ${errorMessage(rollbackError)}`,
        ]
        throw new AdminError(
          `保存失败，且 Cloudflare API Token 未能恢复：${errorMessage(error)}；${errorMessage(rollbackError)}`,
          500,
          'partial-save',
          { partial: true, partialDetails: details },
        )
      }
    }
    throw error
  }
  const state = await describeStateAfterWrite(ctx, headers, remoteAddress)
  return {
    ...state,
    provision: {
      accessAppCreated: provisioned.accessAppCreated,
      accessAppReused: provisioned.accessAppReused,
      accessPoliciesUnchanged: provisioned.accessPoliciesUnchanged === true,
      tunnelCreated: provisioned.tunnelCreated,
      dnsRecordCreated: provisioned.dnsRecordCreated,
      dnsRecordUpdated: provisioned.dnsRecordUpdated,
      ownerEmail: provisioned.ownerEmail,
      apiTokenSaved,
    },
  }
}

/**
 * Disable remote access and optionally remove this hostname's Cloudflare
 * resources first. By default cloud resources are kept and only local stored
 * credentials are cleared.
 * @param ctx - admin plugin Context.
 * @param headers - request headers (remote-save guard).
 * @param body - { deleteCloudflareResources?, apiToken? }.
 */
export async function cleanupFromUi(ctx, headers, body, options = {}) {
  return enqueueWrite(ctx, () => cleanupFromUiLocked(ctx, headers, body, options))
}

async function cleanupFromUiLocked(ctx, headers, body, options = {}) {
  const { main } = findEntries(ctx)
  if (main === undefined) throw new AdminError('找不到 easy-remote 配置行（插件未安装或未正确加载）', 404, 'missing-entry')
  const current = projectConfig(entryConfig(main))
  const remoteAddress = typeof options.remoteAddress === 'string' ? options.remoteAddress : ''
  if (isViaCloudflare(headers, current.publicHostname, remoteAddress)) {
    throw new AdminError('正在经 Cloudflare 公网访问：保存会重启隧道并断开当前连接，此处只读。请在本机 DSH 页面（localOrigin）的 Plugins 配置页修改并保存。', 403, 'remote-save-disabled')
  }
  if (!isRecord(body)) throw new AdminError('请求体必须是 JSON 对象', 400, 'invalid-json')
  if (body.deleteCloudflareResources !== undefined && typeof body.deleteCloudflareResources !== 'boolean') {
    throw new AdminError('deleteCloudflareResources 必须是布尔值', 400, 'invalid-config')
  }
  const deleteCloudflareResources = body.deleteCloudflareResources === true

  let hostname
  let apiToken
  if (deleteCloudflareResources) {
    if (body.apiToken !== undefined && typeof body.apiToken !== 'string') {
      throw new AdminError('apiToken 必须是字符串', 400, 'invalid-config')
    }
    try {
      hostname = normalizePublicHostname(current.publicHostname)
    } catch (error) {
      throw new AdminError(errorMessage(error), 400, 'invalid-config')
    }
    apiToken = await resolveCloudflareApiToken(ctx, body.apiToken)
  }
  const tokenState = await getTokenState(ctx.credentials)
  const apiTokenState = await getApiTokenState(ctx.credentials, { strict: true })

  let cleanupResult
  if (deleteCloudflareResources) {
    cleanupResult = await cleanupCloudflare({
      token: apiToken,
      hostname,
      ...options,
      lockDir: resolveSharedStateDir(),
    })
  }

  const saveBody = { config: { ...current, enabled: false } }
  if (tokenState.tokenSource === 'stored') saveBody.clearTunnelToken = true
  const cloudCleanupFailed = deleteCloudflareResources
    && cleanupResult !== undefined
    && cleanupResult.errors.length > 0
  if (apiTokenState.stored && !cloudCleanupFailed) saveBody.clearApiToken = true
  await saveConfigLocked(ctx, headers, saveBody, {
    readState: false,
    remoteAddress,
    forceCredentialRevision: true,
  })
  const state = await describeStateAfterWrite(ctx, headers, remoteAddress)
  return {
    ...state,
    cleanup: {
      cloudResourcesDeleted: deleteCloudflareResources
        && cleanupResult !== undefined
        && cleanupResult.errors.length === 0,
      ...(cleanupResult ?? {}),
    },
  }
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
      if (sub === '/provision') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method-not-allowed', error: '只支持 POST' }, { allow: 'POST' })
          return
        }
        const body = await readJsonBody(req)
        sendJson(res, 200, await provisionFromUi(ctx, req.headers, body, { remoteAddress: req.socket?.remoteAddress }))
        return
      }
      if (sub === '/cleanup') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method-not-allowed', error: '只支持 POST' }, { allow: 'POST' })
          return
        }
        const body = await readJsonBody(req)
        sendJson(res, 200, await cleanupFromUi(ctx, req.headers, body, { remoteAddress: req.socket?.remoteAddress }))
        return
      }
      sendJson(res, 404, { ok: false, code: 'not-found', error: '未找到该接口' })
      return
    }
    if (req.method === 'GET') {
      sendJson(res, 200, await describeState(ctx, req.headers, req.socket?.remoteAddress))
      return
    }
    if (req.method === 'POST') {
      const body = await readJsonBody(req)
      sendJson(res, 200, await saveConfig(ctx, req.headers, body, { remoteAddress: req.socket?.remoteAddress }))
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
      const closeConnection = error.code === 'body-too-large'
      if (closeConnection && typeof res.once === 'function') {
        if (res.writableFinished === true) req.destroy?.()
        else res.once('finish', () => req.destroy?.())
      }
      sendJson(res, error.statusCode, payload, closeConnection ? { connection: 'close' } : undefined)
      return
    }
    ctx.logger?.warn?.('easy-remote: 配置接口内部错误', error)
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
  }), 'easy-remote: admin api')
}
