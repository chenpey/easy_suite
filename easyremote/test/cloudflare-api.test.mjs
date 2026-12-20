import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as nodeFsPromises } from 'node:fs'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanupCloudflare,
  createCloudflareClient,
  provisionCloudflare,
  removePublishedApplication,
  syncCloudflareIngress,
  withPublishedApplication,
} from '../src/core/cloudflare-api.js'

const API_BASE = 'https://api.test/client/v4'
const API_TOKEN = 'api-token-value'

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

class FakeCloudflare {
  constructor({ ingress = [{ service: 'http_status:404' }], apps = [], tunnels = [], dns = [] } = {}) {
    this.calls = []
    this.ingress = ingress.map((rule) => ({ ...rule }))
    this.apps = apps.map((app) => ({ ...app }))
    this.tunnels = tunnels.map((tunnel) => ({ ...tunnel }))
    this.dns = dns.map((record) => ({ ...record }))
    this.putFailures = 0
    this.putFailureStatus = 500
    this.onPutFailure = undefined
    this.dnsListStatus = undefined
    this.appDeleteStatus = undefined
    this.configDelayMs = 0
    this.lockDir = undefined
    this.lockContentDuringPut = undefined
    this.fetchImpl = this.fetchImpl.bind(this)
  }

  async fetchImpl(url, options = {}) {
    const target = new URL(url)
    const method = options.method ?? 'GET'
    const path = target.pathname.replace(/^\/client\/v4/, '')
    const body = options.body === undefined ? undefined : JSON.parse(options.body)
    this.calls.push({ method, path, body })
    const ok = (result) => jsonResponse(200, { success: true, result })

    if (path === '/user/tokens/verify') return ok({ status: 'active' })
    if (path === '/user') return ok({ email: 'owner@example.com' })
    if (path === '/zones' && method === 'GET') {
      const name = target.searchParams.get('name')
      return name === 'example.com'
        ? ok([{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }])
        : ok([])
    }
    if (path === '/accounts/acct-1/access/organizations') return ok({ auth_domain: 'team.cloudflareaccess.com' })
    if (path === '/accounts/acct-1/access/apps') {
      if (method === 'GET') return ok(this.apps.filter((app) => app.domain === target.searchParams.get('domain')))
      const app = { id: `app-${this.apps.length + 1}`, aud: 'aud-1', ...body }
      this.apps.push(app)
      return ok(app)
    }
    const appDelete = /^\/accounts\/acct-1\/access\/apps\/([^/]+)$/.exec(path)
    if (appDelete !== null && method === 'DELETE') {
      if (this.appDeleteStatus !== undefined) {
        return jsonResponse(this.appDeleteStatus, { success: false, errors: [{ message: 'delete failed' }] })
      }
      const index = this.apps.findIndex((app) => app.id === appDelete[1])
      if (index === -1) return jsonResponse(404, { success: false, errors: [{ message: 'not found' }] })
      this.apps.splice(index, 1)
      return ok({})
    }
    if (path === '/accounts/acct-1/cfd_tunnel') {
      if (method === 'GET') return ok(this.tunnels.filter((tunnel) => tunnel.name === target.searchParams.get('name')))
      const tunnel = { id: `tunnel-${this.tunnels.length + 1}`, name: body.name, config_src: body.config_src }
      this.tunnels.push(tunnel)
      return ok(tunnel)
    }
    const tunnelConfig = /^\/accounts\/acct-1\/cfd_tunnel\/([^/]+)\/configurations$/.exec(path)
    if (tunnelConfig !== null) {
      if (this.configDelayMs > 0) await sleep(this.configDelayMs)
      if (method === 'GET') return ok({ config: { ingress: this.ingress.map((rule) => ({ ...rule })) } })
      if (this.lockDir !== undefined) {
        this.lockContentDuringPut = await readFile(join(this.lockDir, 'cloudflare-ingress.lock'), 'utf8')
          .catch(() => undefined)
      }
      if (this.putFailures > 0) {
        this.putFailures -= 1
        this.onPutFailure?.()
        return jsonResponse(this.putFailureStatus, { success: false, errors: [{ message: 'put failed' }] })
      }
      this.ingress = body.config.ingress.map((rule) => ({ ...rule }))
      return ok({ config: body.config })
    }
    if (/^\/accounts\/acct-1\/cfd_tunnel\/[^/]+\/token$/.test(path) && method === 'GET') {
      return ok('tunnel-secret-token')
    }
    if (/^\/zones\/zone-1\/dns_records$/.test(path)) {
      if (method === 'GET') {
        if (this.dnsListStatus !== undefined) {
          return jsonResponse(this.dnsListStatus, { success: false, errors: [{ message: 'dns list failed' }] })
        }
        return ok(this.dns.filter((record) => record.name === target.searchParams.get('name')))
      }
      const record = { id: `dns-${this.dns.length + 1}`, ...body }
      this.dns.push(record)
      return ok(record)
    }
    const dnsDelete = /^\/zones\/zone-1\/dns_records\/([^/]+)$/.exec(path)
    if (dnsDelete !== null && method === 'DELETE') {
      const index = this.dns.findIndex((record) => record.id === dnsDelete[1])
      if (index === -1) return jsonResponse(404, { success: false, errors: [{ message: 'not found' }] })
      this.dns.splice(index, 1)
      return ok({})
    }
    throw new Error(`unexpected Cloudflare API call: ${method} ${path}`)
  }
}

