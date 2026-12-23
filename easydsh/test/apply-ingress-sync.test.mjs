import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import http from 'node:http'
import { apply } from '../src/index.js'
const HOST = 'dsh.example.com'
const STALE_SERVICE = 'http://127.0.0.1:57640'
const API_TOKEN = 'api-ingress-test-token'
const TUNNEL_TOKEN = 'unit-apply-ingress-token'
const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }
function config(overrides = {}) {
  return {
    enabled: true,
    publicHostname: HOST,
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    allowedIdentities: ['you@example.com'],
    clockSkewSeconds: 30,
    ...overrides,
  }
}
function json(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    async json() { return payload },
  }
}
function cloudflareRoute(url, init = {}) {
  const method = init.method ?? 'GET'
  const parsed = new URL(url)
  return {
    method,
    pathname: parsed.pathname.replace(/^\/client\/v4/, ''),
    query: parsed.searchParams,
    body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
  }
}
async function createApplyFixture({ apiToken = API_TOKEN, cloudflare, rejectApiTokenRead = false } = {}) {
  const server = http.createServer((req, res) => { res.writeHead(401); res.end() })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const events = []
  const logs = []
  const disposers = []
  const fixture = { origin, events, logs, spawnSpec: undefined, cleanup: undefined }
  fixture.ctx = {
    logger: {
      info(...args) { logs.push(args.map(String).join(' ')) },
      warn(...args) { logs.push(args.map(String).join(' ')) },
    },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    credentials: {
      async resolve(ref) {
        if (ref === 'CLOUDFLARE_TUNNEL_TOKEN') return { value: TUNNEL_TOKEN }
        if (ref === 'CLOUDFLARE_API_TOKEN') {
          if (rejectApiTokenRead) throw new Error('API token must not be read in local mode')
          return typeof apiToken === 'string' && apiToken.trim() !== '' ? { value: apiToken } : undefined
        }
        return undefined
      },
    },
    effect(callback) { disposers.push(callback()); return () => Promise.resolve() },
    subprocess: {
      async resolveExecutable() { return '/fake/cloudflared' },
      spawn(spec) {
        fixture.spawnSpec = spec
        events.push('spawn')
        let exited = false
        let resolveDone
        const done = new Promise((resolve) => { resolveDone = resolve })
        return {
          stdout: null,
          stderr: null,
          done,
          terminate() {
            if (exited) return
            exited = true
            resolveDone({ exitCode: null, signal: 'SIGTERM' })
          },
          async waitForExit() { return exited },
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
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url)
    if (href === 'https://team.cloudflareaccess.com/cdn-cgi/access/certs') {
      return { ok: true, status: 200, headers: new Headers(), async text() { return JSON.stringify({ keys: [jwk] }) } }
    }
    if (href.startsWith('https://api.cloudflare.com/client/v4/')) {
      if (cloudflare === undefined) throw new Error(`unexpected Cloudflare API call: ${href}`)
      return cloudflare(url, init, fixture)
    }
    throw new Error(`unexpected fetch: ${href}`)
  }
  fixture.cleanup = async () => {
    globalThis.fetch = originalFetch
    for (const dispose of disposers.splice(0)) await dispose?.()
    await new Promise((resolve) => server.close(resolve))
  }
  return fixture
}
async function waitForSpawn(fixture) {
  for (let attempt = 0; attempt < 200 && fixture.spawnSpec === undefined; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.ok(fixture.spawnSpec, 'cloudflared should be spawned')
}
test('token-mode activation syncs ingress to the current origin before spawning cloudflared', async () => {
  let putBody
  const fixture = await createApplyFixture({
    cloudflare: (url, init, f) => {
      const { method, pathname, query, body } = cloudflareRoute(url, init)
      if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return json({ success: true, result: [] })
      if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') {
        return json({ success: true, result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] })
      }
      if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
        return json({ success: true, result: [{ id: 'tunnel-1', name: 'easydsh', config_src: 'cloudflare' }] })
      }
      if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
        return json({
          success: true,
          result: {
            config: {
              'warp-routing': { enabled: true },
              ingress: [
                { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
                { hostname: HOST, service: STALE_SERVICE, originRequest: { keepAliveTimeout: 90 } },
                { service: 'http_status:404' },
              ],
            },
          },
        })
      }
      if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
        putBody = body
        f.events.push('ingress-put')
        return json({ success: true, result: {} })
      }
      throw new Error(`unexpected Cloudflare API request: ${method} ${pathname}`)
    },
  })
  try {
    await apply(fixture.ctx, config())
    await waitForSpawn(fixture)
    const putAt = fixture.events.indexOf('ingress-put')
    assert.ok(putAt >= 0, 'the ingress must be updated')
    assert.ok(fixture.events.indexOf('spawn') > putAt, 'cloudflared must start only after the ingress sync')
    assert.equal(putBody.config['warp-routing'].enabled, true)
    assert.deepEqual(putBody.config.ingress, [
      { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
      { hostname: HOST, service: fixture.origin, originRequest: { keepAliveTimeout: 90 } },
      { service: 'http_status:404' },
    ])
    assert.equal(fixture.logs.some((line) => line.includes('自动同步 Tunnel ingress 失败')), false)
  } finally {
    await fixture.cleanup()
  }
})
test('token-mode activation warns and still starts cloudflared when API setup is unavailable', async () => {
  const emptyZone = (url, init) => {
    const { method, pathname, query } = cloudflareRoute(url, init)
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return json({ success: true, result: [] })
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') {
      return json({ success: true, result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] })
    }
    throw new Error(`unexpected Cloudflare API request: ${method} ${pathname}`)
  }
  const cases = [
    {
      apiToken: null,
      cloudflare: emptyZone,
      expected: '未配置 Cloudflare API Token',
    },
    {
      cloudflare: (url, init) => {
        const { method, pathname } = cloudflareRoute(url, init)
        if (method === 'GET' && pathname === '/zones') return json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, 403)
        throw new Error(`unexpected Cloudflare API request: ${method} ${pathname}`)
      },
      expected: '自动同步 Tunnel ingress 失败',
    },
    {
      cloudflare: (url, init) => {
        const { method, pathname } = cloudflareRoute(url, init)
        if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return json({ success: true, result: [] })
        return emptyZone(url, init)
      },
      expected: '未找到一键配置创建的 Tunnel',
    },
  ]
  for (const item of cases) {
    const fixture = await createApplyFixture(item)
    try {
      await apply(fixture.ctx, config())
      await waitForSpawn(fixture)
      assert.ok(fixture.logs.some((line) => line.includes(item.expected)), item.expected)
      assert.equal(fixture.events.includes('ingress-put'), false)
      const logs = fixture.logs.join('\n')
      assert.equal(logs.includes(API_TOKEN), false)
      assert.equal(logs.includes(TUNNEL_TOKEN), false)
    } finally {
      await fixture.cleanup()
    }
  }
})
