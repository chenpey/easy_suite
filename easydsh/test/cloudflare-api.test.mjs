import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createCloudflareClient,
  CloudflareApiError,
  normalizeCloudflareApiToken,
  provisionCloudflare,
  cleanupCloudflare,
  syncCloudflareIngress,
  withPublishedApplication,
} from '../src/cloudflare.js'

const HOST = 'dsh.example.com'
const SERVICE = 'http://127.0.0.1:3080'

function makeFetch(handler) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = init.method ?? 'GET'
    const call = {
      method,
      pathname: parsed.pathname.replace(/^\/client\/v4/, ''),
      query: parsed.searchParams,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      headers: init.headers,
      redirect: init.redirect,
    }
    calls.push(call)
    let out = await handler(call, calls)
    if (out === undefined) throw new Error(`unexpected request: ${method} ${call.pathname}${parsed.search}`)
    // Mirror Cloudflare's server-side name filter: the plugin probes both the
    // current and legacy shared-tunnel names on every resolution.
    if (method === 'GET' && call.pathname === '/accounts/acct-1/cfd_tunnel' && Array.isArray(out.payload?.result)) {
      const wanted = call.query.get('name')
      out = { ...out, payload: { ...out.payload, result: out.payload.result.filter((tunnel) => tunnel?.name === wanted) } }
    }
    return {
      ok: (out.status ?? 200) >= 200 && (out.status ?? 200) < 300,
      status: out.status ?? 200,
      async json() { return out.payload },
    }
  }
  return { fetchImpl, calls }
}

const verify = () => ({ status: 200, payload: { success: true, result: { id: 'token', status: 'active' } } })
const activeZone = () => ({ payload: { success: true, result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] } })

test('provisionCloudflare creates the Access app, tunnel, ingress and DNS from one token', async () => {
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query, body }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/user') return { payload: { success: true, result: { email: 'owner@example.com' } } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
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
      assert.equal(['easydsh', 'dsh-remote'].includes(query.get('name')), true)
      return { payload: { success: true, result: [] } }
    }
    if (method === 'POST' && pathname === '/accounts/acct-1/cfd_tunnel') {
      assert.deepEqual(body, { name: 'easydsh', config_src: 'cloudflare' })
      return { status: 201, payload: { success: true, result: { id: 'tunnel-1', name: 'easydsh' } } }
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
  assert.equal(result.accessAppManaged, true)
  assert.equal(result.tunnelCreated, true)
  assert.equal(result.dnsRecordCreated, true)
  assert.equal(result.ownerEmail, 'owner@example.com')
  assert.equal(calls.every((call) => call.headers.authorization === 'Bearer secret-token'), true)
})