function tunnelFixture() {
  return { id: 'tunnel-1', name: 'easyremote', config_src: 'cloudflare' }
}

test('removePublishedApplication keeps other hostname/path rules and the catch-all rule', () => {
  const current = {
    ingress: [
      { hostname: 'keep.example.com', service: 'http://127.0.0.1:4780' },
      { hostname: 'codex.example.com', service: 'http://127.0.0.1:4780' },
      { hostname: 'codex.example.com', path: '/api', service: 'http://127.0.0.1:9999' },
      { service: 'http_status:404' },
    ],
  }
  const next = removePublishedApplication(current, 'Codex.Example.com')
  assert.deepEqual(next.ingress, [
    { hostname: 'keep.example.com', service: 'http://127.0.0.1:4780' },
    { hostname: 'codex.example.com', path: '/api', service: 'http://127.0.0.1:9999' },
    { service: 'http_status:404' },
  ])
  const added = withPublishedApplication(next, 'codex.example.com', 'http://127.0.0.1:4780')
  assert.equal(added.ingress.at(-1).service, 'http_status:404')
  assert.equal(added.ingress.filter((rule) => rule.hostname === 'codex.example.com' && rule.path === undefined).length, 1)
})

test('syncCloudflareIngress retries PUT once after re-reading and merging newer rules', async () => {
  const fake = new FakeCloudflare({ tunnels: [tunnelFixture()] })
  fake.putFailures = 1
  fake.onPutFailure = () => {
    fake.ingress = [{ hostname: 'other.example.com', service: 'http://10.0.0.1:1' }, ...fake.ingress]
  }
  const status = await syncCloudflareIngress({
    token: API_TOKEN,
    hostname: 'codex.example.com',
    service: 'http://127.0.0.1:4780',
    fetchImpl: fake.fetchImpl,
    apiBase: API_BASE,
  })
  assert.equal(status, 'updated')
  const getCalls = fake.calls.filter((call) => call.method === 'GET' && call.path.endsWith('/configurations'))
  const putCalls = fake.calls.filter((call) => call.method === 'PUT' && call.path.endsWith('/configurations'))
  assert.equal(getCalls.length, 2)
  assert.equal(putCalls.length, 2)
  assert.deepEqual(fake.ingress.map((rule) => rule.hostname ?? 'catchall'), ['other.example.com', 'codex.example.com', 'catchall'])
})

test('syncCloudflareIngress does not retry permission failures', async () => {
  const fake = new FakeCloudflare({ tunnels: [tunnelFixture()] })
  fake.putFailures = 1
  fake.putFailureStatus = 403
  await assert.rejects(
    syncCloudflareIngress({
      token: API_TOKEN,
      hostname: 'codex.example.com',
      service: 'http://127.0.0.1:4780',
      fetchImpl: fake.fetchImpl,
      apiBase: API_BASE,
    }),
    (error) => error.code === 'permission',
  )
  assert.equal(fake.calls.filter((call) => call.method === 'PUT' && call.path.endsWith('/configurations')).length, 1)
})

