import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Gateway,
  cleanupUploads,
  isAbsoluteHostPath,
  isPathContained,
} from '../src/runtime/gateway.js'
import { SESSION_COOKIE, createSessionToken } from '../src/runtime/session.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n0sAAAAASUVORK5CYII=', 'base64')

class FakeBridge extends EventEmitter {
  constructor() {
    super()
    this.setMaxListeners(0)
    this.workspaceRoots = []
  }

  async rpc(method, params) {
    return { method, params }
  }

  getPendingRequests() {
    return []
  }

  status() {
    return { state: 'ready', ready: true }
  }

  getWorkspaceRoots() {
    return [...this.workspaceRoots]
  }
}

function fakeService(remote = undefined) {
  const config = {
    port: 4780,
    cloudflaredPath: '',
    harness: { name: 'codex', binaryPath: '' },
    remote: { enabled: remote !== undefined, publicHostname: remote?.publicHostname ?? '' },
  }
  return {
    remote: { remote, jwks: undefined },
    revokeCalls: 0,
    getConfig() {
      return config
    },
    getRemote() {
      return this.remote
    },
    async describe() {
      return {
        version: '0.1.0',
        home: '/tmp',
        userHome: '/tmp',
        config,
        remote: { active: false, publicHostname: '' },
        credentials: { apiToken: false, tunnelToken: false },
        harness: { id: 'codex', label: 'Codex CLI', binary: 'codex', error: '' },
        tunnel: { phase: 'disabled', connected: false },
        harnessStatus: { state: 'ready', ready: true },
      }
    },
    async saveSetup() {
      return {}
    },
    async provision() {
      return {}
    },
    async clearCredential() {
      return {}
    },
    async restartHarness() {
      return {}
    },
    async revokeSessions() {
      this.revokeCalls += 1
      return {}
    },
  }
}

function publicRemote(overrides = {}) {
  return {
    remote: {
      enabled: true,
      publicHostname: 'codex.example.com',
      issuer: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: ['owner@example.com'],
      clockSkewSeconds: 30,
      tunnelId: '',
      ...overrides,
    },
    jwks: undefined,
  }
}

async function startGateway(t) {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-security-'))
  const bridge = new FakeBridge()
  const service = fakeService()
  const sessionSecret = randomBytes(32)
  const gateway = new Gateway({
    home,
    version: '0.1.0',
    harness: bridge,
    service,
    sessionSecret,
  })
  try {
    await gateway.start(0)
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      t.skip('当前沙箱不允许监听回环端口')
      return undefined
    }
    throw error
  }
  t.after(() => gateway.stop())
  return { address: gateway.address(), home, service, sessionSecret, gateway, bridge }
}

function rawRequest(address, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(address)
    const request = http.request({
      hostname: url.hostname,
      port: url.port,
      path,
      method,
      headers,
    }, (response) => {
      const chunks = []
      response.on('data', (chunk) => { chunks.push(chunk) })
      response.on('end', () => resolve({
        status: response.statusCode,
        text: Buffer.concat(chunks).toString('utf8'),
        headers: response.headers,
      }))
    })
    request.on('error', reject)
    if (body !== undefined) request.write(body)
    request.end()
  })
}

function publicHeaders(token, extra = {}) {
  return {
    host: 'codex.example.com',
    cookie: `${SESSION_COOKIE}=${token}`,
    ...extra,
  }
}

function publicToken(secret, claims = {}) {
  return createSessionToken(secret, {
    sub: 'user-1',
    email: 'owner@example.com',
    host: 'codex.example.com',
    aud: 'aud-1',
    ...claims,
  })
}

test('removing an identity from the allowlist rejects an existing session cookie', async (t) => {
  const context = await startGateway(t)
  if (context === undefined) return
  const { address, service, sessionSecret } = context
  service.remote = publicRemote()
  const token = publicToken(sessionSecret)

  const allowed = await rawRequest(address, { path: '/api/state', headers: publicHeaders(token) })
  assert.equal(allowed.status, 200)
  assert.equal(JSON.parse(allowed.text).local, false)

  service.remote.remote.allowedIdentities = ['someone-else@example.com']
  const denied = await rawRequest(address, { path: '/api/state', headers: publicHeaders(token) })
  assert.equal(denied.status, 403)
})

