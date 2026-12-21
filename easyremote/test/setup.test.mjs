import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearCredential,
  publicConfig,
  provisionSetup,
  saveSetup,
} from '../src/runtime/setup.js'
import { configPath } from '../src/runtime/config.js'
import { createService } from '../src/runtime/service.js'
import { silentLogger } from '../src/runtime/log.js'

class MemoryCredentials {
  constructor() {
    this.values = new Map()
  }

  async get(name) {
    return this.values.get(name)
  }

  async set(name, value) {
    this.values.set(name, value)
  }

  async delete(name) {
    this.values.delete(name)
  }

  async has(name) {
    return this.values.has(name)
  }
}

const baseRemote = {
  enabled: true,
  publicHostname: 'codex.example.com',
  teamDomain: 'team.cloudflareaccess.com',
  audience: 'aud-1',
  allowedIdentities: ['owner@example.com'],
  tunnelId: 'tunnel-1',
}

test('publicConfig returns a secret-free normalized view', () => {
  const secretHook = ['https:', '', 'localhost', 'secret', 'token-123'].join('/')
  const view = publicConfig({
    port: '5000',
    apiToken: 'must-not-leak',
    remote: { ...baseRemote, tunnelToken: 'must-not-leak-either' },
    notifications: { webhookUrl: secretHook, events: ['approval'] },
  })
  assert.equal(view.port, 5000)
  assert.equal('apiToken' in view, false)
  assert.equal('tunnelToken' in view.remote, false)
  assert.equal('webhookUrl' in view.notifications, false)
  assert.equal(view.notifications.configured, true)
  assert.equal(view.notifications.webhookUrlMasked, ['https:', '', 'localhost', '***'].join('/'))
  assert.equal(view.remote.publicHostname, 'codex.example.com')
})

test('saveSetup enables remote access only with a tunnel token and persists config', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-setup-'))
  const credentials = new MemoryCredentials()
  const current = publicConfig({ remote: { enabled: false } })

  await assert.rejects(
    saveSetup({ home, current, credentials, body: baseRemote }),
    /需要 Tunnel Token/,
  )

  const saved = await saveSetup({
    home,
    current,
    credentials,
    body: { ...baseRemote, tunnelToken: 'tunnel-secret', apiToken: 'api-secret' },
  })
  assert.equal(saved.config.remote.enabled, true)
  assert.equal(saved.config.remote.publicHostname, 'codex.example.com')
  assert.equal(await credentials.get('CLOUDFLARE_TUNNEL_TOKEN'), 'tunnel-secret')
  assert.equal(await credentials.get('CLOUDFLARE_API_TOKEN'), 'api-secret')
  const disk = await readFile(configPath(home), 'utf8')
  assert.equal(disk.includes('tunnel-secret'), false)
  assert.equal(disk.includes('api-secret'), false)
})

test('tunnel credential cannot be cleared while remote access is enabled', async () => {
  const credentials = new MemoryCredentials()
  await credentials.set('CLOUDFLARE_TUNNEL_TOKEN', 'tunnel-secret')
  const current = { remote: baseRemote }
  await assert.rejects(
    clearCredential({ current, credentials, body: { which: 'tunnelToken' } }),
    /先取消勾选/,
  )
  assert.equal(await credentials.get('CLOUDFLARE_TUNNEL_TOKEN'), 'tunnel-secret')

  await clearCredential({
    current: { remote: { ...baseRemote, enabled: false } },
    credentials,
    body: { which: 'tunnelToken' },
  })
  assert.equal(await credentials.get('CLOUDFLARE_TUNNEL_TOKEN'), undefined)
})

test('provisionSetup validates input before contacting Cloudflare', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-provision-'))
  const credentials = new MemoryCredentials()
  await assert.rejects(
    provisionSetup({
      home,
      current: publicConfig({ remote: { enabled: false } }),
      credentials,
      body: { publicHostname: 'codex.example.com' },
      service: 'http://127.0.0.1:4780',
      fetchImpl: () => {
        throw new Error('network should not be called')
      },
    }),
    /Cloudflare API Token/,
  )
})

test('saveSetup rejects non-boolean enabled values even when unchanged', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-setup-enabled-'))
  const credentials = new MemoryCredentials()
  const current = publicConfig({ remote: { enabled: false } })
  for (const enabled of ['true', 1, null, {}]) {
    await assert.rejects(
      saveSetup({ home, current, credentials, body: { ...baseRemote, enabled } }),
      (error) => error.statusCode === 400 && /enabled 必须是布尔值/.test(error.message),
    )
  }
})

