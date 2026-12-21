/**
 * HTTP gateway: static mobile web app, JSON-RPC passthrough, SSE event stream,
 * approval responses, uploads and the local-only remote-access setup API.
 *
 * Local loopback access (Host is loopback, no tunnel headers) is owner access.
 * Public access requires a verified Cloudflare Access JWT or a signed session
 * cookie issued after one such verification.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, promises as fs } from 'node:fs'
import http from 'node:http'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isIdentityAllowed, verifyAccessJwt } from '../core/access-jwt.js'
import { isLoopbackHostname } from '../core/config.js'
import { HttpError, errorMessage } from '../core/errors.js'
import {
  SESSION_COOKIE,
  buildSessionCookie,
  clearSessionCookie,
  createSessionToken,
  readCookie,
  verifySessionToken,
} from './session.js'

const WEB_ROOT = typeof import.meta?.url === 'string' && import.meta.url !== ''
  ? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web')
  : ''
const MAX_JSON_BACKEND_BYTES = 512 * 1024
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024
const MAX_UPLOAD_CONCURRENCY = 4
const UPLOAD_TIMEOUT_MS = 120_000
const UPLOAD_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
const UPLOAD_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000
const MAX_SSE_CLIENTS = 32
const MAX_SSE_BUFFER_BYTES = 256 * 1024
const SW_CACHE_VERSION_TOKEN = '__EASYREMOTE_CACHE_VERSION__'
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const ASSET_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const UPLOAD_TYPES = new Map([
  ['.png', 'image'],
  ['.jpg', 'image'],
  ['.jpeg', 'image'],
  ['.webp', 'image'],
  ['.gif', 'image'],
  ['.heic', 'image'],
  ['.mp3', 'audio'],
  ['.wav', 'audio'],
  ['.m4a', 'audio'],
  ['.ogg', 'audio'],
  ['.webm', 'audio'],
])

/** Absolute path check for the host platform (also testable with an explicit platform). */
export function isAbsoluteHostPath(value, platform = process.platform) {
  if (typeof value !== 'string' || value === '') return false
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value)
  }
  return value.startsWith('/')
}

/** Prefix containment for already-resolved paths; Windows comparison is case-insensitive. */
export function isPathContained(real, root, platform = process.platform) {
  if (typeof real !== 'string' || typeof root !== 'string' || real === '' || root === '') return false
  const normalize = (value) => {
    if (platform !== 'win32') return value
    return value.replaceAll('/', '\\').toLowerCase()
  }
  const target = normalize(real)
  const base = normalize(root)
  if (target === base) return true
  const separator = platform === 'win32' ? '\\' : '/'
  const prefix = base.endsWith(separator) ? base : `${base}${separator}`
  return target.startsWith(prefix)
}

/** Validate a relative asset path under `/assets/` (supports nested subdirectories). */
export function isValidAssetPath(relativePath) {
  if (typeof relativePath !== 'string' || relativePath === '') return false
  const segments = relativePath.split('/')
  if (segments.length > 6) return false
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..' && ASSET_SEGMENT.test(segment))
}

/** Read an embedded web asset when running as a single-file binary, or undefined from source. */
function getEmbeddedWebAssets() {
  const bundle = globalThis.__EASYREMOTE_EMBEDDED_WEB__
  return bundle instanceof Map ? bundle : undefined
}

/** Deterministic short version of the shipped web assets plus the gateway version. */
export async function computeWebAssetVersion(webRoot, version = '') {
  const embedded = getEmbeddedWebAssets()
  if (embedded !== undefined) {
    const files = [...embedded.keys()].sort()
    const hash = createHash('sha256')
    hash.update(String(version))
    hash.update('\0')
    for (const relative of files) {
      hash.update(relative)
      hash.update('\0')
      hash.update(embedded.get(relative))
      hash.update('\0')
    }
    return hash.digest('hex').slice(0, 16)
  }
  const files = []
  const walk = async (dir, prefix) => {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(join(dir, entry.name), relative)
      } else if (entry.isFile()) {
        files.push(relative)
      }
    }
  }
  await walk(webRoot, '')
  files.sort()
  const hash = createHash('sha256')
  hash.update(String(version))
  hash.update('\0')
  for (const relative of files) {
    const content = await fs.readFile(join(webRoot, ...relative.split('/')))
    hash.update(relative)
    hash.update('\0')
    hash.update(content)
    hash.update('\0')
  }
  return hash.digest('hex').slice(0, 16)
}

