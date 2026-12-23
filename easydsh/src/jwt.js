/**
 * Cloudflare Access application-token verification and JWKS caching.
 *
 * The verification path is synchronous for the request gate; only the JWKS
 * fetch is asynchronous.
 */
import { createPublicKey, verify as verifySignature } from 'node:crypto'
import { errorMessage } from './errors.js'

const BASE64URL = /^[A-Za-z0-9_-]+$/
const MAX_TOKEN_LENGTH = 8 * 1024
const MAX_JWKS_BYTES = 64 * 1024
const MAX_JWKS_KEYS = 16
const MAX_JWKS_SCAN_KEYS = 128
const MAX_JWT_SECONDS = 8_640_000_000_000
const EMAIL_ENTRY = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const DOMAIN_ENTRY = /^@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/
const SUB_ENTRY = /^sub:\S+$/
const MAX_CLOCK_SKEW_SECONDS = 120

/**
 * Normalize the configured team domain to its https origin.
 * The issuer and the JWKS URL are both derived from this value.
 * A bare team name (`your-team`) is shorthand for `your-team.cloudflareaccess.com`.
 * @param raw - configured team name or team domain, with or without the https scheme.
 */
export function normalizeIssuer(raw) {
  let value = String(raw ?? '').trim()
  if (value === '') throw new Error('teamDomain 必填，例如 https://your-team.cloudflareaccess.com')
  if (!value.includes('://') && value.includes(':') && (value.match(/:/g)?.length ?? 0) >= 2) {
    throw new Error('teamDomain 必须是 DNS 域名，不能是 IP 地址')
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && value.toLowerCase() !== 'localhost'
    && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(value)) {
    value = `${value}.cloudflareaccess.com`
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('teamDomain 必须是有效的 https 地址')
  }
  if (url.protocol !== 'https:') throw new Error('teamDomain 必须使用 https')
  if (url.username !== '' || url.password !== '') throw new Error('teamDomain 不能包含用户名或密码')
  if (url.port !== '') throw new Error('teamDomain 必须使用标准 https 端口 443')
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '')
  if (hostname.includes(':') || /^\d+(?:\.\d+){3}$/.test(hostname)) {
    throw new Error('teamDomain 必须是 DNS 域名，不能是 IP 地址')
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new Error('teamDomain 不能是 loopback 主机名')
  }
  if (!hostname.includes('.')) throw new Error('teamDomain 必须是完整域名（例如 your-team.cloudflareaccess.com）')
  return `https://${hostname}`
}

