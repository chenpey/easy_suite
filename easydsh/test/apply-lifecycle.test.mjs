import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { ACCESS_LOGIN_RETRY_CLEAR_COOKIE, ACCESS_LOGIN_RETRY_COOKIE } from '../src/access-login-retry.js'
import { TUNNEL_TOKEN_REF } from '../src/config.js'
import { apply } from '../src/index.js'
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }
const JWKS = async () => ({ ok: true, status: 200, headers: new Headers(), async text() { return JSON.stringify({ keys: [JWK] }) }, })
function config(overrides = {}) {
  return {
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    allowedIdentities: ['you@example.com'],
    clockSkewSeconds: 30,
    ...overrides,
  }
}
async function withServer(status, run) {
  const server = http.createServer((req, res) => { res.writeHead(status) ; res.end() })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await run(`http://127.0.0.1:${server.address().port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}
function makeCtx(origin, overrides = {}) {
  const { protocol = 'http:', disposers = [], ...rest } = overrides
  return {
    logger: { info() {}, warn() {} },
    webServer: { protocol, getOrigin: () => origin },
    effect(callback) { disposers.push(callback()) ; return () => Promise.resolve() },
    ...rest,
    disposers,
  }
}
function spawnStub() {
  return { stdout: null, stderr: null, done: new Promise(() => {}), terminate() {}, async waitForExit() { return true }, }
}
async function withFetch(impl, run) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  try { await run() } finally { globalThis.fetch = original }
}

test('apply registers its lifecycle cleanup before the first await and survives an early failure', async () => {
  await withServer(401, async (origin) => {
    const disposers = []
    const ctx = {
      logger: { info() {}, warn() {} },
      webServer: { protocol: 'http:', getOrigin: () => origin },
      credentials: { async resolve() { return undefined } },
      effect(callback) { disposers.push(callback()) ; return () => Promise.resolve() },
    }
    await withFetch(async () => { throw new Error('offline') }, async () => {
      const pending = apply(ctx, config())
      assert.equal(disposers.length, 1, 'lifecycle cleanup must exist before the first await'); await assert.rejects(pending, /未配置 Tunnel Token/)
      await disposers[0]()
    })
  })
})


test('a 200 probe, a non-http listener and an untrusted host all refuse activation', async () => {
  await withServer(200, async (origin) => {
    const disposers = []
    const ctx = makeCtx(origin, { disposers })
    await assert.rejects(apply(ctx, config({ allowedIdentities: [] })), /HTTP 200/)
    await disposers[0]()
  })
  const disposers = []
  const httpsCtx = makeCtx('https://127.0.0.1:3080', { protocol: 'https:', disposers })
  await assert.rejects(apply(httpsCtx, config({ allowedIdentities: [] })), /仅支持/)
  for (const dispose of disposers.splice(0)) await dispose?.()
  await withServer(403, async (origin) => {
    const ctx = makeCtx(origin, { disposers })
    await assert.rejects(apply(ctx, config({ allowedIdentities: [] })), /尚未接受公网主机名/)
    for (const dispose of disposers.splice(0)) await dispose?.()
  })
})


test('upgrade destroys the socket of an already aborted peer without next while active owned upgrades attach', async () => {
  await withServer(401, async (origin) => {
    let upgradeHandler
    let authenticate
    let peerSequence = 0
    const peerControllers = []
    const disposers = []
    const ctx = makeCtx(origin, {
      disposers,
      credentials: { async resolve() { return { value: 'tunnel-token' } } },
      subprocess: { async resolveExecutable() { return '/fake/cloudflared' }, spawn() { return spawnStub() }, },
      connection: {
        authentication: { register(provider) { authenticate = provider.authenticate ; return () => {} }, },
        createPeer() {
          peerSequence += 1
          const controller = new AbortController()
          peerControllers.push(controller)
          return { id: `peer-${peerSequence}`, signal: controller.signal, dispose() { controller.abort() ; return Promise.resolve() }, }
        },
      },
      on(event, handler) { if (event === 'webserver/upgrade') upgradeHandler = handler },
    })
    const makeSocket = () => {
      const socket = new EventEmitter()
      socket.destroyed = false
      socket.destroyCount = 0
      socket.destroy = function destroy() { this.destroyed = true ; this.destroyCount += 1 ; this.emit('close') }
      return socket
    }
    try {
      await withFetch(JWKS, async () => { await apply(ctx, config({ allowedIdentities: [] })) })
      assert.equal(typeof upgradeHandler, 'function'); assert.equal(typeof authenticate, 'function')
      const now = Math.floor(Date.now() / 1000)
      const tokenFor = (subject) => {
        const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'kid-1' })).toString('base64url')
        const body = Buffer.from(JSON.stringify({ iss: 'https://team.cloudflareaccess.com', aud: ['aud-1'], sub: subject, iat: now - 5, nbf: now - 5, exp: now + 3600 })).toString('base64url')
        const signature = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${body}`), privateKey).toString('base64url')
        return `${header}.${body}.${signature}`
      }
      const nextCalls = { value: 0 }
      const activePeer = authenticate({ headers: { 'cf-access-jwt-assertion': tokenFor('active') } })
      const activeSocket = makeSocket()
      upgradeHandler({}, activeSocket, Buffer.alloc(0), activePeer, () => { nextCalls.value += 1 })
      assert.equal(nextCalls.value, 1, 'an active owned upgrade continues to the next handler')
      peerControllers[0].abort()
      assert.equal(activeSocket.destroyed, true, 'an active owned upgrade socket is attached and released with its peer')
      const abortedPeer = authenticate({ headers: { 'cf-access-jwt-assertion': tokenFor('aborted') } })
      peerControllers[1].abort()
      const abortedSocket = makeSocket()
      upgradeHandler({}, abortedSocket, Buffer.alloc(0), abortedPeer, () => { nextCalls.value += 1 })
      assert.equal(abortedSocket.destroyed, true, 'an already aborted peer socket is destroyed directly'); assert.equal(nextCalls.value, 1, 'an already aborted upgrade does not reach the next handler')
      const foreignSocket = makeSocket()
      upgradeHandler({}, foreignSocket, Buffer.alloc(0), { id: 'foreign-peer', signal: new AbortController().signal, dispose() {} }, () => { nextCalls.value += 1 })
      assert.equal(nextCalls.value, 2, 'an active non-owned peer still reaches next'); assert.equal(foreignSocket.destroyed, false)
    } finally {
      for (const dispose of disposers.splice(0)) await dispose?.()
    }
  })
})

