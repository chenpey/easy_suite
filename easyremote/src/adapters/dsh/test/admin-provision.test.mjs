import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanupFromUi, handleApi, provisionFromUi, saveConfig } from '../src/admin.js'
import { CLOUDFLARE_API_TOKEN_REF, TUNNEL_TOKEN_REF } from '../src/config.js'

const HOST = 'dsh.example.com'
const stateDir = await mkdtemp(join(tmpdir(), 'dsh-admin-state-'))
const previousStateHome = process.env.EASYREMOTE_HOME
process.env.EASYREMOTE_HOME = stateDir
after(async () => {
  if (previousStateHome === undefined) delete process.env.EASYREMOTE_HOME
  else process.env.EASYREMOTE_HOME = previousStateHome
  await rm(stateDir, { recursive: true, force: true })
})

function uiConfig(overrides = {}) {
  return {
    enabled: false,
    publicHostname: `https://${HOST}/`,
    teamDomain: '',
    audience: '',
    allowedIdentities: [],
    tunnelMode: 'token',
    tunnelId: '',
    credentialsFile: '',
    cloudflaredPath: '',
    clockSkewSeconds: 30,
    ...overrides,
  }
}

function makeHarness() {
  const credentials = new Map()
  const initial = {
    enabled: false,
    publicHostname: '',
    teamDomain: '',
    audience: '',
    allowedIdentities: [],
    tunnelMode: 'token',
    tunnelId: '',
    credentialsFile: '',
    cloudflaredPath: '',
    clockSkewSeconds: 30,
    credentialRevision: '',
  }
  const mainEntry = {
    options: { id: 'easy-remote', name: 'dsh-easy-remote', config: { ...initial } },
    fiber: { state: 2, config: { ...initial }, effectiveConfig: { ...initial } },
  }
  const connectionEntry = {
    options: { id: 'connection', name: '@deepseek-ai/dsh-client-connection', config: { trustedHosts: [] } },
    fiber: { effectiveConfig: { trustedHosts: [] } },
  }
  const ctx = {
    webServer: { getOrigin: () => 'http://127.0.0.1:3080' },
    configEditor: {
      entries: () => [mainEntry, connectionEntry],
      async edit(entry, change) {
        const next = change(structuredClone(entry.options.config))
        entry.options.config = next
        if (Array.isArray(next.trustedHosts)) {
          entry.fiber.effectiveConfig = { ...entry.fiber.effectiveConfig, trustedHosts: [...next.trustedHosts] }
        }
      },
      async editRow(entry, change) {
        const next = change(structuredClone(entry.options.config))
        entry.options.config = next
        entry.fiber.config = next
        entry.fiber.effectiveConfig = { ...next }
      },
    },
    credentials: {
      async describe(ref) {
        return credentials.has(ref) ? { configured: true, source: 'file' } : { configured: false }
      },
      async resolve(ref) {
        return credentials.has(ref) ? { value: credentials.get(ref), source: 'file' } : undefined
      },
      async set(ref, value) { credentials.set(ref, value) },
      async unset(ref) { credentials.delete(ref) },
    },
  }
  return { ctx, mainEntry, connectionEntry, credentials }
}

function makeFetch(onRequest) {
  return async (url, init = {}) => {
    const parsed = new URL(url)
    const pathname = parsed.pathname.replace(/^\/client\/v4/, '')
    const method = init.method ?? 'GET'
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    if (typeof onRequest === 'function') onRequest(method, pathname, parsed, body, init)
    const send = (result, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      async json() { return { success: true, result } },
    })
    if (method === 'GET' && pathname === '/user/tokens/verify') return send({ status: 'active' })
    if (method === 'GET' && pathname === '/user') return send({ email: 'owner@example.com' })
    if (method === 'GET' && pathname === '/zones') {
      const name = parsed.searchParams.get('name')
      if (name === HOST) return send([])
      if (name === null) {
        return send([{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }])
      }
      if (name === 'example.com') {
        return send([{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }])
      }
      return send([])
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') {
      return send({ auth_domain: 'team.cloudflareaccess.com' })
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return send([])
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') {
      return send({ id: 'app-1', aud: 'aud-1', domain: HOST }, 201)
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return send([])
    if (method === 'POST' && pathname === '/accounts/acct-1/cfd_tunnel') {
      return send({ id: 'tunnel-1', name: body.name }, 201)
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/token') return send('tunnel-token-1')
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      return send({ config: null })
    }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return send({})
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') return send([])
    if (method === 'POST' && pathname === '/zones/zone-1/dns_records') return send({ id: 'dns-1' }, 201)
    throw new Error(`unexpected request: ${method} ${pathname}${parsed.search}`)
  }
}

