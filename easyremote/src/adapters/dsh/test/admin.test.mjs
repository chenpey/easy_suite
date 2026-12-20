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

test('only an owner Peer may manage the settings API', async () => {
  assert.equal(isOwnerPeer({ principal: { kind: 'owner' } }), true)
  assert.equal(isOwnerPeer({ principal: { kind: 'share-viewer' } }), false)
  assert.equal(isOwnerPeer(undefined), false)

  const res = {
    headersSent: false,
    destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(text) { this.body = text },
  }
  await handleApi(undefined, { url: '/easy-remote/api/config', method: 'GET', headers: {} }, res, { principal: { kind: 'share-viewer' } })
  assert.equal(res.status, 403)
  assert.equal(JSON.parse(res.body).code, 'owner-only')
})

test('trusted-host comparison mirrors DSH authority normalization (case and explicit ports)', () => {
  assert.equal(isPublicHostTrusted(['dsh.example.test'], 'DSH.Example.TEST'), true)
  assert.equal(isPublicHostTrusted(['DSH.Example.TEST'], 'dsh.example.test'), true)
  assert.equal(isPublicHostTrusted(['dsh.example.test:80'], 'dsh.example.test'), false)
  assert.equal(isPublicHostTrusted(['dsh.example.test:443'], 'dsh.example.test'), false)
  assert.equal(isPublicHostTrusted(['other.example.test'], 'dsh.example.test'), false)
  assert.equal(isPublicHostTrusted([{ __jsExpr: 'ctx.webStartup.trustedHosts' }], 'dsh.example.test'), false)
  assert.equal(isPublicHostTrusted(['dsh.example.test'], ''), false)
})

test('requests arriving through Cloudflare are detected by headers or the public Host', () => {
  assert.equal(isViaCloudflare({ 'cf-ray': 'abc' }), true)
  assert.equal(isViaCloudflare({ 'cf-connecting-ip': '203.0.113.1' }), true)
  assert.equal(isViaCloudflare({ 'cf-access-jwt-assertion': 'jwt' }), true)
  assert.equal(isViaCloudflare({ host: 'dsh.example.com' }, 'dsh.example.com'), true)
  assert.equal(isViaCloudflare({ host: 'dsh.example.com:443' }, 'dsh.example.com'), true)
  assert.equal(isViaCloudflare({ host: 'dsh.example.com.' }, 'dsh.example.com'), true)
  assert.equal(isViaCloudflare({ host: 'dsh.example.com.:443' }, 'dsh.example.com'), true)
  assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com'), false)
  assert.equal(isViaCloudflare({}, ''), false)
})

test('non-loopback socket addresses count as remote while loopback local requests stay local', () => {
  assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com', '192.168.1.20'), true)
  assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com', '203.0.113.5'), true)
  assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com', '127.0.0.1'), false)
  assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com', '::1'), false)
  assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com', '::ffff:127.0.0.1'), false)
  assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com', ''), false)
})

test('projectConfig coerces every bad type to a form-safe default', () => {
  const projected = projectConfig({
    enabled: 'yes',
    publicHostname: 42,
    teamDomain: null,
    allowedIdentities: ['alice@example.com', 7, ' bob@example.com '],
    tunnelMode: 'strange',
    clockSkewSeconds: '30',
  })
  assert.deepEqual(projected, {
    enabled: false,
    publicHostname: '',
    teamDomain: '',
    audience: '',
    allowedIdentities: ['alice@example.com', 'bob@example.com'],
    tunnelMode: 'token',
    tunnelId: '',
    credentialsFile: '',
    cloudflaredPath: '',
    clockSkewSeconds: 30,
  })
  assert.equal(projectConfig(null).allowedIdentities.length, 0)
})