test('session cookies bound to another hostname or audience are rejected', async (t) => {
  const context = await startGateway(t)
  if (context === undefined) return
  const { address, service, sessionSecret } = context
  service.remote = publicRemote()

  const wrongHost = publicToken(sessionSecret, { host: 'other.example.com' })
  const hostResult = await rawRequest(address, { path: '/api/state', headers: publicHeaders(wrongHost) })
  assert.equal(hostResult.status, 401)

  const wrongAud = publicToken(sessionSecret, { aud: 'other-aud' })
  const audResult = await rawRequest(address, { path: '/api/state', headers: publicHeaders(wrongAud) })
  assert.equal(audResult.status, 401)

  const legacy = createSessionToken(sessionSecret, { sub: 'user-1', email: 'owner@example.com' })
  const legacyResult = await rawRequest(address, { path: '/api/state', headers: publicHeaders(legacy) })
  assert.equal(legacyResult.status, 401)

  const valid = publicToken(sessionSecret)
  const ok = await rawRequest(address, { path: '/api/state', headers: publicHeaders(valid) })
  assert.equal(ok.status, 200)
})

test('logout clears the session cookie and returns the Access logout URL', async (t) => {
  const context = await startGateway(t)
  if (context === undefined) return
  const { address, service, sessionSecret } = context
  service.remote = publicRemote()
  const token = publicToken(sessionSecret)

  const publicLogout = await rawRequest(address, {
    method: 'POST',
    path: '/api/logout',
    headers: publicHeaders(token, { origin: 'https://codex.example.com' }),
  })
  assert.equal(publicLogout.status, 200)
  assert.deepEqual(JSON.parse(publicLogout.text), {
    ok: true,
    logoutUrl: 'https://team.cloudflareaccess.com/cdn-cgi/access/logout',
  })
  const publicCookie = String(publicLogout.headers['set-cookie'] ?? '')
  assert.ok(publicCookie.startsWith(`${SESSION_COOKIE}=;`))
  assert.match(publicCookie, /Max-Age=0/)
  assert.ok(!publicCookie.includes(token))

  const localLogout = await rawRequest(address, {
    method: 'POST',
    path: '/api/logout',
    headers: { origin: address },
  })
  assert.equal(localLogout.status, 200)
  assert.deepEqual(JSON.parse(localLogout.text), { ok: true, logoutUrl: '' })
  assert.ok(String(localLogout.headers['set-cookie'] ?? '').startsWith(`${SESSION_COOKIE}=;`))

  const anonymous = await rawRequest(address, {
    method: 'POST',
    path: '/api/logout',
    headers: { host: 'codex.example.com', origin: 'https://codex.example.com' },
  })
  assert.equal(anonymous.status, 401)
})

test('revoke-sessions rotates the session secret and invalidates old cookies', async (t) => {
  const context = await startGateway(t)
  if (context === undefined) return
  const { address, service, sessionSecret, gateway } = context
  service.remote = publicRemote()
  const oldToken = publicToken(sessionSecret)
  const newSecret = randomBytes(32)
  service.revokeSessions = async function revokeSessions() {
    this.revokeCalls += 1
    gateway.setSessionSecret(newSecret)
    return {}
  }

  const revoked = await rawRequest(address, {
    method: 'POST',
    path: '/api/setup/revoke-sessions',
    headers: { origin: address },
  })
  assert.equal(revoked.status, 200)
  const payload = JSON.parse(revoked.text)
  assert.equal(payload.ok, true)
  assert.ok(payload.state !== undefined)
  assert.equal(service.revokeCalls, 1)
  assert.ok(String(revoked.headers['set-cookie'] ?? '').startsWith(`${SESSION_COOKIE}=;`))

  const stale = await rawRequest(address, { path: '/api/state', headers: publicHeaders(oldToken) })
  assert.equal(stale.status, 401)
  const fresh = publicToken(newSecret)
  const valid = await rawRequest(address, { path: '/api/state', headers: publicHeaders(fresh) })
  assert.equal(valid.status, 200)

  const publicAttempt = await rawRequest(address, {
    method: 'POST',
    path: '/api/setup/revoke-sessions',
    headers: publicHeaders(fresh, { origin: 'https://codex.example.com' }),
  })
  assert.equal(publicAttempt.status, 403)
  assert.equal(service.revokeCalls, 1)
})

