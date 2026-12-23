/**
 * Same-origin retry page for the Cloudflare Access login return navigation.
 *
 * Cloudflare Access signs in on the team domain and then redirects back to
 * the public hostname. Because that redirect chain crosses sites, the browser
 * marks the final document navigation `Sec-Fetch-Site: cross-site`, and DSH's
 * browser-trust fence rejects every cross-site request before it verifies the
 * Access JWT. For that one navigation shape (a top-level GET to the DSH index
 * with a verified Access identity), answer with a small same-origin page that
 * reloads once. The reload is then same-origin, so the normal fence, JWT
 * provider and owner Peer flow apply unchanged.
 */
import { posix } from 'node:path'

/** Temporary loop guard: the reload page is served at most once per window. */
export const ACCESS_LOGIN_RETRY_COOKIE = '__Host-easydsh_access_retry'

/** Set by the retry page; cleared when the browser comes back same-origin. */
export const ACCESS_LOGIN_RETRY_HEADERS = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; script-src 'sha256-9gOBGqEQINNDuds+tkXbNzih6klbz+KeCyxEj4KRLeM='; base-uri 'none'; form-action 'none'",
  'set-cookie': `${ACCESS_LOGIN_RETRY_COOKIE}=1; Path=/; Max-Age=30; HttpOnly; SameSite=Lax; Secure`,
})

/** Expired form of the loop guard. `__Host-` requires Secure and Path=/ here too. */
export const ACCESS_LOGIN_RETRY_CLEAR_COOKIE = `${ACCESS_LOGIN_RETRY_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`

export const ACCESS_LOGIN_RETRY_HTML = [
  '<!doctype html>',
  '<html lang="en">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<title>EasyDSH</title>',
  '<script>location.reload()</script>',
  '</head>',
  '<body>',
  '<p><a href="">Continue to EasyDSH</a></p>',
  '</body>',
  '</html>',
  '',
].join('\n')

/**
 * Exact-name cookie lookup in a Node request header object. The value is not
 * used; `=` after the name is required so a prefix never matches.
 * @param headers - Node IncomingMessage headers.
 * @param name - cookie name.
 */
export function hasCookie(headers, name) {
  const raw = headers?.cookie
  if (typeof raw !== 'string') return false
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=')
    if (eq !== -1 && part.slice(0, eq).trim() === name) return true
  }
  return false
}

function isPublicHost(host, publicHostname) {
  if (typeof host !== 'string' || host === '') return false
  let url
  try {
    url = new URL(`https://${host}`)
  } catch {
    return false
  }
  return url.username === '' && url.password === '' && url.hostname === publicHostname
    && url.port === '' && url.pathname === '/' && url.search === '' && url.hash === ''
}

function isPublicOrigin(origin, publicHostname) {
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  return url.protocol === 'https:' && url.username === '' && url.password === ''
    && url.hostname === publicHostname && url.port === ''
}

function isIndexPath(requestUrl) {
  let pathname
  try {
    pathname = decodeURIComponent(new URL(requestUrl ?? '/', 'http://dsh.invalid').pathname)
  } catch {
    return false
  }
  if (pathname.includes('\0')) return false
  const normalized = posix.normalize(pathname)
  return normalized === '/' || normalized === '/index.html'
}

/**
 * Whether an incoming HTTP request is the Cloudflare Access return navigation
 * this plugin may answer with a same-origin retry page. This is a structural
 * check only; the caller must still verify the Access identity.
 * @param request - IncomingMessage (method, url, headers).
 * @param publicHostname - normalized configured public hostname.
 */
export function isAccessLoginNavigation(request, publicHostname) {
  if (request === null || typeof request !== 'object' || request.method !== 'GET') return false
  const headers = request.headers
  if (headers === null || typeof headers !== 'object') return false
  if (headers['sec-fetch-site'] !== 'cross-site') return false
  if (headers['sec-fetch-mode'] !== 'navigate' || headers['sec-fetch-dest'] !== 'document') return false
  if (!isPublicHost(headers.host, publicHostname)) return false
  if (headers.origin !== undefined && !isPublicOrigin(headers.origin, publicHostname)) return false
  return isIndexPath(request.url)
}