test('syncCloudflareIngress serializes in-process updates when lockDir is undefined', async () => {
  const fake = new FakeCloudflare({ tunnels: [tunnelFixture()] })
  fake.configDelayMs = 20
  await Promise.all([
    syncCloudflareIngress({
      token: API_TOKEN,
      hostname: 'a.example.com',
      service: 'http://127.0.0.1:4780',
      fetchImpl: fake.fetchImpl,
      apiBase: API_BASE,
    }),
    syncCloudflareIngress({
      token: API_TOKEN,
      hostname: 'b.example.com',
      service: 'http://127.0.0.1:4780',
      fetchImpl: fake.fetchImpl,
      apiBase: API_BASE,
    }),
  ])
  const hostnames = fake.ingress.map((rule) => rule.hostname).filter(Boolean).sort()
  assert.deepEqual(hostnames, ['a.example.com', 'b.example.com'])
})

test('syncCloudflareIngress takes over a stale cross-process lock and releases only its own token', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-ingress-lock-'))
  const lockPath = join(home, 'cloudflare-ingress.lock')
  await writeFile(
    lockPath,
    JSON.stringify({ pid: 999999, token: 'stale-token', createdAt: Date.now() - 120_000 }),
    { mode: 0o600 },
  )
  const fake = new FakeCloudflare({ tunnels: [tunnelFixture()] })
  fake.lockDir = home
  const status = await syncCloudflareIngress({
    token: API_TOKEN,
    hostname: 'codex.example.com',
    service: 'http://127.0.0.1:4780',
    fetchImpl: fake.fetchImpl,
    apiBase: API_BASE,
    lockDir: home,
  })
  assert.equal(status, 'updated')
  const locked = JSON.parse(fake.lockContentDuringPut)
  assert.equal(locked.pid, process.pid)
  assert.notEqual(locked.token, 'stale-token')
  assert.equal(await exists(lockPath), false)
})

test('syncCloudflareIngress waits for a live lock file to be released', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-ingress-wait-'))
  const lockPath = join(home, 'cloudflare-ingress.lock')
  const lock = JSON.stringify({ pid: process.pid + 1, token: 'other-token', createdAt: Date.now() })
  await writeFile(lockPath, lock, { mode: 0o600 })
  const fake = new FakeCloudflare({ tunnels: [tunnelFixture()] })
  fake.lockDir = home
  const releaseTimer = setTimeout(() => {
    void rm(lockPath, { force: true })
  }, 150)
  const status = await syncCloudflareIngress({
    token: API_TOKEN,
    hostname: 'codex.example.com',
    service: 'http://127.0.0.1:4780',
    fetchImpl: fake.fetchImpl,
    apiBase: API_BASE,
    lockDir: home,
  })
  clearTimeout(releaseTimer)
  assert.equal(status, 'updated')
  assert.equal(await exists(lockPath), false)
})

test('ingress lock release never moves a lock now owned by another process', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-ingress-owner-'))
  const lockPath = join(home, 'cloudflare-ingress.lock')
  const fake = new FakeCloudflare({ tunnels: [tunnelFixture()] })
  fake.lockDir = home
  let putEntered
  const enteredPut = new Promise((resolve) => { putEntered = resolve })
  let releasePut
  const putGate = new Promise((resolve) => { releasePut = resolve })
  const fetchImpl = async (url, options = {}) => {
    const response = await fake.fetchImpl(url, options)
    if (options.method === 'PUT' && new URL(url).pathname.endsWith('/configurations')) {
      putEntered()
      await putGate
    }
    return response
  }
  const pending = syncCloudflareIngress({
    token: API_TOKEN,
    hostname: 'codex.example.com',
    service: 'http://127.0.0.1:4780',
    fetchImpl,
    apiBase: API_BASE,
    lockDir: home,
  })
  await enteredPut
  await writeFile(
    lockPath,
    JSON.stringify({ pid: process.pid + 1, token: 'token-b', createdAt: Date.now() }),
    { mode: 0o600 },
  )

  const originalRename = nodeFsPromises.rename
  const releaseRenames = []
  nodeFsPromises.rename = async (from, to) => {
    if (from === lockPath && String(to).endsWith('.release')) releaseRenames.push(to)
    return originalRename(from, to)
  }
  t.after(async () => {
    nodeFsPromises.rename = originalRename
    await rm(home, { recursive: true, force: true })
  })

  releasePut()
  assert.equal(await pending, 'updated')
  assert.deepEqual(releaseRenames, [])
  assert.equal(JSON.parse(await readFile(lockPath, 'utf8')).token, 'token-b')
})