test('uploads stream raw bytes to owner-only files and enforce type and size limits', async (t) => {
  const context = await startGateway(t)
  if (context === undefined) return
  const { address, home } = context

  const upload = await fetch(`${address}/api/upload`, {
    method: 'POST',
    headers: {
      'x-file-name': encodeURIComponent('pixel one.png'),
      'x-requested-with': 'easyremote',
    },
    body: PNG,
  })
  const uploaded = await upload.json()
  assert.equal(upload.status, 200)
  assert.equal(uploaded.kind, 'image')
  assert.equal(uploaded.size, PNG.length)
  assert.equal(uploaded.path, join(home, 'uploads', uploaded.path.split('/').at(-1)))
  const info = await stat(uploaded.path)
  assert.equal(info.size, PNG.length)
  if (process.platform !== 'win32') assert.equal(info.mode & 0o777, 0o600)
  assert.deepEqual(await readdir(join(home, 'uploads')), [uploaded.path.split('/').at(-1)])

  const missingName = await fetch(`${address}/api/upload`, {
    method: 'POST',
    headers: { 'x-requested-with': 'easyremote' },
    body: PNG,
  })
  assert.equal(missingName.status, 400)

  const badEncoding = await fetch(`${address}/api/upload`, {
    method: 'POST',
    headers: { 'x-file-name': '%E0%A4%A', 'x-requested-with': 'easyremote' },
    body: PNG,
  })
  assert.equal(badEncoding.status, 400)

  const badType = await fetch(`${address}/api/upload`, {
    method: 'POST',
    headers: { 'x-file-name': 'payload.exe', 'x-requested-with': 'easyremote' },
    body: PNG,
  })
  assert.equal(badType.status, 400)

  const oversized = await rawRequest(address, {
    method: 'POST',
    path: '/api/upload',
    headers: {
      'x-file-name': 'huge.png',
      'x-requested-with': 'easyremote',
    },
    body: Buffer.alloc(20 * 1024 * 1024 + 1024),
  })
  assert.equal(oversized.status, 413)
  assert.deepEqual(await readdir(join(home, 'uploads')), [uploaded.path.split('/').at(-1)])

  const preview = await fetch(`${address}/api/file?path=${encodeURIComponent(uploaded.path)}`)
  assert.equal(preview.status, 200)
  assert.equal(preview.headers.get('cross-origin-resource-policy'), 'same-origin')
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), PNG)
})

