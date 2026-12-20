import test from 'node:test'
import assert from 'node:assert/strict'
import { KeyObject, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import {
  fetchJwks,
  isAllowedIdentityEntry,
  isIdentityAllowed,
  JwksCache,
  normalizeIssuer,
  parseJwks,
  verifyAccessJwt,
} from '../../../core/access-jwt.js'
import { authenticateRequest, candidateTokens } from '../src/index.js'

const ISSUER = 'https://team.cloudflareaccess.com'
const AUD = 'aud-1'
const NOW_MS = 1_800_000_000_000
const NOW_S = NOW_MS / 1000
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }
const KEYS = parseJwks({ keys: [JWK] })

function payload(overrides = {}) {
  return {
    iss: ISSUER,
    aud: [AUD],
    sub: 'user-1',
    email: 'Alice@Example.com',
    iat: NOW_S - 10,
    nbf: NOW_S - 10,
    exp: NOW_S + 3600,
    ...overrides,
  }
}

function sign(claims, { kid = 'kid-1', header = {}, signatureKey = privateKey } = {}) {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid, ...header })).toString('base64url')
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url')
  const s = cryptoSign('RSA-SHA256', Buffer.from(`${h}.${p}`), signatureKey).toString('base64url')
  return `${h}.${p}.${s}`
}

function verify(token, overrides = {}) {
  return verifyAccessJwt(token, {
    issuer: ISSUER,
    audience: AUD,
    clockSkewSeconds: 30,
    keys: KEYS,
    now: NOW_MS,
    ...overrides,
  })
}

test('valid Access token is accepted with claims intact', () => {
  const result = verify(sign(payload()))
  assert.equal(result.ok, true)
  assert.equal(result.claims.email, 'Alice@Example.com')
  assert.equal(result.claims.sub, 'user-1')
})

test('verification rejects a tampered signature and unexpected algorithms', () => {
  const good = sign(payload())
  const tampered = `${good.slice(0, -2)}${good.endsWith('AA') ? 'BB' : 'AA'}`
  assert.deepEqual(verify(tampered), { ok: false, reason: 'signature' })

  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  assert.equal(verify(sign(payload(), { signatureKey: other })).reason, 'signature')

  const none = sign(payload(), { header: { alg: 'none' } })
  assert.equal(verify(none).reason, 'algorithm')
  const hs = sign(payload(), { header: { alg: 'HS256' } })
  assert.equal(verify(hs).reason, 'algorithm')
})

test('verification rejects malformed tokens and unknown kids', () => {
  assert.equal(verify('not-a-jwt').reason, 'malformed')
  assert.equal(verify('a.b').reason, 'malformed')
  assert.equal(verify('a.b.c').reason, 'malformed')
  assert.deepEqual(verify(sign(payload(), { kid: 'other-kid' })), { ok: false, reason: 'unknown-key', unknownKid: true })
})

test('issuer, audience, sub and expiry claims are enforced', () => {
  assert.equal(verify(sign(payload({ iss: 'https://evil.cloudflareaccess.com' }))).reason, 'issuer')
  assert.equal(verify(sign(payload({ iss: `${ISSUER}/` }))).ok, true)
  assert.equal(verify(sign(payload({ aud: ['other'] }))).reason, 'audience')
  assert.equal(verify(sign(payload({ aud: AUD }))).ok, true)
  assert.equal(verify(sign(payload({ sub: '' }))).reason, 'subject')
  assert.equal(verify(sign(payload({ exp: NOW_S - 1 })), { clockSkewSeconds: 0 }).reason, 'expired')
  assert.equal(verify(sign(payload({ exp: NOW_S - 31 }))).reason, 'expired')
  assert.equal(verify(sign(payload({ exp: NOW_S - 10 })), { clockSkewSeconds: 30 }).ok, true)
  assert.equal(verify(sign(payload({ exp: NOW_S - 10 })), { clockSkewSeconds: 5 }).reason, 'expired')
  assert.equal(verify(sign(payload({ exp: 'soon' }))).reason, 'expiry')
  assert.equal(verify(sign(payload({ nbf: NOW_S + 100 }))).reason, 'not-before')
  assert.equal(verify(sign(payload({ iat: NOW_S + 100 }))).reason, 'issued-at')
})