test('provisionCloudflare writes ingress under the shared lockDir', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-provision-lock-'))
  const fake = new FakeCloudflare()
  fake.lockDir = home
  const result = await provisionCloudflare({
    token: API_TOKEN,
    hostname: 'codex.example.com',
    service: 'http://127.0.0.1:4780',
    identities: ['owner@example.com'],
    fetchImpl: fake.fetchImpl,
    apiBase: API_BASE,
    lockDir: home,
  })
  assert.equal(result.publicHostname, 'codex.example.com')
  assert.equal(result.tunnelId, 'tunnel-1')
  const locked = JSON.parse(fake.lockContentDuringPut)
  assert.equal(locked.pid, process.pid)
  assert.equal(await exists(join(home, 'cloudflare-ingress.lock')), false)
  assert.equal(fake.ingress.some((rule) => rule.hostname === 'codex.example.com'), true)
})

test('cleanupCloudflare removes ingress, matching DNS CNAME and Access app but keeps the tunnel', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-cleanup-'))
  const fake = new FakeCloudflare({
    apps: [{ id: 'app-1', domain: 'codex.example.com', type: 'self_hosted', aud: 'aud-1' }],
    tunnels: [tunnelFixture()],
    ingress: [
      { hostname: 'keep.example.com', service: 'http://127.0.0.1:4780' },
      { hostname: 'codex.example.com', service: 'http://127.0.0.1:4780' },
      { service: 'http_status:404' },
    ],
    dns: [
      { id: 'dns-1', type: 'CNAME', name: 'codex.example.com', content: 'tunnel-1.cfargotunnel.com' },
      { id: 'dns-2', type: 'CNAME', name: 'codex.example.com', content: 'other-tunnel.cfargotunnel.com' },
      { id: 'dns-3', type: 'A', name: 'codex.example.com', content: '203.0.113.10' },
    ],
  })
  fake.lockDir = home
  const result = await cleanupCloudflare({
    token: API_TOKEN,
    hostname: 'codex.example.com',
    fetchImpl: fake.fetchImpl,
    apiBase: API_BASE,
    lockDir: home,
  })
  assert.deepEqual(result, {
    accessAppDeleted: true,
    dnsRecordsDeleted: 1,
    ingressRemoved: true,
    tunnelKept: true,
    errors: [],
  })
  assert.deepEqual(fake.apps, [])
  assert.deepEqual(fake.tunnels.map((tunnel) => tunnel.id), ['tunnel-1'])
  assert.deepEqual(fake.dns.map((record) => record.id), ['dns-2', 'dns-3'])
  assert.deepEqual(fake.ingress.map((rule) => rule.hostname ?? 'catchall'), ['keep.example.com', 'catchall'])
  assert.equal(fake.calls.some((call) => call.method === 'DELETE' && call.path.includes('/cfd_tunnel/')), false)
  assert.equal(await exists(join(home, 'cloudflare-ingress.lock')), false)
})

