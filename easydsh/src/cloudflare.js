/**
 * Cloudflare API automation for the optional one-click setup.
 *
 * One scoped API token resolves the zone/account, reads the Zero Trust team
 * domain, creates (or reuses) a self-hosted Access application with an Allow
 * policy, a Cloudflare Tunnel with a published application route, and its
 * CNAME. Secrets stay in memory here; callers own persistence and logging.
 */
import { normalizeIssuer } from './jwt.js'
import { normalizePublicHostname } from './config.js'

export { normalizePublicHostname }

export const DEFAULT_CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4'
const DEFAULT_TIMEOUT_MS = 15_000
const PROVISION_TIMEOUT_MS = 300_000
const CLEANUP_TIMEOUT_MS = 180_000
export const INGRESS_SYNC_TIMEOUT_MS = 180_000
export const DISPLAY_NAME = 'EasyDSH'
/** Cloudflare names used by the pre-split plugin; recognized only for migration. */
export const LEGACY_DISPLAY_NAMES = Object.freeze(['DSH-Remote'])
export const SHARED_TUNNEL_NAME = 'easydsh'
export const LEGACY_SHARED_TUNNEL_NAMES = Object.freeze(['dsh-remote'])
const PAGE_SIZE = 100
const MAX_PAGES = 20 // shortcut: 2,000 entries per collection; revisit if accounts grow larger
const ACCESS_SESSION_DURATION = '720h'

function createBudget(totalMs, externalSignal) {
  const effectiveSignal = externalSignal === undefined
    ? AbortSignal.timeout(totalMs)
    : AbortSignal.any([externalSignal, AbortSignal.timeout(totalMs)])
  return { externalSignal, effectiveSignal }
}

/** Serialize all Cloudflare writes inside this DSH process. */
let writeQueue = Promise.resolve()
function withCloudflareQueue(task) {
  const run = writeQueue.then(task, task)
  writeQueue = run.then(() => undefined, () => undefined)
  return run
}


class PutFailure extends Error {
  constructor(cause) {
    super(cause instanceof Error ? cause.message : 'Cloudflare ingress 写入失败')
    this.cause = cause
  }
}

async function updateTunnelConfiguration({ api, accountId, tunnelId, buildNext, budget, onBeforeWrite }) {
  const attempt = async () => {
    const current = await api.getTunnelConfiguration(accountId, tunnelId)
    const next = buildNext(current)
    if (next === undefined) return 'unchanged'
    if (budget.externalSignal?.aborted === true) {
      throw new CloudflareApiError(`Cloudflare API 请求已取消（PUT configurations ${tunnelId}）。`, { code: 'aborted' })
    }
    if (typeof onBeforeWrite === 'function') onBeforeWrite()
    try {
      await api.putTunnelConfiguration(accountId, tunnelId, next)
    } catch (error) {
      throw new PutFailure(error)
    }
    return 'updated'
  }
  for (let attemptIndex = 0; ; attemptIndex += 1) {
    try {
      return await attempt()
    } catch (error) {
      if (!(error instanceof PutFailure)) throw error
      const cause = error.cause
      if (!(cause instanceof CloudflareApiError) || cause.code === 'permission' || cause.code === 'aborted') {
        throw cause
      }
      if (cause.code === 'timeout' && (budget.externalSignal?.aborted === true || budget.effectiveSignal?.aborted === true)) throw cause
      if (attemptIndex >= 1) throw cause
    }
  }
}