test('provisionFromUi creates Cloudflare resources then saves the plugin config and both credentials', async () => {
  const h = makeHarness()
  const requests = []
  const result = await provisionFromUi(
    h.ctx,
    { host: '127.0.0.1:3080' },
    { config: uiConfig(), apiToken: 'api-token-test' },
    { fetchImpl: makeFetch((method, pathname, _url, _body, init) => { requests.push({ method, pathname, headers: init.headers }) }) },
  )

  assert.equal(result.ok, true)
  assert.equal(result.config.enabled, true)
  assert.equal(result.config.publicHostname, HOST)
  assert.equal(result.config.teamDomain, 'https://team.cloudflareaccess.com')
  assert.equal(result.config.audience, 'aud-1')
  assert.equal(result.config.tunnelMode, 'token')
  assert.equal(result.hostTrusted, true)
  assert.equal(result.apiTokenConfigured, true)
  assert.equal(result.provision.accessAppCreated, true)
  assert.equal(result.provision.tunnelCreated, true)
  assert.equal(result.provision.dnsRecordCreated, true)
  assert.equal(result.provision.apiTokenSaved, true)
  assert.equal(result.provision.ownerEmail, 'owner@example.com')
  assert.equal(result.provision.accessPoliciesUnchanged, false)
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token-1')
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'api-token-test')
  assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes(HOST), true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true)
  assert.equal(requests.some((entry) => entry.method === 'POST' && entry.pathname === '/accounts/acct-1/access/apps'), true)
  assert.equal(requests.some((entry) => entry.method === 'POST' && entry.pathname === '/zones/zone-1/dns_records'), true)
  assert.equal(requests.every((entry) => entry.headers.authorization === 'Bearer api-token-test'), true)
  assert.equal(requests.some((entry) => entry.pathname.includes('api-token-test')), false)
})

test('provisionFromUi refuses a Cloudflare-origin request before calling any API', async () => {
  const h = makeHarness()
  let called = false
  await assert.rejects(
    provisionFromUi(
      h.ctx,
      { host: HOST, 'cf-ray': 'ray-1' },
      { config: uiConfig(), apiToken: 'api-token-test' },
      { fetchImpl: makeFetch(() => { called = true }) },
    ),
    /正在经 Cloudflare 公网访问/,
  )
  assert.equal(called, false)
  assert.equal(h.credentials.size, 0)
})

test('provisionFromUi requires a token and validates identities before calling the API', async () => {
  const h = makeHarness()
  let called = false
  const fetchImpl = makeFetch(() => { called = true })
  await assert.rejects(
    provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: '' }, { fetchImpl }),
    /请填写 Cloudflare API Token/,
  )
  await assert.rejects(
    provisionFromUi(
      h.ctx,
      { host: '127.0.0.1:3080' },
      { config: uiConfig({ allowedIdentities: ['alice'] }), apiToken: 'api-token-test' },
      { fetchImpl },
    ),
    /allowedIdentities/,
  )
  assert.equal(called, false)
})

test('provisionFromUi can reuse the API token stored in DSH Credentials', async () => {
  const h = makeHarness()
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  const result = await provisionFromUi(
    h.ctx,
    { host: '127.0.0.1:3080' },
    { config: uiConfig(), apiToken: '' },
    { fetchImpl: makeFetch() },
  )
  assert.equal(result.ok, true)
  assert.equal(result.apiTokenConfigured, true)
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'stored-api-token')
})

test('provisionFromUi derives dsh.<zone> when the public hostname is left empty', async () => {
  const h = makeHarness()
  const result = await provisionFromUi(
    h.ctx,
    { host: '127.0.0.1:3080' },
    { config: uiConfig({ publicHostname: '' }), apiToken: 'api-token-test' },
    { fetchImpl: makeFetch() },
  )
  assert.equal(result.ok, true)
  assert.equal(result.config.publicHostname, HOST)
  assert.equal(result.hostTrusted, true)
})

test('the normal save path persists a supplied Cloudflare API Token in DSH Credentials', async () => {
  const h = makeHarness()
  const result = await saveConfig(h.ctx, { host: '127.0.0.1:3080' }, {
    config: uiConfig({
      enabled: true,
      publicHostname: HOST,
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
    }),
    tunnelToken: 'tunnel-token-1',
    apiToken: 'api-token-test',
  })
  assert.equal(result.ok, true)
  assert.equal(result.apiTokenConfigured, true)
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'api-token-test')
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token-1')
})

test('a failed API Token store during normal save is reported as partial after the config was saved', async () => {
  const h = makeHarness()
  const originalSet = h.ctx.credentials.set
  h.ctx.credentials.set = async (ref, value) => {
    if (ref === CLOUDFLARE_API_TOKEN_REF) throw new Error('credentials store unavailable')
    return originalSet(ref, value)
  }
  await assert.rejects(
    saveConfig(h.ctx, { host: '127.0.0.1:3080' }, {
      config: uiConfig({
        enabled: true,
        publicHostname: HOST,
        teamDomain: 'https://team.cloudflareaccess.com',
        audience: 'aud-1',
      }),
      tunnelToken: 'tunnel-token-1',
      apiToken: 'api-token-test',
    }),
    (error) => error.partial === true
      && error.code === 'api-token-save-failed'
      && Array.isArray(error.partialDetails)
      && error.partialDetails.some((item) => item.includes('credentials')),
  )
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true)
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token-1')
  assert.equal(h.credentials.has(CLOUDFLARE_API_TOKEN_REF), false)
})

