import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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
    headers: { host: PUBLIC, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', ...headers, },
  }
}

test('Access return navigation is recognized only for a top-level GET to the public host index', () => {
  for (const request of [
    navigation(),
    navigation({ url: '/index.html' }),
    navigation({ url: '/%69ndex.html?x=1' }),
    navigation({ url: '/?tab=1#section' }),
    navigation({ headers: { origin: `https://${PUBLIC}` } }),
    navigation({ headers: { origin: `https://${PUBLIC}:443` } }),
    navigation({ headers: { host: `${PUBLIC}:443` } }),
    navigation({ headers: { host: PUBLIC.toUpperCase() } }),
  ]) {
    assert.equal(isAccessLoginNavigation(request, PUBLIC), true)
  }
  for (const [name, request] of [
    ['POST', navigation({ method: 'POST' })],
    ['same-site', navigation({ headers: { 'sec-fetch-site': 'same-site' } })],
    ['cors fetch', navigation({ headers: { 'sec-fetch-mode': 'cors' } })],
    ['iframe dest', navigation({ headers: { 'sec-fetch-dest': 'iframe' } })],
    ['other host', navigation({ headers: { host: 'other.example.com' } })],
    ['host userinfo', navigation({ headers: { host: `${PUBLIC}@evil.example.com` } })],
    ['http origin', navigation({ headers: { origin: `http://${PUBLIC}` } })],
    ['non-default port', navigation({ headers: { origin: `https://${PUBLIC}:8443` } })],
    ['foreign origin', navigation({ headers: { origin: 'https://evil.example.com' } })],
    ['host non-default port', navigation({ headers: { host: `${PUBLIC}:8443` } })],
    ['host with path', navigation({ headers: { host: `${PUBLIC}/foo` } })],
    ['API path', navigation({ url: '/api/remote.mux' })],
    ['unknown path', navigation({ url: '/foo' })],
    ['index prefix', navigation({ url: '/index.html.extra' })],
    ['malformed escape', navigation({ url: '/%E0%A4%A' })],
  ]) {
    assert.equal(isAccessLoginNavigation(request, PUBLIC), false, name)
  }
})

test('loop-guard cookie lookup is exact and ignores lookalikes', () => {
  assert.equal(hasCookie({ cookie: `${ACCESS_LOGIN_RETRY_COOKIE}=1` }, ACCESS_LOGIN_RETRY_COOKIE), true); assert.equal(hasCookie({ cookie: `a=1; ${ACCESS_LOGIN_RETRY_COOKIE}=1; b=2` }, ACCESS_LOGIN_RETRY_COOKIE), true); assert.equal(hasCookie({ cookie: `${ACCESS_LOGIN_RETRY_COOKIE}=` }, ACCESS_LOGIN_RETRY_COOKIE), true); assert.equal(hasCookie({ cookie: `x-${ACCESS_LOGIN_RETRY_COOKIE}=1` }, ACCESS_LOGIN_RETRY_COOKIE), false)
  assert.equal(hasCookie({ cookie: `${ACCESS_LOGIN_RETRY_COOKIE}x=1` }, ACCESS_LOGIN_RETRY_COOKIE), false); assert.equal(hasCookie({}, ACCESS_LOGIN_RETRY_COOKIE), false); assert.equal(hasCookie({ cookie: ['a=1'] }, ACCESS_LOGIN_RETRY_COOKIE), false)
})

test('the retry page and its loop-guard cookies keep their security attributes', () => {
  assert.ok(ACCESS_LOGIN_RETRY_COOKIE.startsWith('__Host-')); assert.match(ACCESS_LOGIN_RETRY_HTML, /location\.reload\(\)/); assert.match(ACCESS_LOGIN_RETRY_HTML, /<a href="">/)
  const set = ACCESS_LOGIN_RETRY_HEADERS['set-cookie']
  assert.ok(set.startsWith(`${ACCESS_LOGIN_RETRY_COOKIE}=1;`))
  for (const attribute of ['Path=/', 'Max-Age=30', 'HttpOnly', 'SameSite=Lax', 'Secure']) { assert.ok(set.includes(attribute), attribute) }
  assert.doesNotMatch(set, /Domain=/i); assert.ok(ACCESS_LOGIN_RETRY_CLEAR_COOKIE.startsWith(`${ACCESS_LOGIN_RETRY_COOKIE}=;`)); assert.match(ACCESS_LOGIN_RETRY_CLEAR_COOKIE, /Path=\//); assert.match(ACCESS_LOGIN_RETRY_CLEAR_COOKIE, /Max-Age=0/)
  assert.match(ACCESS_LOGIN_RETRY_CLEAR_COOKIE, /Secure/); assert.doesNotMatch(ACCESS_LOGIN_RETRY_CLEAR_COOKIE, /Domain=/i); assert.equal(ACCESS_LOGIN_RETRY_HEADERS['content-type'], 'text/html; charset=utf-8'); assert.equal(ACCESS_LOGIN_RETRY_HEADERS['cache-control'], 'no-store')
  const csp = ACCESS_LOGIN_RETRY_HEADERS['content-security-policy']
  const scripts = [...ACCESS_LOGIN_RETRY_HTML.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
  assert.equal(scripts.length, 1, 'retry page must carry exactly one inline script')
  const scriptHash = createHash('sha256').update(scripts[0][1], 'utf8').digest('base64')
  const scriptSrc = csp.split(';').map((part) => part.trim()).find((part) => part.startsWith('script-src '))
  assert.ok(scriptSrc, 'CSP must declare script-src for the inline script')
  assert.deepEqual(scriptSrc.split(/\s+/).slice(1), [`'sha256-${scriptHash}'`])
  assert.doesNotMatch(csp, /unsafe-inline/)
})