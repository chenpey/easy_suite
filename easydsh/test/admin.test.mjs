import test from 'node:test'
import assert from 'node:assert/strict'
import {
  getTokenState,
  handleApi,
  isOwnerPeer,
  isPublicHostTrusted,
  isViaCloudflare,
  projectConfig,
  sanitizeUiConfig,
} from '../src/admin.js'
function apiResponse() {
  return {
    headersSent: false,
    destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(text) { this.body = text },
  }
}
function iterableRequest(headers, chunks) {
  let produced = 0
  return {
    url: '/easydsh/api/config',
    method: 'POST',
    headers,
    async *[Symbol.asyncIterator]() { for (const size of chunks) { produced += size ; yield Buffer.alloc(size, 97) } },
    get produced() { return produced },
  }
}

test('only an owner Peer may manage the settings API', async () => {
  assert.equal(isOwnerPeer({ principal: { kind: 'owner' } }), true); assert.equal(isOwnerPeer({ principal: { kind: 'share-viewer' } }), false); assert.equal(isOwnerPeer(undefined), false)
  const res = apiResponse()
  await handleApi(undefined, { url: '/easydsh/api/config', method: 'GET', headers: {} }, res, { principal: { kind: 'share-viewer' } })
  assert.equal(res.status, 403); assert.equal(JSON.parse(res.body).code, 'owner-only')
})

test('trusted-host comparison and Cloudflare detection drive the remote-save guard', () => {
  assert.equal(isPublicHostTrusted(['dsh.example.test'], 'DSH.Example.TEST'), true); assert.equal(isPublicHostTrusted(['DSH.Example.TEST'], 'dsh.example.test'), true); assert.equal(isPublicHostTrusted(['dsh.example.test:443'], 'dsh.example.test'), false); assert.equal(isPublicHostTrusted(['other.example.test'], 'dsh.example.test'), false)
  assert.equal(isPublicHostTrusted([{ __jsExpr: 'ctx.webStartup.trustedHosts' }], 'dsh.example.test'), false); assert.equal(isPublicHostTrusted(['dsh.example.test'], ''), false)
  for (const headers of [
    { 'cf-ray': 'abc' },
    { 'cf-connecting-ip': '203.0.113.1' },
    { 'cf-access-jwt-assertion': 'jwt' },
    { host: 'dsh.example.com' },
    { host: 'dsh.example.com:443' },
    { host: 'dsh.example.com.' },
  ]) {
    assert.equal(isViaCloudflare(headers, 'dsh.example.com'), true, JSON.stringify(headers))
  }
  assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com'), false); assert.equal(isViaCloudflare({}, ''), false); assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com', '192.168.1.20'), true); assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com', '127.0.0.1'), false)
  assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com', '::1'), false); assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com', '::ffff:127.0.0.1'), false)
  assert.equal(isViaCloudflare({ host: 'dsh.example.com' }, 'https://dsh.example.com/'), true)
  assert.equal(isViaCloudflare({ host: 'dsh.example.com:443' }, 'https://DSH.Example.com/'), true)
  assert.equal(isViaCloudflare({ host: 'other.example.com' }, 'https://dsh.example.com/'), false)
})