test('file and stat endpoints only expose uploads and registered workspace roots', async (t) => {
  const context = await startGateway(t)
  if (context === undefined) return
  const { address, bridge } = context
  const projectDir = await mkdtemp(join(tmpdir(), 'easyremote-project-'))
  const outsideDir = await mkdtemp(join(tmpdir(), 'easyremote-outside-'))
  bridge.workspaceRoots = [projectDir]
  const projectImage = join(projectDir, 'shot.png')
  const outsideImage = join(outsideDir, 'secret.png')
  await writeFile(projectImage, PNG)
  await writeFile(outsideImage, PNG)

  const allowed = await fetch(`${address}/api/file?path=${encodeURIComponent(projectImage)}`)
  assert.equal(allowed.status, 200)
  assert.equal(allowed.headers.get('cross-origin-resource-policy'), 'same-origin')
  assert.deepEqual(Buffer.from(await allowed.arrayBuffer()), PNG)

  const outside = await fetch(`${address}/api/file?path=${encodeURIComponent(outsideImage)}`)
  assert.equal(outside.status, 403)

  const relative = await fetch(`${address}/api/file?path=relative.png`)
  assert.equal(relative.status, 400)

  const missing = await fetch(`${address}/api/file?path=${encodeURIComponent(join(projectDir, 'nope.png'))}`)
  assert.equal(missing.status, 404)

  if (process.platform !== 'win32') {
    const link = join(projectDir, 'escape.png')
    await symlink(outsideImage, link)
    const escaped = await fetch(`${address}/api/file?path=${encodeURIComponent(link)}`)
    assert.equal(escaped.status, 403)
  }

  const fileStat = await fetch(`${address}/api/stat?path=${encodeURIComponent(projectImage)}`)
  assert.equal(fileStat.status, 200)
  assert.deepEqual(await fileStat.json(), {
    ok: true,
    size: PNG.length,
    isFile: true,
    isDirectory: false,
  })

  const dirStat = await fetch(`${address}/api/stat?path=${encodeURIComponent(projectDir)}`)
  assert.equal(dirStat.status, 200)
  const dirPayload = await dirStat.json()
  assert.equal(dirPayload.isFile, false)
  assert.equal(dirPayload.isDirectory, true)

  const outsideStat = await fetch(`${address}/api/stat?path=${encodeURIComponent(outsideImage)}`)
  assert.equal(outsideStat.status, 403)

  bridge.workspaceRoots.push(outsideDir)
  const browsedStat = await fetch(`${address}/api/stat?path=${encodeURIComponent(outsideImage)}`)
  assert.equal(browsedStat.status, 200)

  const missingStat = await fetch(`${address}/api/stat?path=${encodeURIComponent(join(projectDir, 'nope.txt'))}`)
  assert.equal(missingStat.status, 404)

  const relativeStat = await fetch(`${address}/api/stat?path=relative.txt`)
  assert.equal(relativeStat.status, 400)
})

test('file path helpers accept POSIX and Windows absolute paths without prefix escapes', () => {
  for (const value of ['/tmp/a', '/']) {
    assert.equal(isAbsoluteHostPath(value, 'linux'), true, value)
  }
  for (const value of ['C:\\Users\\me\\a.txt', 'c:/work/a.txt', '\\\\server\\share\\a.txt']) {
    assert.equal(isAbsoluteHostPath(value, 'win32'), true, value)
  }
  for (const value of ['', 'relative', 'C:', 'C:relative']) {
    assert.equal(isAbsoluteHostPath(value, 'win32'), false, value)
  }
  assert.equal(isPathContained('C:\\Work\\proj\\a.txt', 'C:\\Work\\proj', 'win32'), true)
  assert.equal(isPathContained('c:\\work\\proj\\a.txt', 'C:\\Work\\proj', 'win32'), true)
  assert.equal(isPathContained('C:\\Work\\proj2\\a.txt', 'C:\\Work\\proj', 'win32'), false)
  assert.equal(isPathContained('/work/proj/a.txt', '/work/proj', 'linux'), true)
  assert.equal(isPathContained('/work/proj2/a.txt', '/work/proj', 'linux'), false)
})