function isNotFound(error) {
  return error instanceof CloudflareApiError && error.status === 404
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function hasNextPage(payload, itemCount, page) {
  const total = payload?.result_info?.total_pages
  if (typeof total === 'number' && Number.isFinite(total)) {
    if (page >= total) return false
  } else if (itemCount < PAGE_SIZE) {
    return false
  }
  if (page >= MAX_PAGES) {
    throw new CloudflareApiError(`Cloudflare 分页结果超过 ${MAX_PAGES} 页上限，无法确认完整集合。`, { code: 'pagination-truncated' })
  }
  return true
}

export class CloudflareApiError extends Error {
  constructor(message, { code = 'cloudflare-api-error', status } = {}) {
    super(message)
    this.name = 'CloudflareApiError'
    this.code = code
    this.status = status
  }
}

// Format characters are invisible in the input but still turn the
// Authorization header into something Cloudflare rejects with 6003.
const INVISIBLE_TOKEN_CHARS = /[\p{Cf}\u034F\u180E]/gu
const SAFE_TOKEN_CHARS = /^[A-Za-z0-9_-]+$/

/**
 * Normalize a pasted API token and enforce Cloudflare's token alphabet.
 * This also keeps quotes, spaces and control characters out of HTTP headers.
 * @param {unknown} raw - token supplied by the form or stored in the credential store.
 * @returns {string} token safe for `Authorization: Bearer ...`.
 */
export function normalizeCloudflareApiToken(raw) {
  if (typeof raw !== 'string') {
    throw new CloudflareApiError('请填写 Cloudflare API Token。', { code: 'missing-token' })
  }
  const trimmed = raw.trim()
  if (trimmed === '') {
    throw new CloudflareApiError('请填写 Cloudflare API Token。', { code: 'missing-token' })
  }
  const value = trimmed.replace(INVISIBLE_TOKEN_CHARS, '').trim()
  if (value === '') {
    throw new CloudflareApiError(
      'Cloudflare API Token 不能只包含不可见字符。请从 Cloudflare 控制台重新复制完整 Token。',
      { code: 'invalid-token-format' },
    )
  }
  if (!SAFE_TOKEN_CHARS.test(value)) {
    throw new CloudflareApiError(
      'Cloudflare API Token 格式不正确：只能包含字母、数字、下划线和连字符，不能带空格、引号、Bearer 前缀或其他符号。请从 Cloudflare 控制台重新完整复制 Token。',
      { code: 'invalid-token-format' },
    )
  }
  const lower = value.toLowerCase()
  if (lower.startsWith('cfat_')) {
    throw new CloudflareApiError(
      '检测到 Account API Token（cfat_）；EasyDSH 需要使用 User API Token。请到 Cloudflare 的 My Profile → API Tokens 创建，或改用 cfut_ 开头的用户 Token。',
      { code: 'unsupported-token-type' },
    )
  }
  if (lower.startsWith('cfoat_')) {
    throw new CloudflareApiError(
      '检测到 Wrangler OAuth Token（cfoat_），它不是 Cloudflare API Token。请到 Cloudflare 的 My Profile → API Tokens 创建 User API Token。',
      { code: 'unsupported-token-type' },
    )
  }
  if (lower.startsWith('cfk_')) {
    throw new CloudflareApiError(
      '检测到 Global API Key（cfk_），请不要用它代替 API Token。请到 Cloudflare 的 My Profile → API Tokens 创建所需权限的 User API Token。',
      { code: 'unsupported-token-type' },
    )
  }
  return value
}

/**
 * Create a small Cloudflare API v4 client bound to one token.
 * @param options - token, optional display/resource names, fetch implementation / base URL / per-request timeout / overall abort signal.
 */
export function createCloudflareClient({
  token,
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_CLOUDFLARE_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  displayName = 'EasyDSH',
}) {
  const bearer = normalizeCloudflareApiToken(token)
  const base = apiBase.replace(/\/+$/, '')

  async function request(method, path, body) {
    const retryable = method === 'GET' || method === 'HEAD'
    const maxAttempts = retryable ? 3 : 1
    const retryableStatus = (status) => status === 429 || status === 502 || status === 503 || status === 504
    const abortedError = () => {
      if (signal?.aborted === true && signal.reason?.name !== 'TimeoutError') {
        return new CloudflareApiError(`Cloudflare API 请求已取消（${method} ${path}）。`, { code: 'aborted' })
      }
      return new CloudflareApiError(`Cloudflare API 请求超时（${method} ${path}）。`, { code: 'timeout' })
    }
    for (let attempt = 1; ; attempt += 1) {
      if (signal?.aborted === true) throw abortedError()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      const requestSignal = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal])
      let response
      let payload
      try {
        response = await fetchImpl(`${base}${path}`, {
          method,
          redirect: 'error',
          headers: {
            authorization: `Bearer ${bearer}`,
            accept: 'application/json',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: requestSignal,
        })
        try {
          payload = await response.json()
        } catch {
          if (controller.signal.aborted || signal?.aborted === true) throw abortedError()
          payload = undefined
        }
      } catch (error) {
        if (error instanceof CloudflareApiError) throw error
        if (controller.signal.aborted || signal?.aborted === true) throw abortedError()
        const reason = error instanceof Error ? error.message : String(error)
        throw new CloudflareApiError(`无法连接 Cloudflare API：${reason}`, { code: 'network' })
      } finally {
        clearTimeout(timer)
      }

      if (!response.ok || payload?.success !== true) {
        if (attempt < maxAttempts && retryableStatus(response.status)) {
          const rawRetryAfter = response.headers?.get?.('retry-after')?.trim() ?? ''
          const retryAfter = rawRetryAfter === '' ? Number.NaN : Number(rawRetryAfter)
          const waitMs = Number.isFinite(retryAfter) && retryAfter >= 0
            ? Math.min(retryAfter * 1000, 5000)
            : 150 * 2 ** (attempt - 1)
          try {
            await waitForRetry(waitMs, signal)
          } catch {
            throw abortedError()
          }
          continue
        }
        const details = Array.isArray(payload?.errors)
          ? payload.errors
            .map((item) => {
              if (item === null || typeof item !== 'object') return ''
              const message = typeof item.message === 'string' ? item.message : ''
              return message === '' ? '' : item.code === undefined ? message : `${message}（${item.code}）`
            })
            .filter(Boolean)
            .join('；')
          : ''
        const hint = response.status === 401 || response.status === 403
          ? ' 请确认 API Token 完整有效，且具有所需权限与账户/域名范围。'
          : ''
        throw new CloudflareApiError(
          `Cloudflare API 请求失败（${method} ${path}，HTTP ${response.status}）${details === '' ? '' : `：${details}`}${hint}`,
          { code: response.status === 401 || response.status === 403 ? 'permission' : 'api-error', status: response.status },
        )
      }
      return payload
    }
  }

  async function verifyToken() {
    const payload = await request('GET', '/user/tokens/verify')
    if (payload.result?.status !== 'active') {
      throw new CloudflareApiError('Cloudflare API Token 未处于 active 状态。', { code: 'token-inactive' })
    }
    return payload.result
  }

  async function currentUserEmail() {
    const payload = await request('GET', '/user')
    const email = typeof payload.result?.email === 'string' ? payload.result.email.trim() : ''
    if (email === '' || !email.includes('@')) {
      throw new CloudflareApiError(
        '无法读取当前账号邮箱（需要 User Details Read 权限）。请给 Cloudflare API Token 增加该权限后重试。',
        { code: 'email-unavailable' },
      )
    }
    return email
  }

  async function resolveZone(hostname) {
    const labels = hostname.split('.')
    for (let index = 0; index < labels.length - 1; index += 1) {
      const candidate = labels.slice(index).join('.')
      const zones = []
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const payload = await request('GET', `/zones?name=${encodeURIComponent(candidate)}&per_page=${PAGE_SIZE}&page=${page}`)
        const items = Array.isArray(payload.result) ? payload.result : []
        zones.push(...items)
        if (!hasNextPage(payload, items.length, page)) break
      }
      const matches = zones.filter((item) => typeof item?.name === 'string'
        && item.name.toLowerCase().replace(/\.$/, '') === candidate)
      if (matches.length === 0) continue
      const active = matches.filter((item) => item.status === undefined || item.status === 'active')
      if (active.length === 0) {
        throw new CloudflareApiError(
          `域名 ${matches[0].name ?? candidate} 尚未在 Cloudflare 激活（当前状态：${matches[0].status}）。请先按《前置准备手册》完成 DNS 接入并等待 Active。`,
          { code: 'zone-inactive' },
        )
      }
      const unique = [...new Map(active.map((item) => [item.id, item])).values()]
      if (unique.length > 1) {
        throw new CloudflareApiError(
          `域名 ${candidate} 匹配到多个 Cloudflare Zone（${unique.map((item) => `${item.name ?? item.id}@${item.account?.id ?? '?'}`).join('、')}）。请使用只包含目标账号的 API Token。`,
          { code: 'zone-ambiguous' },
        )
      }
      const zone = unique[0]
      if (typeof zone.id !== 'string' || typeof zone.account?.id !== 'string') {
        throw new CloudflareApiError('Cloudflare Zone 响应缺少 zone.id 或 zone.account.id。', { code: 'invalid-response' })
      }
      return { zoneId: zone.id, zoneName: zone.name ?? candidate, accountId: zone.account.id }
    }
    throw new CloudflareApiError(
      `没有找到 ${hostname} 所在的 Cloudflare Zone。请确认域名已托管在 Cloudflare，且 Token 具有 Zone Read 权限。`,
      { code: 'zone-not-found' },
    )
  }

  async function listZones() {
    const zones = []
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request('GET', `/zones?status=active&per_page=${PAGE_SIZE}&page=${page}`)
      const items = Array.isArray(payload.result) ? payload.result : []
      for (const zone of items) {
        if (typeof zone?.name === 'string' && zone.name !== '') zones.push(zone)
      }
      if (!hasNextPage(payload, items.length, page)) break
    }
    return zones
  }

  async function getOrganization(accountId) {
    const payload = await request('GET', `/accounts/${encodeURIComponent(accountId)}/access/organizations`)
    const authDomain = typeof payload.result?.auth_domain === 'string' ? payload.result.auth_domain.trim() : ''
    if (authDomain === '') {
      throw new CloudflareApiError(
        'Cloudflare 账号还没有返回团队域 auth_domain。请先在 Zero Trust 中完成初始化，并确认 Token 具有 Access: Organizations, Identity Providers, and Groups Read 权限。',
        { code: 'team-domain-unavailable' },
      )
    }
    return normalizeIssuer(authDomain)
  }

  async function findAccessApplication(accountId, hostname) {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        'GET',
        `/accounts/${encodeURIComponent(accountId)}/access/apps?domain=${encodeURIComponent(hostname)}&per_page=${PAGE_SIZE}&page=${page}`,
      )
      const apps = Array.isArray(payload.result) ? payload.result : []
      const found = apps.find((app) => coversHostname(app, hostname))
      if (found !== undefined) {
        if (found.type !== 'self_hosted') {
          throw new CloudflareApiError(
            `已找到 Access 应用 ${hostname}，但其类型为 ${String(found.type ?? '未知')}，不是 self_hosted。请在 Cloudflare 控制台移除或改名该应用后重试。`,
            { code: 'access-app-type-mismatch' },
          )
        }
        return found
      }
      if (!hasNextPage(payload, apps.length, page)) return undefined
    }
    return undefined
  }

  async function listAccessApplications(accountId, hostname) {
    const found = []
    const seen = new Set()
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        'GET',
        `/accounts/${encodeURIComponent(accountId)}/access/apps?domain=${encodeURIComponent(hostname)}&per_page=${PAGE_SIZE}&page=${page}`,
      )
      const apps = Array.isArray(payload.result) ? payload.result : []
      for (const app of apps) {
        if (!targetsHostname(app, hostname)) continue
        const key = typeof app?.id === 'string' ? `id:${app.id}` : undefined
        if (key !== undefined) {
          if (seen.has(key)) continue
          seen.add(key)
        }
        found.push(app)
      }
      if (!hasNextPage(payload, apps.length, page)) break
    }
    return found
  }


  async function createAccessApplication(accountId, hostname, include) {
    const payload = await request('POST', `/accounts/${encodeURIComponent(accountId)}/access/apps`, {
      name: `${displayName} ${hostname}`,
      domain: hostname,
      type: 'self_hosted',
      session_duration: ACCESS_SESSION_DURATION,
      app_launcher_visible: false,
      http_only_cookie_attribute: true,
      policies: [{
        name: `${displayName} allow`,
        decision: 'allow',
        precedence: 1,
        include,
      }],
    })
    const app = payload.result
    if (typeof app?.aud !== 'string' || app.aud === '') {
      throw new CloudflareApiError('Cloudflare 创建 Access 应用后没有返回 AUD。', { code: 'invalid-response' })
    }
    return app
  }

  async function deleteAccessApplication(accountId, appId) {
    return request('DELETE', `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}`)
  }

  async function listAccessPolicies(accountId, appId) {
    const policies = []
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        'GET',
        `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}/policies?per_page=${PAGE_SIZE}&page=${page}`,
      )
      const items = Array.isArray(payload.result) ? payload.result : []
      policies.push(...items)
      if (!hasNextPage(payload, items.length, page)) break
    }
    return policies
  }

  async function updateAccessPolicy(accountId, appId, policyId, body) {
    const payload = await request(
      'PUT',
      `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}/policies/${encodeURIComponent(policyId)}`,
      body,
    )
    return payload.result
  }

  async function findTunnel(accountId, tunnelName) {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        'GET',
        `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?name=${encodeURIComponent(tunnelName)}&is_deleted=false&per_page=${PAGE_SIZE}&page=${page}`,
      )
      const tunnels = Array.isArray(payload.result) ? payload.result : []
      const found = tunnels.find((tunnel) => tunnel?.name === tunnelName)
      if (found !== undefined) {
        if (found.config_src !== 'cloudflare') {
          throw new CloudflareApiError(
            `已找到 Tunnel ${tunnelName}，但它由本地配置文件管理（config_src=${String(found.config_src ?? '未知')}），无法通过 API 写入 ingress。请改用其他主机名或先在 Cloudflare 转换该 Tunnel。`,
            { code: 'tunnel-config-source-mismatch' },
          )
        }
        if (typeof found.id !== 'string' || found.id.trim() === '') {
          throw new CloudflareApiError('Cloudflare 返回了缺失或无效的 Tunnel ID。', { code: 'invalid-response' })
        }
        return found
      }
      if (!hasNextPage(payload, tunnels.length, page)) return undefined
    }
    return undefined
  }

  async function createTunnel(accountId, tunnelName) {
    const payload = await request('POST', `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel`, {
      name: tunnelName,
      config_src: 'cloudflare',
    })
    const tunnel = payload.result
    if (typeof tunnel?.id !== 'string' || tunnel.id === '') {
      throw new CloudflareApiError('Cloudflare 创建 Tunnel 后没有返回 id。', { code: 'invalid-response' })
    }
    return tunnel
  }

  async function getTunnelToken(accountId, tunnelId) {
    const payload = await request(
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/token`,
    )
    const value = typeof payload.result === 'string' ? payload.result.trim() : ''
    if (value === '') {
      throw new CloudflareApiError('Cloudflare 没有返回 Tunnel Token。', { code: 'invalid-response' })
    }
    return value
  }

  async function getTunnelConfiguration(accountId, tunnelId) {
    const payload = await request(
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
    )
    const config = payload.result?.config
    return config !== null && typeof config === 'object' && !Array.isArray(config) ? config : undefined
  }

  async function putTunnelConfiguration(accountId, tunnelId, config) {
    return request(
      'PUT',
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
      { config },
    )
  }

  async function listDnsRecords(zoneId, hostname) {
    const records = []
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        'GET',
        `/zones/${encodeURIComponent(zoneId)}/dns_records?name=${encodeURIComponent(hostname)}&per_page=${PAGE_SIZE}&page=${page}`,
      )
      const items = Array.isArray(payload.result) ? payload.result : []
      records.push(...items)
      if (!hasNextPage(payload, items.length, page)) break
    }
    return records
  }

  async function createDnsRecord(zoneId, hostname, target) {
    const payload = await request('POST', `/zones/${encodeURIComponent(zoneId)}/dns_records`, {
      type: 'CNAME',
      name: hostname,
      content: target,
      proxied: true,
      ttl: 1,
    })
    return payload.result
  }

  async function patchDnsRecord(zoneId, recordId, patch) {
    const payload = await request(
      'PATCH',
      `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
      patch,
    )
    return payload.result
  }

  async function deleteDnsRecord(zoneId, recordId) {
    return request(
      'DELETE',
      `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
    )
  }

  return {
    request,
    verifyToken,
    currentUserEmail,
    resolveZone,
    listZones,
    getOrganization,
    findAccessApplication,
    listAccessApplications,
    createAccessApplication,
    deleteAccessApplication,
    listAccessPolicies,
    updateAccessPolicy,
    findTunnel,
    createTunnel,
    getTunnelToken,
    getTunnelConfiguration,
    putTunnelConfiguration,
    listDnsRecords,
    createDnsRecord,
    patchDnsRecord,
    deleteDnsRecord,
  }
}

function waitForRetry(ms, signal) {
  if (signal === undefined) return new Promise((resolve) => setTimeout(resolve, ms))
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function normalizeHostnameCandidate(value) {
  const trimmed = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (trimmed === '' || trimmed.includes('\\')) return ''
  if (trimmed.includes('://')) {
    try {
      const url = new URL(trimmed)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
      if (url.port !== '' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') return ''
      const alternate = new URL(trimmed.replace(/^[a-z][a-z0-9+.-]*:/i, url.protocol === 'https:' ? 'http:' : 'https:'))
      if (alternate.port !== '') return ''
      if (url.pathname !== '/' && url.pathname !== '') return ''
      return url.hostname.toLowerCase().replace(/\.$/, '')
    } catch {
      return ''
    }
  }
  if (/[:?#]/.test(trimmed)) return ''
  return trimmed.replace(/\/+$/, '').replace(/\.$/, '')
}

function coversHostname(app, hostname) {
  const candidates = []
  if (typeof app?.domain === 'string') candidates.push(app.domain)
  if (Array.isArray(app?.destinations)) {
    for (const destination of app.destinations) {
      if (destination?.type === 'public' && typeof destination.uri === 'string') candidates.push(destination.uri)
    }
  }
  return candidates.some((value) => normalizeHostnameCandidate(value) === hostname)
}

// Looser than coversHostname: also surfaces shared/sub-path/malformed
// destinations on this host so cleanup can skip them instead of deleting.
function targetsHostname(app, hostname) {
  if (coversHostname(app, hostname)) return true
  if (Array.isArray(app?.destinations)) {
    for (const destination of app.destinations) {
      if (destination?.type !== 'public' || typeof destination.uri !== 'string') continue
      const parsed = parsePublicDestination(destination.uri)
      if (parsed !== undefined && parsed.hostname === hostname) return true
    }
  }
  if (typeof app?.domain === 'string') {
    const parsed = parsePublicDestination(app.domain)
    if (parsed !== undefined && parsed.hostname === hostname) return true
  }
  return false
}

function parsePublicDestination(uri) {
  if (typeof uri !== 'string') return undefined
  const trimmed = uri.trim().toLowerCase()
  if (trimmed === '' || trimmed.includes('\\')) return undefined
  if (trimmed.includes('://')) {
    try {
      const url = new URL(trimmed)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
      if (url.port !== '' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') return undefined
      const alternate = new URL(trimmed.replace(/^[a-z][a-z0-9+.-]*:/i, url.protocol === 'https:' ? 'http:' : 'https:'))
      if (alternate.port !== '') return undefined
      const hostname = url.hostname.toLowerCase().replace(/\.$/, '')
      if (hostname === '') return undefined
      return { hostname, path: url.pathname }
    } catch {
      return undefined
    }
  }
  if (/[:?#]/.test(trimmed)) return undefined
  const slash = trimmed.indexOf('/')
  const rawHostname = slash === -1 ? trimmed : trimmed.slice(0, slash)
  const path = slash === -1 ? '/' : `/${trimmed.slice(slash + 1)}`
  if (rawHostname === '' || /\s/.test(rawHostname) || rawHostname.includes('@')) return undefined
  if (rawHostname.startsWith('.') || rawHostname.includes('..') || /[^a-z0-9.-]/.test(rawHostname)) return undefined
  const hostname = rawHostname.replace(/\.+$/, '')
  if (hostname === '') return undefined
  return { hostname, path }
}

/**
 * Whether an Access application is unambiguously a single public destination
 * for exactly this hostname (no shared host, no sub-path rule, no conflicting
 * domain/destinations fields). Fail closed on any malformed shape.
 * @returns {'ok' | 'multi-destination' | 'ambiguous-destinations'}
 */
function checkSingleHostDestination(app, hostname) {
  const rawDomain = app?.domain
  let domainHost
  if (rawDomain !== undefined && rawDomain !== null) {
    if (typeof rawDomain !== 'string') return 'ambiguous-destinations'
    domainHost = normalizeHostnameCandidate(rawDomain)
    if (domainHost === '') return 'ambiguous-destinations'
  }
  if (app?.destinations !== undefined && app?.destinations !== null) {
    if (!Array.isArray(app.destinations)) return 'ambiguous-destinations'
    if (app.destinations.length > 1) return 'multi-destination'
    if (app.destinations.length === 1) {
      const destination = app.destinations[0]
      if (destination === null || typeof destination !== 'object' || Array.isArray(destination)) return 'ambiguous-destinations'
      if (destination.type !== 'public') return 'ambiguous-destinations'
      const parsed = parsePublicDestination(destination.uri)
      if (parsed === undefined) return 'ambiguous-destinations'
      if (domainHost !== undefined && domainHost !== parsed.hostname) return 'ambiguous-destinations'
      if (parsed.hostname !== hostname) return 'multi-destination'
      if (parsed.path !== '' && parsed.path !== '/') return 'multi-destination'
      return 'ok'
    }
  }
  if (domainHost === undefined) return 'ambiguous-destinations'
  if (domainHost !== hostname) return 'multi-destination'
  return 'ok'
}

function managedDisplayNames(displayName) {
  return [...new Set([displayName, ...LEGACY_DISPLAY_NAMES])]
}

function isManagedAccessAppSignature(app, hostname, displayName) {
  return app?.type === 'self_hosted'
    && typeof app?.name === 'string'
    && managedDisplayNames(displayName).some((name) => app.name === `${name} ${hostname}`)
    && checkSingleHostDestination(app, hostname) === 'ok'
}


/**
 * Translate the plugin's allowed-identity entries into Access Include rules.
 * @param identities - full emails and @domain entries.
 */
export function accessIncludeRules(identities) {
  const rules = []
  for (const raw of identities ?? []) {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (value === '') continue
    if (/^sub:/i.test(value)) {
      throw new CloudflareApiError(
        '自动创建的 Access 策略仅支持完整邮箱和 @域名，当前配置包含 sub: 项。',
        { code: 'unsupported-identity' },
      )
    }
    if (value.startsWith('@')) rules.push({ email_domain: { domain: value.slice(1) } })
    else rules.push({ email: { email: value } })
  }
  return rules
}

function accessRuleKey(rule) {
  if (rule?.email && typeof rule.email.email === 'string') {
    return `email:${rule.email.email.trim().toLowerCase()}`
  }
  if (rule?.email_domain && typeof rule.email_domain.domain === 'string') {
    return `email_domain:${rule.email_domain.domain.trim().toLowerCase()}`
  }
  return undefined
}

function accessRulesEqual(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false
  const leftKeys = left.map(accessRuleKey)
  const rightKeys = right.map(accessRuleKey)
  if (leftKeys.some((key) => key === undefined) || rightKeys.some((key) => key === undefined)) return false
  const uniqueLeft = new Set(leftKeys)
  const uniqueRight = new Set(rightKeys)
  if (uniqueLeft.size !== uniqueRight.size) return false
  for (const key of uniqueLeft) if (!uniqueRight.has(key)) return false
  return true
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isRecognizableAccessRule(rule) {
  if (!isPlainObject(rule)) return false
  const keys = Object.keys(rule)
  if (keys.length !== 1) return false
  if (keys[0] === 'email') {
    return isPlainObject(rule.email) && Object.keys(rule.email).length === 1
      && typeof rule.email.email === 'string' && rule.email.email.trim() !== ''
  }
  if (keys[0] === 'email_domain') {
    return isPlainObject(rule.email_domain) && Object.keys(rule.email_domain).length === 1
      && typeof rule.email_domain.domain === 'string' && rule.email_domain.domain.trim() !== ''
  }
  return false
}

const MANAGED_ACCESS_POLICY_KEYS = new Set([
  'id', 'name', 'decision', 'precedence', 'include', 'exclude', 'require', 'reusable', 'created_at', 'updated_at',
])

function isEmptyOrAbsentList(value) {
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0)
}

function isManagedAccessPolicy(policy, displayName) {
  if (!isPlainObject(policy)) return false
  for (const key of Reflect.ownKeys(policy)) {
    if (typeof key !== 'string' || !MANAGED_ACCESS_POLICY_KEYS.has(key)) return false
  }
  if (policy.decision !== 'allow') return false
  if (policy.reusable !== undefined && policy.reusable !== false) return false
  if (!managedDisplayNames(displayName).some((name) => policy.name === `${name} allow`)) return false
  if (!isEmptyOrAbsentList(policy.require) || !isEmptyOrAbsentList(policy.exclude)) return false
  if (!Array.isArray(policy.include) || policy.include.length === 0) return false
  return policy.include.every(isRecognizableAccessRule)
}

/** The single Cloudflare Tunnel shared by EasyDSH instances (legacy name: dsh-remote). */
export function tunnelNameFor() {
  return SHARED_TUNNEL_NAME
}

async function resolveSharedTunnel(api, accountId) {
  const names = [SHARED_TUNNEL_NAME, ...LEGACY_SHARED_TUNNEL_NAMES]
  const settled = await Promise.allSettled(names.map((name) => api.findTunnel(accountId, name)))
  const rejected = settled.filter((entry) => entry.status === 'rejected')
  // A canceled cleanup must remain cancelable even if the other probe failed first.
  const aborted = rejected.find((entry) => entry.reason instanceof CloudflareApiError && entry.reason.code === 'aborted')
  if (aborted !== undefined) throw aborted.reason
  if (rejected.length > 0) throw rejected[0].reason
  const found = names
    .map((name, index) => ({ name, tunnel: settled[index].value }))
    .filter((entry) => entry.tunnel !== undefined)
  if (found.length > 1) {
    throw new CloudflareApiError(
      `检测到多个 EasyDSH 共享 Tunnel（${found.map((entry) => entry.name).join('、')}）。为避免写错 Tunnel 或漏清理，本次未修改任何 Cloudflare 资源；请在 Cloudflare 控制台确认并只保留一个共享 Tunnel 后重试。`,
      { code: 'shared-tunnel-ambiguous' },
    )
  }
  return found[0]
}

/**
 * Merge one published-application rule into an existing tunnel configuration,
 * keeping other hostname rules, path rules and the catch-all rule.
 * @param current - current tunnel `config` value (or undefined).
 */
export function withPublishedApplication(current, hostname, service) {
  const config = current !== null && typeof current === 'object' && !Array.isArray(current) ? current : {}
  const ingress = Array.isArray(config.ingress) ? config.ingress : []
  const target = hostname.trim().toLowerCase().replace(/\.$/, '')
  const ruleHostname = (rule) => (typeof rule?.hostname === 'string' ? rule.hostname.trim().toLowerCase().replace(/\.$/, '') : '')
  const hasPath = (rule) => typeof rule?.path === 'string' && rule.path !== ''
  const isTargetRule = (rule) => ruleHostname(rule) === target && !hasPath(rule)
  const isCatchAll = (rule) => (rule?.hostname === undefined || rule?.hostname === null || rule?.hostname === '') && !hasPath(rule)
  const previous = ingress.find(isTargetRule)
  const rest = ingress.filter((rule) => !isTargetRule(rule) && !isCatchAll(rule))
  const catchAlls = ingress.filter(isCatchAll)
  const catchAll = catchAlls.length > 0 ? catchAlls[catchAlls.length - 1] : { service: 'http_status:404' }
  const rule = {
    ...(previous !== null && typeof previous === 'object' ? previous : {}),
    hostname: target,
    service,
    originRequest: previous?.originRequest !== null && typeof previous?.originRequest === 'object' && !Array.isArray(previous?.originRequest)
      ? previous.originRequest
      : {},
  }
  // A wildcard hostname rule would shadow a later exact match, so insert the
  // specific hostname before the first wildcard rule.
  const wildcardIndex = rest.findIndex((item) => typeof item?.hostname === 'string' && item.hostname.includes('*'))
  const ordered = wildcardIndex === -1
    ? [...rest, rule]
    : [...rest.slice(0, wildcardIndex), rule, ...rest.slice(wildcardIndex)]
  return { ...config, ingress: [...ordered, catchAll] }
}

/**
 * Remove one published-application rule from a tunnel configuration while
 * keeping every other hostname/path rule and the catch-all rule.
 */
export function removePublishedApplication(current, hostname) {
  const config = current !== null && typeof current === 'object' && !Array.isArray(current) ? current : {}
  const ingress = Array.isArray(config.ingress) ? config.ingress : []
  const target = hostname.trim().toLowerCase().replace(/\.$/, '')
  const ruleHostname = (rule) => (typeof rule?.hostname === 'string' ? rule.hostname.trim().toLowerCase().replace(/\.$/, '') : '')
  const hasPath = (rule) => typeof rule?.path === 'string' && rule.path !== ''
  const isTargetRule = (rule) => ruleHostname(rule) === target && !hasPath(rule)
  const isCatchAll = (rule) => (rule?.hostname === undefined || rule?.hostname === null || rule?.hostname === '') && !hasPath(rule)
  const rest = ingress.filter((rule) => !isTargetRule(rule) && !isCatchAll(rule))
  const catchAlls = ingress.filter(isCatchAll)
  const catchAll = catchAlls.length > 0 ? catchAlls[catchAlls.length - 1] : { service: 'http_status:404' }
  return { ...config, ingress: [...rest, catchAll] }
}

/**
 * Point the one-click tunnel's published route at the current local EasyDSH origin.
 * @param options - token, hostname, local service URL and optional fetch options / overall abort signal.
 * @returns {'updated' | 'unchanged' | 'missing'} what happened to the ingress.
 */
export async function syncCloudflareIngress({
  token,
  hostname,
  service,
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_CLOUDFLARE_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
}) {
  const host = normalizePublicHostname(hostname)
  if (typeof service !== 'string' || service.trim() === '') {
    throw new CloudflareApiError('无法读取 EasyDSH 的监听地址。', { code: 'service-unavailable' })
  }
  const normalizedToken = normalizeCloudflareApiToken(token)
  const budget = createBudget(INGRESS_SYNC_TIMEOUT_MS, signal)
  const api = createCloudflareClient({ token: normalizedToken, fetchImpl, apiBase, timeoutMs, signal: budget.effectiveSignal })
  return withCloudflareQueue(async () => {
    const zone = await api.resolveZone(host)
    const shared = await resolveSharedTunnel(api, zone.accountId)
    const tunnel = shared?.tunnel
    if (tunnel === undefined) return 'missing'

    return updateTunnelConfiguration({
      api,
      accountId: zone.accountId,
      tunnelId: tunnel.id,
      budget,
      buildNext: (current) => {
        const ingress = Array.isArray(current?.ingress) ? current.ingress : []
        const published = ingress.find((rule) => typeof rule?.hostname === 'string'
          && rule.hostname.trim().toLowerCase().replace(/\.$/, '') === host
          && !(typeof rule?.path === 'string' && rule.path !== ''))
        if (published?.service === service) return undefined
        return withPublishedApplication(current, host, service)
      },
    })
  })
}

/**
 * Find-or-create all Cloudflare resources for one public hostname.
 * Retrying after a partial failure reuses the resources already created.
 * @param options - token, hostname, local service URL, allowed identities, optional fetch options.
 */
export async function provisionCloudflare({
  token,
  hostname,
  service,
  identities = [],
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_CLOUDFLARE_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  displayName = 'EasyDSH',
  managedAccessAppId = '',
  signal,
}) {
  const host = normalizePublicHostname(hostname)
  if (typeof service !== 'string' || service.trim() === '') {
    throw new CloudflareApiError('无法读取 EasyDSH 的监听地址。', { code: 'service-unavailable' })
  }
  const normalizedToken = normalizeCloudflareApiToken(token)
  const recordedAccessAppId = typeof managedAccessAppId === 'string' ? managedAccessAppId.trim() : ''
  const initialRules = accessIncludeRules(identities)
  const budget = createBudget(PROVISION_TIMEOUT_MS, signal)
  const api = createCloudflareClient({ token: normalizedToken, fetchImpl, apiBase, timeoutMs, displayName, signal: budget.effectiveSignal })
  return withCloudflareQueue(async () => {
    await api.verifyToken()
  const zone = await api.resolveZone(host)
  const teamDomain = await api.getOrganization(zone.accountId)

  const accessCandidates = await api.listAccessApplications(zone.accountId, host)
  if (accessCandidates.length > 1) {
    throw new CloudflareApiError(
      `检测到多个 Access 应用同时指向主机名 ${host}（${accessCandidates.map((candidate) => String(candidate?.name ?? candidate?.id ?? '未知')).join('、')}）。请先在 Cloudflare 控制台确认并移除多余应用后重试；本次未修改任何 Cloudflare 资源。`,
      { code: 'access-policy-mismatch' },
    )
  }
  const existingApp = accessCandidates[0]
  if (existingApp !== undefined && existingApp.type !== 'self_hosted') {
    throw new CloudflareApiError(
      `已找到 Access 应用 ${host}，但其类型为 ${String(existingApp.type ?? '未知')}，不是 self_hosted。请在 Cloudflare 控制台移除或改名该应用后重试。`,
      { code: 'access-app-type-mismatch' },
    )
  }
  const sharedTunnel = await resolveSharedTunnel(api, zone.accountId)
  const existingTunnel = sharedTunnel?.tunnel
  const tunnelName = sharedTunnel?.name ?? tunnelNameFor()

  // Check the DNS name before writing anything. A new tunnel's CNAME target is
  // not known yet, so any existing same-name record is a conflict unless it
  // already points at the existing tunnel we are about to reuse.
  const existingTarget = existingTunnel === undefined ? null : `${existingTunnel.id}.cfargotunnel.com`.toLowerCase()
  const recordsBefore = sameNameRecords(await api.listDnsRecords(zone.zoneId, host), host)
  assertDnsAvailable(host, recordsBefore, existingTarget)

  let ownerEmail = ''
  let app = existingApp
  let rules = initialRules
  if (rules.length === 0) {
    ownerEmail = await api.currentUserEmail()
    rules = [{ email: { email: ownerEmail } }]
  }
  let accessPoliciesUnchanged = false
  let accessPoliciesUpdated = false
  let accessAppManaged = false
  if (app === undefined) {
    app = await api.createAccessApplication(zone.accountId, host, rules)
    accessAppManaged = true
  } else {
    if (typeof app.id !== 'string' || app.id === '') {
      throw new CloudflareApiError(`已找到 Access 应用 ${host}，但 Cloudflare 没有返回应用 ID。`, { code: 'invalid-response' })
    }
    const destinationCheck = checkSingleHostDestination(app, host)
    const policies = await api.listAccessPolicies(zone.accountId, app.id)
    accessAppManaged = destinationCheck === 'ok'
      && (recordedAccessAppId !== ''
        ? app.id === recordedAccessAppId
        : isManagedAccessAppSignature(app, host, displayName)
          && policies.length === 1
          && isManagedAccessPolicy(policies[0], displayName))
    if (policies.length === 1
      && policies[0]?.decision === 'allow'
      && isEmptyOrAbsentList(policies[0]?.exclude)
      && isEmptyOrAbsentList(policies[0]?.require)
      && accessRulesEqual(policies[0]?.include, rules)) {
      accessPoliciesUnchanged = true
    } else if (destinationCheck === 'ok' && policies.length === 1 && isManagedAccessPolicy(policies[0], displayName)) {
      await api.updateAccessPolicy(zone.accountId, app.id, policies[0].id, {
        name: policies[0].name,
        decision: 'allow',
        include: rules,
        ...(Number.isInteger(policies[0].precedence) ? { precedence: policies[0].precedence } : {}),
      })
      accessPoliciesUpdated = true
    } else {
      throw new CloudflareApiError(
        `已找到 Access 应用 ${host}，但其访问策略与当前 allowedIdentities 不一致，或不是 EasyDSH 管理的简易单主机 Allow 策略${destinationCheck === 'ok' ? '' : `（destination 校验：${destinationCheck}）`}。请在 Cloudflare 控制台对齐策略，或清空本地 allowedIdentities 后重试；本次未修改 Tunnel/DNS。`,
        { code: 'access-policy-mismatch' },
      )
    }
  }
  if (typeof app.aud !== 'string' || app.aud === '') {
    throw new CloudflareApiError(`已找到 Access 应用 ${host}，但 Cloudflare 没有返回 AUD。`, { code: 'invalid-response' })
  }

  let tunnel = existingTunnel
  if (tunnel === undefined) {
    tunnel = await api.createTunnel(zone.accountId, tunnelName)
  }
  const tunnelToken = await api.getTunnelToken(zone.accountId, tunnel.id)
  const target = `${tunnel.id}.cfargotunnel.com`

  await updateTunnelConfiguration({
    api,
    accountId: zone.accountId,
    tunnelId: tunnel.id,
    budget,
    buildNext: (currentConfig) => withPublishedApplication(currentConfig, host, service),
  })

  // Re-read immediately before the DNS write so the ingress PUT does not sit
  // inside the final check-to-write window.
  const records = sameNameRecords(await api.listDnsRecords(zone.zoneId, host), host)
  assertDnsAvailable(host, records, target.toLowerCase())

  let createdDns = false
  let updatedDns = false
  if (records.length === 1) {
    const record = records[0]
    if (record.proxied !== true) {
      await api.patchDnsRecord(zone.zoneId, record.id, { proxied: true })
      updatedDns = true
    }
  } else {
    await api.createDnsRecord(zone.zoneId, host, target)
    createdDns = true
  }

  return {
    publicHostname: host,
    teamDomain,
    audience: app.aud,
    accessAppManaged,
    tunnelToken,
    tunnelId: tunnel.id,
    tunnelName,
    accessAppId: app.id,
    dnsTarget: target,
    accessAppCreated: existingApp === undefined,
    accessAppReused: existingApp !== undefined,
    accessPoliciesUnchanged,
    accessPoliciesUpdated,
    tunnelCreated: existingTunnel === undefined,
    dnsRecordCreated: createdDns,
    dnsRecordUpdated: updatedDns,
    ownerEmail: ownerEmail === '' ? undefined : ownerEmail,
  }
  })
}

/**
 * Remove cloud resources for one hostname while keeping the shared Tunnel.
 * Pre-mutation aborts (resolveZone/findTunnel) rethrow `aborted` so callers
 * can fail cleanly without changing local state; once mutations begin, every
 * step is best-effort and reports its own outcome in `errors`. Per-request
 * and total-budget timeouts during the probe phase are intentionally NOT
 * treated as aborts: they stay best-effort (recorded in `errors`, caller
 * disables local access and keeps the API token for retry). `cloudMutationStarted`
 * in the result is false until a real PUT/DELETE write is attempted, so callers
 * can tell probe-only errors (zero cloud writes) from changed cloud state.
 */
export async function cleanupCloudflare({
  token,
  hostname,
  managedAccessAppId = '',
  displayName = 'EasyDSH',
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_CLOUDFLARE_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
}) {
  const host = normalizePublicHostname(hostname)
  const normalizedToken = normalizeCloudflareApiToken(token)
  const recordedAccessAppId = typeof managedAccessAppId === 'string' ? managedAccessAppId.trim() : ''
  const budget = createBudget(CLEANUP_TIMEOUT_MS, signal)
  const api = createCloudflareClient({ token: normalizedToken, fetchImpl, apiBase, timeoutMs, signal: budget.effectiveSignal })
  return withCloudflareQueue(async () => {
    const result = {
      accessAppDeleted: false,
      dnsRecordsDeleted: 0,
      ingressRemoved: false,
      tunnelKept: true,
      errors: [],
      cloudMutationStarted: false,
    }
    const rethrowEarlyAbort = error => {
      if (error instanceof CloudflareApiError && error.code === 'aborted' && !result.cloudMutationStarted) throw error
    }
    const throwIfPreMutationAborted = () => {
      if (!result.cloudMutationStarted && budget.externalSignal?.aborted === true) {
        throw new CloudflareApiError(`Cloudflare API 请求已取消（清理 ${host}）。`, { code: 'aborted' })
      }
    }

  let zone
  try {
    zone = await api.resolveZone(host)
  } catch (error) {
    if (error instanceof CloudflareApiError && error.code === 'aborted') throw error
    result.errors.push(`解析 Zone 失败：${errorText(error)}`)
    throwIfPreMutationAborted()
    return result
  }

  let tunnel
  try {
    tunnel = (await resolveSharedTunnel(api, zone.accountId))?.tunnel
  } catch (error) {
    if (error instanceof CloudflareApiError && error.code === 'aborted') throw error
    result.errors.push(`查找共享 Tunnel 失败：${errorText(error)}`)
    throwIfPreMutationAborted()
    return result
  }

  if (tunnel !== undefined) {
    try {
      const status = await updateTunnelConfiguration({
        api,
        accountId: zone.accountId,
        tunnelId: tunnel.id,
        budget,
        buildNext: (current) => {
          const ingress = Array.isArray(current?.ingress) ? current.ingress : []
          const hasTarget = ingress.some((rule) => typeof rule?.hostname === 'string'
            && rule.hostname.trim().toLowerCase().replace(/\.$/, '') === host
            && !(typeof rule?.path === 'string' && rule.path !== ''))
          if (!hasTarget) return undefined
          return removePublishedApplication(current, host)
        },
        onBeforeWrite: () => { result.cloudMutationStarted = true },
      })
      result.ingressRemoved = status === 'updated'
    } catch (error) {
      rethrowEarlyAbort(error)
      result.errors.push(`移除 ingress 规则失败：${errorText(error)}`)
    }

    try {
      const target = `${tunnel.id}.cfargotunnel.com`.toLowerCase()
      const records = sameNameRecords(await api.listDnsRecords(zone.zoneId, host), host)
      const matching = records.filter((record) => record?.type === 'CNAME'
        && typeof record?.content === 'string'
        && record.content.toLowerCase().replace(/\.$/, '') === target)
      for (const record of matching) {
        try {
          result.cloudMutationStarted = true
          await api.deleteDnsRecord(zone.zoneId, record.id)
          result.dnsRecordsDeleted += 1
        } catch (error) {
          if (isNotFound(error)) result.dnsRecordsDeleted += 1
          else {
            rethrowEarlyAbort(error)
            result.errors.push(`删除 DNS 记录 ${record.name ?? host} 失败：${errorText(error)}`)
          }
        }
      }
    } catch (error) {
      rethrowEarlyAbort(error)
      result.errors.push(`读取 DNS 记录失败：${errorText(error)}`)
    }
  } else {
    try {
      const records = sameNameRecords(await api.listDnsRecords(zone.zoneId, host), host)
      if (records.length > 0) {
        result.errors.push(`共享 Tunnel 不存在，但 DNS 记录 ${host} 仍存在 ${records.length} 条同名记录，无法确认移除DNS；请先在 Cloudflare 控制台核对后重试。`)
      }
    } catch (error) {
      rethrowEarlyAbort(error)
      result.errors.push(`共享 Tunnel 不存在，读取同名 DNS 记录失败，无法确认移除DNS：${errorText(error)}`)
    }
  }

  try {
    const apps = await api.listAccessApplications(zone.accountId, host)
    if (apps.length > 1) {
      result.accessAppSkipped = 'ambiguous-destinations'
    } else if (apps.length === 1) {
      const app = apps[0]
      if (app?.type !== 'self_hosted') {
        result.accessAppSkipped = 'not-managed'
      } else {
        // Only a single-host destination is ever deleted. Shared/multi-host/sub-path/
        // malformed applications are skipped even when managedAccessAppId matches.
        const destinationCheck = checkSingleHostDestination(app, host)
        if (destinationCheck !== 'ok') {
          result.accessAppSkipped = destinationCheck
        } else {
          let owned = false
          let checked = true
          if (recordedAccessAppId !== '') {
            owned = app.id === recordedAccessAppId
          } else if (typeof app.id === 'string' && app.id !== '' && isManagedAccessAppSignature(app, host, displayName)) {
            try {
              const policies = await api.listAccessPolicies(zone.accountId, app.id)
              owned = policies.length === 1 && isManagedAccessPolicy(policies[0], displayName)
            } catch (error) {
              rethrowEarlyAbort(error)
              checked = false
              result.errors.push(`读取 Access 应用策略失败：${errorText(error)}`)
            }
          }
          if (!owned) {
            result.accessAppSkipped = checked ? 'not-managed' : 'not-managed-or-ambiguous'
          } else {
            try {
              result.cloudMutationStarted = true
              await api.deleteAccessApplication(zone.accountId, app.id)
              result.accessAppDeleted = true
            } catch (error) {
              if (isNotFound(error)) result.accessAppDeleted = true
              else result.errors.push(`删除 Access 应用失败：${errorText(error)}`)
            }
          }
        }
      }
    }
  } catch (error) {
    rethrowEarlyAbort(error)
    result.errors.push(`查找 Access 应用失败：${errorText(error)}`)
  }

  throwIfPreMutationAborted()
  return result
  })
}

function sameNameRecords(records, hostname) {
  return records.filter((record) => typeof record?.name === 'string'
    && record.name.toLowerCase().replace(/\.$/, '') === hostname)
}

function assertDnsAvailable(hostname, records, target) {
  if (records.length > 1) {
    throw new CloudflareApiError(
      `DNS 记录 ${hostname} 存在多条同名记录；请先在 Cloudflare 只保留一条后重试。`,
      { code: 'dns-conflict' },
    )
  }
  if (records.length === 0) return
  const record = records[0]
  const content = typeof record.content === 'string' ? record.content.toLowerCase().replace(/\.$/, '') : ''
  if (target === null || record.type !== 'CNAME' || content !== target) {
    throw new CloudflareApiError(
      `DNS 记录 ${hostname} 已存在且指向其他目标（${record.type ?? '?'} ${record.content ?? '?'}）。请先在 Cloudflare 控制台确认或移除这条记录后重试。`,
      { code: 'dns-conflict' },
    )
  }
}