test('provisionCloudflare reuses existing resources and keeps other ingress rules', async () => {
  const scenario = makeFetch(({ method, pathname, query, body }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') {
      return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
      return { payload: { success: true, result: [{ id: 'app-existing', name: `EasyDSH ${HOST}`, aud: 'aud-existing', type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-existing/policies') {
      return { payload: { success: true, result: [{
        id: 'policy-existing', name: 'EasyDSH allow', decision: 'allow',
        include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [],
      }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      return { payload: { success: true, result: [{ id: 'tunnel-existing', name: body?.name ?? 'easydsh', config_src: 'cloudflare' }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-existing/token') {
      return { payload: { success: true, result: 'existing-token' } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-existing/configurations') {
      return { payload: { success: true, result: { config: {
        'warp-routing': { enabled: true },
        ingress: [
          { hostname: 'other.example.com', service: 'http://127.0.0.1:9999', originRequest: { connectTimeout: 10 } },
          { hostname: HOST, service: 'http://127.0.0.1:3080', originRequest: { keepAliveTimeout: 90 } },
          { service: 'http_status:404' },
        ],
      } } } }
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

  const result = await provisionCloudflare({ token: 'secret-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: scenario.fetchImpl, })

  assert.equal(result.audience, 'aud-existing')
  assert.equal(result.tunnelId, 'tunnel-existing')
  assert.equal(result.accessAppCreated, false)
  assert.equal(result.tunnelCreated, false)
  assert.equal(result.dnsRecordCreated, false)
  assert.equal(result.dnsRecordUpdated, true)
  assert.equal(result.accessAppReused, true)
  assert.equal(result.accessAppManaged, true)
  assert.equal(result.accessPoliciesUnchanged, true)
  assert.equal(scenario.calls.some((call) => call.method === 'POST'), false)
  assert.equal(scenario.calls.some((call) => call.pathname === '/user'), false)
  const put = scenario.calls.find((call) => call.method === 'PUT')
  assert.ok(put, 'expected the ingress PUT to preserve other rules and options')
  assert.equal(put.body.config.ingress.some((rule) => rule.hostname === HOST && rule.service === SERVICE), true)
  assert.equal(scenario.calls.find((call) => call.method === 'PATCH').body.proxied, true)
})

test('a conflicting DNS record stops the run before any Cloudflare write', async () => {
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') {
      return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return { payload: { success: true, result: [] } }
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

test('a DNS record created before ingress write is re-read after PUT and stops before any DNS write', async () => {
  let dnsReads = 0
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/user') return { payload: { success: true, result: { email: 'owner@example.com' } } }
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') return { status: 201, payload: { success: true, result: { id: 'app-1', aud: 'aud-1', domain: HOST } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return { payload: { success: true, result: [] } }
    if (method === 'POST' && pathname === '/accounts/acct-1/cfd_tunnel') return { status: 201, payload: { success: true, result: { id: 'tunnel-1', name: 'easydsh' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/token') return { payload: { success: true, result: 'tunnel-token' } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: { config: null } } }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: {} } }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') {
      dnsReads += 1
      if (dnsReads === 1) return { payload: { success: true, result: [] } }
      return { payload: { success: true, result: [{ id: 'dns-added', name: HOST, type: 'CNAME', content: 'elsewhere.example.net', proxied: true }] } }
    }
    return undefined
  })
  await assert.rejects(
    provisionCloudflare({ token: 'secret-token', hostname: HOST, service: SERVICE, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'dns-conflict',
  )
  const dnsReadIndices = calls
    .map((call, index) => ({ call, index }))
    .filter(({ call }) => call.method === 'GET' && call.pathname === '/zones/zone-1/dns_records')
    .map(({ index }) => index)
  const putIndex = calls.findIndex((call) => call.method === 'PUT' && call.pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations')
  assert.equal(dnsReadIndices.length, 2)
  assert.ok(putIndex > dnsReadIndices[0] && putIndex < dnsReadIndices[1], 'the ingress PUT happens between the two DNS reads')
  assert.equal(calls.some((call) => call.pathname.startsWith('/zones/zone-1/dns_records') && call.method !== 'GET'), false)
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

test('withPublishedApplication keeps other rules and inserts the target before wildcards', () => {
  const current = {
    'warp-routing': { enabled: false },
    ingress: [
      { hostname: HOST, path: '^/api', service: 'http://127.0.0.1:9000' },
      { hostname: 'DSH.Example.com', service: 'http://127.0.0.1:1111', originRequest: { httpHostHeader: 'x' } },
      { hostname: '*.example.com', service: 'http://127.0.0.1:2222' },
      { service: 'http_status:404' },
    ],
  }
  const next = withPublishedApplication(current, HOST, SERVICE)
  assert.deepEqual(next['warp-routing'], { enabled: false })
  assert.deepEqual(next.ingress, [
    { hostname: HOST, path: '^/api', service: 'http://127.0.0.1:9000' },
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

  let pages = 0
  const over = createCloudflareClient({
    token: 'page-token',
    fetchImpl: async () => {
      pages += 1
      return { ok: true, status: 200, async json() { return { success: true, result: makePage(0, 100) } } }
    },
  })
  await assert.rejects(over.listZones(), (error) => error instanceof CloudflareApiError && error.code === 'pagination-truncated')
  assert.equal(pages, 20)
})

test('GET requests retry transient 429/5xx responses a bounded number of times without retrying writes', async () => {
  let attempts = 0
  const api = createCloudflareClient({
    token: 'retry-token',
    fetchImpl: async () => {
      attempts += 1
      if (attempts === 1) {
        return { ok: false, status: 429, async json() { return { success: false } } }
      }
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

test('network failures surface as CloudflareApiError without leaking the token', async () => {
  const token = 'offline-network-test-token'
  const api = createCloudflareClient({
    token,
    fetchImpl: async () => {
      throw new Error('offline')
    },
  })
  await assert.rejects(api.request('GET', '/zones'), (error) => {
    assert.ok(error instanceof CloudflareApiError)
    assert.equal(error.code, 'network')
    assert.equal(error.message.includes(token), false)
    return true
  })
})

test('resolveZone prefers the active zone and rejects ambiguous or inactive zones', async () => {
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

test('API token validation rejects unusable tokens before fetch and never echoes the token', () => {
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
    [`Bearer ${userToken}`, 'invalid-token-format', /格式不正确/],
    [`cfat_${'A'.repeat(40)}01234567`, 'unsupported-token-type', /User API Token/],
    [`cfoat_${'A'.repeat(40)}01234567`, 'unsupported-token-type', /Wrangler OAuth Token/],
    [`CFK_${'A'.repeat(40)}01234567`, 'unsupported-token-type', /Global API Key/],
  ]
  for (const [token, code, message] of cases) {
    assert.throws(
      () => createCloudflareClient({ token, fetchImpl }),
      (error) => error instanceof CloudflareApiError && error.code === code && message.test(error.message) && !error.message.includes(token),
      token.slice(0, 5),
    )
  }
  for (const raw of [null, undefined, '', '   ']) {
    assert.throws(
      () => normalizeCloudflareApiToken(raw),
      (error) => error instanceof CloudflareApiError && error.code === 'missing-token',
      String(raw),
    )
  }
  for (const raw of ['\u200B\uFEFF', '\u061C']) {
    assert.throws(
      () => normalizeCloudflareApiToken(raw),
      (error) => error instanceof CloudflareApiError && error.code === 'invalid-token-format' && /不可见字符/.test(error.message),
    )
  }
  assert.equal(called, false)
})

test('API token normalization strips invisible copy artifacts before building the Authorization header', async () => {
  const tokenBody = 'A'.repeat(40)
  const pasted = `\u061C${tokenBody.slice(0, 8)}\u034F${tokenBody.slice(8, 16)}\u180E${tokenBody.slice(16, 24)}\u200B${tokenBody.slice(24, 32)}\u202E${tokenBody.slice(32)}\uFEFF`
  const { fetchImpl, calls } = makeFetch(({ method, pathname }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    return undefined
  })
  assert.equal(normalizeCloudflareApiToken(pasted), tokenBody)
  const result = await createCloudflareClient({ token: pasted, fetchImpl }).verifyToken()
  assert.equal(result.status, 'active')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].headers.authorization, `Bearer ${tokenBody}`)
})

test('reusing an Access application rejects a non-self-hosted app', async () => {
  const { fetchImpl } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/zones') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return { payload: { success: true, result: [{ id: 'app-other', aud: 'aud-x', type: 'ssh', domain: HOST }] } }
    return undefined
  })
  await assert.rejects(
    provisionCloudflare({ token: 'reuse-token', hostname: HOST, service: SERVICE, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'access-app-type-mismatch',
  )
})

test('provisionCloudflare rejects a locally-managed tunnel with the same name', async () => {
  const { fetchImpl } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/zones') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/user') return { payload: { success: true, result: { email: 'owner@example.com' } } }
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') return { status: 201, payload: { success: true, result: { id: 'app-1', aud: 'aud-1', domain: HOST } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return { payload: { success: true, result: [{ id: 'tunnel-local', name: 'easydsh', config_src: 'local' }] } }
    return undefined
  })
  await assert.rejects(
    provisionCloudflare({ token: 'secret-token', hostname: HOST, service: SERVICE, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'tunnel-config-source-mismatch',
  )
})

test('provisionCloudflare only claims a reused Access app by recorded id or legacy signature', async () => {
  const scenario = (managedAccessAppId) => makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
      return { payload: { success: true, result: [{ id: 'app-ext', name: 'Custom Access', aud: 'aud-ext', type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-ext/policies') {
      return { payload: { success: true, result: [{ id: 'policy-ext', name: 'Custom allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [] }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return { payload: { success: true, result: [{ id: 'tunnel-1', name: 'easydsh', config_src: 'cloudflare' }] } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/token') return { payload: { success: true, result: 'tunnel-token' } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: { config: null } } }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: {} } }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') return { payload: { success: true, result: [] } }
    if (method === 'POST' && pathname === '/zones/zone-1/dns_records') return { status: 201, payload: { success: true, result: { id: 'dns-1' } } }
    return undefined
  })
  const external = scenario()
  const reused = await provisionCloudflare({ token: 'reuse-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: external.fetchImpl })
  assert.equal(reused.accessAppReused, true)
  assert.equal(reused.accessAppManaged, false)
  const recorded = scenario()
  const claimed = await provisionCloudflare({ token: 'reuse-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], managedAccessAppId: 'app-ext', fetchImpl: recorded.fetchImpl })
  assert.equal(claimed.accessAppReused, true)
  assert.equal(claimed.accessAppManaged, true)
})

test('provisionCloudflare does not claim a same-name app whose policy is not managed', async () => {
  const { fetchImpl } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
      return { payload: { success: true, result: [{ id: 'app-same-name', name: `EasyDSH ${HOST}`, aud: 'aud-ext', type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-same-name/policies') {
      return { payload: { success: true, result: [{ id: 'policy-custom', name: 'My custom allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [] }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return { payload: { success: true, result: [{ id: 'tunnel-1', name: 'easydsh', config_src: 'cloudflare' }] } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/token') return { payload: { success: true, result: 'tunnel-token' } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: { config: null } } }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: {} } }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') return { payload: { success: true, result: [] } }
    if (method === 'POST' && pathname === '/zones/zone-1/dns_records') return { status: 201, payload: { success: true, result: { id: 'dns-1' } } }
    return undefined
  })
  const result = await provisionCloudflare({ token: 'reuse-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl })
  assert.equal(result.accessAppReused, true)
  assert.equal(result.accessPoliciesUnchanged, true)
  assert.equal(result.accessAppManaged, false)
})

test('provisionCloudflare reuses a shared Access app whose allow policy has null require/exclude and matching include', async () => {
  const scenario = makeProvisionAccessFetch({
    accessApps: [{
      id: 'app-shared-null', name: 'Shared App', aud: 'aud-shared-null', type: 'self_hosted', domain: HOST,
      destinations: [{ type: 'public', uri: `https://${HOST}/` }, { type: 'public', uri: 'https://other.example.com/' }],
    }],
    policiesByApp: {
      'app-shared-null': [{
        id: 'policy-shared-null', name: 'Custom allow', decision: 'allow',
        include: [{ email: { email: 'alice@example.com' } }], exclude: null, require: null,
        precedence: 1, approval_required: true,
      }],
    },
  })
  const result = await provisionCloudflare({ token: 'null-list-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: scenario.fetchImpl })
  assert.equal(result.accessAppReused, true)
  assert.equal(result.accessAppManaged, false)
  assert.equal(result.accessPoliciesUnchanged, true)
  assert.equal(result.accessPoliciesUpdated, false)
  assert.equal(scenario.calls.some((call) => call.method === 'PUT' && call.pathname.includes('/policies')), false)
  assert.equal(scenario.calls.some((call) => call.method === 'POST' && call.pathname === '/accounts/acct-1/access/apps'), false)
})

function makeCleanupAccessFetch({ apps, policiesByApp = {}, onRequest } = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = init.method ?? 'GET'
    const pathname = parsed.pathname.replace(/^\/client\/v4/, '')
    calls.push({ method, pathname })
    if (typeof onRequest === 'function') onRequest(method, pathname, init, calls)
    const send = (result, status = 200) => ({ ok: status >= 200 && status < 300, status, async json() { return { success: true, result } } })
    if (method === 'GET' && pathname === '/zones') return send(parsed.searchParams.get('name') === 'example.com' ? [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] : [])
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return send([])
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') return send([])
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return send(apps)
    const policy = /^\/accounts\/acct-1\/access\/apps\/([^/]+)\/policies$/.exec(pathname)
    if (method === 'GET' && policy !== null) {
      const entry = policiesByApp[decodeURIComponent(policy[1])]
      if (entry?.status !== undefined) return send(undefined, entry.status)
      return send(entry ?? [])
    }
    if (method === 'DELETE' && pathname.startsWith('/accounts/acct-1/access/apps/')) return send({ id: 'deleted' })
    throw new Error(`unexpected ${method} ${pathname}`)
  }
  return { fetchImpl, calls }
}

test('cleanupCloudflare rethrows an abort before the first cloud mutation even after tunnel lookup', async () => {
  const controller = new AbortController()
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = init.method ?? 'GET'
    const pathname = parsed.pathname.replace(/^\/client\/v4/, '')
    calls.push({ method, pathname })
    const send = (payload) => ({ ok: true, status: 200, async json() { return payload } })
    if (method === 'GET' && pathname === '/zones') return send(activeZone().payload)
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return send({ success: true, result: [{ id: 'tunnel-1', name: 'easydsh', config_src: 'cloudflare' }] })
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      controller.abort()
      return send({ success: true, result: { config: { ingress: [{ hostname: HOST, service: SERVICE }] } } })
    }
    throw new Error(`unexpected ${method} ${pathname}`)
  }
  await assert.rejects(
    cleanupCloudflare({ token: 'api-token-test', hostname: HOST, managedAccessAppId: 'app-1', signal: controller.signal, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'aborted',
  )
  assert.equal(calls.some((call) => ['PUT', 'POST', 'PATCH', 'DELETE'].includes(call.method)), false)
})

test('cleanupCloudflare skips multi-destination Access apps even when the recorded id matches', async () => {
  const { fetchImpl, calls } = makeCleanupAccessFetch({
    apps: [{
      id: 'app-1',
      name: `EasyDSH ${HOST}`,
      type: 'self_hosted',
      destinations: [
        { type: 'public', uri: `https://${HOST}/` },
        { type: 'public', uri: 'https://other.example.com/' },
      ],
    }],
  })
  const result = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: 'app-1', fetchImpl })
  assert.equal(result.accessAppSkipped, 'multi-destination')
  assert.equal(result.accessAppDeleted, false)
  assert.equal(result.errors.length, 0)
  assert.equal(result.cloudMutationStarted, false)
  assert.equal(calls.some((call) => call.method === 'DELETE'), false)
})

test('cleanupCloudflare skips sub-path and conflicting destination shapes', async () => {
  for (const [app, reason] of [
    [{ id: 'app-1', type: 'self_hosted', name: `EasyDSH ${HOST}`, destinations: [{ type: 'public', uri: `https://${HOST}/admin` }] }, 'multi-destination'],
    [{ id: 'app-1', type: 'self_hosted', name: `EasyDSH ${HOST}`, domain: 'other.example.com', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }, 'ambiguous-destinations'],
    [{ id: 'app-1', type: 'self_hosted', name: `EasyDSH ${HOST}`, domain: HOST, destinations: [{ type: 'public', uri: 'https://other.example.com/' }] }, 'ambiguous-destinations'],
    [{ id: 'app-1', type: 'self_hosted', name: `EasyDSH ${HOST}`, domain: HOST, destinations: 'broken' }, 'ambiguous-destinations'],
  ]) {
    const { fetchImpl, calls } = makeCleanupAccessFetch({ apps: [app] })
    const result = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: 'app-1', fetchImpl })
    assert.equal(result.accessAppSkipped, reason)
    assert.equal(result.accessAppDeleted, false)
    assert.equal(calls.some((call) => call.method === 'DELETE' && call.pathname.includes('/access/apps/')), false)
  }
})

test('cleanupCloudflare skips multiple candidate apps for the same hostname', async () => {
  const { fetchImpl, calls } = makeCleanupAccessFetch({
    apps: [
      { id: 'app-1', type: 'self_hosted', name: `EasyDSH ${HOST}`, domain: HOST },
      { id: 'app-2', type: 'self_hosted', name: `EasyDSH ${HOST}`, domain: HOST },
    ],
  })
  const result = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: 'app-1', fetchImpl })
  assert.equal(result.accessAppSkipped, 'ambiguous-destinations')
  assert.equal(result.accessAppDeleted, false)
  assert.equal(calls.some((call) => call.method === 'DELETE'), false)
})

test('cleanupCloudflare skips external single-host Access apps without ownership proof', async () => {
  const external = makeCleanupAccessFetch({ apps: [{ id: 'app-ext', name: 'Custom App', type: 'self_hosted', domain: HOST }] })
  const skipped = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: '', fetchImpl: external.fetchImpl })
  assert.equal(skipped.accessAppSkipped, 'not-managed')
  assert.equal(skipped.accessAppDeleted, false)
  assert.equal(external.calls.some((call) => call.method === 'DELETE'), false)
  assert.equal(external.calls.some((call) => call.pathname.endsWith('/policies')), false)
  const mismatch = makeCleanupAccessFetch({ apps: [{ id: 'app-other', name: `EasyDSH ${HOST}`, type: 'self_hosted', domain: HOST }] })
  const rejected = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: 'app-recorded', fetchImpl: mismatch.fetchImpl })
  assert.equal(rejected.accessAppSkipped, 'not-managed')
  assert.equal(mismatch.calls.some((call) => call.method === 'DELETE'), false)
})

test('cleanupCloudflare deletes plugin-created apps and legacy signature apps with a managed Allow policy', async () => {
  const recorded = makeCleanupAccessFetch({ apps: [{ id: 'app-1', type: 'self_hosted', name: `EasyDSH ${HOST}`, domain: HOST }] })
  const deleted = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: 'app-1', fetchImpl: recorded.fetchImpl })
  assert.equal(deleted.accessAppDeleted, true)
  assert.equal(deleted.cloudMutationStarted, true)
  assert.equal(deleted.accessAppSkipped, undefined)
  assert.equal(recorded.calls.some((call) => call.method === 'DELETE' && call.pathname === '/accounts/acct-1/access/apps/app-1'), true)
  const legacyApp = { id: 'app-legacy', name: `EasyDSH ${HOST}`, type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }
  const legacy = makeCleanupAccessFetch({
    apps: [legacyApp],
    policiesByApp: { 'app-legacy': [{ id: 'p1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }] },
  })
  const legacyDeleted = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: '', fetchImpl: legacy.fetchImpl })
  assert.equal(legacyDeleted.accessAppDeleted, true)
  assert.equal(legacyDeleted.accessAppSkipped, undefined)
  assert.equal(legacy.calls.some((call) => call.method === 'DELETE' && call.pathname === '/accounts/acct-1/access/apps/app-legacy'), true)
  const unmanagedPolicy = makeCleanupAccessFetch({
    apps: [legacyApp],
    policiesByApp: { 'app-legacy': [{ id: 'p1', name: 'Custom allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }] },
  })
  const policySkipped = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: '', fetchImpl: unmanagedPolicy.fetchImpl })
  assert.equal(policySkipped.accessAppSkipped, 'not-managed')
  assert.equal(policySkipped.accessAppDeleted, false)
  assert.equal(unmanagedPolicy.calls.some((call) => call.method === 'DELETE'), false)
})

test('syncCloudflareIngress updates a stale service and keeps every other ingress rule and option', async () => {
  const current = {
    'warp-routing': { enabled: true },
    ingress: [
      { hostname: HOST, path: '^/api', service: 'http://127.0.0.1:9000' },
      { hostname: 'other.example.com', service: 'http://127.0.0.1:9999', originRequest: { connectTimeout: 10 } },
      { hostname: HOST, service: 'http://127.0.0.1:57640', originRequest: { keepAliveTimeout: 90, httpHostHeader: HOST } },
      { service: 'http_status:404', originRequest: { disableChunkedEncoding: true } },
    ],
  }
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      assert.equal(['easydsh', 'dsh-remote'].includes(query.get('name')), true)
      assert.equal(query.get('is_deleted'), 'false')
      return { payload: { success: true, result: [{ id: 'tunnel-1', name: 'easydsh', config_src: 'cloudflare' }] } }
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
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      return { payload: { success: true, result: [{ id: 'tunnel-1', name: 'easydsh', config_src: 'cloudflare' }] } }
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

  const status = await syncCloudflareIngress({ token: 'sync-test-token', hostname: HOST, service: SERVICE, fetchImpl })
  assert.equal(status, 'unchanged')
  assert.equal(calls.some((call) => call.method === 'PUT'), false)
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

test('cleanupCloudflare reports a policy read failure as not-managed-or-ambiguous without deleting', async () => {
  const app = { id: 'app-legacy', name: `EasyDSH ${HOST}`, type: 'self_hosted', domain: HOST }
  const { fetchImpl, calls } = makeCleanupAccessFetch({ apps: [app], policiesByApp: { 'app-legacy': { status: 500 } } })
  const result = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: '', fetchImpl })
  assert.equal(result.accessAppSkipped, 'not-managed-or-ambiguous')
  assert.equal(result.accessAppDeleted, false)
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0], /Access 应用策略/)
  assert.equal(result.cloudMutationStarted, false)
  assert.equal(calls.some((call) => call.method === 'DELETE'), false)
})

function makeProvisionAccessFetch({ accessApps = [], policiesByApp = {} } = {}) {
  return makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/user') return { payload: { success: true, result: { email: 'owner@example.com' } } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return { payload: { success: true, result: accessApps } }
    const policyMatch = /^\/accounts\/acct-1\/access\/apps\/([^/]+)\/policies$/.exec(pathname)
    if (method === 'GET' && policyMatch !== null) {
      return { payload: { success: true, result: policiesByApp[decodeURIComponent(policyMatch[1])] ?? [] } }
    }
    if (method === 'PUT' && policyMatch !== null) return { payload: { success: true, result: {} } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return { payload: { success: true, result: [] } }
    if (method === 'POST' && pathname === '/accounts/acct-1/cfd_tunnel') return { status: 201, payload: { success: true, result: { id: 'tunnel-1', name: 'easydsh' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/token') return { payload: { success: true, result: 'reuse-tunnel-token' } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: { config: null } } }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: {} } }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') return { payload: { success: true, result: [] } }
    if (method === 'POST' && pathname === '/zones/zone-1/dns_records') return { status: 201, payload: { success: true, result: { id: 'dns-1' } } }
    return undefined
  })
}

test('provisionCloudflare rejects shared or multi-destination Access apps whose policy differs', async () => {
  const managedPolicy = { id: 'policy-shared', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [], precedence: 1 }
  const shapes = [
    { destinations: [{ type: 'public', uri: `https://${HOST}/` }, { type: 'public', uri: 'https://other.example.com/' }] },
    { domain: HOST, destinations: [{ type: 'public', uri: `https://${HOST}/` }, { type: 'public', uri: 'https://other.example.com/' }] },
  ]
  for (const shape of shapes) {
    const scenario = makeProvisionAccessFetch({
      accessApps: [{ id: 'app-shared', name: `EasyDSH ${HOST}`, aud: 'aud-shared', type: 'self_hosted', ...shape }],
      policiesByApp: { 'app-shared': [managedPolicy] },
    })
    await assert.rejects(
      provisionCloudflare({ token: 'shared-app-token', hostname: HOST, service: SERVICE, identities: ['bob@example.com'], managedAccessAppId: 'app-shared', fetchImpl: scenario.fetchImpl }),
      (error) => error instanceof CloudflareApiError && error.code === 'access-policy-mismatch',
    )
    assert.equal(scenario.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
    assert.equal(scenario.calls.some((call) => call.pathname.endsWith('/policies') && call.method !== 'GET'), false)
  }
})

test('provisionCloudflare reuses a shared-destination Access app when its policy already matches without claiming it', async () => {
  const scenario = makeProvisionAccessFetch({
    accessApps: [{
      id: 'app-shared', name: 'Shared App', aud: 'aud-shared', type: 'self_hosted', domain: HOST,
      destinations: [{ type: 'public', uri: `https://${HOST}/` }, { type: 'public', uri: 'https://other.example.com/' }],
    }],
    policiesByApp: {
      'app-shared': [{
        id: 'policy-shared', name: 'EasyDSH allow', decision: 'allow',
        include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [], precedence: 1,
        created_at: '2024-01-01T00:00:00Z', updated_at: '2024-01-01T00:00:00Z',
      }],
    },
  })
  const result = await provisionCloudflare({ token: 'shared-reuse-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], managedAccessAppId: 'app-shared', fetchImpl: scenario.fetchImpl })
  assert.equal(result.accessAppReused, true)
  assert.equal(result.accessAppManaged, false)
  assert.equal(result.accessPoliciesUnchanged, true)
  assert.equal(result.accessPoliciesUpdated, false)
  assert.equal(scenario.calls.some((call) => call.method === 'PUT' && call.pathname.includes('/policies')), false)
  assert.equal(scenario.calls.some((call) => call.method === 'GET' && call.pathname.endsWith('/policies')), true)
  assert.equal(scenario.calls.some((call) => call.method === 'POST' && call.pathname === '/accounts/acct-1/cfd_tunnel'), true)
})

test('provisionCloudflare rejects a sub-path Access app whose policy differs', async () => {
  const policy = { id: 'p1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [] }
  const shapes = [
    { destinations: [{ type: 'public', uri: `https://${HOST}/admin` }] },
    { destinations: [{ type: 'public', uri: `${HOST}/admin/*` }] },
    { domain: `${HOST}/admin/*` },
  ]
  for (const shape of shapes) {
    const scenario = makeProvisionAccessFetch({
      accessApps: [{ id: 'app-sub', name: `EasyDSH ${HOST}`, aud: 'aud-sub', type: 'self_hosted', ...shape }],
      policiesByApp: { 'app-sub': [policy] },
    })
    await assert.rejects(
      provisionCloudflare({ token: 'subpath-token', hostname: HOST, service: SERVICE, identities: ['bob@example.com'], managedAccessAppId: 'app-sub', fetchImpl: scenario.fetchImpl }),
      (error) => error instanceof CloudflareApiError && error.code === 'access-policy-mismatch',
    )
    assert.equal(scenario.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
  }
})

test('provisionCloudflare fails closed when multiple Access apps target the hostname', async () => {
  const scenario = makeProvisionAccessFetch({
    accessApps: [
      { id: 'app-1', name: 'One', aud: 'aud-1', type: 'self_hosted', domain: HOST },
      { id: 'app-2', name: 'Two', aud: 'aud-2', type: 'self_hosted', domain: `${HOST}/admin/*` },
    ],
  })
  await assert.rejects(
    provisionCloudflare({ token: 'ambiguous-app-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], managedAccessAppId: 'app-1', fetchImpl: scenario.fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'access-policy-mismatch',
  )
  assert.equal(scenario.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
  assert.equal(scenario.calls.some((call) => call.pathname.endsWith('/policies')), false)
  assert.equal(scenario.calls.some((call) => call.pathname === '/accounts/acct-1/cfd_tunnel'), false)
})

test('cleanupCloudflare skips legacy Access apps whose policy has extra or malformed attributes', async () => {
  const app = { id: 'app-legacy', name: `EasyDSH ${HOST}`, type: 'self_hosted', domain: HOST }
  const base = { id: 'p1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }
  const variants = [
    { ...base, approval_required: true },
    { ...base, session_duration: '24h' },
    { ...base, isolation_required: true },
    { ...base, require: 'owner@example.com' },
    { ...base, exclude: 'owner@example.com' },
    { ...base, require: {} },
    { ...base, reusable: 'yes' },
    { ...base, include: [{ email: { email: 'owner@example.com' }, require: [] }] },
    { ...base, include: [] },
  ]
  for (const policy of variants) {
    const scenario = makeCleanupAccessFetch({ apps: [app], policiesByApp: { 'app-legacy': [policy] } })
    const result = await cleanupCloudflare({ token: 'policy-harden-token', hostname: HOST, managedAccessAppId: '', fetchImpl: scenario.fetchImpl })
    assert.equal(result.accessAppDeleted, false)
    assert.equal(result.accessAppSkipped, 'not-managed')
    assert.equal(scenario.calls.some((call) => call.method === 'DELETE'), false)
  }
})

test('provisionCloudflare does not update a recorded Access app with extra or malformed policy attributes', async () => {
  const base = { id: 'p1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [] }
  const variants = [
    { ...base, approval_required: true },
    { ...base, session_duration: '24h' },
    { ...base, require: 'alice@example.com' },
    { ...base, exclude: {} },
  ]
  for (const policy of variants) {
    const scenario = makeProvisionAccessFetch({
      accessApps: [{ id: 'app-recorded', name: `EasyDSH ${HOST}`, aud: 'aud-recorded', type: 'self_hosted', domain: HOST }],
      policiesByApp: { 'app-recorded': [policy] },
    })
    await assert.rejects(
      provisionCloudflare({ token: 'recorded-policy-token', hostname: HOST, service: SERVICE, identities: ['bob@example.com'], managedAccessAppId: 'app-recorded', fetchImpl: scenario.fetchImpl }),
      (error) => error instanceof CloudflareApiError && error.code === 'access-policy-mismatch',
    )
    assert.equal(scenario.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
  }
})

test('cleanupCloudflare treats scheme-less sub-path destinations as multi-destination and ambiguous', async () => {
  const cases = [
    { apps: [{ id: 'app-1', name: `EasyDSH ${HOST}`, type: 'self_hosted', domain: `${HOST}/admin/*` }], expected: 'multi-destination' },
    { apps: [{ id: 'app-1', name: `EasyDSH ${HOST}`, type: 'self_hosted', destinations: [{ type: 'public', uri: `${HOST}/admin` }] }], expected: 'multi-destination' },
    {
      apps: [
        { id: 'app-1', name: `EasyDSH ${HOST}`, type: 'self_hosted', domain: `${HOST}/admin/*` },
        { id: 'app-2', name: `EasyDSH ${HOST}`, type: 'self_hosted', domain: HOST },
      ],
      expected: 'ambiguous-destinations',
    },
  ]
  for (const { apps, expected } of cases) {
    const { fetchImpl, calls } = makeCleanupAccessFetch({ apps })
    const result = await cleanupCloudflare({ token: 'scheme-less-token', hostname: HOST, managedAccessAppId: 'app-1', fetchImpl })
    assert.equal(result.accessAppSkipped, expected)
    assert.equal(result.accessAppDeleted, false)
    assert.equal(calls.some((call) => call.method === 'DELETE'), false)
  }
  const root = makeCleanupAccessFetch({ apps: [{ id: 'app-root', name: `EasyDSH ${HOST}`, type: 'self_hosted', destinations: [{ type: 'public', uri: `${HOST}/` }] }] })
  const deleted = await cleanupCloudflare({ token: 'scheme-less-token', hostname: HOST, managedAccessAppId: 'app-root', fetchImpl: root.fetchImpl })
  assert.equal(deleted.accessAppDeleted, true)
})

test('resolveZone paginates zone search results and finds an active zone on a later page', async () => {
  const seen = []
  const fetchImpl = async (url) => {
    const parsed = new URL(url)
    const name = parsed.searchParams.get('name')
    const page = Number(parsed.searchParams.get('page'))
    seen.push({ name, page, perPage: parsed.searchParams.get('per_page') })
    if (name === 'example.com') {
      const result = page === 1
        ? [{ id: 'z-pending', name: 'example.com', status: 'pending', account: { id: 'acct-1' } }]
        : [{ id: 'z-active', name: 'example.com', status: 'active', account: { id: 'acct-1' } }]
      return { ok: true, status: 200, async json() { return { success: true, result, result_info: { total_pages: 2 } } } }
    }
    return { ok: true, status: 200, async json() { return { success: true, result: [] } } }
  }
  const resolved = await createCloudflareClient({ token: 'zone-page-token', fetchImpl }).resolveZone(HOST)
  assert.equal(resolved.zoneId, 'z-active')
  const candidatePages = seen.filter((entry) => entry.name === 'example.com')
  assert.equal(candidatePages.length, 2)
  assert.equal(candidatePages[0].perPage, '100')
  assert.equal(candidatePages[0].page, 1)
  assert.equal(candidatePages[1].page, 2)
})

test('resolveZone reports duplicate active zones found across pages as ambiguous', async () => {
  const fetchImpl = async (url) => {
    const parsed = new URL(url)
    const name = parsed.searchParams.get('name')
    if (name === 'example.com') {
      const page = Number(parsed.searchParams.get('page'))
      const result = [page === 1
        ? { id: 'z-active-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }
        : { id: 'z-active-2', name: 'example.com', status: 'active', account: { id: 'acct-2' } }]
      return { ok: true, status: 200, async json() { return { success: true, result, result_info: { total_pages: 2 } } } }
    }
    return { ok: true, status: 200, async json() { return { success: true, result: [] } } }
  }
  await assert.rejects(
    createCloudflareClient({ token: 'zone-page-token', fetchImpl }).resolveZone(HOST),
    (error) => error instanceof CloudflareApiError && error.code === 'zone-ambiguous',
  )
})

test('cleanupCloudflare reports an abort triggered after all zero-mutation probes finish', async () => {
  const controller = new AbortController()
  const { fetchImpl, calls } = makeCleanupAccessFetch({
    apps: [],
    onRequest(method, pathname) {
      if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') controller.abort(new Error('client gone'))
    },
  })
  await assert.rejects(
    cleanupCloudflare({ token: 'cleanup-abort-token', hostname: HOST, managedAccessAppId: 'app-1', signal: controller.signal, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'aborted',
  )
  assert.equal(calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
})

test('Cloudflare API requests refuse HTTP redirects instead of following them', async () => {
  const { fetchImpl, calls } = makeFetch(({ method, pathname }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    return undefined
  })
  const api = createCloudflareClient({ token: 'redirect-token', fetchImpl })
  await api.verifyToken()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].redirect, 'error')
})

test('cleanupCloudflare reports an abort when the zone lookup fails after the client aborted', async () => {
  const controller = new AbortController()
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = init.method ?? 'GET'
    calls.push({ method, pathname: parsed.pathname })
    if (method === 'GET' && parsed.pathname.endsWith('/zones')) {
      controller.abort(new Error('client gone'))
      return { ok: false, status: 500, async json() { return { success: false, errors: [] } } }
    }
    throw new Error(`unexpected ${method} ${parsed.pathname}`)
  }
  await assert.rejects(
    cleanupCloudflare({ token: 'zone-abort-token', hostname: HOST, signal: controller.signal, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'aborted',
  )
  assert.equal(calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
})
