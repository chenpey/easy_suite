import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ACCESS_LOGIN_RETRY_CLEAR_COOKIE,
  ACCESS_LOGIN_RETRY_COOKIE,
  ACCESS_LOGIN_RETRY_HEADERS,
  ACCESS_LOGIN_RETRY_HTML,
  hasCookie,
  isAccessLoginNavigation,
} from '../src/access-login-retry.js'

const PUBLIC = 'dsh.example.com'

function navigation(overrides = {}) {
  const { headers = {}, ...rest } = overrides
  return {
    method: 'GET',
    url: '/',
    ...rest,
    headers: {
      host: PUBLIC,
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      ...headers,
    },
  }
}

test('Access return navigation is recognized only on the public host index', () => {
  assert.equal(isAccessLoginNavigation(navigation(), PUBLIC), true)
  assert.equal(isAccessLoginNavigation(navigation({ url: '/index.html' }), PUBLIC), true)
  assert.equal(isAccessLoginNavigation(navigation({ url: '/%69ndex.html?x=1' }), PUBLIC), true)
  assert.equal(isAccessLoginNavigation(navigation({ url: '/?tab=1#section' }), PUBLIC), true)
  assert.equal(isAccessLoginNavigation(navigation({ headers: { origin: `https://${PUBLIC}` } }), PUBLIC), true)
  assert.equal(isAccessLoginNavigation(navigation({ headers: { origin: `https://${PUBLIC}:443` } }), PUBLIC), true)
  assert.equal(isAccessLoginNavigation(navigation({ headers: { host: `${PUBLIC}:443` } }), PUBLIC), true)
  assert.equal(isAccessLoginNavigation(navigation({ headers: { host: PUBLIC.toUpperCase() } }), PUBLIC), true)
})

test('non-navigation, API and foreign requests never qualify', () => {
  for (const [name, request] of [
    ['POST', navigation({ method: 'POST' })],
    ['HEAD', navigation({ method: 'HEAD' })],
    ['same-site', navigation({ headers: { 'sec-fetch-site': 'same-site' } })],
    ['same-origin', navigation({ headers: { 'sec-fetch-site': 'same-origin' } })],
    ['absent site', navigation({ headers: { 'sec-fetch-site': '' } })],
    ['cors fetch', navigation({ headers: { 'sec-fetch-mode': 'cors' } })],
    ['no-cors fetch', navigation({ headers: { 'sec-fetch-mode': 'no-cors' } })],
    ['iframe dest', navigation({ headers: { 'sec-fetch-dest': 'iframe' } })],
    ['empty dest', navigation({ headers: { 'sec-fetch-dest': 'empty' } })],
    ['other host', navigation({ headers: { host: 'other.example.com' } })],
    ['host userinfo', navigation({ headers: { host: `${PUBLIC}@evil.example.com` } })],
    ['null origin', navigation({ headers: { origin: 'null' } })],
    ['http origin', navigation({ headers: { origin: `http://${PUBLIC}` } })],
    ['non-default https port', navigation({ headers: { origin: `https://${PUBLIC}:8443` } })],
    ['foreign origin', navigation({ headers: { origin: 'https://evil.example.com' } })],
    ['API path', navigation({ url: '/api/remote.mux' })],
    ['unknown path', navigation({ url: '/foo' })],
    ['index prefix', navigation({ url: '/index.html.extra' })],
    ['encoded API path', navigation({ url: '/%61pi/remote.mux' })],
    ['malformed escape', navigation({ url: '/%E0%A4%A' })],
  ]) {
    assert.equal(isAccessLoginNavigation(request, PUBLIC), false, name)
  }
})

test('loop-guard cookie lookup is exact and ignores lookalikes', () => {
  assert.equal(hasCookie({ cookie: `${ACCESS_LOGIN_RETRY_COOKIE}=1` }, ACCESS_LOGIN_RETRY_COOKIE), true)
  assert.equal(hasCookie({ cookie: `a=1; ${ACCESS_LOGIN_RETRY_COOKIE}=1; b=2` }, ACCESS_LOGIN_RETRY_COOKIE), true)
  assert.equal(hasCookie({ cookie: `${ACCESS_LOGIN_RETRY_COOKIE}=` }, ACCESS_LOGIN_RETRY_COOKIE), true)
  assert.equal(hasCookie({ cookie: `x-${ACCESS_LOGIN_RETRY_COOKIE}=1` }, ACCESS_LOGIN_RETRY_COOKIE), false)
  assert.equal(hasCookie({ cookie: `${ACCESS_LOGIN_RETRY_COOKIE}x=1` }, ACCESS_LOGIN_RETRY_COOKIE), false)
  assert.equal(hasCookie({}, ACCESS_LOGIN_RETRY_COOKIE), false)
  assert.equal(hasCookie({ cookie: ['a=1'] }, ACCESS_LOGIN_RETRY_COOKIE), false)
})

test('the retry page and its cookies keep their security attributes', () => {
  assert.ok(ACCESS_LOGIN_RETRY_COOKIE.startsWith('__Host-'))
  assert.match(ACCESS_LOGIN_RETRY_HTML, /location\.reload\(\)/)
  assert.doesNotMatch(ACCESS_LOGIN_RETRY_HTML, /location\.replace/)
  assert.match(ACCESS_LOGIN_RETRY_HTML, /<a href="">/)

  const set = ACCESS_LOGIN_RETRY_HEADERS['set-cookie']
  assert.ok(set.startsWith(`${ACCESS_LOGIN_RETRY_COOKIE}=1;`))
  assert.match(set, /Path=\//)
  assert.match(set, /Max-Age=30/)
  assert.match(set, /HttpOnly/)
  assert.match(set, /SameSite=Lax/)
  assert.match(set, /Secure/)
  assert.doesNotMatch(set, /Domain=/i)

  assert.ok(ACCESS_LOGIN_RETRY_CLEAR_COOKIE.startsWith(`${ACCESS_LOGIN_RETRY_COOKIE}=;`))
  assert.match(ACCESS_LOGIN_RETRY_CLEAR_COOKIE, /Path=\//)
  assert.match(ACCESS_LOGIN_RETRY_CLEAR_COOKIE, /Max-Age=0/)
  assert.match(ACCESS_LOGIN_RETRY_CLEAR_COOKIE, /Secure/)
  assert.doesNotMatch(ACCESS_LOGIN_RETRY_CLEAR_COOKIE, /Domain=/i)

  assert.equal(ACCESS_LOGIN_RETRY_HEADERS['content-type'], 'text/html; charset=utf-8')
  assert.equal(ACCESS_LOGIN_RETRY_HEADERS['cache-control'], 'no-store')
  const csp = ACCESS_LOGIN_RETRY_HEADERS['content-security-policy']
  assert.ok(
    csp.includes("script-src 'sha256-9gOBGqEQINNDuds+tkXbNzih6klbz+KeCyxEj4KRLeM='"),
    'CSP keeps the exact base64 sha256 script hash',
  )
  assert.doesNotMatch(csp, /unsafe-inline/)
})
