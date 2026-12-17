import test from 'node:test'
import assert from 'node:assert/strict'
import {
  accessIncludeRules,
  CloudflareApiError,
  createCloudflareClient,
  normalizeCloudflareApiToken,
  provisionCloudflare,
  syncCloudflareIngress,
  tunnelNameFor,
  withPublishedApplication,
} from '../src/cloudflare-api.js'

const HOST = 'dsh.example.com'
const SERVICE = 'http://127.0.0.1:3080'

function makeFetch(handler) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = init.method ?? 'GET'
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const pathname = parsed.pathname.replace(/^\/client\/v4/, '')
    const call = {
      method,
      pathname,
      search: parsed.search,
      query: parsed.searchParams,
      body,
      headers: init.headers,
    }
    calls.push(call)
    const out = await handler(call, calls)
    if (out === undefined) throw new Error(`unexpected request: ${method} ${pathname}${parsed.search}`)
    return {
      ok: (out.status ?? 200) >= 200 && (out.status ?? 200) < 300,
      status: out.status ?? 200,
      async json() { return out.payload },
    }
  }
  return { fetchImpl, calls }
}

function verify() {
  return { status: 200, payload: { success: true, result: { id: 'token', status: 'active' } } }
}

test('provisionCloudflare creates the Access app, tunnel, ingress and DNS from one token', async () => {
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query, body }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/user') return { payload: { success: true, result: { email: 'owner@example.com' } } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'dsh.example.com') {
      return { payload: { success: true, result: [] } }
    }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') {
      return {
        payload: {
          success: true,
          result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }],
        },
      }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') {
      return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
      assert.equal(query.get('domain'), HOST)
      return { payload: { success: true, result: [] } }
    }
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') {
      assert.equal(body.type, 'self_hosted')
      assert.equal(body.domain, HOST)
      assert.equal(body.policies.length, 1)
      assert.equal(body.policies[0].decision, 'allow')
      assert.deepEqual(body.policies[0].include, [{ email: { email: 'owner@example.com' } }])
      return { status: 201, payload: { success: true, result: { id: 'app-1', aud: 'aud-1', domain: HOST } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      assert.equal(query.get('name'), 'easydsh-dsh.example.com')
      return { payload: { success: true, result: [] } }
    }
    if (method === 'POST' && pathname === '/accounts/acct-1/cfd_tunnel') {
      assert.deepEqual(body, { name: 'easydsh-dsh.example.com', config_src: 'cloudflare' })
      return { status: 201, payload: { success: true, result: { id: 'tunnel-1', name: 'easydsh-dsh.example.com' } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/token') {
      return { payload: { success: true, result: 'tunnel-token-1' } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      return { payload: { success: true, result: { config: null } } }
    }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      assert.deepEqual(body.config.ingress, [
        { hostname: HOST, service: SERVICE, originRequest: {} },
        { service: 'http_status:404' },
      ])
      return { payload: { success: true, result: {} } }
    }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') {
      assert.equal(query.get('name'), HOST)
      return { payload: { success: true, result: [] } }
    }
    if (method === 'POST' && pathname === '/zones/zone-1/dns_records') {
      assert.deepEqual(body, {
        type: 'CNAME',
        name: HOST,
        content: 'tunnel-1.cfargotunnel.com',
        proxied: true,
        ttl: 1,
      })
      return { status: 201, payload: { success: true, result: { id: 'dns-1' } } }
    }
    return undefined
  })

  const result = await provisionCloudflare({
    token: 'secret-token',
    hostname: `https://${HOST}/`,
    service: SERVICE,
    identities: [],
    fetchImpl,
  })

  assert.equal(result.publicHostname, HOST)
  assert.equal(result.teamDomain, 'https://team.cloudflareaccess.com')
  assert.equal(result.audience, 'aud-1')
  assert.equal(result.tunnelToken, 'tunnel-token-1')
  assert.equal(result.tunnelId, 'tunnel-1')
  assert.equal(result.accessAppCreated, true)
  assert.equal(result.tunnelCreated, true)
  assert.equal(result.dnsRecordCreated, true)
  assert.equal(result.ownerEmail, 'owner@example.com')
  assert.equal(calls.every((call) => call.headers.authorization === 'Bearer secret-token'), true)
})