/** Fill the Service Worker cache version placeholder so caches change with the web build. */
export function renderServiceWorker(source, version) {
  if (typeof source !== 'string') throw new TypeError('Service Worker 源码必须是字符串')
  const normalized = String(version ?? '')
  if (!/^[A-Za-z0-9._-]+$/.test(normalized)) throw new Error('Service Worker 缓存版本无效')
  if (!source.includes(SW_CACHE_VERSION_TOKEN)) throw new Error('Service Worker 缺少缓存版本占位符')
  return source.replaceAll(SW_CACHE_VERSION_TOKEN, normalized)
}

const STATIC_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
])
const HTML_CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

function securityHeaders() {
  return {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
    'cross-origin-resource-policy': 'same-origin',
  }
}

export async function cleanupUploads(home, { maxAgeMs = UPLOAD_MAX_AGE_MS, now = Date.now() } = {}) {
  const dir = join(home, 'uploads')
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return 0
    throw error
  }
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const target = join(dir, entry.name)
    try {
      const stats = await fs.stat(target)
      if (now - stats.mtimeMs > maxAgeMs) {
        await fs.unlink(target)
        removed += 1
      }
    } catch {
      // A concurrent upload or cleanup may have removed the same file.
    }
  }
  return removed
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    ...securityHeaders(),
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  })
  res.end(body)
}

function readBody(req, limit) {
  return new Promise((resolveBody, reject) => {
    const chunks = []
    let total = 0
    let done = false
    const fail = (error) => {
      if (done) return
      done = true
      reject(error)
    }
    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > limit) {
        fail(new HttpError('请求体过大', 413, 'payload-too-large'))
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolveBody(Buffer.concat(chunks))
    })
    req.on('error', fail)
    req.on('aborted', () => fail(new HttpError('请求被中断', 400)))
  })
}

async function readJson(req, limit) {
  const raw = await readBody(req, limit)
  if (raw.length === 0) return {}
  try {
    return JSON.parse(raw.toString('utf8'))
  } catch {
    throw new HttpError('请求体不是有效 JSON', 400)
  }
}

function parseHost(hostHeader) {
  if (typeof hostHeader !== 'string' || hostHeader.trim() === '') return undefined
  try {
    const url = new URL(`http://${hostHeader.trim()}`)
    if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
      return undefined
    }
    return { hostname: url.hostname.toLowerCase().replace(/\.$/, ''), port: url.port }
  } catch {
    return undefined
  }
}

function hasTunnelHeaders(headers) {
  return Boolean(headers['cf-access-jwt-assertion'] || headers['cf-connecting-ip']
    || headers['cf-ray'] || headers['x-forwarded-for'])
}

function isAllowedOrigin(origin, { local, remote, port, hostHeader }) {
  if (origin === undefined || origin === '') return true
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (local) {
    if (url.protocol !== 'http:') return false
    if (!isLoopbackHostname(url.hostname.toLowerCase())) return false
    const originPort = url.port === '' ? '80' : url.port
    return originPort === String(port) && hostHeader !== undefined
  }
  return url.protocol === 'https:' && url.hostname.toLowerCase() === remote.publicHostname && url.port === ''
}

export class Gateway {
  #home
  #version
  #logger
  #harness
  #service
  #sessionSecret
  #server
  #port = 0
  #sockets = new Set()
  #sseClients = new Map()
  #uploadCleanupTimer
  #uploadActive = 0
  #uploadTimeoutMs
  #webAssetVersion

  constructor({ home, version, logger, harness, service, sessionSecret, uploadTimeoutMs = UPLOAD_TIMEOUT_MS }) {
    this.#home = home
    this.#version = version
    this.#logger = logger
    this.#harness = harness
    this.#service = service
    this.#sessionSecret = sessionSecret
    this.#uploadTimeoutMs = uploadTimeoutMs
  }

