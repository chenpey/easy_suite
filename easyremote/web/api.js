/**
 * Browser-side API helpers: JSON-RPC passthrough, setup endpoints, uploads and
 * the SSE event stream with automatic reconnect (EventSource handles retry).
 */
export class ApiError extends Error {
  constructor(message, code, data) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.data = data
  }
}

const AUTH_EXPIRED_MESSAGE = '登录状态已失效，请重新通过 Cloudflare Access 登录'
const AUTH_ERROR_CODES = new Set(['unauthorized', 'unauthenticated'])
const authExpiredListeners = new Set()

export function onAuthExpired(listener) {
  if (typeof listener !== 'function') return () => {}
  authExpiredListeners.add(listener)
  return () => {
    authExpiredListeners.delete(listener)
  }
}

function notifyAuthExpired() {
  for (const listener of [...authExpiredListeners]) {
    try {
      listener()
    } catch {
      // One broken listener must not block the rest of the app from noticing.
    }
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      const event = typeof CustomEvent === 'function'
        ? new CustomEvent('easyremote:auth-expired')
        : undefined
      if (event !== undefined) window.dispatchEvent(event)
    } catch {
      // Event dispatch is best-effort.
    }
  }
}

function authExpiredError() {
  return new ApiError(AUTH_EXPIRED_MESSAGE, 'unauthorized', { authExpired: true })
}

export function isHtmlContentType(contentType) {
  return typeof contentType === 'string' && /^\s*text\/html\b/i.test(contentType)
}

export function isJsonContentType(contentType) {
  return typeof contentType === 'string' && /^\s*application\/(?:[a-z0-9.+-]*\+)?json\b/i.test(contentType)
}

export function isHtmlLoginBody(body) {
  if (typeof body !== 'string') return false
  const head = body.trimStart().slice(0, 512).toLowerCase()
  if (head === '') return false
  return head.startsWith('<!doctype html') || head.startsWith('<html')
    || head.startsWith('<head') || head.startsWith('<body')
}

/** True when a JSON 401/403 carries a concrete business error code, not an auth failure. */
export function isBusinessJsonError(status, contentType, text) {
  if (status !== 401 && status !== 403) return false
  if (!isJsonContentType(contentType)) return false
  if (typeof text !== 'string' || text === '') return false
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    return false
  }
  if (payload === null || typeof payload !== 'object') return false
  const code = payload.error?.code ?? payload.code
  if (typeof code !== 'string' || code === '') return false
  return !AUTH_ERROR_CODES.has(code)
}

function isTransportAuthExpired(response) {
  if (response === undefined || response === null) return false
  if (response.type === 'opaqueredirect' || response.status === 0) return true
  if (response.redirected === true) return true
  const status = Number(response.status)
  if (status >= 300 && status < 400) return true
  const contentType = response.headers?.get?.('content-type') ?? ''
  return isHtmlContentType(contentType)
}

/** Detect Cloudflare Access expiry (edge redirect, HTML login page or auth 401/403). */
export function isAuthExpiredResponse(response, text) {
  if (isTransportAuthExpired(response)) return true
  if (text !== undefined && isHtmlLoginBody(text)) return true
  const status = Number(response?.status)
  if (status === 401 || status === 403) {
    if (text === undefined) return true
    const contentType = response.headers?.get?.('content-type') ?? ''
    return !isBusinessJsonError(status, contentType, text)
  }
  return false
}

/**
 * Fetch an /api endpoint without letting edge login redirects turn into a
 * cross-origin request (which would otherwise surface as an opaque/CORS error).
 */
export async function apiFetch(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    redirect: 'manual',
  })
  const status = Number(response.status)
  let text
  if ((status === 401 || status === 403)
    && isJsonContentType(response.headers?.get?.('content-type') ?? '')
    && typeof response.clone === 'function') {
    try {
      text = await response.clone().text()
    } catch {
      text = ''
    }
  }
  if (isAuthExpiredResponse(response, text)) {
    notifyAuthExpired()
    throw authExpiredError()
  }
  return response
}

async function parseResponse(response) {
  if (isTransportAuthExpired(response)) {
    notifyAuthExpired()
    throw authExpiredError()
  }
  let text
  try {
    text = await response.text()
  } catch {
    throw new ApiError(`服务器响应无效（HTTP ${response.status}）`, response.status)
  }
  if (isAuthExpiredResponse(response, text)) {
    notifyAuthExpired()
    throw authExpiredError()
  }
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new ApiError(`服务器响应无效（HTTP ${response.status}）`, response.status)
  }
  if (payload === null || typeof payload !== 'object' || !payload.ok) {
    throw new ApiError(payload?.error?.message ?? '请求失败', payload?.error?.code, payload?.error?.data)
  }
  return payload
}