test('cleanupCloudflare treats 404 as deleted and records other step failures', async () => {
  const fake = new FakeCloudflare({
    apps: [{ id: 'app-1', domain: 'codex.example.com', type: 'self_hosted', aud: 'aud-1' }],
    tunnels: [tunnelFixture()],
    ingress: [
      { hostname: 'codex.example.com', service: 'http://127.0.0.1:4780' },
      { service: 'http_status:404' },
    ],
  })
  fake.dnsListStatus = 500
  fake.appDeleteStatus = 404
  const result = await cleanupCloudflare({
    token: API_TOKEN,
    hostname: 'codex.example.com',
    fetchImpl: fake.fetchImpl,
    apiBase: API_BASE,
  })
  assert.equal(result.accessAppDeleted, true)
  assert.equal(result.ingressRemoved, true)
  assert.equal(result.dnsRecordsDeleted, 0)
  assert.equal(result.tunnelKept, true)
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0], /DNS/)
})

test('createCloudflareClient encodes account, zone, app, tunnel and record ids in every URL path', async () => {
  const urls = []
  const accountId = 'acct/1?x#y'
  const zoneId = 'zone/1?z'
  const appId = 'app/1?a'
  const tunnelId = 'tunnel/1?t'
  const recordId = 'record/1?r'
  const encoded = {
    account: encodeURIComponent(accountId),
    zone: encodeURIComponent(zoneId),
    app: encodeURIComponent(appId),
    tunnel: encodeURIComponent(tunnelId),
    record: encodeURIComponent(recordId),
  }
  const fetchImpl = async (url, options = {}) => {
    urls.push(url)
    const method = options.method ?? 'GET'
    const path = new URL(url).pathname.replace(/^\/client\/v4/, '')
    const ok = (result) => jsonResponse(200, { success: true, result })
    if (path === '/user/tokens/verify') return ok({ status: 'active' })
    if (path === `/accounts/${encoded.account}/access/organizations`) {
      return ok({ auth_domain: 'team.cloudflareaccess.com' })
    }
    if (path === `/accounts/${encoded.account}/access/apps` && method === 'GET') return ok([])
    if (path === `/accounts/${encoded.account}/access/apps` && method === 'POST') {
      return ok({ id: appId, aud: 'aud-1' })
    }
    if (path === `/accounts/${encoded.account}/access/apps/${encoded.app}` && method === 'DELETE') return ok({})
    if (path === `/accounts/${encoded.account}/cfd_tunnel` && method === 'GET') return ok([])
    if (path === `/accounts/${encoded.account}/cfd_tunnel` && method === 'POST') return ok({ id: tunnelId })
    if (path === `/accounts/${encoded.account}/cfd_tunnel/${encoded.tunnel}/token`) return ok('tunnel-token')
    if (path === `/accounts/${encoded.account}/cfd_tunnel/${encoded.tunnel}/configurations`) {
      return method === 'GET' ? ok({ config: {} }) : ok({})
    }
    if (path === `/zones/${encoded.zone}/dns_records` && method === 'GET') return ok([])
    if (path === `/zones/${encoded.zone}/dns_records` && method === 'POST') return ok({ id: recordId })
    if (path === `/zones/${encoded.zone}/dns_records/${encoded.record}`) return ok({ id: recordId })
    throw new Error(`unexpected request: ${method} ${path}`)
  }
  const client = createCloudflareClient({ token: API_TOKEN, fetchImpl, apiBase: API_BASE })
  await client.getOrganization(accountId)
  await client.findAccessApplication(accountId, 'codex.example.com')
  await client.createAccessApplication(accountId, 'codex.example.com', [])
  await client.deleteAccessApplication(accountId, appId)
  await client.findTunnel(accountId, 'easyremote')
  await client.createTunnel(accountId, 'easyremote')
  await client.getTunnelToken(accountId, tunnelId)
  await client.getTunnelConfiguration(accountId, tunnelId)
  await client.putTunnelConfiguration(accountId, tunnelId, { ingress: [] })
  await client.listDnsRecords(zoneId, 'codex.example.com')
  await client.createDnsRecord(zoneId, 'codex.example.com', 'tunnel-1.cfargotunnel.com')
  await client.patchDnsRecord(zoneId, recordId, { proxied: true })
  await client.deleteDnsRecord(zoneId, recordId)

  const parsed = urls.map((url) => new URL(url))
  assert.equal(parsed.some((url) => url.pathname.includes(encoded.account)), true)
  assert.equal(parsed.some((url) => url.pathname.includes(`/zones/${encoded.zone}/`)), true)
  assert.equal(parsed.some((url) => url.pathname.includes(`/apps/${encoded.app}`)), true)
  assert.equal(parsed.some((url) => url.pathname.includes(`/cfd_tunnel/${encoded.tunnel}/`)), true)
  assert.equal(parsed.some((url) => url.pathname.includes(`/dns_records/${encoded.record}`)), true)
  assert.equal(parsed.every((url) => !url.pathname.includes('/1?') && !url.pathname.includes('/1#')), true)
})