test('request interceptor skips clearing the retry cookie after headers are sent and merges existing Set-Cookie values', async () => {
  await withServer(401, async (origin) => {
    let requestHandler
    const disposers = []
    const ctx = makeCtx(origin, {
      disposers,
      credentials: { async resolve(ref) { return ref === TUNNEL_TOKEN_REF ? { value: 'tunnel-token' } : undefined } },
      subprocess: { async resolveExecutable() { return '/fake/cloudflared' }, spawn() { return spawnStub() }, },
      connection: { authentication: { register() { return () => {} } }, createPeer() { throw new Error('unused') }, },
      on(event, handler) { if (event === 'webserver/request') requestHandler = handler },
    })
    try {
      await withFetch(JWKS, async () => { await apply(ctx, config({ allowedIdentities: [] })) })
      assert.equal(typeof requestHandler, 'function')
      const retryCookie = `${ACCESS_LOGIN_RETRY_COOKIE}=1`
      const requestWith = (cookie) => ({
        method: 'GET',
        url: '/api/config',
        socket: { destroyed: false },
        headers: { host: '127.0.0.1:3080', cookie },
      })
      let nextCalls = 0
      let setHeaderCalls = 0
      const sentResponse = {
        headersSent: true,
        destroyed: false,
        setHeader() { setHeaderCalls += 1 },
        getHeader() { throw new Error('must not read headers after they were sent') },
      }
      await requestHandler(requestWith(retryCookie), sentResponse, () => { nextCalls += 1 })
      assert.equal(nextCalls, 1); assert.equal(setHeaderCalls, 0)
      const headers = new Map([['set-cookie', 'upstream=1']])
      const responseWith = {
        headersSent: false,
        destroyed: false,
        writableEnded: false,
        getHeader(name) { return headers.get(String(name).toLowerCase()) },
        setHeader(name, value) { headers.set(String(name).toLowerCase(), value) },
      }
      await requestHandler(requestWith(retryCookie), responseWith, () => {})
      assert.deepEqual(headers.get('set-cookie'), ['upstream=1', ACCESS_LOGIN_RETRY_CLEAR_COOKIE])
      headers.set('set-cookie', ['a=1', 'b=2'])
      await requestHandler(requestWith(retryCookie), responseWith, () => {})
      assert.deepEqual(headers.get('set-cookie'), ['a=1', 'b=2', ACCESS_LOGIN_RETRY_CLEAR_COOKIE])
      headers.delete('set-cookie')
      await requestHandler(requestWith(retryCookie), responseWith, () => {})
      assert.equal(headers.get('set-cookie'), ACCESS_LOGIN_RETRY_CLEAR_COOKIE)
      headers.delete('set-cookie')
      await requestHandler(requestWith('other=1'), responseWith, () => {})
      assert.equal(headers.has('set-cookie'), false)
    } finally {
      for (const dispose of disposers.splice(0)) await dispose?.()
    }
  })
})

