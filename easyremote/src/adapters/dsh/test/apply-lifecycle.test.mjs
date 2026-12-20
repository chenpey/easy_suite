import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ACCESS_LOGIN_RETRY_CLEAR_COOKIE, ACCESS_LOGIN_RETRY_COOKIE } from '../src/access-login-retry.js'
import { TUNNEL_TOKEN_REF } from '../src/config.js'
import { apply } from '../src/index.js'

test('apply registers its lifecycle cleanup before the first await and survives an early failure', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(401)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`

  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    credentials: { async resolve() { return undefined } },
    effect(callback) {
      const dispose = callback()
      disposers.push(dispose)
      return () => Promise.resolve()
    },
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error('offline')
  }
  try {
    const pending = apply(ctx, {
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: ['you@example.com'],
      tunnelMode: 'token',
      tunnelId: '',
      credentialsFile: '',
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    })
    assert.equal(disposers.length, 1, 'lifecycle cleanup must exist before the first await')
    await assert.rejects(pending, /未配置 Tunnel Token/)
    await disposers[0]()
  } finally {
    globalThis.fetch = originalFetch
    await new Promise((resolve) => server.close(resolve))
  }
})

test('a failed mkdtemp does not attempt to clean an undefined temp directory', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(401)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }
  const warnings = []
  const disposers = []
  let registerCalls = 0
  const ctx = {
    logger: { info() {}, warn(...args) { warnings.push(args) } },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    credentials: { async resolve() { return { value: 'token' } } },
    effect(callback) {
      const dispose = callback()
      disposers.push(dispose)
      return () => Promise.resolve()
    },
    subprocess: { async resolveExecutable() { return '/fake/cloudflared' } },
    connection: { authentication: { register() { registerCalls += 1 } } },
    on() {},
  }
  const originalFetch = globalThis.fetch
  const originalMkdtemp = fs.mkdtemp
  try {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      async text() { return JSON.stringify({ keys: [jwk] }) },
    })
    fs.mkdtemp = async () => { throw new Error('mkdtemp failed') }
    await assert.rejects(apply(ctx, {
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: ['you@example.com'],
      tunnelMode: 'token',
      tunnelId: '',
      credentialsFile: '',
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    }), /无法准备 cloudflared 临时配置/)
    assert.equal(warnings.some((args) => String(args[0]).includes('清理临时目录失败')), false)
    assert.equal(registerCalls, 0, 'a failed preparation must not register the auth provider')
  } finally {
    fs.mkdtemp = originalMkdtemp
    globalThis.fetch = originalFetch
    await disposers[0]?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('a 200 probe response refuses activation instead of exposing the tunnel', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200)
    res.end('public')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    effect(callback) {
      const dispose = callback()
      disposers.push(dispose)
      return () => Promise.resolve()
    },
  }
  try {
    await assert.rejects(apply(ctx, {
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: [],
      tunnelMode: 'token',
      tunnelId: '',
      credentialsFile: '',
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    }), /HTTP 200/)
    await disposers[0]()
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('apply refuses non-http listeners and untrusted host probes', async () => {
  const disposers = []
  const makeCtx = (protocol, origin) => ({
    logger: { info() {}, warn() {} },
    webServer: { protocol, getOrigin: () => origin },
    effect(callback) {
      disposers.push(callback())
      return () => Promise.resolve()
    },
  })
  await assert.rejects(apply(makeCtx('https:', 'https://127.0.0.1:3080'), {
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    allowedIdentities: [],
    tunnelMode: 'token',
    tunnelId: '',
    credentialsFile: '',
    cloudflaredPath: '',
    clockSkewSeconds: 30,
  }), /仅支持/)

  const server = http.createServer((req, res) => {
    res.writeHead(403)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    await assert.rejects(apply(makeCtx('http:', origin), {
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: [],
      tunnelMode: 'token',
      tunnelId: '',
      credentialsFile: '',
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    }), /尚未接受公网主机名/)
    for (const dispose of disposers.splice(0)) await dispose?.()
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('local mode writes config.yml 0600 inside a 0700 temporary directory', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-cf-local-'))
  const credentialsFile = join(dir, 'creds.json')
  const server = http.createServer((req, res) => {
    res.writeHead(401)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }
  let captured
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    credentials: { async resolve() { return undefined } },
    effect(callback) {
      disposers.push(callback())
      return () => Promise.resolve()
    },
    subprocess: {
      async resolveExecutable() { return '/fake/cloudflared' },
      spawn(spec) {
        captured = spec
        return {
          stdout: null,
          stderr: null,
          done: new Promise(() => {}),
          terminate() {},
          async waitForExit() { return true },
        }
      },
    },
    connection: {
      authentication: { register() { return () => {} } },
      createPeer() { throw new Error('unused') },
    },
    on() {},
  }
  const originalFetch = globalThis.fetch
  try {
    await fs.writeFile(credentialsFile, '{}')
    await fs.chmod(credentialsFile, 0o600)
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      async text() { return JSON.stringify({ keys: [jwk] }) },
    })
    const tunnelId = '11111111-2222-3333-4444-555555555555'
    await apply(ctx, {
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: ['you@example.com'],
      tunnelMode: 'local',
      tunnelId,
      credentialsFile,
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    })
    for (let i = 0; i < 100 && captured === undefined; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.ok(captured)
    const configPath = captured.argv[captured.argv.indexOf('--config') + 1]
    const configStat = await fs.stat(configPath)
    assert.equal(configStat.mode & 0o777, 0o600)
    const dirStat = await fs.stat(captured.cwd)
    assert.equal(dirStat.mode & 0o777, 0o700)
    const content = await fs.readFile(configPath, 'utf8')
    assert.match(content, /tunnel: "11111111-2222-3333-4444-555555555555"/)
    assert.match(content, /service: "http:\/\/127\.0\.0\.1:/)
    await disposers[0]?.()
  } finally {
    globalThis.fetch = originalFetch
    await new Promise((resolve) => server.close(resolve))
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('unload during the local config write still removes the temporary directory', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-cf-race-'))
  const credentialsFile = join(dir, 'creds.json')
  const server = http.createServer((req, res) => {
    res.writeHead(401)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    credentials: { async resolve() { return undefined } },
    effect(callback) {
      disposers.push(callback())
      return () => Promise.resolve()
    },
    subprocess: { async resolveExecutable() { return '/fake/cloudflared' } },
    connection: { authentication: { register() { return () => {} } } },
    on() {},
  }
  const originalFetch = globalThis.fetch
  const originalMkdtemp = fs.mkdtemp
  const originalWriteFile = fs.writeFile
  let createdDir
  let releaseWrite
  const gate = new Promise((resolve) => { releaseWrite = resolve })
  let signalEntered
  const entered = new Promise((resolve) => { signalEntered = resolve })
  let blocked = false
  try {
    await fs.writeFile(credentialsFile, '{}')
    await fs.chmod(credentialsFile, 0o600)
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      async text() { return JSON.stringify({ keys: [jwk] }) },
    })
    fs.mkdtemp = async (...args) => {
      createdDir = await originalMkdtemp(...args)
      return createdDir
    }
    fs.writeFile = async (...args) => {
      if (!blocked) {
        blocked = true
        signalEntered()
        await gate
      }
      return originalWriteFile(...args)
    }
    const pending = apply(ctx, {
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: ['you@example.com'],
      tunnelMode: 'local',
      tunnelId: '11111111-2222-3333-4444-555555555555',
      credentialsFile,
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    })
    await entered
    const disposing = disposers[0]()
    await new Promise((resolve) => setTimeout(resolve, 20))
    releaseWrite()
    await pending
    await disposing
    await assert.rejects(fs.access(createdDir))
  } finally {
    fs.mkdtemp = originalMkdtemp
    fs.writeFile = originalWriteFile
    globalThis.fetch = originalFetch
    await new Promise((resolve) => server.close(resolve))
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('upgrade destroys the socket of an already aborted peer without calling next while active owned upgrades still attach', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(401)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }
  let upgradeHandler
  let authenticate
  let peerSequence = 0
  const peerControllers = []
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    credentials: { async resolve() { return { value: 'tunnel-token' } } },
    effect(callback) {
      disposers.push(callback())
      return () => Promise.resolve()
    },
    subprocess: {
      async resolveExecutable() { return '/fake/cloudflared' },
      spawn() {
        return {
          stdout: null,
          stderr: null,
          done: new Promise(() => {}),
          terminate() {},
          async waitForExit() { return true },
        }
      },
    },
    connection: {
      authentication: {
        register(provider) {
          authenticate = provider.authenticate
          return () => {}
        },
      },
      createPeer() {
        peerSequence += 1
        const controller = new AbortController()
        peerControllers.push(controller)
        return {
          id: `peer-${peerSequence}`,
          signal: controller.signal,
          dispose() {
            controller.abort()
            return Promise.resolve()
          },
        }
      },
    },
    on(event, handler) {
      if (event === 'webserver/upgrade') upgradeHandler = handler
    },
  }
  const makeSocket = () => {
    const socket = new EventEmitter()
    socket.destroyed = false
    socket.destroyCount = 0
    socket.destroy = function destroy() {
      this.destroyed = true
      this.destroyCount += 1
      this.emit('close')
    }
    return socket
  }
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      async text() { return JSON.stringify({ keys: [jwk] }) },
    })
    await apply(ctx, {
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: [],
      tunnelMode: 'token',
      tunnelId: '',
      credentialsFile: '',
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    })
    assert.equal(typeof upgradeHandler, 'function')
    assert.equal(typeof authenticate, 'function')
    const now = Math.floor(Date.now() / 1000)
    const tokenFor = (subject) => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'kid-1' })).toString('base64url')
      const payload = Buffer.from(JSON.stringify({
        iss: 'https://team.cloudflareaccess.com',
        aud: ['aud-1'],
        sub: subject,
        iat: now - 5,
        nbf: now - 5,
        exp: now + 3600,
      })).toString('base64url')
      const signature = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url')
      return `${header}.${payload}.${signature}`
    }
    const nextCalls = { value: 0 }

    const activePeer = authenticate({ headers: { 'cf-access-jwt-assertion': tokenFor('active') } })
    assert.ok(activePeer)
    const activeSocket = makeSocket()
    upgradeHandler({}, activeSocket, Buffer.alloc(0), activePeer, () => { nextCalls.value += 1 })
    assert.equal(nextCalls.value, 1, 'an active owned upgrade continues to the next handler')
    peerControllers[0].abort()
    assert.equal(activeSocket.destroyed, true, 'an active owned upgrade socket is attached and released with its peer')

    const abortedPeer = authenticate({ headers: { 'cf-access-jwt-assertion': tokenFor('aborted') } })
    assert.ok(abortedPeer)
    peerControllers[1].abort()
    assert.equal(abortedPeer.signal.aborted, true)
    const abortedSocket = makeSocket()
    upgradeHandler({}, abortedSocket, Buffer.alloc(0), abortedPeer, () => { nextCalls.value += 1 })
    assert.equal(abortedSocket.destroyed, true, 'an already aborted peer socket is destroyed directly')
    assert.equal(nextCalls.value, 1, 'an already aborted upgrade does not reach the next handler')

    for (const peer of [
      { id: 'foreign-peer', signal: new AbortController().signal, dispose() {} },
      undefined,
    ]) {
      const socket = makeSocket()
      const before = nextCalls.value
      upgradeHandler({}, socket, Buffer.alloc(0), peer, () => { nextCalls.value += 1 })
      assert.equal(nextCalls.value, before + 1, 'active non-owned or missing peers still reach next')
      assert.equal(socket.destroyed, false)
    }
  } finally {
    globalThis.fetch = originalFetch
    for (const dispose of disposers.splice(0)) await dispose?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('request interceptor skips clearing the retry cookie after headers are sent and merges existing Set-Cookie values', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(401)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }
  let requestHandler
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    credentials: {
      async resolve(ref) {
        return ref === TUNNEL_TOKEN_REF ? { value: 'tunnel-token' } : undefined
      },
    },
    effect(callback) {
      disposers.push(callback())
      return () => Promise.resolve()
    },
    subprocess: {
      async resolveExecutable() { return '/fake/cloudflared' },
      spawn() {
        return {
          stdout: null,
          stderr: null,
          done: new Promise(() => {}),
          terminate() {},
          async waitForExit() { return true },
        }
      },
    },
    connection: {
      authentication: { register() { return () => {} } },
      createPeer() { throw new Error('unused') },
    },
    on(event, handler) {
      if (event === 'webserver/request') requestHandler = handler
    },
  }
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      async text() { return JSON.stringify({ keys: [jwk] }) },
    })
    await apply(ctx, {
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: [],
      tunnelMode: 'token',
      tunnelId: '',
      credentialsFile: '',
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    })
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
    assert.equal(nextCalls, 1)
    assert.equal(setHeaderCalls, 0)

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
    globalThis.fetch = originalFetch
    for (const dispose of disposers.splice(0)) await dispose?.()
    await new Promise((resolve) => server.close(resolve))
  }
})