test('provisionFromUi does not persist an API token that came from the environment', async () => {
  const h = makeHarness()
  const originalDescribe = h.ctx.credentials.describe
  const originalResolve = h.ctx.credentials.resolve
  h.ctx.credentials.describe = async (ref) => {
    if (ref === CLOUDFLARE_API_TOKEN_REF) return { configured: true, source: 'env' }
    return originalDescribe(ref)
  }
  h.ctx.credentials.resolve = async (ref) => {
    if (ref === CLOUDFLARE_API_TOKEN_REF) return { value: 'env-api-token', source: 'env' }
    return originalResolve(ref)
  }
  const result = await provisionFromUi(
    h.ctx,
    { host: '127.0.0.1:3080' },
    { config: uiConfig(), apiToken: '' },
    { fetchImpl: makeFetch() },
  )
  assert.equal(result.ok, true)
  assert.equal(result.apiTokenSource, 'env')
  assert.equal(result.provision.apiTokenSaved, null)
  assert.equal(h.credentials.has(CLOUDFLARE_API_TOKEN_REF), false)
})

test('saveConfig can clear a stored Cloudflare API Token and refuses non-stored sources', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'api-token-test')
  const result = await saveConfig(h.ctx, { host: '127.0.0.1:3080' }, {
    config: uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }),
    clearApiToken: true,
  })
  assert.equal(result.ok, true)
  assert.equal(result.apiTokenConfigured, false)
  assert.equal(h.credentials.has(CLOUDFLARE_API_TOKEN_REF), false)

  const originalDescribe = h.ctx.credentials.describe
  h.ctx.credentials.describe = async (ref) => {
    if (ref === CLOUDFLARE_API_TOKEN_REF) return { configured: true, source: 'env' }
    return originalDescribe(ref)
  }
  await assert.rejects(
    saveConfig(h.ctx, { host: '127.0.0.1:3080' }, {
      config: uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }),
      clearApiToken: true,
    }),
    /api-token-not-stored|才能在这里清除/,
  )
})

test('a save waits for an in-flight provision instead of interleaving with it', async () => {
  const h = makeHarness()
  const baseFetch = makeFetch()
  let releaseGate
  const gate = new Promise((resolve) => { releaseGate = resolve })
  let signalEntered
  const entered = new Promise((resolve) => { signalEntered = resolve })
  let blocked = false
  const gatedFetch = async (url, init = {}) => {
    if (!blocked && (init.method ?? 'GET') === 'GET' && new URL(url).pathname.endsWith('/zones')) {
      blocked = true
      signalEntered()
      await gate
    }
    return baseFetch(url, init)
  }
  const provisioning = provisionFromUi(
    h.ctx,
    { host: '127.0.0.1:3080' },
    { config: uiConfig(), apiToken: 'api-token-test' },
    { fetchImpl: gatedFetch },
  )
  await entered
  let saveFinished = false
  const saving = saveConfig(h.ctx, { host: '127.0.0.1:3080' }, {
    config: uiConfig({ enabled: true, publicHostname: 'other.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }),
    tunnelToken: 'tunnel-token-1',
  }).then((result) => {
    saveFinished = true
    return result
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(saveFinished, false, 'the save must wait until provisioning releases the write lock')
  releaseGate()
  await provisioning
  const saved = await saving
  assert.equal(saved.config.publicHostname, 'other.example.com')
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, 'other.example.com')
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token-1')
  assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes(HOST), true)
  assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes('other.example.com'), true)
})

test('provisionFromUi reports when the API Token could not be stored in DSH Credentials', async () => {
  const h = makeHarness()
  const originalSet = h.ctx.credentials.set
  h.ctx.credentials.set = async (ref, value) => {
    if (ref === CLOUDFLARE_API_TOKEN_REF) throw new Error('credentials store unavailable')
    return originalSet(ref, value)
  }
  let warned = ''
  h.ctx.logger = { warn: (...args) => { warned = args.map(String).join(' ') } }
  const result = await provisionFromUi(
    h.ctx,
    { host: '127.0.0.1:3080' },
    { config: uiConfig(), apiToken: 'api-token-test' },
    { fetchImpl: makeFetch() },
  )
  assert.equal(result.ok, true)
  assert.equal(result.provision.apiTokenSaved, false)
  assert.equal(result.apiTokenConfigured, false)
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token-1')
  assert.equal(h.credentials.has(CLOUDFLARE_API_TOKEN_REF), false)
  assert.match(warned, /Cloudflare API Token/)
})

test('provisionFromUi reports a final state-read failure after saving both tokens without an intermediate read', async () => {
  const h = makeHarness()
  const events = []
  const originalDescribe = h.ctx.credentials.describe
  const originalSet = h.ctx.credentials.set
  const originalEditRow = h.ctx.configEditor.editRow
  h.ctx.credentials.describe = async (ref) => {
    events.push(`describe:${ref}`)
    if (h.credentials.has(CLOUDFLARE_API_TOKEN_REF)) throw new Error('state backend unavailable')
    return originalDescribe(ref)
  }
  h.ctx.credentials.set = async (ref, value) => {
    await originalSet(ref, value)
    events.push(`set:${ref}`)
  }
  h.ctx.configEditor.editRow = async (entry, change) => {
    const result = await originalEditRow(entry, change)
    if (entry === h.mainEntry) events.push('main-config-saved')
    return result
  }

  await assert.rejects(
    provisionFromUi(
      h.ctx,
      { host: '127.0.0.1:3080' },
      { config: uiConfig(), apiToken: 'api-token-test' },
      { fetchImpl: makeFetch() },
    ),
    (error) => {
      assert.equal(error.statusCode, 500)
      assert.equal(error.code, 'state-read-failed')
      assert.equal(error.message, '远程访问配置已保存，但读取最新状态失败。请刷新页面确认已保存状态。')
      assert.equal(error.partial, true)
      assert.equal(error.partialDetails.length, 1)
      assert.match(error.partialDetails[0], /^state: .*state backend unavailable$/)
      return true
    },
  )
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token-1')
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'api-token-test')
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, HOST)
  assert.equal(h.mainEntry.fiber.effectiveConfig.tunnelMode, 'token')
  assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes(HOST), true)

  const mainSavedAt = events.indexOf('main-config-saved')
  const apiTokenSavedAt = events.indexOf(`set:${CLOUDFLARE_API_TOKEN_REF}`)
  assert.ok(mainSavedAt >= 0)
  assert.ok(apiTokenSavedAt >= 0)
  assert.ok(apiTokenSavedAt < mainSavedAt, 'the API token must be visible before the config save triggers a reload')
  assert.equal(
    events.slice(apiTokenSavedAt + 1, mainSavedAt).some((event) => event === `describe:${CLOUDFLARE_API_TOKEN_REF}`),
    false,
    'provisioning must not read API token display state before the config save finishes',
  )
  assert.equal(
    events.slice(mainSavedAt + 1).some((event) => event === `describe:${CLOUDFLARE_API_TOKEN_REF}`),
    true,
    'the final state read still runs after the config is saved',
  )
})

