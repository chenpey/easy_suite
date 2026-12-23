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
} from '../src/jwt.js'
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
  return verifyAccessJwt(token, { issuer: ISSUER, audience: AUD, clockSkewSeconds: 30, keys: KEYS, now: NOW_MS, ...overrides, })
}
function response(text, status = 200, headers = new Headers()) {
  return { ok: status >= 200 && status < 300, status, headers, async text() { return text } }
}

test('valid Access token is accepted with claims intact', () => {
  const result = verify(sign(payload()))
  assert.equal(result.ok, true); assert.equal(result.claims.email, 'Alice@Example.com'); assert.equal(result.claims.sub, 'user-1')
})

test('verification rejects a tampered signature, the wrong key and unexpected algorithms', () => {
  const good = sign(payload())
  const tampered = `${good.slice(0, -2)}${good.endsWith('AA') ? 'BB' : 'AA'}`
  assert.deepEqual(verify(tampered), { ok: false, reason: 'signature' })
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  assert.equal(verify(sign(payload(), { signatureKey: other })).reason, 'signature'); assert.equal(verify(sign(payload(), { header: { alg: 'none' } })).reason, 'algorithm'); assert.equal(verify(sign(payload(), { header: { alg: 'HS256' } })).reason, 'algorithm')
})

test('verification rejects malformed tokens and unknown kids', () => {
  for (const bad of ['not-a-jwt', 'a.b', 'a.b.c']) assert.equal(verify(bad).reason, 'malformed', bad)
  assert.deepEqual(verify(sign(payload(), { kid: 'other-kid' })), { ok: false, reason: 'unknown-key', unknownKid: true })
})

test('issuer, audience, subject and time claims are enforced', () => {
  assert.equal(verify(sign(payload({ iss: 'https://evil.cloudflareaccess.com' }))).reason, 'issuer'); assert.equal(verify(sign(payload({ iss: `${ISSUER}/` }))).ok, true); assert.equal(verify(sign(payload({ aud: ['other'] }))).reason, 'audience'); assert.equal(verify(sign(payload({ aud: AUD }))).ok, true)
  assert.equal(verify(sign(payload({ sub: '' }))).reason, 'subject'); assert.equal(verify(sign(payload({ exp: NOW_S - 1 })), { clockSkewSeconds: 0 }).reason, 'expired'); assert.equal(verify(sign(payload({ exp: NOW_S - 10 })), { clockSkewSeconds: 30 }).ok, true); assert.equal(verify(sign(payload({ exp: NOW_S - 10 })), { clockSkewSeconds: 5 }).reason, 'expired')
  assert.equal(verify(sign(payload({ exp: 'soon' }))).reason, 'expiry'); assert.equal(verify(sign(payload({ exp: 1e300 }))).reason, 'expiry'); assert.equal(verify(sign(payload({ nbf: NOW_S + 100 }))).reason, 'not-before'); assert.equal(verify(sign(payload({ nbf: -1 }))).reason, 'not-before')
  assert.equal(verify(sign(payload({ iat: NOW_S + 100 }))).reason, 'issued-at'); assert.equal(verify(sign(payload({ iat: 1e300 }))).reason, 'issued-at')
})

test('verifyAccessJwt rejects invalid audience and clock skew inputs', () => {
  const good = sign(payload())
  assert.equal(verify(good, { audience: undefined }).reason, 'audience'); assert.equal(verify(good, { audience: '' }).reason, 'audience'); assert.equal(verify(sign(payload({ aud: undefined }))).reason, 'audience')
  for (const clockSkewSeconds of [Number.NaN, Number.POSITIVE_INFINITY, -1, 121]) {
    assert.equal(verify(good, { clockSkewSeconds }).reason, 'clock-skew', String(clockSkewSeconds))
  }
})

test('verifyAccessJwt rejects non-finite or negative clocks and non-Map key stores before decoding', () => {
  const good = sign(payload())
  for (const now of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -0.001, '123', null]) {
    assert.deepEqual(verify(good, { now }), { ok: false, reason: 'clock' }, `now=${String(now)}`)
  }
  assert.deepEqual(verify('not-a-jwt', { now: Number.NaN }), { ok: false, reason: 'clock' }); assert.equal(verify('not-a-jwt', { now: 0 }).reason, 'malformed')
  for (const keys of [undefined, null, {}, [], new Set(), { get() { throw new Error('keys.get must not be called') } }]) {
    assert.deepEqual(verify(good, { keys }), { ok: false, reason: 'keys' })
  }
  assert.deepEqual(verify('not-a-jwt', { keys: undefined }), { ok: false, reason: 'keys' }); assert.equal(verify(good, { keys: new Map() }).reason, 'unknown-key')
})

