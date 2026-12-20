import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'
import {
  ApiError,
  apiFetch,
  connectEvents,
  getJson,
  isAuthExpiredResponse,
  isBusinessJsonError,
  isHtmlLoginBody,
  onAuthExpired,
  postJson,
} from '../web/api.js'
import { renderServiceWorker } from '../src/runtime/gateway.js'

test('auth expiry detection covers edge redirects, 401/403 and HTML login pages', () => {
  assert.equal(isAuthExpiredResponse({ status: 0, type: 'opaqueredirect', headers: new Headers() }), true)
  assert.equal(isAuthExpiredResponse({ status: 302, type: 'opaqueredirect', headers: new Headers() }), true)
  assert.equal(isAuthExpiredResponse({ status: 302, headers: new Headers() }), true)
  assert.equal(isAuthExpiredResponse({ status: 401, headers: new Headers() }), true)
  assert.equal(isAuthExpiredResponse({ status: 403, headers: new Headers() }), true)
  assert.equal(isAuthExpiredResponse({
    status: 200,
    redirected: true,
    headers: new Headers({ 'content-type': 'application/json' }),
  }), true)
  assert.equal(isAuthExpiredResponse({
    status: 200,
    type: 'basic',
    redirected: false,
    headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
  }), true)

  assert.equal(isAuthExpiredResponse({
    status: 200,
    type: 'basic',
    redirected: false,
    headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }),
  }), false)
  assert.equal(isAuthExpiredResponse({
    status: 404,
    type: 'basic',
    headers: new Headers({ 'content-type': 'application/json' }),
  }), false)
  assert.equal(isAuthExpiredResponse({
    status: 413,
    type: 'basic',
    headers: new Headers({ 'content-type': 'application/json' }),
  }), false)
  assert.equal(isAuthExpiredResponse({
    status: 200,
    type: 'basic',
    headers: new Headers({ 'content-type': 'application/javascript' }),
  }), false)
})

test('HTML login body detection distinguishes login pages from JSON payloads', () => {
  assert.equal(isHtmlLoginBody('\n  <!DOCTYPE html><html><body>Access</body></html>'), true)
  assert.equal(isHtmlLoginBody('<html lang="zh-CN">'), true)
  assert.equal(isHtmlLoginBody('{"ok":false,"error":{"code":"x"}}'), false)
  assert.equal(isHtmlLoginBody(''), false)
  assert.equal(isHtmlLoginBody(undefined), false)
})