test('provisionFromUi makes the pasted API token and Tunnel token visible before the plugin reload', async () => {
  const h = makeHarness()
  const pastedToken = 'api-reload-visibility-test'
  let apiTokenAtReload
  let tunnelTokenAtReload
  const originalEditRow = h.ctx.configEditor.editRow
  h.ctx.configEditor.editRow = async (entry, change) => {
    if (entry === h.mainEntry && h.credentials.has(TUNNEL_TOKEN_REF)) {
      apiTokenAtReload = h.credentials.get(CLOUDFLARE_API_TOKEN_REF)
      tunnelTokenAtReload = h.credentials.get(TUNNEL_TOKEN_REF)
    }
    return originalEditRow(entry, change)
  }
  const result = await provisionFromUi(
    h.ctx,
    { host: '127.0.0.1:3080' },
    { config: uiConfig(), apiToken: pastedToken },
    { fetchImpl: makeFetch() },
  )
  assert.equal(result.provision.apiTokenSaved, true)
  assert.equal(apiTokenAtReload, pastedToken)
  assert.equal(tunnelTokenAtReload, h.credentials.get(TUNNEL_TOKEN_REF))
  assert.equal(tunnelTokenAtReload !== undefined, true)
})

test('a failed provision config save restores the previous API token, Tunnel token and config', async () => {
  const h = makeHarness()
  const oldApi = 'old-api-token-rollback'
  const oldTunnel = 'old-tunnel-token-rollback'
  const newApi = 'new-api-token-rollback'
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, oldApi)
  h.credentials.set(TUNNEL_TOKEN_REF, oldTunnel)
  let mainAttempts = 0
  const originalEditRow = h.ctx.configEditor.editRow
  h.ctx.configEditor.editRow = async (entry, change) => {
    if (entry === h.mainEntry && mainAttempts === 0) {
      mainAttempts += 1
      throw new Error('simulated reload failure')
    }
    return originalEditRow(entry, change)
  }
  await assert.rejects(
    provisionFromUi(
      h.ctx,
      { host: '127.0.0.1:3080' },
      { config: uiConfig(), apiToken: newApi },
      { fetchImpl: makeFetch() },
    ),
    /simulated reload failure/,
  )
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), oldApi)
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), oldTunnel)
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, false)
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, '')
  assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes(HOST), false)
})