test('identity allowlist supports email, domain and subject forms and fails closed for non-arrays', () => {
  const claims = payload()
  for (const [allowed, expected] of [
    [['alice@example.com'], true],
    [['@example.com'], true],
    [['@other.com'], false],
    [['bob@example.com'], false],
    [['sub:user-1'], true],
    [['sub:user-2'], false],
    [[], true],
    [[' alice@example.com '], true],
    [[' ', 'sub:user-1'], true],
    [[' '], false],
  ]) {
    assert.equal(isIdentityAllowed(claims, allowed), expected, JSON.stringify(allowed))
  }
  assert.equal(isIdentityAllowed({ ...claims, email: undefined }, ['@example.com']), false); assert.equal(isIdentityAllowed({ ...claims, email: undefined }, ['sub:user-1']), true); assert.equal(isIdentityAllowed({ ...claims, email: undefined }, []), true)
  for (const invalid of [undefined, null, 'alice@example.com', 0, { 0: 'alice@example.com', length: 1 }, new Set(['alice@example.com'])]) {
    assert.equal(isIdentityAllowed(claims, invalid), false, String(invalid))
  }
  for (const [entry, expected] of [
    ['alice@example.com', true],
    ['@example.com', true],
    ['sub:user-1', true],
    ['alice', false],
    ['@localhost', false],
  ]) {
    assert.equal(isAllowedIdentityEntry(entry), expected, entry)
  }
})

test('candidate tokens treat the assertion header as authoritative and bound cookie fallbacks', () => {
  assert.deepEqual(candidateTokens({ 'cf-access-jwt-assertion': ' header-token ', cookie: 'a=1; CF_Authorization=cookie-token; x=y' }), ['header-token']); assert.deepEqual(candidateTokens({ cookie: 'CF_Authorization=one; CF_Authorization=two' }), ['one', 'two']); assert.deepEqual(candidateTokens({ cookie: 'CF_Authorization=; other=value' }), []); assert.deepEqual(candidateTokens(new Headers({ 'cf-access-jwt-assertion': 'h' })), ['h'])
  assert.deepEqual(candidateTokens({ cookie: ['a=1', 'CF_Authorization=from-array'] }), ['from-array']); assert.deepEqual(candidateTokens({ 'Cf-Access-Jwt-Assertion': 'mixed-case-header' }), ['mixed-case-header']); assert.deepEqual(candidateTokens({ cookie: 'CF_Authorization=dup; CF_Authorization=dup' }), ['dup']); assert.deepEqual(candidateTokens({ cookie: 'CF_Authorization=a; CF_Authorization=b; CF_Authorization=c; CF_Authorization=d' }), ['a', 'b', 'c'])
  assert.deepEqual(candidateTokens({}), [])
})

test('teamDomain normalization yields the https issuer origin and rejects IPs and loopback', () => {
  for (const [input, expected] of [
    ['team.cloudflareaccess.com', 'https://team.cloudflareaccess.com'],
    ['https://Team.CloudflareAccess.com.', 'https://team.cloudflareaccess.com'],
    ['my-team', 'https://my-team.cloudflareaccess.com'],
    ['https://team.cloudflareaccess.com:443', 'https://team.cloudflareaccess.com'],
    ['https://team.cloudflareaccess.com/cdn-cgi/access/certs', 'https://team.cloudflareaccess.com'],
  ]) {
    assert.equal(normalizeIssuer(input), expected, input)
  }
  assert.throws(() => normalizeIssuer('http://team.cloudflareaccess.com'), /https/); assert.throws(() => normalizeIssuer('https://team.cloudflareaccess.com:8443'), /443/); assert.throws(() => normalizeIssuer(''), /teamDomain/)
  for (const bad of ['127.0.0.1', 'https://169.254.169.254', 'localhost', 'https://dsh.localhost', 'https://[::1]']) {
    assert.throws(() => normalizeIssuer(bad), /loopback|IP|主机名/, bad)
  }
  assert.throws(() => normalizeIssuer('::1'), /不能是 IP 地址/)
})

test('JWKS parsing keeps usable RSA keys and rejects unusable sets, weak keys and oversize JWTs', () => {
  const keys = parseJwks({ keys: [JWK, { kid: 'bad', kty: 'EC' }, { kid: 'bad2', kty: 'RSA' }] })
  assert.equal(keys.size, 1); assert.equal(keys.get('kid-1') instanceof KeyObject, true); assert.throws(() => parseJwks({}), /keys/); assert.throws(() => parseJwks({ keys: [] }), /RS256/)
  const lateKey = parseJwks({ keys: [...Array.from({ length: 17 }, (_, index) => ({ kty: 'EC', kid: `bad-${index}` })), JWK] })
  assert.equal(lateKey.has('kid-1'), true); assert.deepEqual(verify(sign(payload({ padding: 'x'.repeat(9000) }))), { ok: false, reason: 'malformed' })
  const weak = generateKeyPairSync('rsa', { modulusLength: 1024 })
  const weakJwk = { ...weak.publicKey.export({ format: 'jwk' }), kid: 'weak', alg: 'RS256', use: 'sig' }
  const mixed = parseJwks({ keys: [weakJwk, JWK] })
  assert.equal(mixed.has('weak'), false); assert.equal(mixed.has('kid-1'), true); assert.throws(() => parseJwks({ keys: [weakJwk] }), /RS256/)
})