test('a non-loopback plain-HTTP listener is refused before any lifecycle, provider, probe, credential or spawn side effect', async () => {
  for (const origin of ['http://192.168.1.20:3080', 'http://0.0.0.0:3080', 'http://[::]:3080']) {
    const counters = { effect: 0, fetch: 0, provider: 0, credential: 0, executable: 0, spawn: 0 }
    const ctx = {
      logger: { info() {}, warn() {} },
      webServer: { protocol: 'http:', getOrigin: () => origin },
      effect(callback) { counters.effect += 1 ; return () => Promise.resolve() },
      credentials: { async resolve() { counters.credential += 1 ; return { value: 'tunnel-token' } } },
      subprocess: {
        async resolveExecutable() { counters.executable += 1 ; return '/fake/cloudflared' },
        spawn() { counters.spawn += 1 ; return spawnStub() },
      },
      connection: {
        authentication: { register() { counters.provider += 1 ; return () => {} } },
        createPeer() { throw new Error('unused') },
      },
      on() {},
    }
    await withFetch(async () => { counters.fetch += 1 ; throw new Error('must not probe') }, async () => {
      await assert.rejects(apply(ctx, config()), (error) => /仅支持/.test(error.message) && /回环/.test(error.message) && error.message.includes(origin), origin)
    })
    assert.deepEqual(counters, { effect: 0, fetch: 0, provider: 0, credential: 0, executable: 0, spawn: 0 }, origin)
  }
})

test('a disabled config returns without touching the web server, credentials, provider or cloudflared', async () => {
  const counters = { origin: 0, effect: 0, provider: 0, credential: 0, executable: 0, spawn: 0 }
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer: { protocol: 'http:', getOrigin() { counters.origin += 1 ; return 'http://127.0.0.1:3080' } },
    effect(callback) { counters.effect += 1 ; return () => Promise.resolve() },
    credentials: { async resolve() { counters.credential += 1 ; return undefined } },
    subprocess: { async resolveExecutable() { counters.executable += 1 ; return '/fake' }, spawn() { counters.spawn += 1 } },
    connection: { authentication: { register() { counters.provider += 1 ; return () => {} } }, createPeer() { throw new Error('unused') } },
    on() {},
  }
  const result = await apply(ctx, config({ enabled: false }))
  assert.equal(result, undefined)
  assert.deepEqual(counters, { origin: 0, effect: 0, provider: 0, credential: 0, executable: 0, spawn: 0 })
})