test('the provision HTTP route enforces method, content type, body cap and remote-save guard', async () => {
  const h = makeHarness()
  const makeRes = () => ({
    headersSent: false,
    destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true },
    end(text) { this.body = text },
  })
  const owner = { principal: { kind: 'owner' } }
  const post = (headers, bodyText = '{}') => ({
    url: '/easy-remote/api/provision',
    method: 'POST',
    headers,
    async *[Symbol.asyncIterator]() { yield Buffer.from(bodyText) },
  })

  const wrongMethodRes = makeRes()
  await handleApi(h.ctx, { url: '/easy-remote/api/provision', method: 'GET', headers: {} }, wrongMethodRes, owner)
  assert.equal(wrongMethodRes.status, 405)

  const wrongTypeRes = makeRes()
  await handleApi(h.ctx, post({ 'content-type': 'text/plain' }), wrongTypeRes, owner)
  assert.equal(wrongTypeRes.status, 415)

  const oversizedRes = makeRes()
  await handleApi(h.ctx, {
    url: '/easy-remote/api/provision',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(64 * 1024 + 1) },
  }, oversizedRes, owner)
  assert.equal(oversizedRes.status, 413)
  assert.equal(oversizedRes.headers.connection, 'close')

  const remoteRes = makeRes()
  await handleApi(h.ctx, post({ 'content-type': 'application/json', 'cf-ray': 'ray-1' }), remoteRes, owner)
  assert.equal(remoteRes.status, 403)
  assert.equal(JSON.parse(remoteRes.body).code, 'remote-save-disabled')

  const nonOwnerRes = makeRes()
  await handleApi(h.ctx, post({ 'content-type': 'application/json' }), nonOwnerRes, { principal: { kind: 'share-viewer' } })
  assert.equal(nonOwnerRes.status, 403)
  assert.equal(JSON.parse(nonOwnerRes.body).code, 'owner-only')
})

test('provisionFromUi rejects an ambiguous multi-zone token when the hostname is empty', async () => {
  const h = makeHarness()
  const response = (result) => ({ ok: true, status: 200, async json() { return { success: true, result } } })
  await assert.rejects(
    provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig({ publicHostname: '' }), apiToken: 'api-token-test' }, {
      fetchImpl: async (url) => {
        const pathname = new URL(url).pathname
        if (pathname.endsWith('/user/tokens/verify')) return response({ status: 'active' })
        if (pathname.endsWith('/zones')) return response([{ name: 'a.example' }, { name: 'b.example' }])
        throw new Error(`unexpected ${pathname}`)
      },
    }),
    (error) => error.code === 'zone-ambiguous' && error.statusCode === 502,
  )
})

test('provisionFromUi returns 400 when allowed identities contain a sub: rule', async () => {
  const h = makeHarness()
  let postedApp = false
  const fetchImpl = makeFetch((method, pathname) => {
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') postedApp = true
  })
  await assert.rejects(
    provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, {
      config: uiConfig({ allowedIdentities: ['sub:user-1'] }),
      apiToken: 'api-token-test',
    }, { fetchImpl }),
    (error) => error.code === 'unsupported-identity' && error.statusCode === 400,
  )
  assert.equal(postedApp, false)
})

test('saveConfig rejects whitespace-only API tokens instead of silently ignoring them', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  await assert.rejects(
    saveConfig(h.ctx, { host: '127.0.0.1:3080' }, {
      config: uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }),
      apiToken: '   ',
    }),
    /不能只包含空白/,
  )
})

test('clearing an API token surfaces a credentials describe error as 500 before any 400', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  const originalDescribe = h.ctx.credentials.describe
  let apiDescribeCalls = 0
  h.ctx.credentials.describe = async (ref) => {
    if (ref === CLOUDFLARE_API_TOKEN_REF) {
      apiDescribeCalls += 1
      throw new Error('credential store offline')
    }
    return originalDescribe(ref)
  }
  await assert.rejects(
    saveConfig(h.ctx, { host: '127.0.0.1:3080' }, {
      config: uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }),
      clearApiToken: true,
    }),
    (error) => error.statusCode === 500 && error.code === 'credentials-error',
  )
  apiDescribeCalls = 0
  await assert.rejects(
    saveConfig(h.ctx, { host: '127.0.0.1:3080' }, {
      config: uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }),
      clearApiToken: true,
      apiToken: '   ',
    }),
    /不能只包含空白/,
  )
  assert.equal(apiDescribeCalls, 0, 'invalid apiToken must fail before reading credentials for clearApiToken')
})

test('provisionFromUi strips invisible token characters before calling Cloudflare and stores the normalized token', async () => {
  const h = makeHarness()
  const clean = 'token-0123456789ABCDEFGHIJKLMNOPQRST'
  const noisy = `\u200B${clean.slice(0, 12)}\u2060${clean.slice(12)}\uFEFF`
  const requests = []
  const result = await provisionFromUi(
    h.ctx,
    { host: '127.0.0.1:3080' },
    { config: uiConfig(), apiToken: `  ${noisy}  ` },
    { fetchImpl: makeFetch((method, pathname, _url, _body, init) => { requests.push({ method, pathname, headers: init.headers }) }) },
  )
  assert.equal(result.ok, true)
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), clean)
  assert.ok(requests.length > 0)
  assert.equal(requests.every((entry) => entry.headers.authorization === `Bearer ${clean}`), true)
})

