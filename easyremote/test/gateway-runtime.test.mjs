import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  Gateway,
  computeWebAssetVersion,
  isValidAssetPath,
  renderServiceWorker,
} from '../src/runtime/gateway.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n0sAAAAASUVORK5CYII=', 'base64')
const WEB_ROOT = fileURLToPath(new URL('../web', import.meta.url))

class FakeBridge extends EventEmitter {
  constructor() {
    super()
    this.setMaxListeners(0)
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
    return []
  }
}

function fakeService() {
  const config = {
    port: 4780,
    cloudflaredPath: '',
    harness: { name: 'codex', binaryPath: '' },
    remote: { enabled: false, publicHostname: '' },
  }
  return {
    remote: { remote: undefined, jwks: undefined },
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
  }
}

async function startGateway(t, { uploadTimeoutMs } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-runtime-'))
  const bridge = new FakeBridge()
  const gateway = new Gateway({
    home,
    version: '0.1.0',
    harness: bridge,
    service: fakeService(),
    sessionSecret: randomBytes(32),
    uploadTimeoutMs,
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
  return { address: gateway.address(), home, gateway, bridge }
}

function openSse(address) {
  return new Promise((resolve, reject) => {
    const url = new URL(address)
    let settled = false
    const request = http.request({
      hostname: url.hostname,
      port: url.port,
      path: '/api/events',
      method: 'GET',
      headers: { accept: 'text/event-stream' },
    }, (response) => {
      settled = true
      response.on('error', () => {})
      response.resume()
      resolve({ request, response })
    })
    request.on('error', (error) => {
      if (!settled) reject(error)
    })
    request.end()
  })
}

function startPartialUpload(address) {
  const url = new URL(address)
  const request = http.request({
    hostname: url.hostname,
    port: url.port,
    path: '/api/upload',
    method: 'POST',
    headers: {
      'x-file-name': 'slow.png',
      'x-requested-with': 'easyremote',
      'content-length': String(PNG.length),
    },
  })
  const responsePromise = new Promise((resolve) => {
    request.on('response', (response) => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { text += chunk })
      response.on('end', () => resolve({ status: response.statusCode, text }))
    })
    request.on('error', () => {})
  })
  request.write(PNG.subarray(0, 4))
  return { request, responsePromise }
}

async function countTempUploads(dir) {
  const entries = await readdir(dir).catch(() => [])
  return entries.filter((name) => name.startsWith('.upload-') && name.endsWith('.tmp')).length
}

function waitFor(check, { timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const attempt = async () => {
      if (await check()) {
        resolve()
        return
      }
      if (Date.now() > deadline) {
        reject(new Error('等待条件超时'))
        return
      }
      setTimeout(attempt, 10)
    }
    void attempt()
  })
}