test('provisionCloudflare reuses existing resources and keeps other ingress rules', async () => {
  const scenario = makeFetch(({ method, pathname, query, body }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') {
      return { payload: { success: true, result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') {
      return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
      return { payload: { success: true, result: [{ id: 'app-existing', aud: 'aud-existing', type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      return { payload: { success: true, result: [{ id: 'tunnel-existing', name: body?.name ?? 'easydsh-dsh.example.com', config_src: 'cloudflare' }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-existing/token') {
      return { payload: { success: true, result: 'existing-token' } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-existing/configurations') {
      return {
        payload: {
          success: true,
          result: {
            config: {
              'warp-routing': { enabled: true },
              ingress: [
                { hostname: 'other.example.com', service: 'http://127.0.0.1:9999', originRequest: { connectTimeout: 10 } },
                { hostname: HOST, service: 'http://127.0.0.1:3080', originRequest: { keepAliveTimeout: 90 } },
                { service: 'http_status:404' },
              ],
            },
          },
        },
      }
    }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-existing/configurations') {
      assert.deepEqual(body.config['warp-routing'], { enabled: true })
      assert.deepEqual(body.config.ingress, [
        { hostname: 'other.example.com', service: 'http://127.0.0.1:9999', originRequest: { connectTimeout: 10 } },
        { hostname: HOST, service: 'http://127.0.0.1:3080', originRequest: { keepAliveTimeout: 90 } },
        { service: 'http_status:404' },
      ])
      return { payload: { success: true, result: {} } }
    }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') {
      return {
        payload: {
          success: true,
          result: [{ id: 'dns-1', name: HOST, type: 'CNAME', content: 'tunnel-existing.cfargotunnel.com', proxied: false }],
        },
      }
    }
    if (method === 'PATCH' && pathname === '/zones/zone-1/dns_records/dns-1') {
      assert.deepEqual(body, { proxied: true })
      return { payload: { success: true, result: {} } }
    }
    return undefined
  })

  const result = await provisionCloudflare({
    token: 'secret-token',
    hostname: HOST,
    service: SERVICE,
    identities: ['alice@example.com'],
    fetchImpl: scenario.fetchImpl,
  })

  assert.equal(result.audience, 'aud-existing')
  assert.equal(result.tunnelId, 'tunnel-existing')
  assert.equal(result.accessAppCreated, false)
  assert.equal(result.tunnelCreated, false)
  assert.equal(result.dnsRecordCreated, false)
  assert.equal(result.dnsRecordUpdated, true)
  assert.equal(result.accessAppReused, true)
  assert.equal(result.accessPoliciesUnchanged, true)
  assert.equal(scenario.calls.some((call) => call.method === 'POST'), false)
  assert.equal(scenario.calls.some((call) => call.pathname === '/user'), false)
  const put = scenario.calls.find((call) => call.method === 'PUT')
  assert.ok(put)
  assert.equal(scenario.calls.find((call) => call.method === 'PATCH').body.proxied, true)
})

test('a conflicting DNS record stops the run before any Cloudflare write', async () => {
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones') {
      return { payload: { success: true, result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') {
      return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
      return { payload: { success: true, result: [] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      return { payload: { success: true, result: [] } }
    }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') {
      return {
        payload: {
          success: true,
          result: [{ id: 'dns-1', name: HOST, type: 'CNAME', content: 'elsewhere.example.net', proxied: true }],
        },
      }
    }
    return undefined
  })

  await assert.rejects(
    provisionCloudflare({ token: 'secret-token', hostname: HOST, service: SERVICE, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'dns-conflict',
  )
  assert.equal(calls.some((call) => ['POST', 'PUT', 'PATCH'].includes(call.method)), false)
  assert.equal(calls.some((call) => call.pathname === '/user'), false)
})

test('API errors name the operation without returning the token', async () => {
  const { fetchImpl } = makeFetch(({ pathname }) => {
    if (pathname === '/user/tokens/verify') {
      return { status: 403, payload: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] } }
    }
    return undefined
  })
  await assert.rejects(
    provisionCloudflare({ token: 'never-print-this-token', hostname: HOST, service: SERVICE, fetchImpl }),
    (error) => {
      assert.ok(error instanceof CloudflareApiError)
      assert.match(error.message, /HTTP 403/)
      assert.match(error.message, /请确认 API Token 完整有效/)
      assert.equal(error.message.includes('never-print-this-token'), false)
      return true
    },
  )
})

test('a missing Cloudflare zone explains which permission or step is needed', async () => {
  const { fetchImpl } = makeFetch(({ pathname }) => {
    if (pathname === '/user/tokens/verify') return verify()
    if (pathname === '/zones') return { payload: { success: true, result: [] } }
    return undefined
  })
  await assert.rejects(
    provisionCloudflare({ token: 'secret-token', hostname: HOST, service: SERVICE, fetchImpl }),
    /没有找到 dsh\.example\.com 所在的 Cloudflare Zone/,
  )
})

test('access identity translation supports emails and domains and rejects sub-only rules', () => {
  assert.deepEqual(accessIncludeRules(['you@example.com', '@example.org']), [
    { email: { email: 'you@example.com' } },
    { email_domain: { domain: 'example.org' } },
  ])
  assert.throws(() => accessIncludeRules(['sub:user-1']), /sub:/)
})

test('tunnel names stay readable and fit the length limit', () => {
  assert.equal(tunnelNameFor('dsh.example.com'), 'easydsh-dsh.example.com')
  const long = tunnelNameFor(`${'a'.repeat(60)}.example.com`)
  assert.equal(long.length <= 64, true)
  assert.match(long, /^easydsh-[0-9a-f]{16}$/)
})

test('withPublishedApplication merges path rules and preserves the catch-all', () => {
  const current = {
    'warp-routing': { enabled: false },
    ingress: [
      { hostname: HOST, path: '^/api', service: 'http://127.0.0.1:9000' },
      { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
      { service: 'http_status:404' },
    ],
  }
  const next = withPublishedApplication(current, HOST, SERVICE)
  assert.deepEqual(next['warp-routing'], { enabled: false })
  assert.deepEqual(next.ingress, [
    { hostname: HOST, path: '^/api', service: 'http://127.0.0.1:9000' },
    { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
    { hostname: HOST, service: SERVICE, originRequest: {} },
    { service: 'http_status:404' },
  ])
  const addedFromEmpty = withPublishedApplication(undefined, HOST, SERVICE)
  assert.deepEqual(addedFromEmpty.ingress, [
    { hostname: HOST, service: SERVICE, originRequest: {} },
    { service: 'http_status:404' },
  ])
  const pathOnly = withPublishedApplication({
    ingress: [
      { path: '^/assets', service: 'http://127.0.0.1:9001' },
      { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
      { service: 'http_status:404' },
    ],
  }, HOST, SERVICE)
  assert.deepEqual(pathOnly.ingress, [
    { path: '^/assets', service: 'http://127.0.0.1:9001' },
    { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
    { hostname: HOST, service: SERVICE, originRequest: {} },
    { service: 'http_status:404' },
  ])
})

test('withPublishedApplication matches hostnames case-insensitively and precedes wildcard rules', () => {
  const next = withPublishedApplication({
    ingress: [
      { hostname: 'DSH.Example.com', service: 'http://127.0.0.1:1111', originRequest: { httpHostHeader: 'x' } },
      { hostname: '*.example.com', service: 'http://127.0.0.1:2222' },
      { service: 'http_status:404' },
    ],
  }, HOST, SERVICE)
  assert.deepEqual(next.ingress, [
    { hostname: HOST, service: SERVICE, originRequest: { httpHostHeader: 'x' } },
    { hostname: '*.example.com', service: 'http://127.0.0.1:2222' },
    { service: 'http_status:404' },
  ])
})

test('list pagination follows pages when result_info.total_pages is missing and refuses truncation', async () => {
  const makePage = (start, count) => Array.from({ length: count }, (_, index) => ({ name: `z${start + index}.example.com` }))
  const { fetchImpl, calls } = makeFetch(({ pathname, query }) => {
    if (pathname !== '/zones') return undefined
    const page = Number(query.get('page'))
    if (page === 1) return { payload: { success: true, result: makePage(0, 100) } }
    if (page === 2) return { payload: { success: true, result: makePage(100, 1) } }
    return undefined
  })
  const api = createCloudflareClient({ token: 'page-token', fetchImpl })
  const zones = await api.listZones()
  assert.equal(zones.length, 101)
  assert.equal(calls.length, 2)

  const pages = []
  const over = createCloudflareClient({
    token: 'page-token',
    fetchImpl: async (url) => {
      pages.push(Number(new URL(url).searchParams.get('page')))
      return { ok: true, status: 200, async json() { return { success: true, result: makePage(0, 100) } } }
    },
  })
  await assert.rejects(over.listZones(), (error) => error instanceof CloudflareApiError && error.code === 'pagination-truncated')
  assert.deepEqual(pages, Array.from({ length: 20 }, (_, index) => index + 1))
})

test('reusing an Access application rejects a non-self-hosted app and flags unsynced identities', async () => {
  const wrongType = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') {
      return { payload: { success: true, result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] } }
    }
    if (method === 'GET' && pathname === '/zones') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') {
      return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
      return { payload: { success: true, result: [{ id: 'app-other', aud: 'aud-x', type: 'ssh', domain: HOST }] } }
    }
    return undefined
  })
  await assert.rejects(
    provisionCloudflare({ token: 'reuse-token', hostname: HOST, service: SERVICE, fetchImpl: wrongType.fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'access-app-type-mismatch',
  )
})

test('GET requests retry transient 429/5xx responses a bounded number of times', async () => {
  let attempts = 0
  const api = createCloudflareClient({
    token: 'retry-token',
    fetchImpl: async () => {
      attempts += 1
      if (attempts < 3) {
        return { ok: false, status: 503, async json() { return { success: false } } }
      }
      return { ok: true, status: 200, async json() { return { success: true, result: [{ id: 'ok' }] } } }
    },
  })
  assert.deepEqual(await api.request('GET', '/zones'), { success: true, result: [{ id: 'ok' }] })
  assert.equal(attempts, 3)

  let postAttempts = 0
  const postApi = createCloudflareClient({
    token: 'retry-token',
    fetchImpl: async () => {
      postAttempts += 1
      return { ok: false, status: 503, async json() { return { success: false } } }
    },
  })
  await assert.rejects(postApi.request('POST', '/zones', { a: 1 }))
  assert.equal(postAttempts, 1, 'non-idempotent writes are not retried')
})

test('resolveZone prefers the active zone and rejects ambiguous active zones', async () => {
  const makeApi = (zones) => createCloudflareClient({
    token: 'zone-token',
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      async json() {
        const name = new URL(url).searchParams.get('name')
        return { success: true, result: name === 'example.com' ? zones : [] }
      },
    }),
  })
  const resolved = await makeApi([
    { id: 'z-pending', name: 'example.com', status: 'pending', account: { id: 'acct-1' } },
    { id: 'z-active', name: 'example.com', status: 'active', account: { id: 'acct-1' } },
  ]).resolveZone(HOST)
  assert.equal(resolved.zoneId, 'z-active')

  await assert.rejects(
    makeApi([
      { id: 'z-active-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } },
      { id: 'z-active-2', name: 'example.com', status: 'active', account: { id: 'acct-2' } },
    ]).resolveZone(HOST),
    (error) => error instanceof CloudflareApiError && error.code === 'zone-ambiguous',
  )

  await assert.rejects(
    makeApi([{ id: 'z-pending', name: 'example.com', status: 'pending', account: { id: 'acct-1' } }]).resolveZone(HOST),
    (error) => error instanceof CloudflareApiError && error.code === 'zone-inactive',
  )
})

test('retry backoff uses a real Headers object and does not treat a missing Retry-After as zero', async () => {
  const stamps = []
  const api = createCloudflareClient({
    token: 'retry-token',
    fetchImpl: async () => {
      stamps.push(Date.now())
      if (stamps.length < 3) {
        return { ok: false, status: 503, headers: new Headers(), async json() { return { success: false } } }
      }
      return { ok: true, status: 200, headers: new Headers(), async json() { return { success: true, result: [] } } }
    },
  })
  await api.request('GET', '/zones')
  assert.equal(stamps.length, 3)
  assert.ok(stamps[1] - stamps[0] >= 100, `first retry waited ${stamps[1] - stamps[0]}ms`)
  assert.ok(stamps[2] - stamps[1] >= 200, `second retry waited ${stamps[2] - stamps[1]}ms`)
})

test('provisionCloudflare rejects a locally-managed tunnel with the same name', async () => {
  const { fetchImpl } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') {
      return { payload: { success: true, result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] } }
    }
    if (method === 'GET' && pathname === '/zones') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') {
      return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/user') return { payload: { success: true, result: { email: 'owner@example.com' } } }
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') {
      return { status: 201, payload: { success: true, result: { id: 'app-1', aud: 'aud-1', domain: HOST } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      return {
        payload: {
          success: true,
          result: [{ id: 'tunnel-local', name: 'easydsh-dsh.example.com', config_src: 'local' }],
        },
      }
    }
    return undefined
  })
  await assert.rejects(
    provisionCloudflare({ token: 'secret-token', hostname: HOST, service: SERVICE, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'tunnel-config-source-mismatch',
  )
})

test('provisionCloudflare rejects a reused tunnel without a non-empty string id before any write', async () => {
  for (const [label, id] of [
    ['missing', undefined],
    ['empty', ''],
    ['whitespace', '   '],
    ['non-string', 42],
  ]) {
    const { fetchImpl, calls } = makeFetch(({ method, pathname, query }) => {
      if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
      if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
      if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') {
        return { payload: { success: true, result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] } }
      }
      if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') {
        return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
      }
      if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
        return { payload: { success: true, result: [{ id: 'app-existing', aud: 'aud-existing', type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }] } }
      }
      if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
        const found = { name: 'easydsh-dsh.example.com', config_src: 'cloudflare' }
        if (label !== 'missing') found.id = id
        return { payload: { success: true, result: [found] } }
      }
      return undefined
    })
    await assert.rejects(
      provisionCloudflare({ token: 'not-a-real-api-token-placeholder', hostname: HOST, service: SERVICE, fetchImpl }),
      (error) => {
        assert.ok(error instanceof CloudflareApiError, label)
        assert.equal(error.code, 'invalid-response', label)
        assert.match(error.message, /Tunnel ID/, label)
        return true
      },
    )
    assert.equal(calls.some((call) => call.pathname.endsWith('/token')), false, label)
    assert.equal(calls.some((call) => call.pathname.endsWith('/configurations')), false, label)
    assert.equal(calls.some((call) => call.pathname.includes('/dns_records')), false, label)
    assert.equal(calls.some((call) => ['POST', 'PUT', 'PATCH'].includes(call.method)), false, label)
    assert.equal(calls.some((call) => call.pathname.includes('undefined')), false, label)
  }
})

test('accessIncludeRules rejects uppercase SUB: entries', () => {
  assert.throws(() => accessIncludeRules(['SUB:user-1']), /sub:/)
})

test('network and timeout failures surface as CloudflareApiError codes', async () => {
  const network = createCloudflareClient({
    token: 'zone-token',
    fetchImpl: async () => { throw new Error('offline') },
  })
  await assert.rejects(network.request('GET', '/zones'), (error) => error instanceof CloudflareApiError && error.code === 'network')

  const timeout = createCloudflareClient({
    token: 'zone-token',
    timeoutMs: 20,
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')))
    }),
  })
  await assert.rejects(timeout.request('GET', '/zones'), (error) => error instanceof CloudflareApiError && error.code === 'timeout')
})

