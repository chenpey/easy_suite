/**
 * Cloudflare API automation for the optional one-click setup.
 *
 * One scoped API token resolves the zone/account, reads the Zero Trust team
 * domain, creates (or reuses) a self-hosted Access application with an Allow
 * policy, a Cloudflare Tunnel with a published application route, and its
 * CNAME. Secrets stay in memory here; callers own persistence and logging.
 */
import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { normalizeIssuer } from './access-jwt.js'
import { normalizePublicHostname } from './config.js'

export const DEFAULT_CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4'
const DEFAULT_TIMEOUT_MS = 15_000
const PAGE_SIZE = 100
const MAX_PAGES = 20 // shortcut: 2,000 entries per collection; revisit if accounts grow larger
const ACCESS_SESSION_DURATION = '720h'
const INGRESS_LOCK_FILE = 'cloudflare-ingress.lock'
// shortcut: 75s stale takeover, refresh if per-request timeouts grow past 15s
const INGRESS_LOCK_STALE_MS = 75_000
const INGRESS_LOCK_TIMEOUT_MS = 10_000
const INGRESS_LOCK_POLL_MS = 50

let memoryIngressQueue = Promise.resolve()

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function withMemoryLock(task) {
  const run = memoryIngressQueue.then(task, task)
  memoryIngressQueue = run.then(() => undefined, () => undefined)
  return run
}

async function readLockSnapshot(lockPath) {
  try {
    const handle = await fs.open(lockPath, 'r')
    try {
      const raw = await handle.readFile('utf8')
      const mtimeMs = (await handle.stat()).mtimeMs
      return { raw, mtimeMs }
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

function lockCreatedAt(raw, mtimeMs) {
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed?.createdAt === 'number' && Number.isFinite(parsed.createdAt)) return parsed.createdAt
  } catch {
    // Corrupt lock content falls back to its mtime for staleness.
  }
  return mtimeMs
}

function isLockStale(raw, mtimeMs) {
  return Date.now() - lockCreatedAt(raw, mtimeMs) > INGRESS_LOCK_STALE_MS
}

async function restoreClaimedLock(claimPath, lockPath) {
  try {
    await fs.link(claimPath, lockPath)
  } catch (error) {
    if (error?.code === 'EEXIST' || error?.code === 'ENOENT') return
    try {
      await fs.copyFile(claimPath, lockPath, fsConstants.COPYFILE_EXCL)
    } catch (copyError) {
      if (copyError?.code !== 'EEXIST' && copyError?.code !== 'ENOENT') throw copyError
    }
  }
}

async function stealStaleLock(lockPath) {
  const snapshot = await readLockSnapshot(lockPath)
  if (snapshot === undefined) return false
  if (!isLockStale(snapshot.raw, snapshot.mtimeMs)) return false
  const claimPath = `${lockPath}.${randomBytes(8).toString('hex')}.stale`
  try {
    try {
      await fs.rename(lockPath, claimPath)
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      throw error
    }
    // Re-check the lock actually claimed: another process may have released
    // the stale lock and acquired a fresh one between our read and rename.
    const claimed = await readLockSnapshot(claimPath)
    if (claimed === undefined) return false
    if (claimed.raw !== snapshot.raw || !isLockStale(claimed.raw, claimed.mtimeMs)) {
      await restoreClaimedLock(claimPath, lockPath)
      return false
    }
    return true
  } finally {
    try {
      await fs.rm(claimPath, { force: true })
    } catch {
      // Unique claim paths are harmless if removal fails.
    }
  }
}

async function acquireFileLock(lockPath) {
  await fs.mkdir(dirname(lockPath), { recursive: true, mode: 0o700 })
  const token = randomBytes(12).toString('hex')
  const deadline = Date.now() + INGRESS_LOCK_TIMEOUT_MS
  for (;;) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), 'utf8')
      } finally {
        await handle.close()
      }
      return token
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
    await stealStaleLock(lockPath)
    if (Date.now() >= deadline) {
      throw new CloudflareApiError('等待 Cloudflare ingress 锁超时，请稍后重试。', { code: 'lock-timeout' })
    }
    await sleep(INGRESS_LOCK_POLL_MS)
  }
}