test('stale lock takeover restores a freshly acquired lock instead of deleting it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-ingress-race-'))
  const lockPath = join(home, 'cloudflare-ingress.lock')
  await writeFile(
    lockPath,
    JSON.stringify({ pid: 999999, token: 'stale-token', createdAt: Date.now() - 120_000 }),
    { mode: 0o600 },
  )
  const fresh = JSON.stringify({ pid: process.pid + 1, token: 'fresh-token', createdAt: Date.now() })
  const fake = new FakeCloudflare({ tunnels: [tunnelFixture()] })
  fake.lockDir = home
  const originalRename = nodeFsPromises.rename
  let injected = false
  let signalInjected
  const injectedPromise = new Promise((resolve) => { signalInjected = resolve })
  nodeFsPromises.rename = async (from, to) => {
    if (!injected && from === lockPath) {
      injected = true
      await writeFile(lockPath, fresh, { mode: 0o600 })
      const result = await originalRename(from, to)
      signalInjected()
      return result
    }
    return originalRename(from, to)
  }
  let status
  try {
    const pending = syncCloudflareIngress({
      token: API_TOKEN,
      hostname: 'codex.example.com',
      service: 'http://127.0.0.1:4780',
      fetchImpl: fake.fetchImpl,
      apiBase: API_BASE,
      lockDir: home,
    })
    await injectedPromise
    let restored
    for (let attempt = 0; attempt < 100; attempt += 1) {
      restored = await readFile(lockPath, 'utf8').catch(() => undefined)
      if (restored === fresh) break
      await sleep(5)
    }
    assert.equal(restored, fresh)
    await rm(lockPath, { force: true })
    status = await pending
  } finally {
    nodeFsPromises.rename = originalRename
  }
  assert.equal(status, 'updated')
  assert.equal(await exists(lockPath), false)
})

test('concurrent ingress updates from a stale lock stay serialized', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-ingress-concurrent-'))
  const lockPath = join(home, 'cloudflare-ingress.lock')
  await writeFile(
    lockPath,
    JSON.stringify({ pid: 999999, token: 'stale-token', createdAt: Date.now() - 120_000 }),
    { mode: 0o600 },
  )
  const fake = new FakeCloudflare({ tunnels: [tunnelFixture()] })
  fake.lockDir = home
  const baseFetch = fake.fetchImpl
  let activePuts = 0
  let maxActivePuts = 0
  fake.fetchImpl = async (url, options = {}) => {
    if ((options.method ?? 'GET') === 'PUT') {
      activePuts += 1
      maxActivePuts = Math.max(maxActivePuts, activePuts)
      await sleep(15)
      try {
        return await baseFetch(url, options)
      } finally {
        activePuts -= 1
      }
    }
    return baseFetch(url, options)
  }
  const hostnames = ['a.example.com', 'b.example.com', 'c.example.com']
  const results = await Promise.all(hostnames.map((hostname) => syncCloudflareIngress({
    token: API_TOKEN,
    hostname,
    service: 'http://127.0.0.1:4780',
    fetchImpl: fake.fetchImpl,
    apiBase: API_BASE,
    lockDir: home,
  })))
  assert.deepEqual(results, ['updated', 'updated', 'updated'])
  assert.equal(maxActivePuts, 1)
  assert.equal(await exists(lockPath), false)
  const published = fake.ingress.filter((rule) => rule.hostname !== undefined).map((rule) => rule.hostname).sort()
  assert.deepEqual(published, [...hostnames].sort())
})
