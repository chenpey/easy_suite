import test from 'node:test'
import assert from 'node:assert/strict'
import { CloudflareApiError, cleanupCloudflare, provisionCloudflare, syncCloudflareIngress } from '../src/cloudflare.js'

const HOST = 'dsh.example.com'
const SERVICE = 'http://127.0.0.1:3080'
const TOKEN = 'migration-test-token'

function createCloudflareMock({ tunnels = [], tunnelFailures = {}, accessApps = [], policiesByApp = {}, dnsRecords = [] } = {}) {
  const calls = []
  const tunnelMap = new Map(tunnels.map((tunnel) => [tunnel.name, { config: null, ...structuredClone(tunnel) }]))
  const apps = structuredClone(accessApps)
  const policies = structuredClone(policiesByApp)
  const records = structuredClone(dnsRecords)
  let nextTunnel = 1
  let nextRecord = 1

  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = init.method ?? 'GET'
    const pathname = parsed.pathname.replace(/^\/client\/v4/, '')
    const query = parsed.searchParams
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ method, pathname, query, body })
    const send = (result, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      async json() { return { success: status >= 200 && status < 300, result, errors: status >= 400 ? [{ code: status, message: 'mock failure' }] : [] } },
    })

    if (method === 'GET' && pathname === '/user/tokens/verify') return send({ id: 'token-1', status: 'active' })
    if (method === 'GET' && pathname === '/user') return send({ email: 'owner@example.com' })
    if (method === 'GET' && pathname === '/zones') {
      return send(query.get('name') === 'example.com' ? [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] : [])
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return send({ auth_domain: 'team.cloudflareaccess.com' })
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return send(apps)
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') {
      const app = { id: 'app-created', aud: 'aud-created', ...body }
      apps.push(app)
      policies[app.id] = body.policies ?? []
      return send(app, 201)
    }
    const policyMatch = /^\/accounts\/acct-1\/access\/apps\/([^/]+)\/policies$/.exec(pathname)
    if (method === 'GET' && policyMatch !== null) return send(policies[decodeURIComponent(policyMatch[1])] ?? [])
    const deleteAppMatch = /^\/accounts\/acct-1\/access\/apps\/([^/]+)$/.exec(pathname)
    if (method === 'DELETE' && deleteAppMatch !== null) {
      const id = decodeURIComponent(deleteAppMatch[1])
      const index = apps.findIndex((app) => app.id === id)
      if (index >= 0) apps.splice(index, 1)
      return send({ id })
    }
    const policyUpdateMatch = /^\/accounts\/acct-1\/access\/apps\/([^/]+)\/policies\/([^/]+)$/.exec(pathname)
    if (method === 'PUT' && policyUpdateMatch !== null) {
      const appId = decodeURIComponent(policyUpdateMatch[1])
      const policyId = decodeURIComponent(policyUpdateMatch[2])
      const list = policies[appId] ?? []
      const index = list.findIndex((policy) => policy.id === policyId)
      if (index >= 0) list[index] = { ...list[index], ...body }
      return send(list[index] ?? body)
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      const name = query.get('name')
      if (tunnelFailures[name] !== undefined) return send(undefined, tunnelFailures[name])
      const tunnel = tunnelMap.get(name)
      return send(tunnel === undefined ? [] : [{ id: tunnel.id, name: tunnel.name, config_src: tunnel.config_src }])
    }
    if (method === 'POST' && pathname === '/accounts/acct-1/cfd_tunnel') {
      const tunnel = { id: `tunnel-created-${nextTunnel++}`, name: body.name, config_src: body.config_src, config: null }
      tunnelMap.set(tunnel.name, tunnel)
      return send({ id: tunnel.id, name: tunnel.name, config_src: tunnel.config_src }, 201)
    }
    const tunnelTokenMatch = /^\/accounts\/acct-1\/cfd_tunnel\/([^/]+)\/token$/.exec(pathname)
    if (method === 'GET' && tunnelTokenMatch !== null) return send(`token-${decodeURIComponent(tunnelTokenMatch[1])}`)
    const configMatch = /^\/accounts\/acct-1\/cfd_tunnel\/([^/]+)\/configurations$/.exec(pathname)
    if (configMatch !== null) {
      const tunnel = [...tunnelMap.values()].find((entry) => entry.id === decodeURIComponent(configMatch[1]))
      if (tunnel === undefined) return send(undefined, 404)
      if (method === 'GET') return send({ config: tunnel.config })
      if (method === 'PUT') {
        tunnel.config = structuredClone(body.config)
        return send({})
      }
    }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') return send(records)
    if (method === 'POST' && pathname === '/zones/zone-1/dns_records') {
      const record = { id: `dns-created-${nextRecord++}`, ...body }
      records.push(record)
      return send(record, 201)
    }
    const dnsMatch = /^\/zones\/zone-1\/dns_records\/([^/]+)$/.exec(pathname)
    if (dnsMatch !== null) {
      const id = decodeURIComponent(dnsMatch[1])
      const index = records.findIndex((record) => record.id === id)
      if (method === 'PATCH' && index >= 0) {
        records[index] = { ...records[index], ...body }
        return send(records[index])
      }
      if (method === 'DELETE' && index >= 0) {
        records.splice(index, 1)
        return send({ id })
      }
    }
    throw new Error(`unexpected ${method} ${pathname}?${query}`)
  }
  return { calls, fetchImpl, tunnelMap, apps, policies, records }
}