test('saveSetup rejects invalid allowedIdentities as a 400', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-setup-'))
  await assert.rejects(
    saveSetup({
      home,
      current: {
        port: 4780,
        cloudflaredPath: '',
        harness: { name: 'codex', binaryPath: '' },
        remote: baseRemote,
      },
      credentials: new MemoryCredentials(),
      body: { allowedIdentities: 'owner@example.com' },
    }),
    (error) => error.statusCode === 400 && /allowedIdentities/.test(error.message),
  )
})

test('saveSetup rejects an invalid API token as 400 before writing credentials or config', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-setup-token-'))
  const credentials = new MemoryCredentials()
  await credentials.set('CLOUDFLARE_API_TOKEN', 'existing-api-token')
  await assert.rejects(
    saveSetup({
      home,
      current: publicConfig({ remote: { enabled: false } }),
      credentials,
      body: { apiToken: `"cfut_${'A'.repeat(40)}"`, tunnelToken: 'tunnel-secret' },
    }),
    (error) => error.statusCode === 400 && /Cloudflare API Token/.test(error.message),
  )
  assert.equal(await credentials.get('CLOUDFLARE_API_TOKEN'), 'existing-api-token')
  assert.equal(await credentials.get('CLOUDFLARE_TUNNEL_TOKEN'), undefined)
  await assert.rejects(readFile(configPath(home), 'utf8'))
})

test('saveSetup rejects unregistered harness names as 400 before writing config', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-setup-harness-'))
  const credentials = new MemoryCredentials()
  await assert.rejects(
    saveSetup({
      home,
      current: publicConfig({ remote: { enabled: false } }),
      credentials,
      body: { harness: { name: 'unknown-agent', binaryPath: '/usr/local/bin/unknown' } },
    }),
    (error) => error.statusCode === 400 && /不支持的 harness/.test(error.message),
  )
  await assert.rejects(readFile(configPath(home), 'utf8'))
})

test('saveSetup rejects relative paths as 400 before writing credentials or config', async () => {
  for (const body of [
    { harness: { binaryPath: 'relative/codex' }, apiToken: 'api-valid-token', tunnelToken: 'tunnel-secret' },
    { cloudflaredPath: './cloudflared', apiToken: 'api-valid-token', tunnelToken: 'tunnel-secret' },
    { harness: { binaryPath: '../codex' }, apiToken: 'api-valid-token', tunnelToken: 'tunnel-secret' },
  ]) {
    const home = await mkdtemp(join(tmpdir(), 'easyremote-setup-path-'))
    const credentials = new MemoryCredentials()
    await assert.rejects(
      saveSetup({
        home,
        current: publicConfig({ remote: { enabled: false } }),
        credentials,
        body,
      }),
      (error) => error.statusCode === 400 && /绝对路径/.test(error.message),
    )
    assert.equal(await credentials.get('CLOUDFLARE_API_TOKEN'), undefined)
    assert.equal(await credentials.get('CLOUDFLARE_TUNNEL_TOKEN'), undefined)
    await assert.rejects(readFile(configPath(home), 'utf8'))
  }
  const home = await mkdtemp(join(tmpdir(), 'easyremote-setup-path-ok-'))
  const credentials = new MemoryCredentials()
  const saved = await saveSetup({
    home,
    current: publicConfig({ remote: { enabled: false } }),
    credentials,
    body: { harness: { binaryPath: '~/bin/codex' }, cloudflaredPath: '/usr/local/bin/cloudflared' },
  })
  assert.equal(saved.config.harness.binaryPath.startsWith('~'), false)
  assert.equal(saved.config.harness.binaryPath.endsWith('/bin/codex'), true)
  assert.equal(saved.config.cloudflaredPath, '/usr/local/bin/cloudflared')
})