test('provisionFromUi rejects an API token that cannot form an Authorization header before any network call', async () => {
  const h = makeHarness()
  let called = false
  const bad = `${'api-token-'.repeat(4)}é`
  await assert.rejects(
    provisionFromUi(
      h.ctx,
      { host: '127.0.0.1:3080' },
      { config: uiConfig(), apiToken: bad },
      { fetchImpl: makeFetch(() => { called = true }) },
    ),
    (error) => error.statusCode === 400
      && error.code === 'invalid-token-format'
      && /重新完整复制/.test(error.message)
      && !error.message.includes(bad),
  )
  assert.equal(called, false)
  assert.equal(h.credentials.size, 0)
})

test('provisionFromUi rejects an Account API Token before any network call', async () => {
  const h = makeHarness()
  let called = false
  const accountToken = `cfat_${'A'.repeat(40)}01234567`
  await assert.rejects(
    provisionFromUi(
      h.ctx,
      { host: '127.0.0.1:3080' },
      { config: uiConfig(), apiToken: accountToken },
      { fetchImpl: makeFetch(() => { called = true }) },
    ),
    (error) => error.statusCode === 400
      && error.code === 'unsupported-token-type'
      && /User API Token/.test(error.message)
      && !error.message.includes(accountToken),
  )
  assert.equal(called, false)
  assert.equal(h.credentials.size, 0)
})

test('the normal save path rejects invalid and unsupported API tokens before writing configuration', async () => {
  for (const [apiToken, code] of [
    [`"cfut_${'A'.repeat(40)}01234567"`, 'invalid-token-format'],
    [`cfat_${'A'.repeat(40)}01234567`, 'unsupported-token-type'],
  ]) {
    const h = makeHarness()
    await assert.rejects(
      saveConfig(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken }),
      (error) => error.statusCode === 400
        && error.code === code
        && !error.message.includes(apiToken),
    )
    assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, false)
    assert.equal(h.mainEntry.options.config.publicHostname, '')
    assert.equal(h.credentials.size, 0)
  }
})

test('provisionFromUi identifies an invalid stored API token and asks the user to overwrite it', async () => {
  const h = makeHarness()
  const stored = `"cfut_${'A'.repeat(40)}01234567"`
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, stored)
  let called = false
  await assert.rejects(
    provisionFromUi(
      h.ctx,
      { host: '127.0.0.1:3080' },
      { config: uiConfig(), apiToken: '' },
      { fetchImpl: makeFetch(() => { called = true }) },
    ),
    (error) => error.statusCode === 400
      && error.code === 'invalid-token-format'
      && /已保存的 Cloudflare API Token 无效/.test(error.message)
      && /覆盖保存/.test(error.message)
      && !error.message.includes(stored),
  )
  assert.equal(called, false)

  const tooLong = makeHarness()
  tooLong.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'A'.repeat(4097))
  await assert.rejects(
    provisionFromUi(
      tooLong.ctx,
      { host: '127.0.0.1:3080' },
      { config: uiConfig(), apiToken: '' },
      { fetchImpl: makeFetch(() => { called = true }) },
    ),
    (error) => error.statusCode === 400
      && /已保存的 Cloudflare API Token 无效（长度超过限制）/.test(error.message),
  )
  assert.equal(called, false)
})

function saveEnabledConfig(h, overrides = {}) {
  const config = {
    enabled: true,
    publicHostname: HOST,
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    allowedIdentities: [],
    tunnelMode: 'token',
    tunnelId: '',
    credentialsFile: '',
    cloudflaredPath: '',
    clockSkewSeconds: 30,
    credentialRevision: 'rev-before',
    ...overrides,
  }
  h.mainEntry.options.config = { ...config }
  h.mainEntry.fiber.config = { ...config }
  h.mainEntry.fiber.effectiveConfig = { ...config }
}

function makeCleanupFetch({ dnsListStatus = 200, tunnelListStatus = 200 } = {}) {
  const calls = []
  const respond = (result, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    async json() {
      if (status >= 400) return { success: false, errors: [{ code: status, message: 'boom' }] }
      return { success: true, result }
    },
  })
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = init.method ?? 'GET'
    const pathname = parsed.pathname.replace(/^\/client\/v4/, '')
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ method, pathname, search: parsed.search, body, headers: init.headers })
    if (method === 'GET' && pathname === '/zones' && parsed.searchParams.get('name') === HOST) return respond([])
    if (method === 'GET' && pathname === '/zones' && parsed.searchParams.get('name') === 'example.com') {
      return respond([{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }])
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      if (tunnelListStatus !== 200) return respond(undefined, tunnelListStatus)
      return respond([{ id: 'tunnel-1', name: 'easyremote', config_src: 'cloudflare' }])
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      return respond({
        config: {
          ingress: [
            { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
            { hostname: HOST, service: 'http://127.0.0.1:4780' },
            { service: 'http_status:404' },
          ],
        },
      })
    }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return respond({})
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') {
      if (dnsListStatus !== 200) return respond(undefined, dnsListStatus)
      return respond([
        { id: 'dns-1', type: 'CNAME', name: HOST, content: 'tunnel-1.cfargotunnel.com' },
        { id: 'dns-2', type: 'CNAME', name: HOST, content: 'other-tunnel.cfargotunnel.com' },
      ])
    }
    if (method === 'DELETE' && pathname === '/zones/zone-1/dns_records/dns-1') return respond({ id: 'dns-1' })
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
      return respond([{ id: 'app-1', domain: HOST, type: 'self_hosted' }])
    }
    if (method === 'DELETE' && pathname === '/accounts/acct-1/access/apps/app-1') return respond({ id: 'app-1' })
    throw new Error(`unexpected request: ${method} ${pathname}${parsed.search}`)
  }
  return { fetchImpl, calls }
}