test('verifyAccessJwt rejects invalid audience and clock skew inputs', () => {
  const good = sign(payload())
  assert.equal(verify(good, { audience: undefined }).reason, 'audience')
  assert.equal(verify(good, { audience: '' }).reason, 'audience')
  assert.equal(verify(sign(payload({ aud: undefined }))).reason, 'audience')
  assert.equal(verify(good, { clockSkewSeconds: Number.NaN }).reason, 'clock-skew')
  assert.equal(verify(good, { clockSkewSeconds: Number.POSITIVE_INFINITY }).reason, 'clock-skew')
  assert.equal(verify(good, { clockSkewSeconds: -1 }).reason, 'clock-skew')
  assert.equal(verify(good, { clockSkewSeconds: 121 }).reason, 'clock-skew')
})

test('identity allowlist supports email, domain and subject forms', () => {
  const claims = payload()
  assert.equal(isIdentityAllowed(claims, ['alice@example.com']), true)
  assert.equal(isIdentityAllowed(claims, ['@example.com']), true)
  assert.equal(isIdentityAllowed(claims, ['@other.com']), false)
  assert.equal(isIdentityAllowed(claims, ['bob@example.com']), false)
  assert.equal(isIdentityAllowed(claims, ['sub:user-1']), true)
  assert.equal(isIdentityAllowed(claims, ['sub:user-2']), false)
  assert.equal(isIdentityAllowed({ ...claims, email: undefined }, ['alice@example.com']), false)
  assert.equal(isIdentityAllowed({ ...claims, email: undefined }, ['sub:user-1']), true)
  assert.equal(isIdentityAllowed({ ...claims, email: undefined }, ['@example.com']), false)
  assert.equal(isIdentityAllowed(claims, []), true)
  assert.equal(isIdentityAllowed({ ...claims, email: undefined }, []), true)

  assert.equal(isAllowedIdentityEntry('alice@example.com'), true)
  assert.equal(isAllowedIdentityEntry('@example.com'), true)
  assert.equal(isAllowedIdentityEntry('sub:user-1'), true)
  assert.equal(isAllowedIdentityEntry('alice'), false)
  assert.equal(isAllowedIdentityEntry('@localhost'), false)
})

test('candidate tokens treat the assertion header as authoritative and bound cookie fallbacks', () => {
  assert.deepEqual(candidateTokens({ 'cf-access-jwt-assertion': ' header-token ', cookie: 'a=1; CF_Authorization=cookie-token; x=y' }), ['header-token'])
  assert.deepEqual(candidateTokens({ cookie: 'CF_Authorization=one; CF_Authorization=two' }), ['one', 'two'])
  assert.deepEqual(candidateTokens({ cookie: 'CF_Authorization=; other=value' }), [])
  assert.deepEqual(candidateTokens(new Headers({ 'cf-access-jwt-assertion': 'h' })), ['h'])
  assert.deepEqual(candidateTokens({ cookie: ['a=1', 'CF_Authorization=from-array'] }), ['from-array'])
  assert.deepEqual(candidateTokens({ 'Cf-Access-Jwt-Assertion': 'mixed-case-header' }), ['mixed-case-header'])
  assert.deepEqual(candidateTokens({ 'Cf-Access-Jwt-Assertion': 'h', Cookie: ['CF_Authorization=c'] }), ['h'])
  assert.deepEqual(candidateTokens({ cookie: 'CF_Authorization=dup; CF_Authorization=dup' }), ['dup'])
  assert.deepEqual(candidateTokens({ cookie: 'CF_Authorization=a; CF_Authorization=b; CF_Authorization=c; CF_Authorization=d' }), ['a', 'b', 'c'])
  assert.deepEqual(candidateTokens({}), [])
})

test('teamDomain normalization yields the https issuer origin', () => {
  assert.equal(normalizeIssuer('team.cloudflareaccess.com'), 'https://team.cloudflareaccess.com')
  assert.equal(normalizeIssuer('https://Team.CloudflareAccess.com.'), 'https://team.cloudflareaccess.com')
  assert.equal(normalizeIssuer('my-team'), 'https://my-team.cloudflareaccess.com')
  assert.equal(normalizeIssuer('https://team.cloudflareaccess.com:443'), 'https://team.cloudflareaccess.com')
  assert.equal(normalizeIssuer('https://team.cloudflareaccess.com/cdn-cgi/access/certs'), 'https://team.cloudflareaccess.com')
  assert.throws(() => normalizeIssuer('http://team.cloudflareaccess.com'), /https/)
  assert.throws(() => normalizeIssuer('https://team.cloudflareaccess.com:8443'), /443/)
  assert.throws(() => normalizeIssuer(''), /teamDomain/)
  for (const bad of ['127.0.0.1', 'https://127.0.0.1', 'https://169.254.169.254', 'localhost', 'https://dsh.localhost', 'https://dsh.localhost.', 'https://[::1]']) {
    assert.throws(() => normalizeIssuer(bad), /loopback|IP|主机名/, bad)
  }
})