async function waitForImmediate(check, attempts = 200) {
  for (let index = 0; index < attempts; index += 1) {
    if (await check()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error('等待条件超时')
}

test('computeWebAssetVersion is deterministic and changes with content or version', async () => {
  const first = await mkdtemp(join(tmpdir(), 'easyremote-web-first-'))
  const second = await mkdtemp(join(tmpdir(), 'easyremote-web-second-'))
  await writeFile(join(first, 'app.js'), 'console.log(1)')
  await writeFile(join(second, 'app.js'), 'console.log(1)')

  const firstVersion = await computeWebAssetVersion(first, '1.0.0')
  assert.equal(firstVersion, await computeWebAssetVersion(second, '1.0.0'))
  assert.notEqual(firstVersion, await computeWebAssetVersion(first, '1.0.1'))

  await writeFile(join(second, 'app.js'), 'console.log(2)')
  assert.notEqual(firstVersion, await computeWebAssetVersion(second, '1.0.0'))

  const source = await readFile(join(WEB_ROOT, 'sw.js'), 'utf8')
  const rendered = renderServiceWorker(source, 'abc123')
  assert.ok(rendered.includes("const CACHE_NAME = 'easyremote-abc123'"))
  assert.ok(!rendered.includes('__EASYREMOTE_CACHE_VERSION__'))
  assert.throws(() => renderServiceWorker('const CACHE_NAME = "fixed"', 'abc123'))
  assert.equal(isValidAssetPath('shell/app.js'), true)
  assert.equal(isValidAssetPath('codex/threads.js'), true)
  assert.equal(isValidAssetPath('../secret.js'), false)
  assert.equal(isValidAssetPath('shell//app.js'), false)
})

test('gateway serves sw.js with no-cache and the injected web asset version', async (t) => {
  const context = await startGateway(t)
  if (context === undefined) return
  const response = await fetch(`${context.address}/sw.js`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-cache')
  assert.equal(response.headers.get('service-worker-allowed'), '/')
  assert.match(response.headers.get('content-type') ?? '', /^text\/javascript/)

  const text = await response.text()
  const source = await readFile(join(WEB_ROOT, 'sw.js'), 'utf8')
  const expectedVersion = await computeWebAssetVersion(WEB_ROOT, '0.1.0')
  assert.equal(text, renderServiceWorker(source, expectedVersion))
  assert.ok(text.includes(`const CACHE_NAME = 'easyremote-${expectedVersion}'`))
  assert.ok(!text.includes('__EASYREMOTE_CACHE_VERSION__'))

  const again = await (await fetch(`${context.address}/sw.js`)).text()
  assert.equal(again, text)
})

test('Gateway.stop closes all SSE clients, detaches listeners and clears the client set', async (t) => {
  const context = await startGateway(t)
  if (context === undefined) return
  const { address, gateway, bridge } = context
  const first = await openSse(address)
  const second = await openSse(address)
  assert.equal(bridge.listenerCount('event'), 2)
  const state = await fetch(`${address}/api/state`)
  assert.equal((await state.json()).clients, 2)

  const closed = [first, second].map(({ response }) => new Promise((resolve) => {
    if (response.destroyed || response.readableEnded) {
      resolve()
      return
    }
    response.once('close', resolve)
  }))
  let timer
  try {
    await gateway.stop()
    await Promise.race([
      Promise.all(closed),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('SSE 未在 stop 时关闭')), 3000)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
    first.request.destroy()
    second.request.destroy()
  }
  assert.equal(bridge.listenerCount('event'), 0)

  await gateway.start(0)
  const restarted = await fetch(`${gateway.address()}/api/state`)
  assert.equal((await restarted.json()).clients, 0)
})

test('upload concurrency is capped at 4 and slots are released on disconnect and success', async (t) => {
  const context = await startGateway(t)
  if (context === undefined) return
  const { address, home } = context
  const uploads = join(home, 'uploads')
  const held = []
  try {
    for (let index = 0; index < 4; index += 1) held.push(startPartialUpload(address))
    await waitFor(async () => (await countTempUploads(uploads)) === 4)

    const rejected = await fetch(`${address}/api/upload`, {
      method: 'POST',
      headers: { 'x-file-name': 'pixel.png', 'x-requested-with': 'easyremote' },
      body: PNG,
    })
    assert.equal(rejected.status, 429)
    const rejectedPayload = await rejected.json()
    assert.equal(rejectedPayload.error.code, 'too-many-uploads')

    held[0].request.destroy()
    await waitFor(async () => (await countTempUploads(uploads)) === 3)

    const accepted = await fetch(`${address}/api/upload`, {
      method: 'POST',
      headers: { 'x-file-name': 'pixel.png', 'x-requested-with': 'easyremote' },
      body: PNG,
    })
    assert.equal(accepted.status, 200)
    const uploaded = await accepted.json()
    assert.equal(uploaded.size, PNG.length)

    for (const item of held) item.request.destroy()
    await waitFor(async () => (await countTempUploads(uploads)) === 0)
    assert.deepEqual(await readdir(uploads), [uploaded.path.split('/').at(-1)])
  } finally {
    for (const item of held) item.request.destroy()
  }
})

test('stalled uploads time out, respond 408 and clean up temp files and slots', async (t) => {
  const context = await startGateway(t, { uploadTimeoutMs: 100 })
  if (context === undefined) return
  const { address, home } = context
  const uploads = join(home, 'uploads')
  const partial = startPartialUpload(address)
  t.after(() => partial.request.destroy())

  await waitForImmediate(async () => (await countTempUploads(uploads)) === 1)
  const result = await partial.responsePromise
  assert.equal(result.status, 408)
  assert.equal(JSON.parse(result.text).error.code, 'upload-timeout')

  await waitFor(async () => (await countTempUploads(uploads)) === 0)
  const accepted = await fetch(`${address}/api/upload`, {
    method: 'POST',
    headers: { 'x-file-name': 'pixel.png', 'x-requested-with': 'easyremote' },
    body: PNG,
  })
  assert.equal(accepted.status, 200)
})