test('a DNS record created before ingress write is re-read after PUT and stops before any DNS write', async () => {
  let dnsReads = 0
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') {
      return { payload: { success: true, result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') {
      return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/user') return { payload: { success: true, result: { email: 'owner@example.com' } } }
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') {
      return { status: 201, payload: { success: true, result: { id: 'app-1', aud: 'aud-1', domain: HOST } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return { payload: { success: true, result: [] } }
    if (method === 'POST' && pathname === '/accounts/acct-1/cfd_tunnel') {
      return { status: 201, payload: { success: true, result: { id: 'tunnel-1', name: 'easydsh-dsh.example.com' } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/token') {
      return { payload: { success: true, result: 'tunnel-token' } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      return { payload: { success: true, result: { config: null } } }
    }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      return { payload: { success: true, result: {} } }
    }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') {
      dnsReads += 1
      if (dnsReads === 1) return { payload: { success: true, result: [] } }
      return {
        payload: {
          success: true,
          result: [{ id: 'dns-added', name: HOST, type: 'CNAME', content: 'elsewhere.example.net', proxied: true }],
        },
      }
    }
    return undefined
  })
  await assert.rejects(
    provisionCloudflare({ token: 'secret-token', hostname: HOST, service: SERVICE, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'dns-conflict',
  )
  const dnsReadsAt = calls
    .map((call, index) => ({ call, index }))
    .filter(({ call }) => call.method === 'GET' && call.pathname === '/zones/zone-1/dns_records')
  assert.equal(dnsReadsAt.length, 2)
  const ingressPutAt = calls.findIndex((call) => call.method === 'PUT' && call.pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations')
  assert.ok(ingressPutAt > dnsReadsAt[0].index, 'the ingress PUT happens after the first DNS read')
  assert.ok(ingressPutAt < dnsReadsAt[1].index, 'the final DNS read happens after the ingress PUT')
  assert.equal(
    calls.some((call) => call.pathname.startsWith('/zones/zone-1/dns_records') && call.method !== 'GET'),
    false,
    'a DNS conflict found by the final read must not produce a DNS write',
  )
})

test('API token normalization removes invisible copy artifacts before building the Authorization header', async () => {
  const legacy = 'A'.repeat(40)
  const pasted = `\u061C${legacy.slice(0, 8)}\u034F${legacy.slice(8, 16)}\u180E${legacy.slice(16, 24)}\u200B${legacy.slice(24, 32)}\u202E${legacy.slice(32)}\uFEFF`
  const { fetchImpl, calls } = makeFetch(({ method, pathname }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    return undefined
  })
  assert.equal(normalizeCloudflareApiToken(pasted), legacy)
  const result = await createCloudflareClient({ token: pasted, fetchImpl }).verifyToken()
  assert.equal(result.status, 'active')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].headers.authorization, `Bearer ${legacy}`)
})

test('API token validation rejects header-breaking characters and unsupported credential types before fetch', () => {
  let called = false
  const fetchImpl = async () => {
    called = true
    throw new Error('fetch must not run for an unusable token')
  }
  const userToken = `cfut_${'A'.repeat(40)}01234567`
  const cases = [
    [`${'A'.repeat(39)}é`, 'invalid-token-format', /格式不正确/],
    [`${'A'.repeat(20)} ${'B'.repeat(19)}`, 'invalid-token-format', /格式不正确/],
    [`"${userToken}"`, 'invalid-token-format', /格式不正确/],
    [`'${userToken}'`, 'invalid-token-format', /格式不正确/],
    [`\`${userToken}\``, 'invalid-token-format', /格式不正确/],
    [`Bearer ${userToken}`, 'invalid-token-format', /格式不正确/],
    [`cfat_${'A'.repeat(40)}01234567`, 'unsupported-token-type', /User API Token/],
    [`CFAT_${'A'.repeat(40)}01234567`, 'unsupported-token-type', /Account API Token/],
    [`cfoat_${'A'.repeat(40)}01234567`, 'unsupported-token-type', /Wrangler OAuth Token/],
    [`CFOAT_${'A'.repeat(40)}01234567`, 'unsupported-token-type', /Wrangler OAuth Token/],
    [`cfk_${'A'.repeat(40)}01234567`, 'unsupported-token-type', /Global API Key/],
    [`CFK_${'A'.repeat(40)}01234567`, 'unsupported-token-type', /Global API Key/],
  ]
  for (const [token, code, message] of cases) {
    assert.throws(
      () => createCloudflareClient({ token, fetchImpl }),
      (error) => error instanceof CloudflareApiError
        && error.code === code
        && message.test(error.message)
        && !error.message.includes(token),
      token.slice(0, 5),
    )
  }
  assert.equal(called, false)
})

test('API token normalization rejects empty values and strings containing only format characters', () => {
  for (const raw of [null, undefined, '', '   ']) {
    assert.throws(
      () => normalizeCloudflareApiToken(raw),
      (error) => error instanceof CloudflareApiError && error.code === 'missing-token',
      String(raw),
    )
  }
  for (const raw of ['\u200B\uFEFF', '\u061C', '\u034F', '\u180E', '\u061C\u034F\u180E\u200B']) {
    assert.throws(
      () => normalizeCloudflareApiToken(raw),
      (error) => error instanceof CloudflareApiError
        && error.code === 'invalid-token-format'
        && /不可见字符/.test(error.message),
    )
  }
})

test('syncCloudflareIngress updates a stale service and keeps every other ingress rule and option', async () => {
  const staleService = 'http://127.0.0.1:57640'
  const current = {
    'warp-routing': { enabled: true },
    ingress: [
      { hostname: HOST, path: '^/api', service: 'http://127.0.0.1:9000' },
      { hostname: 'other.example.com', service: 'http://127.0.0.1:9999', originRequest: { connectTimeout: 10 } },
      { hostname: HOST, service: staleService, originRequest: { keepAliveTimeout: 90, httpHostHeader: HOST } },
      { service: 'http_status:404', originRequest: { disableChunkedEncoding: true } },
    ],
  }
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) {
      return { payload: { success: true, result: [] } }
    }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') {
      return {
        payload: {
          success: true,
          result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }],
        },
      }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      assert.equal(query.get('name'), 'easydsh-dsh.example.com')
      assert.equal(query.get('is_deleted'), 'false')
      return {
        payload: {
          success: true,
          result: [{ id: 'tunnel-1', name: 'easydsh-dsh.example.com', config_src: 'cloudflare' }],
        },
      }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      return { payload: { success: true, result: { config: current } } }
    }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      return { payload: { success: true, result: {} } }
    }
    return undefined
  })

  const status = await syncCloudflareIngress({
    token: 'sync-test-token',
    hostname: `https://${HOST}/`,
    service: SERVICE,
    fetchImpl,
  })

  assert.equal(status, 'updated')
  const puts = calls.filter((call) => call.method === 'PUT')
  assert.equal(puts.length, 1)
  assert.deepEqual(puts[0].body, {
    config: {
      'warp-routing': { enabled: true },
      ingress: [
        { hostname: HOST, path: '^/api', service: 'http://127.0.0.1:9000' },
        { hostname: 'other.example.com', service: 'http://127.0.0.1:9999', originRequest: { connectTimeout: 10 } },
        { hostname: HOST, service: SERVICE, originRequest: { keepAliveTimeout: 90, httpHostHeader: HOST } },
        { service: 'http_status:404', originRequest: { disableChunkedEncoding: true } },
      ],
    },
  })
  assert.ok(calls.every((call) => call.headers.authorization === 'Bearer sync-test-token'))
})