test('cleanupFromUi defaults to keeping cloud resources, disabling config and clearing stored credentials', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(h)
  let cloudCalled = false
  const result = await cleanupFromUi(
    h.ctx,
    { host: '127.0.0.1:3080' },
    {},
    { fetchImpl: () => { cloudCalled = true; throw new Error('must not call Cloudflare') } },
  )
  assert.equal(cloudCalled, false)
  assert.equal(result.ok, true)
  assert.equal(result.config.enabled, false)
  assert.equal(result.config.publicHostname, HOST)
  assert.equal(result.cleanup.cloudResourcesDeleted, false)
  assert.equal(h.credentials.has(TUNNEL_TOKEN_REF), false)
  assert.equal(h.credentials.has(CLOUDFLARE_API_TOKEN_REF), false)
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, false)
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, HOST)
  assert.notEqual(h.mainEntry.fiber.effectiveConfig.credentialRevision, 'rev-before')
})

test('cleanupFromUi leaves credentials alone when tokens come from the environment', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'env-tunnel')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'env-api')
  saveEnabledConfig(h)
  const originalDescribe = h.ctx.credentials.describe
  h.ctx.credentials.describe = async (ref) => {
    if (ref === TUNNEL_TOKEN_REF) return { configured: true, source: 'env' }
    if (ref === CLOUDFLARE_API_TOKEN_REF) return { configured: true, source: 'env' }
    return originalDescribe(ref)
  }
  const result = await cleanupFromUi(h.ctx, { host: '127.0.0.1:3080' }, { deleteCloudflareResources: false })
  assert.equal(result.config.enabled, false)
  assert.equal(result.cleanup.cloudResourcesDeleted, false)
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'env-tunnel')
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'env-api')
})

test('cleanupFromUi deletes only the saved hostname resources when explicitly requested', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(h)
  const { fetchImpl, calls } = makeCleanupFetch()
  const result = await cleanupFromUi(
    h.ctx,
    { host: '127.0.0.1:3080' },
    { deleteCloudflareResources: true, apiToken: 'api-token-test' },
    { fetchImpl },
  )
  assert.equal(result.ok, true)
  assert.equal(result.config.enabled, false)
  assert.deepEqual(result.cleanup, {
    cloudResourcesDeleted: true,
    accessAppDeleted: true,
    dnsRecordsDeleted: 1,
    ingressRemoved: true,
    tunnelKept: true,
    errors: [],
  })
  assert.equal(calls.every((call) => String(call.headers?.authorization ?? '').startsWith('Bearer ')), true)
  assert.equal(calls.some((call) => call.method === 'DELETE' && call.pathname === '/zones/zone-1/dns_records/dns-2'), false)
  assert.equal(calls.some((call) => call.method === 'DELETE' && call.pathname.includes('/cfd_tunnel/')), false)
  const put = calls.find((call) => call.method === 'PUT')
  assert.deepEqual(put.body.config.ingress, [
    { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
    { service: 'http_status:404' },
  ])
  assert.equal(h.credentials.has(TUNNEL_TOKEN_REF), false)
  assert.equal(h.credentials.has(CLOUDFLARE_API_TOKEN_REF), false)
})

test('cleanupFromUi reports per-step cloud errors after still disabling remote access', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(h)
  const { fetchImpl } = makeCleanupFetch({ dnsListStatus: 500 })
  const result = await cleanupFromUi(
    h.ctx,
    { host: '127.0.0.1:3080' },
    { deleteCloudflareResources: true, apiToken: 'api-token-test' },
    { fetchImpl },
  )
  assert.equal(result.ok, true)
  assert.equal(result.config.enabled, false)
  assert.equal(result.cleanup.cloudResourcesDeleted, false)
  assert.equal(result.cleanup.ingressRemoved, true)
  assert.equal(result.cleanup.accessAppDeleted, true)
  assert.equal(result.cleanup.tunnelKept, true)
  assert.equal(result.cleanup.errors.length, 1)
  assert.match(result.cleanup.errors[0], /DNS/)
  assert.equal(h.credentials.has(TUNNEL_TOKEN_REF), false)
  assert.equal(h.credentials.has(CLOUDFLARE_API_TOKEN_REF), true)
})

