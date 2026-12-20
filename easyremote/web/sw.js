const CACHE_NAME = 'easyremote-__EASYREMOTE_CACHE_VERSION__'
const OFFLINE_URL = '/offline.html'
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/assets/api.js',
  '/assets/render.js',
  '/assets/style.css',
  '/assets/shell/app.js',
  '/assets/shell/dialogs.js',
  '/assets/shell/notifications.js',
  '/assets/shell/terminal.js',
  '/assets/shell/files.js',
  '/assets/shell/settings.js',
  '/assets/codex/approvals.js',
  '/assets/codex/sheets.js',
  '/assets/codex/threads.js',
  '/icon.svg',
  '/manifest.webmanifest',
  '/offline.html',
]
const ASSET_CONTENT_TYPES = new Map([
  ['.html', ['text/html']],
  ['.js', ['text/javascript', 'application/javascript']],
  ['.css', ['text/css']],
  ['.svg', ['image/svg+xml']],
  ['.webmanifest', ['application/manifest+json']],
  ['.png', ['image/png']],
  ['.ico', ['image/x-icon', 'image/vnd.microsoft.icon']],
  ['.json', ['application/json']],
])

function extensionOf(pathname) {
  const slash = pathname.lastIndexOf('/')
  const dot = pathname.lastIndexOf('.')
  if (dot <= slash) return ''
  return pathname.slice(dot).toLowerCase()
}

function contentTypeMatches(pathname, contentType) {
  const expected = ASSET_CONTENT_TYPES.get(extensionOf(pathname))
    ?? (pathname === '/' || pathname.endsWith('/') ? ['text/html'] : undefined)
  if (expected === undefined) return false
  const normalized = typeof contentType === 'string' ? contentType.toLowerCase() : ''
  if (normalized === '') return false
  return expected.some((type) => normalized.startsWith(type))
}

function isCacheableResponse(requestOrUrl, response) {
  if (response === undefined || response === null) return false
  if (response.ok !== true || response.type !== 'basic' || response.redirected === true) return false
  let url
  try {
    const raw = typeof requestOrUrl === 'string' ? requestOrUrl : requestOrUrl?.url
    url = new URL(raw, self.location.origin)
  } catch {
    return false
  }
  if (url.origin !== self.location.origin) return false
  const contentType = response.headers?.get?.('content-type') ?? ''
  return contentTypeMatches(url.pathname, contentType)
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME)
    for (const asset of SHELL_ASSETS) {
      const request = new Request(new URL(asset, self.location.origin), { credentials: 'same-origin' })
      const response = await fetch(request)
      if (!isCacheableResponse(request, response)) {
        throw new Error(`Easy Remote 资源无法缓存：${asset}`)
      }
      await cache.put(request, response)
    }
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
    await self.clients.claim()
  })())
})

async function handleNavigation(request) {
  try {
    const response = await fetch(request)
    if (response !== undefined) return response
  } catch {
    // Network unavailable: fall back to the standalone offline page below.
  }
  const cache = await caches.open(CACHE_NAME)
  const offline = await cache.match(OFFLINE_URL)
  if (offline !== undefined) return offline
  return new Response('离线：无法连接到 Easy Remote', {
    status: 503,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(request))
    return
  }
  if (url.pathname.startsWith('/api/') || url.pathname === '/sw.js') return

  const networkPromise = caches.open(CACHE_NAME).then(async (cache) => {
    let response
    try {
      response = await fetch(request)
    } catch {
      return undefined
    }
    if (isCacheableResponse(request, response)) {
      try {
        await cache.put(request, response.clone())
      } catch {
        // A full cache must not hide a successful network response.
      }
    }
    return response
  }).catch(() => undefined)
  event.waitUntil(networkPromise.then(() => undefined))
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME)
    const cached = await cache.match(request)
    if (cached !== undefined) return cached
    const response = await networkPromise
    if (response !== undefined) return response
    return new Response('离线：资源不可用', {
      status: 504,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
  })())
})