test('the form projection coerces bad types and sanitizeUiConfig whitelists, trims and deduplicates', () => {
  const projected = projectConfig({
    enabled: 'yes',
    publicHostname: 42,
    teamDomain: null,
    allowedIdentities: ['alice@example.com', 7, ' bob@example.com '],
    managedAccessAppId: 'app-secret',
    managedTrustedHosts: ['evil.example.test'],
    clockSkewSeconds: '30',
  })
  assert.deepEqual(projected, {
    enabled: false,
    publicHostname: '',
    teamDomain: '',
    audience: '',
    allowedIdentities: ['alice@example.com', 'bob@example.com'],
    clockSkewSeconds: 30,
  })
  assert.equal(Object.hasOwn(projected, 'managedAccessAppId'), false)
  assert.equal(Object.hasOwn(projected, 'managedTrustedHosts'), false)
  assert.equal(projectConfig(null).allowedIdentities.length, 0)
  for (const value of [0, 30, 120]) assert.equal(projectConfig({ clockSkewSeconds: value }).clockSkewSeconds, value)
  assert.equal(projectConfig({ clockSkewSeconds: 121 }).clockSkewSeconds, 30)
  assert.equal(projectConfig({ clockSkewSeconds: 999 }).clockSkewSeconds, 30)
  assert.equal(projectConfig({ clockSkewSeconds: -1 }).clockSkewSeconds, 30)
  const clean = sanitizeUiConfig({
    enabled: true,
    publicHostname: ' dsh.example.com ',
    teamDomain: ' https://team.cloudflareaccess.com ',
    audience: ' aud ',
    allowedIdentities: [' alice@example.com ', '', 'alice@example.com', 'sub:u,1'],
    clockSkewSeconds: 0,
    ignored: 'value',
    managedAccessAppId: 'app-secret',
    managedTrustedHosts: ['evil.example.test'],
  })
  assert.deepEqual(clean, {
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud',
    allowedIdentities: ['alice@example.com', 'sub:u,1'],
    clockSkewSeconds: 0,
  })
  assert.equal(Object.hasOwn(clean, 'managedAccessAppId'), false)
  assert.equal(Object.hasOwn(clean, 'managedTrustedHosts'), false)
  for (const input of [
    { enabled: 'yes', allowedIdentities: [] },
    { enabled: false, allowedIdentities: 'alice@example.com' },
    { enabled: false, allowedIdentities: ['alice@example.com'], publicHostname: 7 },
    { enabled: false, allowedIdentities: ['alice@example.com'], clockSkewSeconds: 121 },
    { enabled: false, allowedIdentities: ['alice@example.com'], publicHostname: 7 },
  ]) {
    assert.throws(() => sanitizeUiConfig(input), /必须|只能/)
  }
})

test('the config API caps the JSON body for declared, chunked and synchronously finished responses', async () => {
  const declared = iterableRequest(
    { 'content-type': 'application/json', 'content-length': String(64 * 1024 + 1) },
    [8 * 1024, 8 * 1024, 8 * 1024],
  )
  const declaredRes = apiResponse()
  await handleApi(undefined, declared, declaredRes, { principal: { kind: 'owner' } })
  assert.equal(declaredRes.status, 413); assert.equal(JSON.parse(declaredRes.body).code, 'body-too-large'); assert.equal(declaredRes.headers.connection, 'close'); assert.equal(declared.produced, 0)
  const chunked = iterableRequest( { 'content-type': 'application/json' }, Array.from({ length: 128 }, () => 8 * 1024), )
  const chunkedRes = apiResponse()
  await handleApi(undefined, chunked, chunkedRes, { principal: { kind: 'owner' } })
  assert.equal(chunkedRes.status, 413); assert.equal(JSON.parse(chunkedRes.body).code, 'body-too-large'); assert.equal(chunkedRes.headers.connection, 'close'); assert.ok(chunked.produced <= 64 * 1024 + 8 * 1024, `read ${chunked.produced} bytes`)
  const syncReq = iterableRequest( { 'content-type': 'application/json', 'content-length': String(64 * 1024 + 1) }, [1024], )
  let destroys = 0
  syncReq.destroy = () => { destroys += 1 }
  const finishHandlers = []
  const syncRes = {
    headersSent: false,
    destroyed: false,
    writableFinished: false,
    once(event, handler) { if (event === 'finish') finishHandlers.push(handler) },
    writeHead(status, headers) { this.status = status ; this.headers = headers ; this.headersSent = true },
    end(text) { this.body = text ; this.writableFinished = true ; for (const handler of finishHandlers.splice(0)) handler() },
  }
  await handleApi(undefined, syncReq, syncRes, { principal: { kind: 'owner' } })
  assert.equal(syncRes.status, 413); assert.ok(destroys > 0, 'finish-triggered request destruction must be registered before res.end()')
})

test('token state distinguishes stored, environment and missing values', async () => {
  const credentials = (info) => ({ async describe() { return info } })
  assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'file' })), { tokenConfigured: true, tokenSource: 'stored' }); assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'env' })), { tokenConfigured: true, tokenSource: 'env' }); assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'project-env' })), { tokenConfigured: true, tokenSource: 'project-env' }); assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'user-env' })), { tokenConfigured: true, tokenSource: 'user-env' })
  assert.deepEqual(await getTokenState(credentials({ configured: false })), { tokenConfigured: false, tokenSource: null }); await assert.rejects(getTokenState({ async describe() { throw new Error('offline') } }), /DSH Credentials/)
})