test('syncCloudflareIngress does not rewrite the tunnel when the service already matches', async () => {
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) {
      return { payload: { success: true, result: [] } }
    }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') {
      return {
        payload: {
          success: true,
          result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }],
        },
      }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      return {
        payload: {
          success: true,
          result: [{ id: 'tunnel-1', name: 'easydsh-dsh.example.com', config_src: 'cloudflare' }],
        },
      }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      return {
        payload: {
          success: true,
          result: {
            config: {
              ingress: [
                { hostname: HOST, path: '^/api', service: 'http://127.0.0.1:9000' },
                { hostname: 'DSH.Example.com', service: SERVICE, originRequest: { keepAliveTimeout: 90 } },
                { service: 'http_status:404' },
              ],
            },
          },
        },
      }
    }
    return undefined
  })

  const status = await syncCloudflareIngress({
    token: 'sync-test-token',
    hostname: HOST,
    service: SERVICE,
    fetchImpl,
  })

  assert.equal(status, 'unchanged')
  assert.equal(calls.some((call) => call.method === 'PUT'), false)
})

test('syncCloudflareIngress reports a missing one-click tunnel without reading or writing its configuration', async () => {
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) {
      return { payload: { success: true, result: [] } }
    }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') {
      return {
        payload: {
          success: true,
          result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }],
        },
      }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      assert.equal(query.get('name'), 'easydsh-dsh.example.com')
      return { payload: { success: true, result: [] } }
    }
    return undefined
  })

  const status = await syncCloudflareIngress({
    token: 'sync-test-token',
    hostname: HOST,
    service: SERVICE,
    fetchImpl,
  })

  assert.equal(status, 'missing')
  assert.equal(calls.some((call) => call.pathname.endsWith('/configurations')), false)
  assert.equal(calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
})

