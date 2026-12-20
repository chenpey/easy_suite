import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Gateway } from '../src/runtime/gateway.js'
import { SESSION_COOKIE, createSessionToken } from '../src/runtime/session.js'

class FakeBridge extends EventEmitter {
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
    return []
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
    setupCalls: [],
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
    async saveSetup(body) {
      this.setupCalls.push(body)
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
      this.revokeCalls = (this.revokeCalls ?? 0) + 1
      return {}
    },
  }
}

async function startGateway(t) {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-gateway-'))
  const service = fakeService()
  const sessionSecret = randomBytes(32)
  const gateway = new Gateway({
    home,
    version: '0.1.0',
    harness: new FakeBridge(),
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
  return { address: gateway.address(), home, service, sessionSecret, gateway }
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
      let text = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { text += chunk })
      response.on('end', () => resolve({ status: response.statusCode, text }))
    })
    request.on('error', reject)
    if (body !== undefined) request.write(body)
    request.end()
  })
}

test('gateway serves the mobile app and enforces local host/origin checks', async (t) => {
  const context = await startGateway(t)
  if (context === undefined) return
  const { address } = context

  const index = await fetch(`${address}/`)
  assert.equal(index.status, 200)
  assert.match(await index.text(), /Easy Remote/)
  const script = await fetch(`${address}/assets/shell/app.js`)
  assert.equal(script.status, 200)
  assert.match(await script.text(), /Easy Remote/)
  const health = await fetch(`${address}/api/health`)
  assert.deepEqual(await health.json(), { ok: true, version: '0.1.0' })
  context.service.remote.remote = { publicHostname: 'codex.example.com' }
  const publicHealth = await rawRequest(address, {
    path: '/api/health',
    headers: { host: 'codex.example.com' },
  })
  assert.equal(publicHealth.status, 200)

  const badOrigin = await fetch(`${address}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ method: 'model/list', params: {} }),
  })
  assert.equal(badOrigin.status, 403)

  const badHostStatus = await new Promise((resolve, reject) => {
    const url = new URL(`${address}/api/health`)
    const request = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      headers: { host: 'evil.example' },
    }, (response) => {
      response.resume()
      resolve(response.statusCode)
    })
    request.on('error', reject)
    request.end()
  })
  assert.equal(badHostStatus, 400)
})

test('gateway uploads and previews images and streams SSE readiness', async (t) => {
  const context = await startGateway(t)
  if (context === undefined) return
  const { address } = context
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n0sAAAAASUVORK5CYII=', 'base64')
  const upload = await fetch(`${address}/api/upload`, {
    method: 'POST',
    headers: {
      'x-file-name': encodeURIComponent('pixel.png'),
      'x-requested-with': 'easyremote',
    },
    body: png,
  })
  const uploaded = await upload.json()
  assert.equal(upload.status, 200)
  assert.equal(uploaded.kind, 'image')
  const preview = await fetch(`${address}/api/file?path=${encodeURIComponent(uploaded.path)}`)
  assert.equal(preview.status, 200)
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png)

  const controller = new AbortController()
  const stream = await fetch(`${address}/api/events`, {
    signal: controller.signal,
    headers: { accept: 'text/event-stream' },
  })
  assert.equal(stream.status, 200)
  const reader = stream.body.getReader()
  let text = ''
  for (let index = 0; index < 3 && !text.includes('event: ready'); index += 1) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('SSE 超时')), 3000)
        timer.unref?.()
      }),
    ])
    text += new TextDecoder().decode(chunk.value ?? new Uint8Array())
  }
  assert.match(text, /event: ready/)
  controller.abort()
})

test('public sessions can use Codex but cannot call local setup endpoints', async (t) => {
  const context = await startGateway(t)
  if (context === undefined) return
  const { address, service, sessionSecret } = context
  service.remote = {
    remote: {
      enabled: true,
      publicHostname: 'codex.example.com',
      issuer: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: ['owner@example.com'],
      clockSkewSeconds: 30,
      tunnelId: '',
    },
    jwks: undefined,
  }
  const token = createSessionToken(sessionSecret, {
    sub: 'user-1',
    email: 'owner@example.com',
    host: 'codex.example.com',
    aud: 'aud-1',
  })
  const headers = {
    host: 'codex.example.com',
    cookie: `${SESSION_COOKIE}=${token}`,
    'content-type': 'application/json',
  }
  const state = await rawRequest(address, { path: '/api/state', headers })
  assert.equal(state.status, 200)
  assert.equal(JSON.parse(state.text).local, false)

  const setup = await rawRequest(address, {
    method: 'POST',
    path: '/api/setup/save',
    headers: { ...headers, origin: 'https://codex.example.com' },
    body: JSON.stringify({ enabled: false }),
  })
  assert.equal(setup.status, 403)
  assert.equal(service.setupCalls.length, 0)
})