export async function rpc(method, params = {}) {
  const response = await apiFetch('/api/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'easyremote' },
    body: JSON.stringify({ method, params }),
  })
  const payload = await parseResponse(response)
  return payload.result
}

export async function postJson(path, body = {}) {
  const response = await apiFetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'easyremote' },
    body: JSON.stringify(body),
  })
  const payload = await parseResponse(response)
  const { ok: _ok, ...rest } = payload
  return rest
}

export async function getJson(path) {
  const response = await apiFetch(path)
  const payload = await parseResponse(response)
  const { ok: _ok, ...rest } = payload
  return rest
}

export async function fetchState() {
  return getJson('/api/state')
}

export function bytesToBase64(bytes) {
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  }
  return btoa(binary)
}

export function base64ToBytes(text) {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

export async function uploadFile(file) {
  const response = await apiFetch('/api/upload', {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-file-name': encodeURIComponent(file.name),
      'x-requested-with': 'easyremote',
    },
    body: file,
  })
  const payload = await parseResponse(response)
  const { ok: _ok, ...rest } = payload
  return rest
}

export async function respondServerRequest(requestId, payload) {
  return postJson('/api/respond', { requestId, ...payload })
}

/**
 * Subscribe to the gateway SSE stream. Returns a close function.
 * `onConnection` receives 'connecting' | 'open' | 'reconnecting'.
 */
export function connectEvents(handlers) {
  let source
  let closed = false
  let probePromise = null
  let reconnectTimer

  const clearReconnect = () => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
  }

  const failUnauthorized = () => {
    if (closed) return
    closed = true
    clearReconnect()
    source?.close()
    handlers.onUnauthorized?.()
  }
  const unsubscribeAuth = onAuthExpired(failUnauthorized)

  const probeState = () => {
    if (probePromise !== null) return probePromise
    probePromise = apiFetch('/api/state')
      .then(async (response) => {
        const contentType = response.headers?.get?.('content-type') ?? ''
        if (isHtmlContentType(contentType)) {
          notifyAuthExpired()
          return true
        }
        if (!/application\/json/i.test(contentType)) {
          const text = await response.text().catch(() => '')
          if (isHtmlLoginBody(text)) {
            notifyAuthExpired()
            return true
          }
        }
        return false
      })
      .catch((error) => error instanceof ApiError && error.data?.authExpired === true)
      .finally(() => {
        probePromise = null
      })
    return probePromise
  }

  const scheduleReconnect = () => {
    if (closed || reconnectTimer !== undefined) return
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      ensure()
    }, 3000)
  }

  const ensure = () => {
    if (closed) return
    source?.close()
    handlers.onConnection?.('connecting')
    const stream = new EventSource('/api/events')
    source = stream
    stream.addEventListener('open', () => {
      if (source === stream) handlers.onConnection?.('open')
    })
    stream.addEventListener('ready', (event) => {
      if (source === stream) handlers.onReady?.(JSON.parse(event.data))
    })
    stream.addEventListener('notification', (event) => {
      if (source === stream) handlers.onNotification?.(JSON.parse(event.data))
    })
    stream.addEventListener('serverRequest', (event) => {
      if (source === stream) handlers.onServerRequest?.(JSON.parse(event.data))
    })
    stream.addEventListener('serverRequestResolved', (event) => {
      if (source === stream) handlers.onServerRequestResolved?.(JSON.parse(event.data))
    })
    stream.addEventListener('status', (event) => {
      if (source === stream) handlers.onStatus?.(JSON.parse(event.data))
    })
    stream.addEventListener('error', () => {
      if (closed || source !== stream) return
      handlers.onConnection?.('reconnecting')
      const shouldReconnect = stream.readyState === EventSource.CLOSED
      void probeState().then((unauthorized) => {
        if (closed || source !== stream) return
        if (unauthorized) {
          notifyAuthExpired()
          return
        }
        if (shouldReconnect) scheduleReconnect()
      })
    })
  }
  ensure()
  return () => {
    closed = true
    clearReconnect()
    unsubscribeAuth()
    source?.close()
  }
}