function writes(mock) {
  return mock.calls.filter((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method) && call.pathname !== '/user/tokens/verify')
}

test('provisionCloudflare adopts the legacy dsh-remote tunnel and legacy Access app without creating new resources', async () => {
  const legacyTunnel = {
    id: 'tunnel-legacy',
    name: 'dsh-remote',
    config_src: 'cloudflare',
    config: {
      ingress: [
        { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
        { hostname: HOST, service: 'http://127.0.0.1:57640', originRequest: { keepAliveTimeout: 90 } },
        { service: 'http_status:404' },
      ],
    },
  }
  const mock = createCloudflareMock({
    tunnels: [legacyTunnel],
    accessApps: [{
      id: 'app-legacy',
      name: `DSH-Remote ${HOST}`,
      aud: 'aud-legacy',
      type: 'self_hosted',
      destinations: [{ type: 'public', uri: `https://${HOST}/` }],
    }],
    policiesByApp: {
      'app-legacy': [{
        id: 'policy-legacy',
        name: 'DSH-Remote allow',
        decision: 'allow',
        include: [{ email: { email: 'owner@example.com' } }],
        exclude: [],
        require: [],
      }],
    },
    dnsRecords: [{
      id: 'dns-legacy',
      name: HOST,
      type: 'CNAME',
      content: 'tunnel-legacy.cfargotunnel.com',
      proxied: true,
    }],
  })

  const result = await provisionCloudflare({
    token: TOKEN,
    hostname: HOST,
    service: SERVICE,
    identities: ['alice@example.com'],
    fetchImpl: mock.fetchImpl,
  })

  assert.equal(result.tunnelName, 'dsh-remote')
  assert.equal(result.tunnelId, 'tunnel-legacy')
  assert.equal(result.tunnelToken, 'token-tunnel-legacy')
  assert.equal(result.tunnelCreated, false)
  assert.equal(result.accessAppCreated, false)
  assert.equal(result.accessAppReused, true)
  assert.equal(result.accessAppManaged, true)
  assert.equal(result.accessPoliciesUpdated, true)
  assert.equal(result.accessPoliciesUnchanged, false)
  assert.equal(result.dnsRecordCreated, false)
  assert.equal(result.dnsRecordUpdated, false)
  const putPolicy = mock.calls.find((call) => call.method === 'PUT' && call.pathname.includes('/policies/'))
  assert.equal(putPolicy.pathname, '/accounts/acct-1/access/apps/app-legacy/policies/policy-legacy')
  assert.equal(putPolicy.body.name, 'DSH-Remote allow', 'updating a legacy policy keeps its original name')
  assert.deepEqual(putPolicy.body.include, [{ email: { email: 'alice@example.com' } }])
  assert.equal(mock.calls.some((call) => call.method === 'POST'), false, 'no new tunnel or Access app is created')
  assert.equal(mock.calls.some((call) => call.method === 'DELETE'), false)
  assert.deepEqual(mock.tunnelMap.get('dsh-remote').config.ingress, [
    { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
    { hostname: HOST, service: SERVICE, originRequest: { keepAliveTimeout: 90 } },
    { service: 'http_status:404' },
  ])
  assert.equal(mock.records.length, 1)
  assert.equal(mock.records[0].content, 'tunnel-legacy.cfargotunnel.com')
  const probed = mock.calls.filter((call) => call.method === 'GET' && call.pathname === '/accounts/acct-1/cfd_tunnel').map((call) => call.query.get('name'))
  assert.ok(probed.includes('easydsh') && probed.includes('dsh-remote'))
})

test('provisionCloudflare rejects dual shared tunnels before creating Access or Tunnel resources', async () => {
  const mock = createCloudflareMock({
    tunnels: [
      { id: 'tunnel-new', name: 'easydsh', config_src: 'cloudflare' },
      { id: 'tunnel-old', name: 'dsh-remote', config_src: 'cloudflare' },
    ],
  })
  await assert.rejects(
    provisionCloudflare({ token: TOKEN, hostname: HOST, service: SERVICE, fetchImpl: mock.fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'shared-tunnel-ambiguous' && /easydsh/.test(error.message) && /dsh-remote/.test(error.message),
  )
  assert.deepEqual(writes(mock), [])
})

test('provisionCloudflare fails closed when either shared-tunnel probe errors', async () => {
  for (const setup of [
    { tunnels: [{ id: 'tunnel-new', name: 'easydsh', config_src: 'cloudflare' }], tunnelFailures: { 'dsh-remote': 500 } },
    { tunnels: [{ id: 'tunnel-old', name: 'dsh-remote', config_src: 'cloudflare' }], tunnelFailures: { easydsh: 403 } },
    { tunnels: [], tunnelFailures: { easydsh: 500 } },
    { tunnels: [], tunnelFailures: { 'dsh-remote': 403 } },
  ]) {
    const mock = createCloudflareMock(setup)
    await assert.rejects(
      provisionCloudflare({ token: TOKEN, hostname: HOST, service: SERVICE, fetchImpl: mock.fetchImpl }),
      (error) => error instanceof CloudflareApiError && ['api-error', 'permission'].includes(error.code),
    )
    assert.equal(mock.calls.some((call) => call.method === 'POST'), false, 'a failed probe must never create a tunnel or Access app')
    assert.equal(mock.calls.some((call) => call.method === 'PUT' || call.method === 'PATCH' || call.method === 'DELETE'), false)
  }
})

test('syncCloudflareIngress updates the legacy tunnel when it is the only shared tunnel', async () => {
  const mock = createCloudflareMock({
    tunnels: [{
      id: 'tunnel-legacy',
      name: 'dsh-remote',
      config_src: 'cloudflare',
      config: { ingress: [
        { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
        { hostname: HOST, service: 'http://127.0.0.1:57640', originRequest: { keepAliveTimeout: 90 } },
        { service: 'http_status:404' },
      ] },
    }],
  })
  const status = await syncCloudflareIngress({ token: TOKEN, hostname: HOST, service: SERVICE, fetchImpl: mock.fetchImpl })
  assert.equal(status, 'updated')
  const put = mock.calls.filter((call) => call.method === 'PUT')
  assert.equal(put.length, 1)
  assert.equal(put[0].pathname, '/accounts/acct-1/cfd_tunnel/tunnel-legacy/configurations')
  assert.equal(put[0].body.config.ingress.some((rule) => rule.hostname === HOST && rule.service === SERVICE), true)
  const probed = mock.calls.filter((call) => call.method === 'GET' && call.pathname === '/accounts/acct-1/cfd_tunnel').map((call) => call.query.get('name'))
  assert.ok(probed.includes('easydsh') && probed.includes('dsh-remote'))
  assert.equal(mock.tunnelMap.has('easydsh'), false)
})

test('syncCloudflareIngress writes nothing when shared tunnels are ambiguous or a probe fails', async () => {
  for (const setup of [
    { tunnels: [
      { id: 'tunnel-new', name: 'easydsh', config_src: 'cloudflare', config: { ingress: [{ service: 'http_status:404' }] } },
      { id: 'tunnel-old', name: 'dsh-remote', config_src: 'cloudflare', config: { ingress: [{ service: 'http_status:404' }] } },
    ] },
    { tunnels: [{ id: 'tunnel-new', name: 'easydsh', config_src: 'cloudflare', config: { ingress: [{ service: 'http_status:404' }] } }], tunnelFailures: { 'dsh-remote': 500 } },
    { tunnels: [{ id: 'tunnel-old', name: 'dsh-remote', config_src: 'cloudflare', config: { ingress: [{ service: 'http_status:404' }] } }], tunnelFailures: { easydsh: 500 } },
  ]) {
    const mock = createCloudflareMock(setup)
    await assert.rejects(
      syncCloudflareIngress({ token: TOKEN, hostname: HOST, service: SERVICE, fetchImpl: mock.fetchImpl }),
      (error) => error instanceof CloudflareApiError && ['shared-tunnel-ambiguous', 'api-error'].includes(error.code),
    )
    assert.equal(mock.calls.some((call) => call.method === 'PUT' || call.method === 'POST' || call.method === 'PATCH' || call.method === 'DELETE'), false)
    assert.equal([...mock.tunnelMap.values()].every((tunnel) => tunnel.config.ingress.length === 1), true)
  }
})

test('cleanupCloudflare cleans only the legacy shared tunnel and its managed legacy Access app', async () => {
  const mock = createCloudflareMock({
    tunnels: [{
      id: 'tunnel-legacy',
      name: 'dsh-remote',
      config_src: 'cloudflare',
      config: { ingress: [
        { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
        { hostname: HOST, service: SERVICE },
        { service: 'http_status:404' },
      ] },
    }],
    accessApps: [{
      id: 'app-legacy',
      name: `DSH-Remote ${HOST}`,
      type: 'self_hosted',
      destinations: [{ type: 'public', uri: `https://${HOST}/` }],
    }],
    policiesByApp: {
      'app-legacy': [{
        id: 'policy-legacy',
        name: 'DSH-Remote allow',
        decision: 'allow',
        include: [{ email: { email: 'owner@example.com' } }],
        exclude: [],
        require: [],
      }],
    },
    dnsRecords: [
      { id: 'dns-legacy', name: HOST, type: 'CNAME', content: 'tunnel-legacy.cfargotunnel.com', proxied: true },
      { id: 'dns-other', name: 'other.example.com', type: 'CNAME', content: 'other.cfargotunnel.com', proxied: true },
    ],
  })
  const result = await cleanupCloudflare({ token: TOKEN, hostname: HOST, managedAccessAppId: '', fetchImpl: mock.fetchImpl })
  assert.equal(result.accessAppDeleted, true)
  assert.equal(result.ingressRemoved, true)
  assert.equal(result.dnsRecordsDeleted, 1)
  assert.equal(result.errors.length, 0)
  assert.equal(result.cloudMutationStarted, true)
  assert.equal(result.tunnelKept, true)
  assert.equal(mock.tunnelMap.has('dsh-remote'), true, 'the shared tunnel is never deleted')
  assert.equal(mock.tunnelMap.has('easydsh'), false, 'no new tunnel is created just to clean up')
  assert.deepEqual(mock.tunnelMap.get('dsh-remote').config.ingress, [
    { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
    { service: 'http_status:404' },
  ])
  assert.deepEqual(mock.records.map((record) => record.id), ['dns-other'])
  assert.equal(mock.apps.length, 0)
  assert.equal(mock.calls.some((call) => call.method === 'DELETE' && call.pathname.includes('/cfd_tunnel/')), false)
  const put = mock.calls.filter((call) => call.method === 'PUT')
  assert.equal(put.length, 1)
  assert.equal(put[0].pathname, '/accounts/acct-1/cfd_tunnel/tunnel-legacy/configurations')
})

test('cleanupCloudflare performs zero cloud writes when shared tunnels are ambiguous or a probe fails', async () => {
  for (const setup of [
    { tunnels: [
      { id: 'tunnel-new', name: 'easydsh', config_src: 'cloudflare', config: { ingress: [{ hostname: HOST, service: SERVICE }, { service: 'http_status:404' }] } },
      { id: 'tunnel-old', name: 'dsh-remote', config_src: 'cloudflare', config: { ingress: [{ hostname: HOST, service: SERVICE }, { service: 'http_status:404' }] } },
    ] },
    { tunnels: [{ id: 'tunnel-new', name: 'easydsh', config_src: 'cloudflare', config: { ingress: [{ hostname: HOST, service: SERVICE }, { service: 'http_status:404' }] } }], tunnelFailures: { 'dsh-remote': 500 } },
    { tunnels: [{ id: 'tunnel-old', name: 'dsh-remote', config_src: 'cloudflare', config: { ingress: [{ hostname: HOST, service: SERVICE }, { service: 'http_status:404' }] } }], tunnelFailures: { easydsh: 403 } },
  ]) {
    const mock = createCloudflareMock({
      ...setup,
      accessApps: [{
        id: 'app-legacy',
        name: `DSH-Remote ${HOST}`,
        type: 'self_hosted',
        destinations: [{ type: 'public', uri: `https://${HOST}/` }],
      }],
      policiesByApp: {
        'app-legacy': [{ id: 'p1', name: 'DSH-Remote allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }],
      },
      dnsRecords: [{ id: 'dns-legacy', name: HOST, type: 'CNAME', content: 'tunnel-old.cfargotunnel.com', proxied: true }],
    })
    const result = await cleanupCloudflare({ token: TOKEN, hostname: HOST, managedAccessAppId: '', fetchImpl: mock.fetchImpl })
    assert.equal(result.errors.length, 1)
    assert.match(result.errors[0], /共享 Tunnel/)
    assert.equal(result.accessAppDeleted, false)
    assert.equal(result.ingressRemoved, false)
    assert.equal(result.dnsRecordsDeleted, 0)
    assert.equal(result.accessAppSkipped, undefined)
    assert.equal(result.cloudMutationStarted, false)
    assert.equal(result.tunnelKept, true)
    assert.deepEqual(writes(mock), [])
    assert.equal(mock.apps.length, 1)
    assert.equal(mock.records.length, 1)
    assert.equal([...mock.tunnelMap.values()].every((tunnel) => tunnel.config.ingress.some((rule) => rule.hostname === HOST)), true)
  }
})

test('Access ownership accepts either known generation of app and policy names but rejects unknown cross-brand pairs', async () => {
  const crossGeneration = createCloudflareMock({
    accessApps: [{ id: 'app-cross', name: `EasyDSH ${HOST}`, type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }],
    policiesByApp: {
      'app-cross': [{ id: 'p-cross', name: 'DSH-Remote allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }],
    },
  })
  const cleaned = await cleanupCloudflare({ token: TOKEN, hostname: HOST, managedAccessAppId: '', fetchImpl: crossGeneration.fetchImpl })
  assert.equal(cleaned.accessAppDeleted, true)
  assert.equal(cleaned.errors.length, 0)

  const external = createCloudflareMock({
    accessApps: [{ id: 'app-external', name: 'OtherTool dsh.example.com', type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }],
    policiesByApp: {
      'app-external': [{ id: 'p-ext', name: 'DSH-Remote allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }],
    },
  })
  const skipped = await cleanupCloudflare({ token: TOKEN, hostname: HOST, managedAccessAppId: '', fetchImpl: external.fetchImpl })
  assert.equal(skipped.accessAppDeleted, false)
  assert.equal(skipped.accessAppSkipped, 'not-managed')
})