test('apiFetch forces manual redirects, reports auth expiry and preserves JSON/upload responses', async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const calls = []
  let notified = 0
  const unsubscribe = onAuthExpired(() => { notified += 1 })
  t.after(unsubscribe)
  globalThis.fetch = async (path, options) => {
    calls.push({ path, options })
    if (path === '/api/state') {
      return { status: 0, type: 'opaqueredirect', headers: new Headers() }
    }
    if (path === '/api/denied') {
      return new Response('{"ok":false,"error":{"code":"unauthorized"}}', {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (path === '/api/html') {
      return new Response('<!DOCTYPE html><html><head></head></html>', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      })
    }
    if (path === '/api/json') {
      return new Response('{"ok":true,"value":1}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  await assert.rejects(
    () => apiFetch('/api/state'),
    (error) => error instanceof ApiError && error.code === 'unauthorized' && error.data?.authExpired === true,
  )
  assert.equal(calls[0].options.redirect, 'manual')
  assert.equal(calls[0].options.credentials, 'same-origin')
  assert.equal(notified, 1)

  await assert.rejects(
    () => getJson('/api/denied'),
    (error) => error instanceof ApiError && error.data?.authExpired === true,
  )
  assert.equal(calls[1].options.redirect, 'manual')
  assert.equal(notified, 2)

  await assert.rejects(
    () => getJson('/api/html'),
    (error) => error instanceof ApiError && error.data?.authExpired === true,
  )
  assert.equal(notified, 3)

  const json = await getJson('/api/json')
  assert.equal(json.value, 1)

  const upload = await apiFetch('/api/upload', { method: 'POST', body: 'raw-bytes' })
  assert.equal(upload.status, 200)
  assert.equal(calls.at(-1).options.method, 'POST')
  assert.equal(calls.at(-1).options.body, 'raw-bytes')
  assert.equal(calls.at(-1).options.redirect, 'manual')
  assert.equal(notified, 3)
})

function installFakeEventSource(t) {
  const original = globalThis.EventSource
  const sources = []
  class FakeEventSource {
    static CLOSED = 2

    constructor(url) {
      this.url = url
      this.readyState = 1
      this.closed = false
      this.listeners = new Map()
      sources.push(this)
    }

    addEventListener(type, listener) {
      this.listeners.set(type, listener)
    }

    close() {
      this.closed = true
      this.readyState = FakeEventSource.CLOSED
    }
  }
  t.after(() => {
    globalThis.EventSource = original
  })
  globalThis.EventSource = FakeEventSource
  return sources
}

test('business JSON 403 responses keep their ApiError code and do not close SSE', async (t) => {
  const originalFetch = globalThis.fetch
  const sources = installFakeEventSource(t)
  t.after(() => {
    globalThis.fetch = originalFetch
  })
  globalThis.fetch = async (path) => {
    if (path.startsWith('/api/stat')) {
      return new Response(JSON.stringify({
        ok: false,
        error: { code: 'forbidden-path', message: '不允许访问工作区以外的文件' },
      }), { status: 403, headers: { 'content-type': 'application/json; charset=utf-8' } })
    }
    if (path === '/api/setup/save') {
      return new Response(JSON.stringify({
        ok: false,
        error: { code: 'read-only', message: '公网访问下设置页为只读' },
      }), { status: 403, headers: { 'content-type': 'application/json; charset=utf-8' } })
    }
    return new Response(JSON.stringify({ ok: false, error: { code: 'bad-origin' } }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    })
  }
  const forbidden = JSON.stringify({ ok: false, error: { code: 'forbidden-path' } })
  assert.equal(isBusinessJsonError(403, 'application/json; charset=utf-8', forbidden), true)
  assert.equal(isBusinessJsonError(403, 'application/json', JSON.stringify({
    ok: false,
    error: { code: 'unauthorized' },
  })), false)
  assert.equal(isAuthExpiredResponse({
    status: 403,
    headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }),
  }, forbidden), false)

  let unauthorizedCalls = 0
  const closeEvents = connectEvents({
    onUnauthorized: () => { unauthorizedCalls += 1 },
  })
  t.after(closeEvents)
  const source = sources[0]
  assert.equal(source.closed, false)

  await assert.rejects(
    () => getJson('/api/stat?path=outside'),
    (error) => error instanceof ApiError
      && error.code === 'forbidden-path'
      && error.message === '不允许访问工作区以外的文件',
  )
  await assert.rejects(
    () => postJson('/api/setup/save', { enabled: false }),
    (error) => error instanceof ApiError && error.code === 'read-only',
  )
  await assert.rejects(
    () => postJson('/api/rpc', { method: 'x' }),
    (error) => error instanceof ApiError && error.code === 'bad-origin',
  )
  assert.equal(unauthorizedCalls, 0)
  assert.equal(source.closed, false)
})

test('auth 401/403 responses still trigger re-auth and close SSE', async (t) => {
  const originalFetch = globalThis.fetch
  const sources = installFakeEventSource(t)
  t.after(() => {
    globalThis.fetch = originalFetch
  })
  let currentResponse
  globalThis.fetch = async () => currentResponse

  let unauthorizedCalls = 0
  const closeEvents = connectEvents({
    onUnauthorized: () => { unauthorizedCalls += 1 },
  })
  const source = sources[0]

  currentResponse = new Response(JSON.stringify({
    ok: false,
    error: { code: 'unauthorized', message: '需要先通过 Cloudflare Access 登录' },
  }), { status: 403, headers: { 'content-type': 'application/json; charset=utf-8' } })
  await assert.rejects(
    () => getJson('/api/state'),
    (error) => error instanceof ApiError && error.code === 'unauthorized' && error.data?.authExpired === true,
  )
  assert.equal(unauthorizedCalls, 1)
  assert.equal(source.closed, true)
  closeEvents()

  let secondUnauthorized = 0
  const closeSecond = connectEvents({
    onUnauthorized: () => { secondUnauthorized += 1 },
  })
  t.after(closeSecond)
  const secondSource = sources[1]
  currentResponse = new Response('Forbidden', {
    status: 403,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
  await assert.rejects(
    () => apiFetch('/api/state'),
    (error) => error instanceof ApiError && error.data?.authExpired === true,
  )
  assert.equal(secondUnauthorized, 1)
  assert.equal(secondSource.closed, true)
})

function makeResponse(body, contentType, { ok = true, status = 200, type = 'basic', redirected = false } = {}) {
  const headers = new Headers()
  if (contentType !== undefined) headers.set('content-type', contentType)
  return {
    ok,
    status,
    type,
    redirected,
    headers,
    body,
    clone() {
      return { ...this, headers: new Headers(headers) }
    },
  }
}

function createServiceWorkerHarness(source) {
  const cacheName = /const CACHE_NAME = '([^']+)'/.exec(source)?.[1]
  const listeners = new Map()
  const stores = new Map()
  let puts = 0
  let networkHandler = async () => {
    throw new Error('未配置网络响应')
  }
  const storeFor = (name) => {
    if (!stores.has(name)) stores.set(name, new Map())
    return stores.get(name)
  }
  const keyOf = (request) => new URL(typeof request === 'string' ? request : request.url, 'https://app.example').href
  const openCache = (name) => {
    const store = storeFor(name)
    return {
      async put(request, response) {
        puts += 1
        store.set(keyOf(request), response)
      },
      async match(request) {
        return store.get(keyOf(request))
      },
    }
  }
  const caches = {
    async open(name) {
      return openCache(name)
    },
    async keys() {
      return [...stores.keys()]
    },
    async delete(name) {
      return stores.delete(name)
    },
  }
  const self = {
    location: new URL('https://app.example/sw.js'),
    addEventListener(type, listener) {
      listeners.set(type, listener)
    },
    async skipWaiting() {},
    clients: { async claim() {} },
  }
  const context = vm.createContext({
    self,
    caches,
    URL,
    Request,
    Response,
    Headers,
    fetch: (...args) => networkHandler(...args),
    setTimeout,
    clearTimeout,
    console,
  })
  vm.runInContext(source, context)
  return {
    cacheName,
    listeners,
    storeFor,
    setNetwork(handler) {
      networkHandler = handler
    },
    putCount() {
      return puts
    },
  }
}

async function dispatchFetch(harness, { url, mode = 'cors', method = 'GET' }) {
  const request = { url: new URL(url, 'https://app.example').href, mode, method }
  let respondWith
  const waits = []
  harness.listeners.get('fetch')({
    request,
    respondWith(promise) {
      respondWith = promise
    },
    waitUntil(promise) {
      waits.push(promise)
    },
  })
  if (respondWith === undefined) return undefined
  const response = await respondWith
  await Promise.all(waits)
  return response
}

test('Service Worker only caches same-origin non-redirect matching-type responses', async () => {
  const source = renderServiceWorker(await readFile(new URL('../web/sw.js', import.meta.url), 'utf8'), 'testversion')
  const harness = createServiceWorkerHarness(source)
  assert.equal(harness.cacheName, 'easyremote-testversion')

  harness.setNetwork(async () => makeResponse('app', 'text/javascript; charset=utf-8'))
  const app = await dispatchFetch(harness, { url: '/assets/shell/app.js' })
  assert.equal(app.body, 'app')
  assert.equal(harness.putCount(), 1)
  assert.equal(harness.storeFor(harness.cacheName).has('https://app.example/assets/shell/app.js'), true)

  harness.setNetwork(async () => makeResponse('login', 'text/html; charset=utf-8'))
  const wrongType = await dispatchFetch(harness, { url: '/assets/style.css' })
  assert.equal(wrongType.body, 'login')
  assert.equal(harness.putCount(), 1)
  assert.equal(harness.storeFor(harness.cacheName).has('https://app.example/assets/style.css'), false)

  harness.setNetwork(async () => makeResponse('redirected', 'text/javascript', { redirected: true }))
  const redirected = await dispatchFetch(harness, { url: '/assets/shell/settings.js' })
  assert.equal(redirected.body, 'redirected')
  assert.equal(harness.putCount(), 1)

  harness.setNetwork(async () => makeResponse('cors', 'image/svg+xml', { type: 'cors' }))
  const cors = await dispatchFetch(harness, { url: '/icon.svg' })
  assert.equal(cors.body, 'cors')
  assert.equal(harness.putCount(), 1)

  harness.setNetwork(async () => makeResponse('missing', 'image/png', { ok: false, status: 404 }))
  const missing = await dispatchFetch(harness, { url: '/missing.png' })
  assert.equal(missing.status, 404)
  assert.equal(harness.putCount(), 1)

  harness.setNetwork(async () => makeResponse('{}', 'application/json'))
  assert.equal(await dispatchFetch(harness, { url: '/api/state' }), undefined)
  assert.equal(await dispatchFetch(harness, { url: '/sw.js' }), undefined)
  assert.equal(harness.putCount(), 1)
})

test('Service Worker keeps offline fallbacks for navigation and cached assets', async () => {
  const source = renderServiceWorker(await readFile(new URL('../web/sw.js', import.meta.url), 'utf8'), 'offline')
  const harness = createServiceWorkerHarness(source)
  const store = harness.storeFor(harness.cacheName)
  store.set('https://app.example/offline.html', makeResponse('offline-page', 'text/html; charset=utf-8'))
  store.set('https://app.example/assets/shell/app.js', makeResponse('cached-app', 'text/javascript'))

  harness.setNetwork(async () => {
    throw new Error('network down')
  })
  const navigation = await dispatchFetch(harness, { url: '/', mode: 'navigate' })
  assert.equal(navigation.body, 'offline-page')

  const cachedAsset = await dispatchFetch(harness, { url: '/assets/shell/app.js' })
  assert.equal(cachedAsset.body, 'cached-app')

  const missing = await dispatchFetch(harness, { url: '/assets/missing.js' })
  assert.equal(missing.status, 504)
})

test('Service Worker install refuses to cache an HTML login page as an asset', async () => {
  const source = renderServiceWorker(await readFile(new URL('../web/sw.js', import.meta.url), 'utf8'), 'install')
  const harness = createServiceWorkerHarness(source)
  harness.setNetwork(async (request) => {
    const pathname = new URL(request.url).pathname
    if (pathname === '/assets/shell/app.js') return makeResponse('<!DOCTYPE html><html></html>', 'text/html; charset=utf-8')
    return makeResponse('asset', 'text/html; charset=utf-8')
  })
  let installPromise
  harness.listeners.get('install')({
    waitUntil(promise) {
      installPromise = promise
    },
  })
  await assert.rejects(installPromise, /资源无法缓存/)
  assert.equal(harness.storeFor(harness.cacheName).has('https://app.example/assets/shell/app.js'), false)
})