test('cleanupFromUi does not claim cloud resources were deleted when the shared tunnel lookup fails', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(h)
  const { fetchImpl, calls } = makeCleanupFetch({ tunnelListStatus: 500 })
  const result = await cleanupFromUi(
    h.ctx,
    { host: '127.0.0.1:3080' },
    { deleteCloudflareResources: true, apiToken: 'api-token-test' },
    { fetchImpl },
  )
  assert.equal(result.ok, true)
  assert.equal(result.config.enabled, false)
  assert.equal(result.cleanup.cloudResourcesDeleted, false)
  assert.equal(result.cleanup.ingressRemoved, false)
  assert.equal(result.cleanup.dnsRecordsDeleted, 0)
  assert.equal(result.cleanup.accessAppDeleted, true)
  assert.equal(result.cleanup.errors.some((error) => /Tunnel/.test(error)), true)
  assert.equal(calls.some((call) => call.method === 'PUT'), false)
  assert.equal(calls.some((call) => call.method === 'DELETE' && call.pathname.startsWith('/zones/')), false)
})

test('cleanupFromUi requires a saved public hostname before deleting cloud resources', async () => {
  const h = makeHarness()
  saveEnabledConfig(h, { publicHostname: '' })
  let called = false
  await assert.rejects(
    cleanupFromUi(
      h.ctx,
      { host: '127.0.0.1:3080' },
      { deleteCloudflareResources: true, apiToken: 'api-token-test' },
      { fetchImpl: () => { called = true } },
    ),
    (error) => error.statusCode === 400 && /publicHostname/.test(error.message),
  )
  assert.equal(called, false)
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true)
})

test('the cleanup HTTP route enforces owner, method, body cap, remote guard and boolean validation', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(h)
  const makeRes = () => ({
    headersSent: false,
    destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true },
    end(text) { this.body = text },
  })
  const owner = { principal: { kind: 'owner' } }
  const post = (headers, bodyText = '{}', socket) => ({
    url: '/easy-remote/api/cleanup',
    method: 'POST',
    socket,
    headers,
    async *[Symbol.asyncIterator]() { yield Buffer.from(bodyText) },
  })

  const wrongMethodRes = makeRes()
  await handleApi(h.ctx, { url: '/easy-remote/api/cleanup', method: 'GET', headers: {} }, wrongMethodRes, owner)
  assert.equal(wrongMethodRes.status, 405)
  assert.equal(wrongMethodRes.headers.allow, 'POST')

  const wrongTypeRes = makeRes()
  await handleApi(h.ctx, post({ 'content-type': 'text/plain' }), wrongTypeRes, owner)
  assert.equal(wrongTypeRes.status, 415)

  const oversizedRes = makeRes()
  await handleApi(h.ctx, {
    url: '/easy-remote/api/cleanup',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(64 * 1024 + 1) },
  }, oversizedRes, owner)
  assert.equal(oversizedRes.status, 413)
  assert.equal(oversizedRes.headers.connection, 'close')

  const nonOwnerRes = makeRes()
  await handleApi(h.ctx, post({ 'content-type': 'application/json' }), nonOwnerRes, { principal: { kind: 'share-viewer' } })
  assert.equal(nonOwnerRes.status, 403)
  assert.equal(JSON.parse(nonOwnerRes.body).code, 'owner-only')

  const remoteHeaderRes = makeRes()
  await handleApi(h.ctx, post({ 'content-type': 'application/json', 'cf-ray': 'ray-1' }), remoteHeaderRes, owner)
  assert.equal(remoteHeaderRes.status, 403)
  assert.equal(JSON.parse(remoteHeaderRes.body).code, 'remote-save-disabled')

  const remoteSocketRes = makeRes()
  await handleApi(h.ctx, post({ 'content-type': 'application/json' }, '{}', { remoteAddress: '192.168.1.20' }), remoteSocketRes, owner)
  assert.equal(remoteSocketRes.status, 403)
  assert.equal(JSON.parse(remoteSocketRes.body).code, 'remote-save-disabled')

  const invalidBoolRes = makeRes()
  await handleApi(h.ctx, post(
    { 'content-type': 'application/json' },
    JSON.stringify({ deleteCloudflareResources: 'yes' }),
  ), invalidBoolRes, owner)
  assert.equal(invalidBoolRes.status, 400)
  assert.equal(JSON.parse(invalidBoolRes.body).code, 'invalid-config')

  const okRes = makeRes()
  await handleApi(h.ctx, post({ 'content-type': 'application/json' }, '{}', { remoteAddress: '127.0.0.1' }), okRes, owner)
  assert.equal(okRes.status, 200)
  const payload = JSON.parse(okRes.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.config.enabled, false)
  assert.equal(payload.cleanup.cloudResourcesDeleted, false)
  assert.equal(h.credentials.has(TUNNEL_TOKEN_REF), false)
  assert.equal(h.credentials.has(CLOUDFLARE_API_TOKEN_REF), false)
})