function decodeJsonSegment(segment) {
  if (typeof segment !== 'string' || !BASE64URL.test(segment)) return undefined
  try {
    const value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Decode an unverified JWT. Returns undefined when the shape is not three base64url JSON segments.
 * @param token - compact JWS text.
 */
export function decodeJwt(token) {
  if (typeof token !== 'string') return undefined
  const compact = token.trim()
  if (compact === '' || compact.length > MAX_TOKEN_LENGTH) return undefined
  const parts = compact.split('.')
  if (parts.length !== 3 || !BASE64URL.test(parts[2])) return undefined
  const header = decodeJsonSegment(parts[0])
  const payload = decodeJsonSegment(parts[1])
  if (header === undefined || payload === undefined) return undefined
  return {
    header,
    payload,
    signingInput: `${parts[0]}.${parts[1]}`,
    signature: Buffer.from(parts[2], 'base64url'),
  }
}

/**
 * Verify one Access application token against cached JWKS keys.
 * shortcut: verify every request (no verified-token cache), revisit only if
 * profiling shows RSA verification dominates under high concurrency.
 * @param token - `Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie value.
 * @param options - expected issuer/audience, cached public keys and clock policy.
 * @returns `{ ok: true, claims }` or `{ ok: false, reason, unknownKid? }`; never logs the token.
 */
export function verifyAccessJwt(token, { issuer, audience, clockSkewSeconds = 30, keys, now = Date.now() }) {
  if (typeof audience !== 'string' || audience.trim() === '') return { ok: false, reason: 'audience' }
  if (typeof clockSkewSeconds !== 'number' || !Number.isFinite(clockSkewSeconds)
    || clockSkewSeconds < 0 || clockSkewSeconds > MAX_CLOCK_SKEW_SECONDS) {
    return { ok: false, reason: 'clock-skew' }
  }
  if (!Number.isFinite(now) || now < 0) return { ok: false, reason: 'clock' }
  if (!(keys instanceof Map)) return { ok: false, reason: 'keys' }
  const decoded = decodeJwt(token)
  if (decoded === undefined) return { ok: false, reason: 'malformed' }
  const { header, payload } = decoded

  if (header.alg !== 'RS256') return { ok: false, reason: 'algorithm' }
  if (typeof header.kid !== 'string' || header.kid === '') return { ok: false, reason: 'key-id' }
  const key = keys.get(header.kid)
  if (key === undefined) return { ok: false, reason: 'unknown-key', unknownKid: true }

  let signatureValid = false
  try {
    signatureValid = verifySignature('RSA-SHA256', Buffer.from(decoded.signingInput), key, decoded.signature)
  } catch {
    signatureValid = false
  }
  if (!signatureValid) return { ok: false, reason: 'signature' }

  const expectedIssuer = normalizeIssuer(issuer)
  const claimIssuer = typeof payload.iss === 'string' ? payload.iss.replace(/\/+$/, '') : ''
  if (claimIssuer !== expectedIssuer) return { ok: false, reason: 'issuer' }

  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
  if (!audiences.includes(audience)) return { ok: false, reason: 'audience' }
  if (typeof payload.sub !== 'string' || payload.sub === '') return { ok: false, reason: 'subject' }

  const validTime = (value) => typeof value === 'number' && Number.isFinite(value)
    && value > 0 && value <= MAX_JWT_SECONDS
  const nowSeconds = now / 1000
  if (!validTime(payload.exp)) return { ok: false, reason: 'expiry' }
  if (nowSeconds >= payload.exp + clockSkewSeconds) return { ok: false, reason: 'expired' }
  if (payload.nbf !== undefined) {
    if (!validTime(payload.nbf)) return { ok: false, reason: 'not-before' }
    if (nowSeconds < payload.nbf - clockSkewSeconds) return { ok: false, reason: 'not-before' }
  }
  if (payload.iat !== undefined) {
    if (!validTime(payload.iat)) return { ok: false, reason: 'issued-at' }
    if (nowSeconds < payload.iat - clockSkewSeconds) return { ok: false, reason: 'issued-at' }
  }
  return { ok: true, claims: payload }
}

/**
 * Validate one `allowedIdentities` entry: full email, `@domain`, or `sub:<subject>`.
 * @param entry - user-configured allowlist entry.
 */
export function isAllowedIdentityEntry(entry) {
  return typeof entry === 'string' && (EMAIL_ENTRY.test(entry) || DOMAIN_ENTRY.test(entry) || SUB_ENTRY.test(entry))
}

/**
 * Whether verified claims match the configured allowlist.
 * An empty allowlist accepts every identity that Cloudflare Access admitted
 * for this application (verified issuer, audience and signature).
 * @param claims - verified JWT payload.
 * @param allowedIdentities - validated allowlist; empty means "any Access identity"; non-arrays fail closed.
 */
export function isIdentityAllowed(claims, allowedIdentities) {
  if (!Array.isArray(allowedIdentities)) return false
  if (allowedIdentities.length === 0) return true
  const email = typeof claims.email === 'string' ? claims.email : ''
  const at = email.lastIndexOf('@')
  const domain = at > 0 ? email.slice(at + 1).toLowerCase() : ''
  const sub = typeof claims.sub === 'string' ? claims.sub : ''
  for (const entry of allowedIdentities) {
    const value = String(entry).trim()
    if (value === '') continue
    if (value.startsWith('@')) {
      if (domain !== '' && domain === value.slice(1).toLowerCase()) return true
    } else if (value.startsWith('sub:')) {
      if (sub !== '' && sub === value.slice(4)) return true
    } else if (email !== '' && email.toLowerCase() === value.toLowerCase()) {
      return true
    }
  }
  return false
}

/**
 * Parse a JWKS document into kid -> RSA public key.
 * @param document - parsed `/cdn-cgi/access/certs` JSON.
 */
export function parseJwks(document) {
  if (document === null || typeof document !== 'object' || !Array.isArray(document.keys)) {
    throw new Error('JWKS 响应缺少 keys 数组')
  }
  const keys = new Map()
  let scanned = 0
  for (const jwk of document.keys) {
    if (scanned >= MAX_JWKS_SCAN_KEYS) break
    scanned += 1
    if (jwk === null || typeof jwk !== 'object' || jwk.kty !== 'RSA') continue
    if (typeof jwk.kid !== 'string' || jwk.kid === '') continue
    if (jwk.use !== undefined && jwk.use !== 'sig') continue
    if (jwk.alg !== undefined && jwk.alg !== 'RS256') continue
    try {
      const key = createPublicKey({ key: jwk, format: 'jwk' })
      if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) continue
      keys.set(jwk.kid, key)
      if (keys.size >= MAX_JWKS_KEYS) break
    } catch {
      // A malformed single key must not discard its healthy siblings.
    }
  }
  if (keys.size === 0) throw new Error('JWKS 中没有可用的 RS256 公钥')
  return keys
}

/**
 * Fetch and parse one team's Access signing keys.
 * @param issuer - normalized team origin.
 * @param options - fetch implementation (tests) and deadline.
 */
export async function fetchJwks(issuer, { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const response = await fetchImpl(`${issuer}/cdn-cgi/access/certs`, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) {
    await discardBody(response)
    throw new Error(`JWKS 请求失败（HTTP ${response.status}）`)
  }
  const declaredLength = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_JWKS_BYTES) {
    await discardBody(response)
    throw new Error('JWKS 响应过大')
  }
  const text = await readBoundedBody(response)
  let document
  try {
    document = JSON.parse(text)
  } catch {
    throw new Error('JWKS 响应不是 JSON')
  }
  return parseJwks(document)
}

async function discardBody(response) {
  try {
    await response.body?.cancel?.()
  } catch {
    // Cancelling an already-consumed/absent body is best-effort.
  }
}

/**
 * Read a response body without ever buffering more than MAX_JWKS_BYTES.
 * Streaming bodies are cancelled at the cap; a mock/plain response without a
 * body stream falls back to text() followed by the same byte check.
 * @param response - fetch Response (or a test double with body/text).
 */
async function readBoundedBody(response) {
  const body = response.body
  if (body !== null && body !== undefined && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = Buffer.from(value)
      total += chunk.byteLength
      if (total > MAX_JWKS_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new Error('JWKS 响应过大')
      }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_JWKS_BYTES) throw new Error('JWKS 响应过大')
  return text
}

/**
 * Holds Access signing keys across requests. Refreshes periodically and after
 * an unknown kid; never replaces good keys with a failed refresh.
 */
export class JwksCache {
  #issuer
  #fetchImpl
  #logger
  #logPrefix
  #now
  #refreshIntervalMs
  #retryMs
  #minRefreshIntervalMs
  #timeoutMs
  #maxStaleMs
  #keys = new Map()
  #keysFetchedAt = 0
  #timer
  #inFlight
  #stopped = false
  #generation = 0
  #lastAttempt = 0

  constructor({
    issuer,
    fetchImpl = globalThis.fetch,
    logger,
    logPrefix = 'easydsh',
    now = Date.now,
    refreshIntervalMs = 6 * 60 * 60 * 1000,
    retryMs = 60 * 1000,
    minRefreshIntervalMs = 15 * 1000,
    timeoutMs = 5000,
    maxStaleMs = 24 * 60 * 60 * 1000,
  }) {
    this.#issuer = normalizeIssuer(issuer)
    this.#fetchImpl = fetchImpl
    this.#logger = logger
    this.#logPrefix = logPrefix
    this.#now = now
    this.#refreshIntervalMs = refreshIntervalMs
    this.#retryMs = retryMs
    this.#minRefreshIntervalMs = minRefreshIntervalMs
    this.#timeoutMs = timeoutMs
    this.#maxStaleMs = maxStaleMs
  }

  /** Last successfully loaded keys, kid -> KeyObject. */
  get keys() {
    if (this.#keys.size > 0 && this.#now() - this.#keysFetchedAt > this.#maxStaleMs) {
      this.#keys = new Map()
      this.#logger?.warn?.(`${this.#logPrefix}: JWKS 公钥缓存超过最长陈旧期，已清空并触发刷新`)
      this.maybeRefresh()
    }
    return this.#keys
  }

  /**
   * Refresh keys. Concurrent callers share one request. Resolves false on failure.
   * @returns whether the cache was updated by this call.
   */
  refresh() {
    if (this.#stopped) return Promise.resolve(false)
    if (this.#inFlight !== undefined) return this.#inFlight
    this.#lastAttempt = this.#now()
    const generation = this.#generation
    const run = (async () => {
      try {
        const keys = await fetchJwks(this.#issuer, { fetchImpl: this.#fetchImpl, timeoutMs: this.#timeoutMs })
        if (this.#stopped || generation !== this.#generation) return false
        this.#keys = keys
        this.#keysFetchedAt = this.#now()
        this.#schedule(this.#refreshIntervalMs)
        return true
      } catch (error) {
        if (this.#stopped || generation !== this.#generation) return false
        if (this.#keys.size > 0 && this.#now() - this.#keysFetchedAt > this.#maxStaleMs) {
          this.#keys = new Map()
          this.#logger?.warn?.(`${this.#logPrefix}: JWKS 拉取失败（${errorMessage(error)}），旧公钥已超过最长陈旧期并清空`)
        } else {
          const kept = this.#keys.size > 0 ? '保留旧公钥' : '稍后重试'
          this.#logger?.warn?.(`${this.#logPrefix}: JWKS 拉取失败（${errorMessage(error)}），${kept}`)
        }
        this.#schedule(this.#retryMs)
        return false
      }
    })()
    this.#inFlight = run
    const clear = () => {
      if (this.#inFlight === run) this.#inFlight = undefined
    }
    run.then(clear, clear)
    return run
  }

  /** Ask for an early refresh after an unknown kid; throttled by the minimum interval. */
  maybeRefresh() {
    if (this.#stopped || this.#inFlight !== undefined) return
    if (this.#now() - this.#lastAttempt < this.#minRefreshIntervalMs) return
    void this.refresh().catch((error) => {
      this.#logger?.warn?.(`${this.#logPrefix}: JWKS 刷新异常`, error)
    })
  }

  /** Stop timers and ignore any in-flight response. Terminal for this cache. */
  stop() {
    this.#stopped = true
    this.#generation += 1
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    }
    this.#inFlight = undefined
  }

  #schedule(delay) {
    if (this.#timer !== undefined) clearTimeout(this.#timer)
    if (this.#stopped) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      void this.refresh().catch((error) => {
        this.#logger?.warn?.(`${this.#logPrefix}: JWKS 刷新异常`, error)
      })
    }, delay)
    this.#timer.unref?.()
  }
}