test('write requests reject cross-site fetches and require X-Requested-With without Origin', async (t) => {
  const context = await startGateway(t)
  if (context === undefined) return
  const { address, service, sessionSecret } = context
  const rpcBody = JSON.stringify({ method: 'model/list', params: {} })
  const base = { 'content-type': 'application/json' }

  const withOrigin = await rawRequest(address, {
    method: 'POST',
    path: '/api/rpc',
    headers: { ...base, origin: address },
    body: rpcBody,
  })
  assert.equal(withOrigin.status, 200)

  const withHeader = await rawRequest(address, {
    method: 'POST',
    path: '/api/rpc',
    headers: { ...base, 'x-requested-with': 'easyremote' },
    body: rpcBody,
  })
  assert.equal(withHeader.status, 200)

  const noOriginNoHeader = await rawRequest(address, {
    method: 'POST',
    path: '/api/rpc',
    headers: base,
    body: rpcBody,
  })
  assert.equal(noOriginNoHeader.status, 403)

  const wrongHeader = await rawRequest(address, {
    method: 'POST',
    path: '/api/rpc',
    headers: { ...base, 'x-requested-with': 'other' },
    body: rpcBody,
  })
  assert.equal(wrongHeader.status, 403)

  const crossSite = await rawRequest(address, {
    method: 'POST',
    path: '/api/rpc',
    headers: { ...base, origin: address, 'sec-fetch-site': 'cross-site' },
    body: rpcBody,
  })
  assert.equal(crossSite.status, 403)

  service.remote = publicRemote()
  const token = publicToken(sessionSecret)
  const publicOk = await rawRequest(address, {
    method: 'POST',
    path: '/api/rpc',
    headers: publicHeaders(token, { ...base, origin: 'https://codex.example.com' }),
    body: rpcBody,
  })
  assert.equal(publicOk.status, 200)

  const publicNoHeader = await rawRequest(address, {
    method: 'POST',
    path: '/api/rpc',
    headers: publicHeaders(token, base),
    body: rpcBody,
  })
  assert.equal(publicNoHeader.status, 403)

  const publicCrossSite = await rawRequest(address, {
    method: 'POST',
    path: '/api/rpc',
    headers: publicHeaders(token, {
      ...base,
      origin: 'https://codex.example.com',
      'sec-fetch-site': 'cross-site',
    }),
    body: rpcBody,
  })
  assert.equal(publicCrossSite.status, 403)
})

test('SSE clients are capped and the oldest connection is evicted', async (t) => {
  const context = await startGateway(t)
  if (context === undefined) return
  const { address } = context
  const url = new URL(address)
  const connections = []
  const open = () => new Promise((resolve, reject) => {
    const request = http.request({
      hostname: url.hostname,
      port: url.port,
      path: '/api/events',
      headers: { accept: 'text/event-stream' },
    }, (response) => {
      response.on('error', () => {})
      response.resume()
      resolve({ request, response })
    })
    request.on('error', reject)
    request.end()
  })
  t.after(() => {
    for (const connection of connections) {
      connection.response.destroy()
      connection.request.destroy()
    }
  })
  for (let index = 0; index < 32; index += 1) {
    connections.push(await open())
  }
  const oldestClosed = new Promise((resolve) => {
    connections[0].response.once('close', () => resolve(true))
    connections[0].request.once('error', () => {})
  })
  connections.push(await open())
  let timer
  const evicted = await Promise.race([
    oldestClosed,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), 3000)
      timer.unref?.()
    }),
  ])
  clearTimeout(timer)
  assert.equal(evicted, true)
  const state = await fetch(`${address}/api/state`)
  assert.ok((await state.json()).clients <= 32)
})

test('cleanupUploads removes expired uploads and Gateway.start runs it', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-cleanup-'))
  const dir = join(home, 'uploads')
  await mkdir(dir, { recursive: true })
  const oldTime = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000)
  await writeFile(join(dir, 'fresh.png'), PNG)
  await writeFile(join(dir, 'old-a.png'), PNG)
  await writeFile(join(dir, 'old-b.png'), PNG)
  await utimes(join(dir, 'old-a.png'), oldTime, oldTime)
  await utimes(join(dir, 'old-b.png'), oldTime, oldTime)

  assert.equal(await cleanupUploads(home), 2)
  assert.deepEqual(await readdir(dir), ['fresh.png'])

  await writeFile(join(dir, 'old-c.png'), PNG)
  await utimes(join(dir, 'old-c.png'), oldTime, oldTime)
  const gateway = new Gateway({
    home,
    version: '0.1.0',
    harness: new FakeBridge(),
    service: fakeService(),
    sessionSecret: randomBytes(32),
  })
  try {
    await gateway.start(0)
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      t.skip('当前沙箱不允许监听回环端口')
      return
    }
    throw error
  }
  t.after(() => gateway.stop())
  assert.deepEqual(await readdir(dir), ['fresh.png'])
})