async function releaseFileLock(lockPath, token) {
  try {
    const current = await readLockSnapshot(lockPath)
    if (current === undefined) return
    if (JSON.parse(current.raw)?.token !== token) return
  } catch {
    // Best-effort release; never remove a lock whose ownership cannot be confirmed.
    return
  }
  const claimPath = `${lockPath}.${randomBytes(8).toString('hex')}.release`
  try {
    try {
      await fs.rename(lockPath, claimPath)
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    const snapshot = await readLockSnapshot(claimPath)
    if (snapshot === undefined) return
    let parsed
    try {
      parsed = JSON.parse(snapshot.raw)
    } catch {
      await restoreClaimedLock(claimPath, lockPath)
      return
    }
    if (parsed?.token !== token) await restoreClaimedLock(claimPath, lockPath)
  } catch {
    // Best-effort release; never mask the task result.
  } finally {
    try {
      await fs.rm(claimPath, { force: true })
    } catch {
      // Ignore cleanup failures.
    }
  }
}

async function withIngressLock(lockDir, task) {
  const directory = typeof lockDir === 'string' ? lockDir.trim() : ''
  if (directory === '') return withMemoryLock(task)
  const lockPath = join(directory, INGRESS_LOCK_FILE)
  const token = await acquireFileLock(lockPath)
  try {
    return await task()
  } finally {
    await releaseFileLock(lockPath, token)
  }
}

class PutFailure extends Error {
  constructor(cause) {
    super(cause instanceof Error ? cause.message : 'Cloudflare ingress 写入失败')
    this.cause = cause
  }
}

async function updateTunnelConfiguration({ api, accountId, tunnelId, buildNext, lockDir }) {
  const attempt = async () => {
    const current = await api.getTunnelConfiguration(accountId, tunnelId)
    const next = buildNext(current)
    if (next === undefined) return 'unchanged'
    try {
      await api.putTunnelConfiguration(accountId, tunnelId, next)
    } catch (error) {
      throw new PutFailure(error)
    }
    return 'updated'
  }
  return withIngressLock(lockDir, async () => {
    try {
      return await attempt()
    } catch (error) {
      if (!(error instanceof PutFailure)) throw error
      const cause = error.cause
      if (!(cause instanceof CloudflareApiError) || cause.code === 'permission' || cause.code === 'aborted') {
        throw cause
      }
      try {
        return await attempt()
      } catch (retryError) {
        throw retryError instanceof PutFailure ? retryError.cause : retryError
      }
    }
  })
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
      '检测到 Account API Token（cfat_）；Easy Remote 需要使用 User API Token。请到 Cloudflare 的 My Profile → API Tokens 创建，或改用 cfut_ 开头的用户 Token。',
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
  displayName = 'Easy Remote',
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
      const payload = await request('GET', `/zones?name=${encodeURIComponent(candidate)}&per_page=50`)
      const zones = Array.isArray(payload.result) ? payload.result : []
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
    createAccessApplication,
    deleteAccessApplication,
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

/** Shared Cloudflare Tunnel name used by every Easy Remote adapter. */
export const SHARED_TUNNEL_NAME = 'easyremote'

/** The single Cloudflare Tunnel shared by all Easy Remote adapters. */
export function tunnelNameFor() {
  return SHARED_TUNNEL_NAME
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
 * Point the one-click tunnel's published route at the current local Easy Remote origin.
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
  lockDir,
}) {
  const host = normalizePublicHostname(hostname)
  if (typeof service !== 'string' || service.trim() === '') {
    throw new CloudflareApiError('无法读取 Easy Remote 的监听地址。', { code: 'service-unavailable' })
  }
  const api = createCloudflareClient({ token, fetchImpl, apiBase, timeoutMs, signal })
  const zone = await api.resolveZone(host)
  const tunnel = await api.findTunnel(zone.accountId, tunnelNameFor())
  if (tunnel === undefined) return 'missing'

  return updateTunnelConfiguration({
    api,
    accountId: zone.accountId,
    tunnelId: tunnel.id,
    lockDir,
    buildNext: (current) => {
      const ingress = Array.isArray(current?.ingress) ? current.ingress : []
      const published = ingress.find((rule) => typeof rule?.hostname === 'string'
        && rule.hostname.trim().toLowerCase().replace(/\.$/, '') === host
        && !(typeof rule?.path === 'string' && rule.path !== ''))
      if (published?.service === service) return undefined
      return withPublishedApplication(current, host, service)
    },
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
  displayName = 'Easy Remote',
  lockDir,
}) {
  const host = normalizePublicHostname(hostname)
  if (typeof service !== 'string' || service.trim() === '') {
    throw new CloudflareApiError('无法读取 Easy Remote 的监听地址。', { code: 'service-unavailable' })
  }
  const api = createCloudflareClient({ token, fetchImpl, apiBase, timeoutMs, displayName })
  await api.verifyToken()
  const zone = await api.resolveZone(host)
  const teamDomain = await api.getOrganization(zone.accountId)

  const existingApp = await api.findAccessApplication(zone.accountId, host)
  const tunnelName = tunnelNameFor()
  const existingTunnel = await api.findTunnel(zone.accountId, tunnelName)

  // Check the DNS name before writing anything. A new tunnel's CNAME target is
  // not known yet, so any existing same-name record is a conflict unless it
  // already points at the existing tunnel we are about to reuse.
  const existingTarget = existingTunnel === undefined ? null : `${existingTunnel.id}.cfargotunnel.com`.toLowerCase()
  const recordsBefore = sameNameRecords(await api.listDnsRecords(zone.zoneId, host), host)
  assertDnsAvailable(host, recordsBefore, existingTarget)

  let ownerEmail = ''
  let app = existingApp
  if (app === undefined) {
    let rules = accessIncludeRules(identities)
    if (rules.length === 0) {
      ownerEmail = await api.currentUserEmail()
      rules = [{ email: { email: ownerEmail } }]
    }
    app = await api.createAccessApplication(zone.accountId, host, rules)
  }
  if (typeof app.aud !== 'string' || app.aud === '') {
    throw new CloudflareApiError(`已找到 Access 应用 ${host}，但 Cloudflare 没有返回 AUD。`, { code: 'invalid-response' })
  }

  const tunnel = existingTunnel ?? await api.createTunnel(zone.accountId, tunnelName)
  const tunnelToken = await api.getTunnelToken(zone.accountId, tunnel.id)
  const target = `${tunnel.id}.cfargotunnel.com`

  await updateTunnelConfiguration({
    api,
    accountId: zone.accountId,
    tunnelId: tunnel.id,
    lockDir,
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

  const hasRequestedIdentities = Array.isArray(identities)
    && identities.some((item) => typeof item === 'string' && item.trim() !== '')
  return {
    publicHostname: host,
    teamDomain,
    audience: app.aud,
    tunnelToken,
    tunnelId: tunnel.id,
    tunnelName,
    accessAppId: app.id,
    dnsTarget: target,
    accessAppCreated: existingApp === undefined,
    accessAppReused: existingApp !== undefined,
    accessPoliciesUnchanged: existingApp !== undefined && hasRequestedIdentities,
    tunnelCreated: existingTunnel === undefined,
    dnsRecordCreated: createdDns,
    dnsRecordUpdated: updatedDns,
    ownerEmail: ownerEmail === '' ? undefined : ownerEmail,
  }
}

/**
 * Remove cloud resources for one hostname while keeping the shared Tunnel.
 * Every step is best-effort and reports its own outcome in `errors`.
 */
export async function cleanupCloudflare({
  token,
  hostname,
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_CLOUDFLARE_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  lockDir,
  signal,
}) {
  const host = normalizePublicHostname(hostname)
  const api = createCloudflareClient({ token, fetchImpl, apiBase, timeoutMs, signal })
  const result = {
    accessAppDeleted: false,
    dnsRecordsDeleted: 0,
    ingressRemoved: false,
    tunnelKept: true,
    errors: [],
  }

  let zone
  try {
    zone = await api.resolveZone(host)
  } catch (error) {
    result.errors.push(`解析 Zone 失败：${errorText(error)}`)
    return result
  }

  let tunnel
  try {
    tunnel = await api.findTunnel(zone.accountId, tunnelNameFor())
  } catch (error) {
    result.errors.push(`查找共享 Tunnel 失败：${errorText(error)}`)
  }

  if (tunnel !== undefined) {
    try {
      const status = await updateTunnelConfiguration({
        api,
        accountId: zone.accountId,
        tunnelId: tunnel.id,
        lockDir,
        buildNext: (current) => {
          const ingress = Array.isArray(current?.ingress) ? current.ingress : []
          const hasTarget = ingress.some((rule) => typeof rule?.hostname === 'string'
            && rule.hostname.trim().toLowerCase().replace(/\.$/, '') === host
            && !(typeof rule?.path === 'string' && rule.path !== ''))
          if (!hasTarget) return undefined
          return removePublishedApplication(current, host)
        },
      })
      result.ingressRemoved = status === 'updated'
    } catch (error) {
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
          await api.deleteDnsRecord(zone.zoneId, record.id)
          result.dnsRecordsDeleted += 1
        } catch (error) {
          if (isNotFound(error)) result.dnsRecordsDeleted += 1
          else result.errors.push(`删除 DNS 记录 ${record.name ?? host} 失败：${errorText(error)}`)
        }
      }
    } catch (error) {
      result.errors.push(`读取 DNS 记录失败：${errorText(error)}`)
    }
  }

  try {
    const app = await api.findAccessApplication(zone.accountId, host)
    if (app !== undefined) {
      try {
        await api.deleteAccessApplication(zone.accountId, app.id)
        result.accessAppDeleted = true
      } catch (error) {
        if (isNotFound(error)) result.accessAppDeleted = true
        else result.errors.push(`删除 Access 应用失败：${errorText(error)}`)
      }
    }
  } catch (error) {
    result.errors.push(`查找 Access 应用失败：${errorText(error)}`)
  }

  return result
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