test('JWKS parsing keeps usable RSA keys and rejects unusable sets', () => {
  const keys = parseJwks({ keys: [JWK, { kid: 'bad', kty: 'EC' }, { kid: 'bad2', kty: 'RSA' }] })
  assert.equal(keys.size, 1)
  assert.equal(keys.get('kid-1') instanceof KeyObject, true)
  assert.throws(() => parseJwks({}), /keys/)
  assert.throws(() => parseJwks({ keys: [] }), /RS256/)
})

test('JWT length is bounded and weak RSA JWKS keys are ignored', () => {
  assert.deepEqual(verify(sign(payload({ padding: 'x'.repeat(9000) }))), { ok: false, reason: 'malformed' })
  const weak = generateKeyPairSync('rsa', { modulusLength: 1024 })
  const weakJwk = { ...weak.publicKey.export({ format: 'jwk' }), kid: 'weak', alg: 'RS256', use: 'sig' }
  const keys = parseJwks({ keys: [weakJwk, JWK] })
  assert.equal(keys.has('weak'), false)
  assert.equal(keys.has('kid-1'), true)
  assert.throws(() => parseJwks({ keys: [weakJwk] }), /RS256/)
})

function response(text, status = 200, headers = new Headers()) {
  return { ok: status >= 200 && status < 300, status, headers, async text() { return text } }
}

test('JWKS cache refreshes once for concurrent callers and keeps old keys on failure', async () => {
  let calls = 0
  let fail = false
  const cache = new JwksCache({
    issuer: ISSUER,
    fetchImpl: async (url) => {
      calls += 1
      assert.equal(url, `${ISSUER}/cdn-cgi/access/certs`)
      if (fail) throw new Error('offline')
      return response(JSON.stringify({ keys: [{ ...JWK, kid: `kid-${calls}` }] }))
    },
  })
  const [a, b] = await Promise.all([cache.refresh(), cache.refresh()])
  assert.equal(a, true)
  assert.equal(b, true)
  assert.equal(calls, 1)
  const firstKeys = cache.keys
  assert.equal(firstKeys.has('kid-1'), true)

  fail = true
  assert.equal(await cache.refresh(), false)
  assert.equal(cache.keys, firstKeys, 'failed refresh keeps the previous key map')
  cache.stop()
})

test('JWKS cache clears keys that stayed stale beyond the grace period', async () => {
  let now = 1_000_000
  let fail = false
  const cache = new JwksCache({
    issuer: ISSUER,
    now: () => now,
    maxStaleMs: 1000,
    retryMs: 10_000,
    fetchImpl: async () => {
      if (fail) throw new Error('offline')
      return response(JSON.stringify({ keys: [JWK] }))
    },
  })
  assert.equal(await cache.refresh(), true)
  assert.equal(cache.keys.size, 1)
  fail = true
  now += 500
  assert.equal(await cache.refresh(), false)
  assert.equal(cache.keys.size, 1, 'within the grace period the old keys stay')
  now += 1000
  assert.equal(await cache.refresh(), false)
  assert.equal(cache.keys.size, 0, 'past the grace period the stale keys are dropped')
  cache.stop()
})

test('JWKS cache discards an in-flight response after stop', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const cache = new JwksCache({
    issuer: ISSUER,
    fetchImpl: async () => {
      await gate
      return response(JSON.stringify({ keys: [{ ...JWK, kid: 'late' }] }))
    },
  })
  const pending = cache.refresh()
  cache.stop()
  release()
  assert.equal(await pending, false)
  assert.equal(cache.keys.size, 0)
  assert.equal(await cache.refresh(), false)
})

