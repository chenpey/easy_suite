import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.js'

const HOST = 'dsh.example.com'
const STALE_SERVICE = 'http://127.0.0.1:57640'
const API_TOKEN = 'api-jnfz-xitho'
const TUNNEL_TOKEN = 'tunnel-jnfz-xitho'
const stateDir = await fs.mkdtemp(join(tmpdir(), 'dsh-ingress-state-'))
const previousStateHome = process.env.EASYREMOTE_HOME
process.env.EASYREMOTE_HOME = stateDir
after(async () => {
  if (previousStateHome === undefined) delete process.env.EASYREMOTE_HOME
  else process.env.EASYREMOTE_HOME = previousStateHome
  await fs.rm(stateDir, { recursive: true, force: true })
})

const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }

function config(overrides = {}) {
  return {
    enabled: true,
    publicHostname: HOST,
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    allowedIdentities: ['you@example.com'],
    tunnelMode: 'token',
    tunnelId: '',
    credentialsFile: '',
    cloudflaredPath: '',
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

/**
 * Start a real loopback server plus a fake cloudflared subprocess, with a
 * global fetch that serves JWKS and delegates Cloudflare API calls.
 */
async function createApplyFixture({ apiToken = API_TOKEN, cloudflare } = {}) {
  const server = http.createServer((req, res) => {
    res.writeHead(401)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const events = []
  const warnings = []
  const infos = []
  const credentialRefs = []
  const disposers = []
  const fixture = { origin, events, warnings, infos, credentialRefs, spawnSpec: undefined, ctx: undefined, cleanup: undefined }
  fixture.ctx = {
    logger: {
      info(...args) { infos.push(args) },
      warn(...args) { warnings.push(args) },
    },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    credentials: {
      async resolve(ref) {
        credentialRefs.push(ref)
        if (ref === 'CLOUDFLARE_TUNNEL_TOKEN') return { value: TUNNEL_TOKEN }
        if (ref === 'CLOUDFLARE_API_TOKEN') {
          return typeof apiToken === 'string' && apiToken.trim() !== '' ? { value: apiToken } : undefined
        }
        return undefined
      },
    },
    effect(callback) {
      disposers.push(callback())
      return () => Promise.resolve()
    },
    subprocess: {
      async resolveExecutable() { return '/fake/cloudflared' },
      spawn(spec) {
        fixture.spawnSpec = spec
        events.push('spawn')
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
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url)
    if (href === 'https://team.cloudflareaccess.com/cdn-cgi/access/certs') {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        async text() { return JSON.stringify({ keys: [jwk] }) },
      }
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

test('token-mode activation syncs the ingress service to the current origin before spawning cloudflared', async () => {
  let sawGetConfiguration = false
  const fixture = await createApplyFixture({
    cloudflare: (url, init, f) => {
      const { method, pathname, query, body } = cloudflareRoute(url, init)
      if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) {
        return json({ success: true, result: [] })
      }
      if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') {
        return json({ success: true, result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] })
      }
      if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
        assert.equal(query.get('name'), 'easyremote')
        return json({ success: true, result: [{ id: 'tunnel-1', name: 'easyremote', config_src: 'cloudflare' }] })
      }
      if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
        sawGetConfiguration = true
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
        f.events.push('ingress-put')
        assert.equal(body.config['warp-routing'].enabled, true)
        assert.deepEqual(body.config.ingress, [
          { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
          { hostname: HOST, service: f.origin, originRequest: { keepAliveTimeout: 90 } },
          { service: 'http_status:404' },
        ])
        return json({ success: true, result: {} })
      }
      throw new Error(`unexpected Cloudflare API request: ${method} ${pathname}${url.slice(url.indexOf('?'))}`)
    },
  })
  try {
    await apply(fixture.ctx, config())
    await waitForSpawn(fixture)
    assert.equal(sawGetConfiguration, true)
    const putAt = fixture.events.indexOf('ingress-put')
    const spawnAt = fixture.events.indexOf('spawn')
    assert.ok(putAt >= 0, 'the ingress must be updated')
    assert.ok(spawnAt > putAt, 'cloudflared must start only after the ingress sync')
    assert.equal(fixture.credentialRefs.includes('CLOUDFLARE_TUNNEL_TOKEN'), true)
    assert.equal(fixture.credentialRefs.includes('CLOUDFLARE_API_TOKEN'), true)
    assert.equal(fixture.warnings.some((args) => String(args[0]).includes('自动同步 Tunnel ingress 失败')), false)
  } finally {
    await fixture.cleanup()
  }
})

test('token-mode activation warns and still starts cloudflared when no Cloudflare API Token is stored', async () => {
  const fixture = await createApplyFixture({ apiToken: null })
  try {
    await apply(fixture.ctx, config())
    await waitForSpawn(fixture)
    assert.equal(fixture.credentialRefs.includes('CLOUDFLARE_API_TOKEN'), true)
    assert.ok(fixture.warnings.some((args) => String(args[0]).includes('未配置 Cloudflare API Token')))
    assert.equal(fixture.warnings.some((args) => String(args[0]).includes('自动同步 Tunnel ingress 失败')), false)
    assert.equal(fixture.events.includes('ingress-put'), false)
  } finally {
    await fixture.cleanup()
  }
})

test('token-mode activation warns and still starts cloudflared when the ingress sync fails, without logging the token', async () => {
  const fixture = await createApplyFixture({
    cloudflare: (url, init) => {
      const { method, pathname } = cloudflareRoute(url, init)
      if (method === 'GET' && pathname === '/zones') {
        return json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, 403)
      }
      throw new Error(`unexpected Cloudflare API request: ${method} ${pathname}`)
    },
  })
  try {
    await apply(fixture.ctx, config())
    await waitForSpawn(fixture)
    assert.ok(fixture.warnings.some((args) => String(args[0]).includes('自动同步 Tunnel ingress 失败')))
    assert.equal(JSON.stringify(fixture.warnings).includes(API_TOKEN), false)
    assert.equal(JSON.stringify(fixture.infos).includes(API_TOKEN), false)
    assert.equal(fixture.events.includes('ingress-put'), false)
  } finally {
    await fixture.cleanup()
  }
})

test('token-mode activation warns and still starts cloudflared when the one-click tunnel does not exist', async () => {
  const fixture = await createApplyFixture({
    cloudflare: (url, init) => {
      const { method, pathname, query } = cloudflareRoute(url, init)
      if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) {
        return json({ success: true, result: [] })
      }
      if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') {
        return json({ success: true, result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] })
      }
      if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
        return json({ success: true, result: [] })
      }
      throw new Error(`unexpected Cloudflare API request: ${method} ${pathname}`)
    },
  })
  try {
    await apply(fixture.ctx, config())
    await waitForSpawn(fixture)
    assert.ok(fixture.warnings.some((args) => String(args[0]).includes('easyremote')
      && String(args[0]).includes('未找到')))
    assert.equal(fixture.events.includes('ingress-put'), false)
  } finally {
    await fixture.cleanup()
  }
})

test('local-mode activation does not read the Cloudflare API Token or call the Cloudflare API', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-cf-sync-local-'))
  const credentialsFile = join(dir, 'creds.json')
  await fs.writeFile(credentialsFile, '{}')
  const fixture = await createApplyFixture({
    cloudflare: () => { throw new Error('local mode must not call the Cloudflare API') },
  })
  try {
    await apply(fixture.ctx, config({
      tunnelMode: 'local',
      tunnelId: '11111111-2222-3333-4444-555555555555',
      credentialsFile,
    }))
    await waitForSpawn(fixture)
    assert.equal(fixture.credentialRefs.length, 0)
  } finally {
    await fixture.cleanup()
    await fs.rm(dir, { recursive: true, force: true })
  }
})