test('JWKS cache refreshes once for concurrent callers, keeps old keys on failure and clears stale keys', async () => {
  let now = 1_000_000
  let calls = 0
  let fail = false
  const cache = new JwksCache({
    issuer: ISSUER,
    now: () => now,
    maxStaleMs: 1000,
    minRefreshIntervalMs: 0,
    retryMs: 10_000,
    fetchImpl: async (url) => {
      calls += 1
      assert.equal(url, `${ISSUER}/cdn-cgi/access/certs`)
      if (fail) throw new Error('offline')
      return response(JSON.stringify({ keys: [{ ...JWK, kid: `kid-${calls}` }] }))
    },
  })
  const [a, b] = await Promise.all([cache.refresh(), cache.refresh()])
  assert.equal(a, true); assert.equal(b, true); assert.equal(calls, 1)
  const firstKeys = cache.keys
  assert.equal(firstKeys.has('kid-1'), true)
  fail = true
  assert.equal(await cache.refresh(), false); assert.equal(cache.keys, firstKeys, 'failed refresh keeps the previous key map')
  now += 500
  assert.equal(await cache.refresh(), false); assert.equal(cache.keys.size, 1, 'within the grace period the old keys stay')
  now += 1000
  assert.equal(await cache.refresh(), false); assert.equal(cache.keys.size, 0, 'past the grace period the stale keys are dropped')
  fail = false; assert.equal(await cache.refresh(), true); assert.equal(cache.keys.size, 1); fail = true
  now += 2000; const callsBeforeRead = calls
  assert.equal(cache.keys.size, 0, 'reading keys past the stale grace clears them even before a refresh timer fires')
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(calls > callsBeforeRead, 'clearing stale keys also requests a background refresh')
  cache.stop()
})

test('JWKS cache discards an in-flight response after stop', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const cache = new JwksCache({
    issuer: ISSUER,
    fetchImpl: async () => { await gate ; return response(JSON.stringify({ keys: [{ ...JWK, kid: 'late' }] })) },
  })
  const pending = cache.refresh()
  cache.stop()
  release()
  assert.equal(await pending, false); assert.equal(cache.keys.size, 0); assert.equal(await cache.refresh(), false)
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
    fail = false
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(calls, 2, 'a failed refresh is retried after retryMs'); assert.equal(cache.keys.has('kid-2'), true)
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

test('JWKS response size is bounded before parsing and chunked bodies cancel at the cap', async () => {
  const declared = {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-length': '70000' }),
    async text() { return JSON.stringify({ keys: [JWK] }) },
  }
  await assert.rejects(fetchJwks(ISSUER, { fetchImpl: async () => declared }), /过大/); await assert.rejects(fetchJwks(ISSUER, { fetchImpl: async () => response('x'.repeat(70_000)) }), /过大/)
  let produced = 0
  const body = new ReadableStream({
    pull(controller) { const chunk = new Uint8Array(8 * 1024).fill(120) ; produced += chunk.byteLength ; controller.enqueue(chunk) },
  }, { highWaterMark: 0 })
  await assert.rejects( fetchJwks(ISSUER, { fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), body }) }), /过大/, )
  assert.ok(produced <= 64 * 1024 + 8 * 1024, `the reader stopped after crossing the cap (produced ${produced})`)
})

test('early JWKS failures cancel the response body', async () => {
  let cancelled = 0
  const withBody = (extra) => ({ ok: true, status: 200, headers: new Headers(), body: { async cancel() { cancelled += 1 } }, ...extra, })
  await assert.rejects(fetchJwks(ISSUER, { fetchImpl: async () => withBody({ ok: false, status: 500 }) }), /HTTP 500/)
  await assert.rejects(
    fetchJwks(ISSUER, { fetchImpl: async () => withBody({ headers: new Headers({ 'content-length': String(70_000) }) }) }),
    /过大/,
  )
  assert.equal(cancelled, 2)
})

test('a verified candidate whose Peer acquire returns undefined or throws falls back to the next cookie', () => {
  const now = Math.floor(Date.now() / 1000)
  const first = sign(payload({ sub: 'first', iat: now - 5, nbf: now - 5, exp: now + 3600 }))
  const second = sign(payload({ sub: 'second', iat: now - 5, nbf: now - 5, exp: now + 3600 }))
  const fallbackPeer = { id: 'peer-from-second-token' }
  for (const failFirst of [false, true]) {
    const acquired = []
    const result = authenticateRequest(
      { headers: { cookie: `CF_Authorization=${first}; CF_Authorization=${second}` } },
      {
        config: { issuer: ISSUER, audience: AUD, clockSkewSeconds: 30, allowedIdentities: [] },
        jwks: { keys: KEYS, maybeRefresh() {} },
        peers: {
          acquire(claims) {
            acquired.push(claims.sub)
            if (claims.sub === 'first') { if (failFirst) throw new Error('peer store unavailable for candidate') ; return undefined }
            return fallbackPeer
          },
        },
        logger: { warn() {} },
      },
    )
    assert.equal(result, fallbackPeer); assert.deepEqual(acquired, ['first', 'second'])
  }
})