test('sanitizeUiConfig whitelists, trims and deduplicates form fields', () => {
  const clean = sanitizeUiConfig({
    enabled: true,
    publicHostname: ' dsh.example.com ',
    teamDomain: ' https://team.cloudflareaccess.com ',
    audience: ' aud ',
    allowedIdentities: [' alice@example.com ', '', 'alice@example.com', 'sub:u,1'],
    tunnelMode: 'local',
    tunnelId: ' my-tunnel ',
    credentialsFile: ' /tmp/creds.json ',
    cloudflaredPath: ' /opt/homebrew/bin/cloudflared ',
    clockSkewSeconds: 0,
    ignored: 'value',
  })
  assert.deepEqual(clean, {
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud',
    allowedIdentities: ['alice@example.com', 'sub:u,1'],
    tunnelMode: 'local',
    tunnelId: 'my-tunnel',
    credentialsFile: '/tmp/creds.json',
    cloudflaredPath: '/opt/homebrew/bin/cloudflared',
    clockSkewSeconds: 0,
  })
  for (const input of [
    { enabled: 'yes', allowedIdentities: [] },
    { enabled: false, allowedIdentities: 'alice@example.com' },
    { enabled: false, allowedIdentities: ['alice@example.com'], tunnelMode: 'other' },
    { enabled: false, allowedIdentities: ['alice@example.com'], clockSkewSeconds: '30' },
    { enabled: false, allowedIdentities: ['alice@example.com'], clockSkewSeconds: -1 },
    { enabled: false, allowedIdentities: ['alice@example.com'], clockSkewSeconds: 121 },
    { enabled: false, allowedIdentities: ['alice@example.com'], publicHostname: 7 },
  ]) {
    assert.throws(() => sanitizeUiConfig(input), /必须|只能/)
  }
})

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
    url: '/easy-remote/api/config',
    method: 'POST',
    headers,
    async *[Symbol.asyncIterator]() {
      for (const size of chunks) {
        produced += size
        yield Buffer.alloc(size, 97)
      }
    },
    get produced() { return produced },
  }
}

test('the config API rejects an oversized declared body without starting to read it', async () => {
  const req = iterableRequest(
    { 'content-type': 'application/json', 'content-length': String(64 * 1024 + 1) },
    [8 * 1024, 8 * 1024, 8 * 1024],
  )
  const res = apiResponse()
  await handleApi(undefined, req, res, { principal: { kind: 'owner' } })
  assert.equal(res.status, 413)
  assert.equal(JSON.parse(res.body).code, 'body-too-large')
  assert.equal(res.headers.connection, 'close')
  assert.equal(req.produced, 0)
})

test('a chunked oversized body stops reading at the cap and asks to close the connection', async () => {
  const req = iterableRequest(
    { 'content-type': 'application/json' },
    Array.from({ length: 128 }, () => 8 * 1024),
  )
  const res = apiResponse()
  await handleApi(undefined, req, res, { principal: { kind: 'owner' } })
  assert.equal(res.status, 413)
  assert.equal(JSON.parse(res.body).code, 'body-too-large')
  assert.equal(res.headers.connection, 'close')
  assert.ok(req.produced <= 64 * 1024 + 8 * 1024, `read ${req.produced} bytes`)
})

test('a response that finishes synchronously still destroys the rejected oversized request', async () => {
  const req = iterableRequest(
    { 'content-type': 'application/json', 'content-length': String(64 * 1024 + 1) },
    [1024],
  )
  let destroys = 0
  req.destroy = () => { destroys += 1 }
  const finishHandlers = []
  const res = {
    headersSent: false,
    destroyed: false,
    writableFinished: false,
    once(event, handler) {
      if (event === 'finish') finishHandlers.push(handler)
    },
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
      this.headersSent = true
    },
    end(text) {
      this.body = text
      this.writableFinished = true
      for (const handler of finishHandlers.splice(0)) handler()
    },
  }
  await handleApi(undefined, req, res, { principal: { kind: 'owner' } })
  assert.equal(res.status, 413)
  assert.ok(destroys > 0, 'finish-triggered request destruction must be registered before res.end()')
})

test('token state distinguishes stored, environment and missing values', async () => {
  const credentials = (info) => ({ async describe() { return info } })
  assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'file' })), { tokenConfigured: true, tokenSource: 'stored' })
  assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'env' })), { tokenConfigured: true, tokenSource: 'env' })
  assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'project-env' })), { tokenConfigured: true, tokenSource: 'project-env' })
  assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'user-env' })), { tokenConfigured: true, tokenSource: 'user-env' })
  assert.deepEqual(await getTokenState(credentials({ configured: false })), { tokenConfigured: false, tokenSource: null })
  await assert.rejects(getTokenState({ async describe() { throw new Error('offline') } }), /DSH Credentials/)
})