test('saveSetup restores previous credentials when persisting config fails', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-setup-rollback-'))
  await mkdir(configPath(home))
  const credentials = new MemoryCredentials()
  await credentials.set('CLOUDFLARE_API_TOKEN', 'old-api-token')
  await credentials.set('CLOUDFLARE_TUNNEL_TOKEN', 'old-tunnel-token')
  await assert.rejects(
    saveSetup({
      home,
      current: publicConfig({ remote: { enabled: false } }),
      credentials,
      body: { apiToken: 'new-api-token', tunnelToken: 'new-tunnel-token' },
    }),
  )
  assert.equal(await credentials.get('CLOUDFLARE_API_TOKEN'), 'old-api-token')
  assert.equal(await credentials.get('CLOUDFLARE_TUNNEL_TOKEN'), 'old-tunnel-token')
})

test('service saveSetup reports restartRequired when the port changes without restarting the listener', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-service-port-'))
  const service = await createService({ home, logger: silentLogger, platform: 'linux', env: {} })
  const changed = await service.saveSetup({ port: 5123 })
  assert.equal(changed.config.port, 5123)
  assert.equal(changed.restartRequired, true)
  assert.equal(typeof changed.message, 'string')
  assert.equal(service.getConfig().port, 5123)

  const unchanged = await service.saveSetup({ port: 5123, cloudflaredPath: '/usr/local/bin/cloudflared' })
  assert.equal(unchanged.config.port, 5123)
  assert.equal(unchanged.restartRequired, false)
  assert.equal(Object.hasOwn(unchanged, 'message'), false)
  assert.equal(unchanged.config.cloudflaredPath, '/usr/local/bin/cloudflared')
})

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async json() {
      return payload
    },
  }
}

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

test('provisionSetup passes the shared state directory as the Cloudflare ingress lockDir', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-provision-lock-'))
  const credentials = new MemoryCredentials()
  const lockPath = join(home, 'cloudflare-ingress.lock')
  const apps = []
  const tunnels = []
  const dns = []
  let lockDuringPut
  const fetchImpl = async (url, options = {}) => {
    const target = new URL(url)
    const method = options.method ?? 'GET'
    const path = target.pathname.replace(/^\/client\/v4/, '')
    const body = options.body === undefined ? undefined : JSON.parse(options.body)
    const ok = (result) => jsonResponse(200, { success: true, result })
    if (path === '/user/tokens/verify') return ok({ status: 'active' })
    if (path === '/zones' && method === 'GET') {
      return target.searchParams.get('name') === 'example.com'
        ? ok([{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }])
        : ok([])
    }
    if (path === '/accounts/acct-1/access/organizations') return ok({ auth_domain: 'team.cloudflareaccess.com' })
    if (path === '/accounts/acct-1/access/apps') {
      if (method === 'GET') return ok(apps.filter((app) => app.domain === target.searchParams.get('domain')))
      const app = { id: `app-${apps.length + 1}`, aud: 'aud-1', ...body }
      apps.push(app)
      return ok(app)
    }
    if (path === '/accounts/acct-1/cfd_tunnel') {
      if (method === 'GET') return ok(tunnels.filter((tunnel) => tunnel.name === target.searchParams.get('name')))
      const tunnel = { id: `tunnel-${tunnels.length + 1}`, name: body.name, config_src: body.config_src }
      tunnels.push(tunnel)
      return ok(tunnel)
    }
    if (path.endsWith('/configurations')) {
      if (method === 'GET') return ok({ config: { ingress: [{ service: 'http_status:404' }] } })
      lockDuringPut = await readFile(lockPath, 'utf8').catch(() => undefined)
      return ok({ config: body.config })
    }
    if (path.endsWith('/token')) return ok('tunnel-token-value')
    if (path.endsWith('/dns_records')) {
      if (method === 'GET') return ok(dns.filter((record) => record.name === target.searchParams.get('name')))
      const record = { id: `dns-${dns.length + 1}`, ...body }
      dns.push(record)
      return ok(record)
    }
    throw new Error(`unexpected Cloudflare API call: ${method} ${path}`)
  }

  const result = await provisionSetup({
    home,
    current: publicConfig({ remote: { enabled: false } }),
    credentials,
    body: {
      apiToken: 'api-token-value',
      publicHostname: 'example.com',
      allowedIdentities: ['owner@example.com'],
    },
    service: 'http://127.0.0.1:4780',
    fetchImpl,
  })
  assert.equal(result.provisioned.publicHostname, 'example.com')
  const locked = JSON.parse(lockDuringPut)
  assert.equal(locked.pid, process.pid)
  assert.equal(typeof locked.token, 'string')
  assert.equal(locked.token.length > 0, true)
  assert.equal(await exists(lockPath), false)
})