test('JWKS cache retries promptly after failure and throttles unknown-kid refreshes', async () => {
  let now = 1_000_000
  let calls = 0
  let fail = true
  const cache = new JwksCache({
    issuer: ISSUER,
    now: () => now,
    retryMs: 25,
    refreshIntervalMs: 10_000,
    minRefreshIntervalMs: 100,
    fetchImpl: async () => {
      calls += 1
      if (fail) throw new Error('offline')
      return response(JSON.stringify({ keys: [{ ...JWK, kid: `kid-${calls}` }] }))
    },
  })
  try {
    assert.equal(await cache.refresh(), false)
    assert.equal(calls, 1)
    fail = false
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(calls, 2, 'a failed refresh is retried after retryMs')
    assert.equal(cache.keys.has('kid-2'), true)

    now += 50
    cache.maybeRefresh()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(calls, 2, 'an unknown-kid refresh inside the minimum interval is suppressed')

    now += 100
    cache.maybeRefresh()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(calls, 3, 'an unknown-kid refresh after the minimum interval runs')
  } finally {
    cache.stop()
  }
})

test('JWKS response size is bounded before parsing', async () => {
  const declared = {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-length': '70000' }),
    async text() { return JSON.stringify({ keys: [JWK] }) },
  }
  await assert.rejects(fetchJwks(ISSUER, { fetchImpl: async () => declared }), /过大/)
  await assert.rejects(fetchJwks(ISSUER, { fetchImpl: async () => response('x'.repeat(70_000)) }), /过大/)
})

test('a chunked JWKS response is cancelled at the byte cap before it is fully buffered', async () => {
  let produced = 0
  const body = new ReadableStream({
    pull(controller) {
      const chunk = new Uint8Array(8 * 1024).fill(120)
      produced += chunk.byteLength
      controller.enqueue(chunk)
    },
  }, { highWaterMark: 0 })
  await assert.rejects(
    fetchJwks(ISSUER, { fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), body }) }),
    /过大/,
  )
  assert.ok(produced <= 64 * 1024 + 8 * 1024, `the reader stopped after crossing the cap (produced ${produced})`)
})

test('reading keys clears an expired cache even before the next refresh timer fires', async () => {
  let now = 1_000_000
  let fail = false
  let calls = 0
  const cache = new JwksCache({
    issuer: ISSUER,
    now: () => now,
    maxStaleMs: 1000,
    minRefreshIntervalMs: 0,
    fetchImpl: async () => {
      calls += 1
      if (fail) throw new Error('offline')
      return response(JSON.stringify({ keys: [JWK] }))
    },
  })
  assert.equal(await cache.refresh(), true)
  assert.equal(cache.keys.size, 1)
  fail = true
  now += 2000
  assert.equal(cache.keys.size, 0)
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(calls >= 2, 'clearing stale keys also requests a background refresh')
  cache.stop()
})

test('early JWKS failures cancel the response body', async () => {
  let cancelled = 0
  const withBody = (extra) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    body: { async cancel() { cancelled += 1 } },
    ...extra,
  })
  await assert.rejects(
    fetchJwks(ISSUER, { fetchImpl: async () => withBody({ ok: false, status: 500 }) }),
    /HTTP 500/,
  )
  await assert.rejects(
    fetchJwks(ISSUER, { fetchImpl: async () => withBody({ headers: new Headers({ 'content-length': String(70_000) }) }) }),
    /过大/,
  )
  assert.equal(cancelled, 2)
})

test('a verified candidate whose Peer acquire returns undefined falls back to the next cookie', () => {
  const now = Math.floor(Date.now() / 1000)
  const first = sign(payload({ sub: 'first', iat: now - 5, nbf: now - 5, exp: now + 3600 }))
  const second = sign(payload({ sub: 'second', iat: now - 5, nbf: now - 5, exp: now + 3600 }))
  const acquired = []
  const fallbackPeer = { id: 'peer-from-second-token' }
  const result = authenticateRequest(
    { headers: { cookie: `CF_Authorization=${first}; CF_Authorization=${second}` } },
    {
      config: { issuer: ISSUER, audience: AUD, clockSkewSeconds: 30, allowedIdentities: [] },
      jwks: { keys: KEYS, maybeRefresh() {} },
      peers: {
        acquire(claims) {
          acquired.push(claims.sub)
          return acquired.length === 1 ? undefined : fallbackPeer
        },
      },
      logger: { warn() {} },
    },
  )
  assert.equal(result, fallbackPeer)
  assert.deepEqual(acquired, ['first', 'second'])
})