  setSessionSecret(secret) {
    if (!Buffer.isBuffer(secret) && !(secret instanceof Uint8Array)) {
      throw new TypeError('session secret 必须是 Buffer')
    }
    this.#sessionSecret = Buffer.from(secret)
  }

  address() {
    return `http://127.0.0.1:${this.#port}`
  }

  async start(port) {
    this.#server = http.createServer((req, res) => {
      void this.#handle(req, res).catch((error) => this.#fail(res, error))
    })
    this.#server.on('connection', (socket) => {
      this.#sockets.add(socket)
      socket.on('close', () => this.#sockets.delete(socket))
    })
    await new Promise((resolveListen, reject) => {
      this.#server.once('error', reject)
      this.#server.listen(port, '127.0.0.1', () => {
        this.#server.off('error', reject)
        resolveListen()
      })
    })
    const address = this.#server.address()
    this.#port = typeof address === 'object' && address !== null ? address.port : port
    if (this.#uploadCleanupTimer === undefined) {
      this.#uploadCleanupTimer = setInterval(() => {
        void cleanupUploads(this.#home).catch((error) => {
          this.#logger?.warn?.(`easyremote: 清理上传文件失败（${errorMessage(error)}）`)
        })
      }, UPLOAD_CLEANUP_INTERVAL_MS)
      this.#uploadCleanupTimer.unref?.()
    }
    await cleanupUploads(this.#home).catch((error) => {
      this.#logger?.warn?.(`easyremote: 清理上传文件失败（${errorMessage(error)}）`)
    })
  }

  async stop() {
    if (this.#uploadCleanupTimer !== undefined) {
      clearInterval(this.#uploadCleanupTimer)
      this.#uploadCleanupTimer = undefined
    }
    for (const client of [...this.#sseClients.values()]) client.close()
    this.#sseClients.clear()
    for (const socket of this.#sockets) socket.destroy()
    this.#sockets.clear()
    if (this.#server === undefined) return
    const server = this.#server
    this.#server = undefined
    await new Promise((resolveClose) => {
      server.close(() => resolveClose())
    })
  }

  #fail(res, error) {
    if (res.headersSent) {
      try {
        res.end()
      } catch {
        // Connection already gone.
      }
      return
    }
    if (error instanceof HttpError) {
      sendJson(res, error.statusCode, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    this.#logger?.error?.(`easyremote: 请求处理失败（${errorMessage(error)}）`)
    sendJson(res, 500, { ok: false, error: { code: 'internal-error', message: '服务器内部错误' } })
  }

  #authenticate(req) {
    const { remote, jwks } = this.#service.getRemote()
    const host = parseHost(req.headers.host)
    if (host === undefined) return { ok: false, status: 400, message: '缺少或无效的 Host 请求头' }
    const address = req.socket.remoteAddress ?? ''
    const loopbackSocket = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
    const localHostname = isLoopbackHostname(host.hostname)
    if (loopbackSocket && localHostname && !hasTunnelHeaders(req.headers)) {
      return { ok: true, local: true, host }
    }
    if (remote === undefined || host.hostname !== remote.publicHostname) {
      return { ok: false, status: 403, message: '不允许的 Host：请通过本机 127.0.0.1 地址或已配置的公网主机名访问' }
    }
    const sessionToken = readCookie(req.headers, SESSION_COOKIE)
    const session = verifySessionToken(this.#sessionSecret, sessionToken)
    if (session !== undefined) {
      if (session.host === remote.publicHostname && session.aud === remote.audience) {
        if (!isIdentityAllowed(session, remote.allowedIdentities)) {
          return { ok: false, status: 403, message: '当前 Cloudflare Access 身份不在允许列表中' }
        }
        return { ok: true, local: false, host, claims: session }
      }
      // Tokens issued for another hostname/audience fall through to a fresh Access JWT check.
    }
    const accessToken = (typeof req.headers['cf-access-jwt-assertion'] === 'string'
      ? req.headers['cf-access-jwt-assertion']
      : undefined) ?? readCookie(req.headers, 'CF_Authorization')
    if (accessToken !== undefined && accessToken !== '' && jwks !== undefined) {
      const verified = verifyAccessJwt(accessToken, {
        issuer: remote.issuer,
        audience: remote.audience,
        clockSkewSeconds: remote.clockSkewSeconds,
        keys: jwks.keys,
      })
      if (verified.ok) {
        if (!isIdentityAllowed(verified.claims, remote.allowedIdentities)) {
          return { ok: false, status: 403, message: '当前 Cloudflare Access 身份不在允许列表中' }
        }
        const token = createSessionToken(this.#sessionSecret, {
          ...verified.claims,
          host: remote.publicHostname,
          aud: remote.audience,
        })
        return {
          ok: true,
          local: false,
          host,
          claims: verified.claims,
          setCookie: buildSessionCookie(token),
        }
      }
      if (verified.unknownKid) jwks.maybeRefresh()
    }
    return { ok: false, status: 401, message: '需要先通过 Cloudflare Access 登录' }
  }

  async #handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname
    const method = req.method ?? 'GET'
    const host = parseHost(req.headers.host)
    if (host === undefined) {
      sendJson(res, 400, { ok: false, error: { code: 'bad-host', message: '缺少或无效的 Host 请求头' } })
      return
    }
    if (pathname === '/api/health' && method === 'GET') {
      const { remote } = this.#service.getRemote()
      const loopback = isLoopbackHostname(host.hostname)
      const publicHost = remote?.publicHostname === host.hostname
      if (!loopback && !publicHost) {
        sendJson(res, 400, { ok: false, error: { code: 'bad-host', message: '不接受的 Host 请求头' } })
        return
      }
      sendJson(res, 200, { ok: true, version: this.#version })
      return
    }

    const auth = this.#authenticate(req)
    if (!auth.ok) {
      sendJson(res, auth.status, { ok: false, error: { code: 'unauthorized', message: auth.message } })
      return
    }
    const extraHeaders = auth.setCookie === undefined ? {} : { 'set-cookie': auth.setCookie }

    if (WRITE_METHODS.has(method)) {
      const { remote } = this.#service.getRemote()
      const origin = req.headers.origin
      if (!isAllowedOrigin(origin, {
        local: auth.local,
        remote,
        port: this.#port,
        hostHeader: req.headers.host,
      }) || req.headers['sec-fetch-site'] === 'cross-site') {
        sendJson(res, 403, { ok: false, error: { code: 'bad-origin', message: '跨站请求已拒绝' } })
        return
      }
      if ((origin === undefined || origin === '') && req.headers['x-requested-with'] !== 'easyremote') {
        sendJson(res, 403, {
          ok: false,
          error: { code: 'missing-requested-with', message: '缺少 X-Requested-With 请求头' },
        })
        return
      }
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      await this.#serveStatic(res, 'index.html', extraHeaders, true)
      return
    }
    if (method === 'GET' && pathname === '/manifest.webmanifest') {
      await this.#serveStatic(res, 'manifest.webmanifest', extraHeaders, false)
      return
    }
    if (method === 'GET' && pathname === '/sw.js') {
      await this.#serveServiceWorker(res, extraHeaders)
      return
    }
    if (method === 'GET' && pathname === '/offline.html') {
      await this.#serveStatic(res, 'offline.html', extraHeaders, true)
      return
    }
    if (method === 'GET' && pathname === '/icon.svg') {
      await this.#serveStatic(res, 'icon.svg', extraHeaders, false)
      return
    }
    if (method === 'GET' && pathname.startsWith('/assets/')) {
      const name = pathname.slice('/assets/'.length)
      if (!isValidAssetPath(name)) {
        sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '资源不存在' } })
        return
      }
      await this.#serveStatic(res, name, extraHeaders, false)
      return
    }

    if (method === 'GET' && pathname === '/api/state') {
      const state = await this.#service.describe()
      sendJson(res, 200, { ok: true, local: auth.local, clients: this.#sseClients.size, ...state }, extraHeaders)
      return
    }
    if (method === 'POST' && pathname === '/api/logout') {
      const { remote } = this.#service.getRemote()
      const logoutUrl = !auth.local && remote !== undefined ? `${remote.issuer}/cdn-cgi/access/logout` : ''
      sendJson(res, 200, { ok: true, logoutUrl }, { ...extraHeaders, 'set-cookie': clearSessionCookie() })
      return
    }
    if (method === 'GET' && pathname === '/api/events') {
      this.#handleEvents(req, res, auth, extraHeaders)
      return
    }
    if (method === 'GET' && pathname === '/api/file') {
      await this.#serveImageFile(url.searchParams.get('path'), res, extraHeaders)
      return
    }
    if (method === 'GET' && pathname === '/api/stat') {
      await this.#handleStat(url.searchParams.get('path'), res, extraHeaders)
      return
    }
    if (method === 'POST' && pathname === '/api/rpc') {
      const body = await readJson(req, MAX_JSON_BACKEND_BYTES)
      if (body === null || typeof body !== 'object' || typeof body.method !== 'string' || body.method === '') {
        sendJson(res, 400, { ok: false, error: { code: -32600, message: '需要 { method, params }' } }, extraHeaders)
        return
      }
      try {
        const result = await this.#harness.rpc(body.method, body.params)
        sendJson(res, 200, { ok: true, result }, extraHeaders)
      } catch (error) {
        const payload = typeof error?.toJSON === 'function'
          ? error.toJSON()
          : { code: -32000, message: errorMessage(error) }
        sendJson(res, 200, { ok: false, error: payload }, extraHeaders)
      }
      return
    }
    if (method === 'POST' && pathname === '/api/respond') {
      const body = await readJson(req, MAX_JSON_BACKEND_BYTES)
      if (body === null || typeof body !== 'object') {
        sendJson(res, 400, { ok: false, error: { code: -32600, message: '需要 { requestId, result }' } }, extraHeaders)
        return
      }
      try {
        const result = this.#harness.respondToServerRequest(body.requestId, { result: body.result, error: body.error })
        sendJson(res, 200, { ok: true, ...result }, extraHeaders)
      } catch (error) {
        const status = typeof error?.statusCode === 'number' ? error.statusCode : 400
        sendJson(res, status, {
          ok: false,
          error: { code: error?.code ?? 'bad-request', message: errorMessage(error) },
        }, extraHeaders)
      }
      return
    }
    if (method === 'POST' && pathname === '/api/upload') {
      await this.#handleUpload(req, res, extraHeaders)
      return
    }
    if (method === 'POST' && pathname === '/api/hooks/notify') {
      if (!auth.local) {
        sendJson(res, 403, {
          ok: false,
          error: { code: 'local-only', message: 'Hook 通知接口仅允许本机回环调用' },
        }, extraHeaders)
        return
      }
      const body = await readJson(req, MAX_JSON_BACKEND_BYTES)
      const result = typeof this.#service.notifyDesktopHook === 'function'
        ? await this.#service.notifyDesktopHook(body)
        : { sent: false }
      sendJson(res, 200, { ok: true, ...result }, extraHeaders)
      return
    }
    if (method === 'POST' && pathname.startsWith('/api/setup/')) {
      if (!auth.local) {
        sendJson(res, 403, {
          ok: false,
          error: { code: 'read-only', message: '公网访问下设置页为只读，请在本机打开页面修改远程访问设置' },
        }, extraHeaders)
        return
      }
      await this.#handleSetup(req, res, pathname, extraHeaders)
      return
    }

    sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '接口不存在' } }, extraHeaders)
  }

  async #handleSetup(req, res, pathname, extraHeaders) {
    const body = await readJson(req, MAX_JSON_BACKEND_BYTES)
    let result
    let headers = extraHeaders
    if (pathname === '/api/setup/revoke-sessions') {
      result = await this.#service.revokeSessions()
      headers = { ...extraHeaders, 'set-cookie': clearSessionCookie() }
    } else if (pathname === '/api/setup/save') {
      result = await this.#service.saveSetup(body)
    } else if (pathname === '/api/setup/provision') {
      result = await this.#service.provision(body)
    } else if (pathname === '/api/setup/clear-credential') {
      result = await this.#service.clearCredential(body)
    } else if (pathname === '/api/setup/restart-harness') {
      result = await this.#service.restartHarness()
    } else {
      sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '接口不存在' } }, extraHeaders)
      return
    }
    const state = await this.#service.describe()
    sendJson(res, 200, { ok: true, ...result, state }, headers)
  }

  async #handleUpload(req, res, extraHeaders) {
    const rawName = req.headers['x-file-name']
    if (typeof rawName !== 'string' || rawName === '') {
      sendJson(res, 400, { ok: false, error: { code: 'missing-file-name', message: '缺少 X-File-Name 请求头' } }, extraHeaders)
      return
    }
    let name
    try {
      name = decodeURIComponent(rawName)
    } catch {
      sendJson(res, 400, { ok: false, error: { code: 'invalid-file-name', message: 'X-File-Name 编码无效' } }, extraHeaders)
      return
    }
    const ext = extname(name).toLowerCase()
    if (!UPLOAD_TYPES.has(ext)) {
      sendJson(res, 400, {
        ok: false,
        error: { code: 'unsupported-type', message: `不支持的文件类型：${ext === '' ? '未知' : ext}` },
      }, extraHeaders)
      return
    }
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
      sendJson(res, 413, { ok: false, error: { code: 'payload-too-large', message: '文件过大（上限 20 MB）' } }, extraHeaders)
      return
    }
    if (this.#uploadActive >= MAX_UPLOAD_CONCURRENCY) {
      sendJson(res, 429, {
        ok: false,
        error: { code: 'too-many-uploads', message: '上传并发过多，请稍后再试' },
      }, extraHeaders)
      return
    }
    this.#uploadActive += 1
    const dir = join(this.#home, 'uploads')
    const temp = join(dir, `.upload-${randomUUID()}.tmp`)
    let handle
    let timedOut = false
    const timeoutError = new HttpError('上传超时', 408, 'upload-timeout')
    let timer
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(timeoutError)
      }, this.#uploadTimeoutMs)
      timer.unref?.()
    })
    timeoutPromise.catch(() => {})
    try {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 })
      handle = await fs.open(temp, 'wx', 0o600)
      const iterator = req.iterator({ destroyOnReturn: false })
      let total = 0
      while (true) {
        if (timedOut) throw timeoutError
        const { value, done } = await Promise.race([iterator.next(), timeoutPromise])
        if (done) break
        total += value.length
        if (total > MAX_UPLOAD_BYTES) {
          req.resume()
          throw new HttpError('文件过大（上限 20 MB）', 413, 'payload-too-large')
        }
        await handle.write(value)
      }
      if (timedOut) throw timeoutError
      if (Number.isFinite(declared) && total !== declared) {
        throw new HttpError('上传未完成', 400, 'upload-incomplete')
      }
      if (total === 0) throw new HttpError('文件为空', 400, 'empty-file')
      await handle.close()
      handle = undefined
      if (timedOut) throw timeoutError
      const target = join(dir, `${randomUUID()}${ext}`)
      await fs.rename(temp, target)
      sendJson(res, 200, {
        ok: true,
        path: target,
        size: total,
        kind: UPLOAD_TYPES.get(ext),
      }, extraHeaders)
    } catch (error) {
      await handle?.close().catch(() => {})
      await fs.unlink(temp).catch(() => {})
      if (timedOut) {
        req.pause()
        res.shouldKeepAlive = false
        res.setHeader('connection', 'close')
        res.once('close', () => req.destroy())
        throw error
      }
      if (error instanceof HttpError && error.code === 'upload-incomplete'
        && (req.aborted || req.destroyed || res.destroyed)) return
      if (error instanceof HttpError) throw error
      if (req.aborted || req.destroyed || res.destroyed) return
      throw error
    } finally {
      clearTimeout(timer)
      this.#uploadActive -= 1
    }
  }

  async #containedFilePath(rawPath) {
    if (!isAbsoluteHostPath(rawPath)) {
      throw new HttpError('缺少有效的文件路径', 400, 'bad-path')
    }
    let real
    try {
      real = await fs.realpath(rawPath)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        throw new HttpError('文件不存在', 404, 'not-found')
      }
      throw error
    }
    const candidates = [join(this.#home, 'uploads')]
    if (typeof this.#harness.getWorkspaceRoots === 'function') {
      for (const root of this.#harness.getWorkspaceRoots() ?? []) candidates.push(root)
    }
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || candidate === '') continue
      let root
      try {
        root = await fs.realpath(candidate)
      } catch {
        continue
      }
      if (isPathContained(real, root)) return real
    }
    throw new HttpError('不允许访问工作区以外的文件', 403, 'forbidden-path')
  }

  async #handleStat(rawPath, res, extraHeaders) {
    try {
      const real = await this.#containedFilePath(rawPath)
      let stats
      try {
        stats = await fs.stat(real)
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
          throw new HttpError('文件不存在', 404, 'not-found')
        }
        throw error
      }
      sendJson(res, 200, {
        ok: true,
        size: stats.size,
        isFile: stats.isFile(),
        isDirectory: stats.isDirectory(),
      }, extraHeaders)
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.statusCode, { ok: false, error: { code: error.code, message: error.message } }, extraHeaders)
        return
      }
      throw error
    }
  }

  async #serveImageFile(rawPath, res, extraHeaders) {
    const types = new Map([
      ['.png', 'image/png'],
      ['.jpg', 'image/jpeg'],
      ['.jpeg', 'image/jpeg'],
      ['.webp', 'image/webp'],
      ['.gif', 'image/gif'],
      ['.bmp', 'image/bmp'],
      ['.avif', 'image/avif'],
      ['.heic', 'image/heic'],
      ['.heif', 'image/heif'],
    ])
    const path = typeof rawPath === 'string' ? rawPath : ''
    if (!isAbsoluteHostPath(path)) {
      sendJson(res, 400, { ok: false, error: { code: 'bad-path', message: '缺少有效的文件路径' } }, extraHeaders)
      return
    }
    const type = types.get(extname(path).toLowerCase())
    if (type === undefined) {
      sendJson(res, 415, { ok: false, error: { code: 'unsupported-type', message: '仅支持图片文件预览' } }, extraHeaders)
      return
    }
    let real
    try {
      real = await this.#containedFilePath(path)
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.statusCode, { ok: false, error: { code: error.code, message: error.message } }, extraHeaders)
        return
      }
      throw error
    }
    let stats
    try {
      stats = await fs.stat(real)
    } catch {
      sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '文件不存在' } }, extraHeaders)
      return
    }
    if (!stats.isFile()) {
      sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '文件不存在' } }, extraHeaders)
      return
    }
    if (stats.size > 15 * 1024 * 1024) {
      sendJson(res, 413, { ok: false, error: { code: 'payload-too-large', message: '图片过大（上限 15 MB）' } }, extraHeaders)
      return
    }
    res.writeHead(200, {
      ...securityHeaders(),
      'content-type': type,
      'content-length': stats.size,
      'content-disposition': 'inline',
      ...extraHeaders,
    })
    const stream = createReadStream(real)
    stream.on('error', (error) => {
      this.#logger?.error?.(`easyremote: 读取文件失败（${errorMessage(error)}）`)
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: { code: 'internal-error', message: '服务器内部错误' } }, extraHeaders)
      } else {
        res.destroy()
      }
    })
    res.on('close', () => {
      stream.destroy()
    })
    stream.pipe(res)
  }

  #handleEvents(req, res, _auth, extraHeaders) {
    if (this.#sseClients.size >= MAX_SSE_CLIENTS) {
      let oldestId
      let oldestAt = Infinity
      for (const [id, client] of this.#sseClients) {
        if (client.createdAt < oldestAt) {
          oldestAt = client.createdAt
          oldestId = id
        }
      }
      if (oldestId !== undefined) this.#sseClients.get(oldestId)?.close()
    }
    const clientId = randomUUID()
    const write = (chunk) => {
      if (res.writableEnded || res.destroyed) return
      if (res.writableLength > MAX_SSE_BUFFER_BYTES) {
        res.destroy()
        return
      }
      if (res.write(chunk) === false && res.writableLength > MAX_SSE_BUFFER_BYTES) res.destroy()
    }
    res.writeHead(200, {
      ...securityHeaders(),
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...extraHeaders,
    })
    const send = (event, data) => {
      write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    const onEvent = (event) => {
      if (event.type === 'notification') {
        send('notification', { method: event.method, params: event.params })
      } else if (event.type === 'serverRequest') {
        send('serverRequest', {
          requestId: event.requestId,
          method: event.method,
          params: event.params,
          receivedAt: event.receivedAt,
        })
      } else if (event.type === 'serverRequestResolved') {
        send('serverRequestResolved', { requestId: event.requestId })
      } else if (event.type === 'status') {
        send('status', { harness: event.bridge ?? event.harness })
      }
    }
    this.#harness.on('event', onEvent)
    const heartbeat = setInterval(() => {
      write(': ping\n\n')
    }, 20_000)
    heartbeat.unref?.()
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      clearInterval(heartbeat)
      this.#harness.off('event', onEvent)
      this.#sseClients.delete(clientId)
    }
    const close = () => {
      cleanup()
      if (!res.writableEnded && !res.destroyed) res.destroy()
    }
    this.#sseClients.set(clientId, { res, createdAt: Date.now(), close })
    req.on('close', cleanup)
    res.on('close', cleanup)
    res.on('error', cleanup)
    write('retry: 3000\n\n')
    send('ready', {
      pendingServerRequests: this.#harness.getPendingRequests(),
      harness: this.#harness.status(),
      serverTime: Date.now(),
    })
  }

  async #serveStatic(res, relativePath, extraHeaders, html) {
    const embedded = getEmbeddedWebAssets()
    let body
    let type
    if (embedded !== undefined) {
      const normalized = relativePath.replaceAll('\\', '/')
      body = embedded.get(normalized)
      if (body === undefined) {
        sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '资源不存在' } }, extraHeaders)
        return
      }
      type = STATIC_TYPES.get(extname(normalized)) ?? 'application/octet-stream'
    } else {
      const target = resolve(WEB_ROOT, relativePath)
      if (target !== WEB_ROOT && !target.startsWith(`${WEB_ROOT}${sep}`)) {
        sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '资源不存在' } })
        return
      }
      try {
        body = await fs.readFile(target)
      } catch (error) {
        if (error?.code === 'ENOENT') {
          sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '资源不存在' } }, extraHeaders)
          return
        }
        throw error
      }
      type = STATIC_TYPES.get(extname(target)) ?? 'application/octet-stream'
    }
    res.writeHead(200, {
      ...securityHeaders(),
      'content-type': type,
      'content-length': body.length,
      ...(html ? { 'content-security-policy': HTML_CSP } : {}),
      ...extraHeaders,
    })
    res.end(body)
  }

  async #serveServiceWorker(res, extraHeaders) {
    const embedded = getEmbeddedWebAssets()
    let source
    if (embedded !== undefined) {
      const raw = embedded.get('sw.js')
      if (raw === undefined) {
        sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '资源不存在' } }, extraHeaders)
        return
      }
      source = raw.toString('utf8')
    } else {
      try {
        source = await fs.readFile(join(WEB_ROOT, 'sw.js'), 'utf8')
      } catch (error) {
        if (error?.code === 'ENOENT') {
          sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '资源不存在' } }, extraHeaders)
          return
        }
        throw error
      }
    }
    const version = await this.#getWebAssetVersion()
    const body = Buffer.from(renderServiceWorker(source, version), 'utf8')
    res.writeHead(200, {
      ...securityHeaders(),
      'content-type': STATIC_TYPES.get('.js'),
      'content-length': body.length,
      'cache-control': 'no-cache',
      'service-worker-allowed': '/',
      ...extraHeaders,
    })
    res.end(body)
  }

  async #getWebAssetVersion() {
    const pending = this.#webAssetVersion ??= computeWebAssetVersion(WEB_ROOT, this.#version)
    try {
      return await pending
    } catch (error) {
      if (this.#webAssetVersion === pending) this.#webAssetVersion = undefined
      throw error
    }
  }
}