test('createCloudflareClient cancels an in-flight request when its outer signal aborts', async () => {
  const controller = new AbortController()
  let fetches = 0
  let seenSignal
  let enteredResolve
  const entered = new Promise((resolve) => { enteredResolve = resolve })
  const api = createCloudflareClient({
    token: 'sync-test-token',
    signal: controller.signal,
    fetchImpl: async (_url, init) => {
      fetches += 1
      seenSignal = init.signal
      enteredResolve()
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')))
      })
    },
  })

  const pending = api.request('GET', '/zones')
  await entered
  controller.abort()
  await assert.rejects(pending, (error) => error instanceof CloudflareApiError && error.code === 'aborted')
  assert.equal(seenSignal.aborted, true)
  assert.equal(fetches, 1)
})

test('syncCloudflareIngress stops at the overall deadline and aborts the in-flight request', async () => {
  let seenSignal
  const fetchImpl = async (_url, init) => {
    seenSignal = init.signal
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')))
    })
  }
  const startedAt = Date.now()

  await assert.rejects(
    syncCloudflareIngress({
      token: 'sync-test-token',
      hostname: HOST,
      service: SERVICE,
      fetchImpl,
      signal: AbortSignal.timeout(20),
    }),
    (error) => error instanceof CloudflareApiError && error.code === 'timeout',
  )

  assert.equal(seenSignal.aborted, true)
  assert.ok(Date.now() - startedAt < 2000, 'the overall deadline must cancel the in-flight request promptly')
})

test('an outer abort signal interrupts retry backoff instead of waiting for the next attempt', async () => {
  const controller = new AbortController()
  let fetches = 0
  const api = createCloudflareClient({
    token: 'sync-test-token',
    signal: controller.signal,
    fetchImpl: async () => {
      fetches += 1
      return {
        ok: false,
        status: 503,
        headers: new Headers({ 'retry-after': '30' }),
        async json() { return { success: false } },
      }
    },
  })
  const startedAt = Date.now()
  const pending = api.request('GET', '/zones')
  setTimeout(() => controller.abort(), 20)

  await assert.rejects(pending, (error) => error instanceof CloudflareApiError && error.code === 'aborted')
  assert.equal(fetches, 1)
  assert.ok(Date.now() - startedAt < 2000, 'retry backoff must end when the outer signal aborts')
})
