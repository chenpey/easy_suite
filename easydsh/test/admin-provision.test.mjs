import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { cleanupFromUi, handleApi, provisionFromUi, saveConfig } from '../src/admin.js'
import { CLOUDFLARE_API_TOKEN_REF, TUNNEL_TOKEN_REF } from '../src/config.js'
const HOST = 'dsh.example.com'
function uiConfig(overrides = {}) {
  return { enabled: false, publicHostname: `https://${HOST}/`, teamDomain: '', audience: '', allowedIdentities: [], clockSkewSeconds: 30, ...overrides }
}
function makeHarness() {
  const credentials = new Map()
  const initial = { ...uiConfig({ publicHostname: '' }), credentialRevision: '' }
  const mainEntry = { options: { id: 'easydsh', name: 'easydsh', config: { ...initial } }, fiber: { state: 2, config: { ...initial }, effectiveConfig: { ...initial } } }
  const connectionEntry = { options: { id: 'connection', name: '@deepseek-ai/dsh-client-connection', config: { trustedHosts: [] } }, fiber: { effectiveConfig: { trustedHosts: [] } } }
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
      async describe(ref) { return credentials.has(ref) ? { configured: true, source: 'file' } : { configured: false } },
      async resolve(ref) { return credentials.has(ref) ? { value: credentials.get(ref), source: 'file' } : undefined },
      async set(ref, value) { credentials.set(ref, value) },
      async unset(ref) { credentials.delete(ref) },
    },
  }
  return { ctx, mainEntry, connectionEntry, credentials }
}
function makeFetch(onRequest) {
  const zone = { id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }
  return async (url, init = {}) => {
    const parsed = new URL(url)
    const pathname = parsed.pathname.replace(/^\/client\/v4/, '')
    const method = init.method ?? 'GET'
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    if (typeof onRequest === 'function') onRequest(method, pathname, parsed, body, init)
    const send = (result, status = 200) => ({ ok: status >= 200 && status < 300, status, async json() { return { success: true, result } } })
    if (method === 'GET' && pathname === '/user/tokens/verify') return send({ status: 'active' })
    if (method === 'GET' && pathname === '/user') return send({ email: 'owner@example.com' })
    if (method === 'GET' && pathname === '/zones') return send(parsed.searchParams.get('name') === null || parsed.searchParams.get('name') === 'example.com' ? [zone] : [])
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return send({ auth_domain: 'team.cloudflareaccess.com' })
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return send([])
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') return send({ id: 'app-1', aud: 'aud-1', domain: HOST }, 201)
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return send([])
    if (method === 'POST' && pathname === '/accounts/acct-1/cfd_tunnel') return send({ id: 'tunnel-1', name: body.name }, 201)
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/token') return send('tunnel-token-1')
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return send({ config: null })
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return send({})
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') return send([])
    if (method === 'POST' && pathname === '/zones/zone-1/dns_records') return send({ id: 'dns-1' }, 201)
    throw new Error(`unexpected request: ${method} ${pathname}${parsed.search}`)
  }
}
function instrumentCredentials(h) {
  const calls = { describe: 0, resolve: 0, set: 0, unset: 0 }
  const credentials = h.ctx.credentials
  for (const name of Object.keys(calls)) {
    const original = credentials[name].bind(credentials)
    credentials[name] = async (...args) => { calls[name] += 1; return original(...args) }
  }
  return calls
}
let adminErrorHooksRegistered = false
async function loadAdminWithCloudflareFailure(operation, code) {
  if (!adminErrorHooksRegistered) {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === './cloudflare.js' && context.parentURL?.includes('admin.js?admin-test=')) {
          const target = new URL(specifier, context.parentURL)
          target.search = new URL(context.parentURL).search
          return { url: target.href, shortCircuit: true }
        }
        return nextResolve(specifier, context)
      },
      load(url, context, nextLoad) {
        const parsed = new URL(url)
        if (!parsed.pathname.endsWith('/src/cloudflare.js') || !parsed.searchParams.has('admin-test')) return nextLoad(url, context)
        const overrideOperation = parsed.searchParams.get('operation')
        const overrideCode = parsed.searchParams.get('code')
        const realUrl = `${url.split('?')[0]}?admin-test-real=${encodeURIComponent(parsed.searchParams.get('admin-test'))}`
        const names = ['CloudflareApiError', 'createCloudflareClient', 'normalizeCloudflareApiToken']
        if (overrideOperation !== 'cleanup') names.push('cleanupCloudflare')
        if (overrideOperation !== 'provision') names.push('provisionCloudflare')
        const source = [
          `import { CloudflareApiError } from ${JSON.stringify(realUrl)}`,
          `export { ${names.join(', ')} } from ${JSON.stringify(realUrl)}`,
          `export async function ${overrideOperation}Cloudflare() { throw new CloudflareApiError(${JSON.stringify(`simulated ${overrideOperation} ${overrideCode}`)}, { code: ${JSON.stringify(overrideCode)} }) }`,
        ].join('\n')
        return { format: 'module', shortCircuit: true, source }
      },
    })
    adminErrorHooksRegistered = true
  }
  const query = new URLSearchParams({ 'admin-test': `${operation}-${code}-${Math.random().toString(36).slice(2)}`, operation, code })
  return import(new URL(`../src/admin.js?${query}`, import.meta.url).href)
}
function makeResponse() {
  return { headersSent: false, destroyed: false, writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true }, end(text) { this.body = text } }
}
function makePostRequest(path, bodyText, headers = { 'content-type': 'application/json' }, socket) {
  return { url: path, method: 'POST', socket, headers, async *[Symbol.asyncIterator]() { yield Buffer.from(bodyText) } }
}
function saveEnabledConfig(h, overrides = {}) {
  const config = { ...uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }), credentialRevision: 'rev-before', managedAccessAppId: 'app-1', ...overrides }
  h.mainEntry.options.config = { ...config }
  h.mainEntry.fiber.config = { ...config }
  h.mainEntry.fiber.effectiveConfig = { ...config }
}
function makeCleanupFetch({ dnsListStatus = 200, tunnelListStatus = 200, accessApps = [{ id: 'app-1', domain: HOST, type: 'self_hosted' }], accessPolicies = {}, tunnels, dnsRecords } = {}) {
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
    calls.push({ method, pathname, body, headers: init.headers })
    if (method === 'GET' && pathname === '/zones') return respond(parsed.searchParams.get('name') === 'example.com' ? [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] : [])
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return tunnelListStatus === 200 ? respond(tunnels ?? [{ id: 'tunnel-1', name: 'easydsh', config_src: 'cloudflare' }]) : respond(undefined, tunnelListStatus)
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return respond({ config: { ingress: [
      { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
      { hostname: HOST, service: 'http://127.0.0.1:4780' },
      { service: 'http_status:404' },
    ] } })
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return respond({})
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') return dnsListStatus === 200 ? respond(dnsRecords ?? [
      { id: 'dns-1', type: 'CNAME', name: HOST, content: 'tunnel-1.cfargotunnel.com' },
      { id: 'dns-2', type: 'CNAME', name: HOST, content: 'other-tunnel.cfargotunnel.com' },
    ]) : respond(undefined, dnsListStatus)
    if (method === 'DELETE' && pathname === '/zones/zone-1/dns_records/dns-1') return respond({ id: 'dns-1' })
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return respond(accessApps)
    const policyMatch = /^\/accounts\/acct-1\/access\/apps\/([^/]+)\/policies$/.exec(pathname)
    if (method === 'GET' && policyMatch !== null) return respond(accessPolicies[decodeURIComponent(policyMatch[1])] ?? [])
    if (method === 'DELETE' && pathname.startsWith('/accounts/acct-1/access/apps/')) return respond({ id: pathname.split('/').pop() })
    throw new Error(`unexpected request: ${method} ${pathname}${parsed.search}`)
  }
  return { fetchImpl, calls }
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
  assert.equal(result.ok, true); assert.equal(result.config.enabled, true); assert.equal(result.config.publicHostname, HOST); assert.equal(result.config.teamDomain, 'https://team.cloudflareaccess.com')
  assert.equal(result.config.audience, 'aud-1'); assert.equal(result.hostTrusted, true); assert.equal(result.apiTokenConfigured, true)
  assert.equal(result.provision.accessAppCreated, true); assert.equal(result.provision.tunnelCreated, true); assert.equal(result.provision.dnsRecordCreated, true); assert.equal(result.provision.apiTokenSaved, true)
  assert.equal(result.provision.accessAppManaged, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.managedAccessAppId, 'app-1')
  assert.equal(result.provision.ownerEmail, 'owner@example.com'); assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token-1'); assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'api-token-test'); assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes(HOST), true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true); assert.equal(requests.some((entry) => entry.method === 'POST' && entry.pathname === '/accounts/acct-1/access/apps'), true); assert.equal(requests.some((entry) => entry.method === 'POST' && entry.pathname === '/zones/zone-1/dns_records'), true); assert.equal(requests.every((entry) => entry.headers.authorization === 'Bearer api-token-test'), true)
  assert.equal(requests.some((entry) => entry.pathname.includes('api-token-test')), false)
})

test('provisionFromUi refuses remote, tokenless, invalid-identity and sub: requests before creating resources', async () => {
  const h = makeHarness()
  let called = false
  await assert.rejects(
    provisionFromUi(h.ctx, { host: HOST, 'cf-ray': 'ray-1' }, { config: uiConfig(), apiToken: 'api-token-test' }, { fetchImpl: makeFetch(() => { called = true }) }),
    /正在经 Cloudflare 公网访问/,
  )
  assert.equal(called, false); assert.equal(h.credentials.size, 0)
  await assert.rejects(
    provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: '' }, { fetchImpl: makeFetch(() => { called = true }) }),
    /请填写 Cloudflare API Token/,
  )
  await assert.rejects(
    provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig({ allowedIdentities: ['alice'] }), apiToken: 'api-token-test' }, { fetchImpl: makeFetch(() => { called = true }) }),
    /allowedIdentities/,
  )
  assert.equal(called, false)
  let postedApp = false
  const fetchImpl = makeFetch((method, pathname) => {
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') postedApp = true
  })
  await assert.rejects(
    provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig({ allowedIdentities: ['sub:user-1'] }), apiToken: 'api-token-test' }, { fetchImpl }),
    (error) => error.code === 'unsupported-identity' && error.statusCode === 400,
  )
  assert.equal(postedApp, false)
})

test('provisionFromUi reuses stored tokens, never persists env tokens, derives dsh.<zone>, and rejects ambiguities', async () => {
  const stored = makeHarness()
  stored.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  const storedResult = await provisionFromUi(stored.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: '' }, { fetchImpl: makeFetch() })
  assert.equal(storedResult.ok, true); assert.equal(stored.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'stored-api-token'); assert.equal(storedResult.provision.apiTokenSaved, null)
  const env = makeHarness()
  const originalDescribe = env.ctx.credentials.describe
  const originalResolve = env.ctx.credentials.resolve
  env.ctx.credentials.describe = async (ref) => ref === CLOUDFLARE_API_TOKEN_REF ? { configured: true, source: 'env' } : originalDescribe(ref)
  env.ctx.credentials.resolve = async (ref) => ref === CLOUDFLARE_API_TOKEN_REF ? { value: 'env-api-token', source: 'env' } : originalResolve(ref)
  const envResult = await provisionFromUi(env.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: '' }, { fetchImpl: makeFetch() })
  assert.equal(envResult.ok, true); assert.equal(envResult.apiTokenSource, 'env'); assert.equal(envResult.provision.apiTokenSaved, null); assert.equal(env.credentials.has(CLOUDFLARE_API_TOKEN_REF), false)
  const derived = makeHarness()
  const derivedResult = await provisionFromUi(derived.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig({ publicHostname: '' }), apiToken: 'api-token-test' }, { fetchImpl: makeFetch() })
  assert.equal(derivedResult.ok, true); assert.equal(derivedResult.config.publicHostname, HOST); assert.equal(derivedResult.hostTrusted, true)
  const response = (result) => ({ ok: true, status: 200, async json() { return { success: true, result } } })
  await assert.rejects(
    provisionFromUi(makeHarness().ctx, { host: '127.0.0.1:3080' }, { config: uiConfig({ publicHostname: '' }), apiToken: 'api-token-test' }, {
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

test('provisionFromUi makes both pasted tokens visible before reload and rolls all of them back on failure', async () => {
  const h = makeHarness()
  let apiAtReload
  let tunnelAtReload
  const originalEditRow = h.ctx.configEditor.editRow
  h.ctx.configEditor.editRow = async (entry, change) => {
    if (entry === h.mainEntry && h.credentials.has(TUNNEL_TOKEN_REF)) {
      apiAtReload = h.credentials.get(CLOUDFLARE_API_TOKEN_REF)
      tunnelAtReload = h.credentials.get(TUNNEL_TOKEN_REF)
    }
    return originalEditRow(entry, change)
  }
  const result = await provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: 'api-reload-visibility-test' }, { fetchImpl: makeFetch() })
  assert.equal(result.provision.apiTokenSaved, true); assert.equal(apiAtReload, 'api-reload-visibility-test'); assert.ok(tunnelAtReload)
  const failing = makeHarness()
  failing.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'old-api-token-rollback')
  failing.credentials.set(TUNNEL_TOKEN_REF, 'old-tunnel-token-rollback')
  let mainAttempts = 0
  const originalFailingEditRow = failing.ctx.configEditor.editRow
  failing.ctx.configEditor.editRow = async (entry, change) => {
    if (entry === failing.mainEntry && mainAttempts === 0) { mainAttempts += 1 ; throw new Error('simulated reload failure') }
    return originalFailingEditRow(entry, change)
  }
  await assert.rejects(
    provisionFromUi(failing.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: 'new-api-token-rollback' }, { fetchImpl: makeFetch() }),
    /simulated reload failure/,
  )
  assert.equal(failing.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'old-api-token-rollback'); assert.equal(failing.credentials.get(TUNNEL_TOKEN_REF), 'old-tunnel-token-rollback'); assert.equal(failing.mainEntry.fiber.effectiveConfig.enabled, false); assert.equal(failing.mainEntry.fiber.effectiveConfig.publicHostname, '')
  assert.equal(failing.connectionEntry.fiber.effectiveConfig.trustedHosts.includes(HOST), false)
})

test('provisionFromUi reports a final state-read failure after saving both tokens', async () => {
  const h = makeHarness()
  const originalDescribe = h.ctx.credentials.describe
  h.ctx.credentials.describe = async (ref) => {
    if (h.credentials.has(CLOUDFLARE_API_TOKEN_REF)) throw new Error('state backend unavailable')
    return originalDescribe(ref)
  }
  await assert.rejects(
    provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: 'api-token-test' }, { fetchImpl: makeFetch() }),
    (error) => error.statusCode === 500
      && error.code === 'state-read-failed'
      && error.partial === true
      && error.partialDetails.length === 1
      && /state: .*state backend unavailable/.test(error.partialDetails[0]),
  )
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token-1'); assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'api-token-test'); assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true); assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, HOST)
  assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes(HOST), true)
})

test('provisionFromUi reports when the pasted API Token could not be stored', async () => {
  const h = makeHarness()
  const originalSet = h.ctx.credentials.set
  h.ctx.credentials.set = async (ref, value) => {
    if (ref === CLOUDFLARE_API_TOKEN_REF) throw new Error('credentials store unavailable')
    return originalSet(ref, value)
  }
  let warned = ''
  h.ctx.logger = { warn: (...args) => { warned = args.map(String).join(' ') } }
  const result = await provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: 'api-token-test' }, { fetchImpl: makeFetch() })
  assert.equal(result.ok, true); assert.equal(result.provision.apiTokenSaved, false); assert.equal(result.apiTokenConfigured, false); assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token-1')
  assert.equal(h.credentials.has(CLOUDFLARE_API_TOKEN_REF), false); assert.match(warned, /Cloudflare API Token/)
})

test('the normal save path persists a pasted API token before reload and rolls back tokens on failure', async () => {
  const h = makeHarness()
  let tokenAtReload
  const originalEditRow = h.ctx.configEditor.editRow
  h.ctx.configEditor.editRow = async (entry, change) => {
    if (entry === h.mainEntry) tokenAtReload = h.credentials.get(CLOUDFLARE_API_TOKEN_REF)
    return originalEditRow(entry, change)
  }
  const result = await saveConfig(h.ctx, { host: '127.0.0.1:3080' }, {
    config: uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }),
    tunnelToken: 'tunnel-token-1',
    apiToken: 'api-token-test',
  })
  assert.equal(result.ok, true); assert.equal(result.apiTokenConfigured, true); assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'api-token-test'); assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token-1')
  assert.equal(tokenAtReload, 'api-token-test')
  const failed = makeHarness()
  failed.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'old-api-token')
  failed.ctx.configEditor.editRow = async () => { throw new Error('simulated reload failure') }
  await assert.rejects(
    saveConfig(failed.ctx, { host: '127.0.0.1:3080' }, {
      config: uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }),
      tunnelToken: 'new-tunnel-token',
      apiToken: 'new-api-token',
    }),
    /simulated reload failure/,
  )
  assert.equal(failed.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'old-api-token'); assert.equal(failed.credentials.has(TUNNEL_TOKEN_REF), false); assert.equal(failed.mainEntry.fiber.effectiveConfig.enabled, false)
  const tunnelKept = makeHarness()
  tunnelKept.credentials.set(TUNNEL_TOKEN_REF, 'existing-tunnel-token')
  tunnelKept.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'old-api-token')
  tunnelKept.ctx.configEditor.editRow = async () => { throw new Error('simulated reload failure') }
  await assert.rejects(
    saveConfig(tunnelKept.ctx, { host: '127.0.0.1:3080' }, {
      config: uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }),
      apiToken: 'new-api-token',
    }),
    /simulated reload failure/,
  )
  assert.equal(tunnelKept.credentials.get(TUNNEL_TOKEN_REF), 'existing-tunnel-token'); assert.equal(tunnelKept.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'old-api-token'); assert.equal(tunnelKept.mainEntry.fiber.effectiveConfig.enabled, false)
})

test('a failed API Token store during normal save stops before config and rolls back the Tunnel Token', async () => {
  const h = makeHarness()
  const originalSet = h.ctx.credentials.set
  h.ctx.credentials.set = async (ref, value) => {
    if (ref === CLOUDFLARE_API_TOKEN_REF) throw new Error('credentials store unavailable')
    return originalSet(ref, value)
  }
  await assert.rejects(
    saveConfig(h.ctx, { host: '127.0.0.1:3080' }, {
      config: uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }),
      tunnelToken: 'tunnel-token-1',
      apiToken: 'api-token-test',
    }),
    (error) => error.code === 'api-token-save-failed' && error.partial !== true && /Cloudflare API Token/.test(error.message),
  )
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, false); assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, ''); assert.equal(h.credentials.has(TUNNEL_TOKEN_REF), false); assert.equal(h.credentials.has(CLOUDFLARE_API_TOKEN_REF), false)
})

test('saveConfig clears a stored Cloudflare API Token and refuses non-stored sources', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'api-token-test')
  const body = { config: uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }), clearApiToken: true }
  const result = await saveConfig(h.ctx, { host: '127.0.0.1:3080' }, body)
  assert.equal(result.ok, true); assert.equal(result.apiTokenConfigured, false); assert.equal(h.credentials.has(CLOUDFLARE_API_TOKEN_REF), false)
  const originalDescribe = h.ctx.credentials.describe
  h.ctx.credentials.describe = async (ref) => ref === CLOUDFLARE_API_TOKEN_REF ? { configured: true, source: 'env' } : originalDescribe(ref)
  await assert.rejects(saveConfig(h.ctx, { host: '127.0.0.1:3080' }, body), /才能在这里清除/)
})

test('invalid or unsupported pasted API tokens are rejected before network or config writes', async () => {
  const h = makeHarness()
  let called = false
  const bad = `${'api-token-'.repeat(4)}é`
  await assert.rejects(
    provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: bad }, { fetchImpl: makeFetch(() => { called = true }) }),
    (error) => error.statusCode === 400 && error.code === 'invalid-token-format' && /重新完整复制/.test(error.message) && !error.message.includes(bad),
  )
  const accountToken = `cfat_${'A'.repeat(40)}01234567`
  await assert.rejects(
    provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: accountToken }, { fetchImpl: makeFetch(() => { called = true }) }),
    (error) => error.statusCode === 400 && error.code === 'unsupported-token-type' && /User API Token/.test(error.message) && !error.message.includes(accountToken),
  )
  assert.equal(called, false); assert.equal(h.credentials.size, 0)
  for (const [apiToken, code] of [[`"cfut_${'A'.repeat(40)}01234567"`, 'invalid-token-format'], [accountToken, 'unsupported-token-type']]) {
    const each = makeHarness()
    await assert.rejects(
      saveConfig(each.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken }),
      (error) => error.statusCode === 400 && error.code === code && !error.message.includes(apiToken),
    )
    assert.equal(each.mainEntry.fiber.effectiveConfig.enabled, false); assert.equal(each.mainEntry.fiber.effectiveConfig.publicHostname, ''); assert.equal(each.credentials.size, 0)
  }
  const whitespace = makeHarness()
  whitespace.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  await assert.rejects( saveConfig(whitespace.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: ' ' }), /不能只包含空白/, )
})

test('an invalid stored API token is identified and the user is asked to overwrite it', async () => {
  const h = makeHarness()
  const stored = `"cfut_${'A'.repeat(40)}01234567"`
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, stored)
  let called = false
  await assert.rejects(
    provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: '' }, { fetchImpl: makeFetch(() => { called = true }) }),
    (error) => error.statusCode === 400 && error.code === 'invalid-token-format' && /已保存的 Cloudflare API Token 无效/.test(error.message) && /覆盖保存/.test(error.message) && !error.message.includes(stored),
  )
  assert.equal(called, false)
  const tooLong = makeHarness()
  tooLong.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'A'.repeat(4097))
  await assert.rejects(
    provisionFromUi(tooLong.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: '' }, { fetchImpl: makeFetch(() => { called = true }) }),
    (error) => error.statusCode === 400 && /已保存的 Cloudflare API Token 无效（长度超过限制）/.test(error.message),
  )
  assert.equal(called, false)
})

test('clearing an API token surfaces a credentials describe error as 500 before any 400', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  const originalDescribe = h.ctx.credentials.describe
  let apiDescribeCalls = 0
  h.ctx.credentials.describe = async (ref) => {
    if (ref === CLOUDFLARE_API_TOKEN_REF) { apiDescribeCalls += 1 ; throw new Error('credential store offline') }
    return originalDescribe(ref)
  }
  const config = uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' })
  await assert.rejects(
    saveConfig(h.ctx, { host: '127.0.0.1:3080' }, { config, clearApiToken: true }),
    (error) => error.statusCode === 500 && error.code === 'credentials-error',
  )
  apiDescribeCalls = 0
  await assert.rejects( saveConfig(h.ctx, { host: '127.0.0.1:3080' }, { config, clearApiToken: true, apiToken: ' ' }), /不能只包含空白/, )
  assert.equal(apiDescribeCalls, 0)
})

test('provisionFromUi strips invisible token characters before calling Cloudflare and stores the normalized token', async () => {
  const h = makeHarness()
  const clean = 'token-0123456789ABCDEFGHIJKLMNOPQRST'
  const noisy = `\u200B${clean.slice(0, 12)}\u2060${clean.slice(12)}\uFEFF`
  const requests = []
  const result = await provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: `  ${noisy}  ` }, {
    fetchImpl: makeFetch((method, pathname, _url, _body, init) => { requests.push({ headers: init.headers }) }),
  })
  assert.equal(result.ok, true); assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), clean); assert.ok(requests.length > 0); assert.equal(requests.every((entry) => entry.headers.authorization === `Bearer ${clean}`), true)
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
    if (!blocked && (init.method ?? 'GET') === 'GET' && new URL(url).pathname.endsWith('/zones')) { blocked = true ; signalEntered() ; await gate }
    return baseFetch(url, init)
  }
  const provisioning = provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: 'api-token-test' }, { fetchImpl: gatedFetch })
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
  assert.equal(saved.config.publicHostname, 'other.example.com'); assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, 'other.example.com'); assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token-1'); assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes(HOST), false)
  assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes('other.example.com'), true)
})

test('cleanupFromUi defaults to keeping cloud resources, disabling config and clearing only stored credentials', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(h)
  let cloudCalled = false
  const result = await cleanupFromUi(h.ctx, { host: '127.0.0.1:3080' }, {}, {
    fetchImpl: () => { cloudCalled = true; throw new Error('must not call Cloudflare') },
  })
  assert.equal(cloudCalled, false); assert.equal(result.ok, true); assert.equal(result.config.enabled, false); assert.equal(result.config.publicHostname, HOST)
  assert.equal(result.cleanup.cloudResourcesDeleted, false); assert.equal(h.credentials.has(TUNNEL_TOKEN_REF), false); assert.equal(h.credentials.has(CLOUDFLARE_API_TOKEN_REF), false); assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, false)
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, HOST)
  const env = makeHarness()
  env.credentials.set(TUNNEL_TOKEN_REF, 'env-tunnel')
  env.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'env-api')
  saveEnabledConfig(env)
  const originalDescribe = env.ctx.credentials.describe
  env.ctx.credentials.describe = async (ref) => {
    if (ref === TUNNEL_TOKEN_REF || ref === CLOUDFLARE_API_TOKEN_REF) return { configured: true, source: 'env' }
    return originalDescribe(ref)
  }
  const envResult = await cleanupFromUi(env.ctx, { host: '127.0.0.1:3080' }, { deleteCloudflareResources: false })
  assert.equal(envResult.config.enabled, false); assert.equal(envResult.cleanup.cloudResourcesDeleted, false); assert.equal(env.credentials.get(TUNNEL_TOKEN_REF), 'env-tunnel'); assert.equal(env.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'env-api')
})

test('cleanupFromUi deletes only the saved canonical hostname resources and keeps the shared Tunnel', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(h)
  const { fetchImpl, calls } = makeCleanupFetch()
  const result = await cleanupFromUi(
    h.ctx,
    { host: '127.0.0.1:3080' },
    { deleteCloudflareResources: true, hostname: ` https://${HOST.toUpperCase()}/ `, apiToken: 'api-token-test' },
    { fetchImpl },
  )
  assert.equal(result.ok, true); assert.equal(result.config.enabled, false)
  assert.deepEqual(result.cleanup, {
    cloudResourcesDeleted: true,
    accessAppDeleted: true,
    dnsRecordsDeleted: 1,
    ingressRemoved: true,
    tunnelKept: true,
    errors: [],
  })
  assert.equal(calls.every((call) => String(call.headers?.authorization ?? '').startsWith('Bearer ')), true); assert.equal(calls.some((call) => call.method === 'DELETE' && call.pathname === '/zones/zone-1/dns_records/dns-2'), false); assert.equal(calls.some((call) => call.method === 'DELETE' && call.pathname.includes('/cfd_tunnel/')), false)
  const put = calls.find((call) => call.method === 'PUT')
  assert.deepEqual(put.body.config.ingress, [
    { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
    { service: 'http_status:404' },
  ])
  assert.equal(h.credentials.has(TUNNEL_TOKEN_REF), false); assert.equal(h.credentials.has(CLOUDFLARE_API_TOKEN_REF), false)
  assert.equal(h.mainEntry.fiber.effectiveConfig.managedAccessAppId, '')
})

test('cleanupFromUi reports partial cloud errors after still disabling remote access', async () => {
  const dnsFailure = makeHarness()
  dnsFailure.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  dnsFailure.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(dnsFailure)
  const dnsResult = await cleanupFromUi(
    dnsFailure.ctx,
    { host: '127.0.0.1:3080' },
    { deleteCloudflareResources: true, hostname: HOST, apiToken: 'api-token-test' },
    { fetchImpl: makeCleanupFetch({ dnsListStatus: 500 }).fetchImpl },
  )
  assert.equal(dnsResult.ok, true); assert.equal(dnsResult.config.enabled, false); assert.equal(dnsResult.cleanup.cloudResourcesDeleted, false); assert.equal(dnsResult.cleanup.ingressRemoved, true)
  assert.equal(dnsResult.cleanup.accessAppDeleted, true); assert.equal(dnsResult.cleanup.tunnelKept, true); assert.equal(dnsResult.cleanup.errors.length, 1); assert.match(dnsResult.cleanup.errors[0], /DNS/)
  assert.equal(dnsFailure.credentials.has(TUNNEL_TOKEN_REF), false); assert.equal(dnsFailure.credentials.has(CLOUDFLARE_API_TOKEN_REF), true)
  const tunnelFailure = makeHarness()
  tunnelFailure.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  tunnelFailure.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(tunnelFailure)
  const { fetchImpl, calls } = makeCleanupFetch({ tunnelListStatus: 500 })
  const tunnelResult = await cleanupFromUi(
    tunnelFailure.ctx,
    { host: '127.0.0.1:3080' },
    { deleteCloudflareResources: true, hostname: HOST, apiToken: 'api-token-test' },
    { fetchImpl },
  )
  assert.equal(tunnelResult.ok, true); assert.equal(tunnelResult.config.enabled, false); assert.equal(tunnelResult.cleanup.cloudResourcesDeleted, false); assert.equal(tunnelResult.cleanup.ingressRemoved, false)
  assert.equal(tunnelResult.cleanup.dnsRecordsDeleted, 0); assert.equal(tunnelResult.cleanup.accessAppDeleted, false); assert.equal(tunnelResult.cleanup.errors.some((error) => /Tunnel/.test(error)), true); assert.equal(calls.some((call) => call.method === 'PUT'), false)
  assert.equal(calls.some((call) => call.method === 'DELETE'), false, 'a failed shared-tunnel probe must not delete any cloud resource')
  assert.equal(tunnelFailure.credentials.has(CLOUDFLARE_API_TOKEN_REF), true, 'the saved API token stays for retry')
  assert.equal(calls.some((call) => call.method === 'DELETE' && call.pathname.startsWith('/zones/')), false)
})

test('cleanupFromUi rejects invalid and mismatched destructive hostnames before credentials or Cloudflare', async () => {
  const invalidHostnames = [
    ['missing', undefined],
    ['blank', '   '],
    ['non-string', 42],
    ['invalid label', 'not_valid.example.com'],
    ['IP address', '127.0.0.1'],
  ]
  for (const [label, hostname] of invalidHostnames) {
    const h = makeHarness()
    h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
    h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'api-token-test')
    saveEnabledConfig(h)
    const calls = instrumentCredentials(h)
    let cloudCalls = 0
    const body = { deleteCloudflareResources: true }
    if (hostname !== undefined) body.hostname = hostname
    await assert.rejects(
      cleanupFromUi(h.ctx, { host: '127.0.0.1:3080' }, body, { fetchImpl: async () => { cloudCalls += 1; throw new Error('must not call Cloudflare') } }),
      (error) => error.statusCode === 400 && error.code === 'invalid-hostname' && error.partial === undefined,
      String(label),
    )
    assert.deepEqual(calls, { describe: 0, resolve: 0, set: 0, unset: 0 }, String(label)); assert.equal(cloudCalls, 0, String(label)); assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true, String(label)); assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token', String(label))
    assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'api-token-test', String(label))
  }
  for (const [label, saved, requested] of [
    ['different hostname', HOST, 'other.example.com'],
    ['missing saved hostname', '', HOST],
    ['invalid saved hostname', 'not a host', HOST],
  ]) {
    const h = makeHarness()
    h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
    h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'api-token-test')
    saveEnabledConfig(h, { publicHostname: saved })
    const calls = instrumentCredentials(h)
    let cloudCalls = 0
    await assert.rejects(
      cleanupFromUi(h.ctx, { host: '127.0.0.1:3080' }, { deleteCloudflareResources: true, hostname: requested }, {
        fetchImpl: async () => { cloudCalls += 1; throw new Error('must not call Cloudflare') },
      }),
      (error) => error.statusCode === 409 && error.code === 'hostname-mismatch' && error.partial === undefined && /publicHostname/.test(error.message),
      String(label),
    )
    assert.deepEqual(calls, { describe: 0, resolve: 0, set: 0, unset: 0 }, String(label)); assert.equal(cloudCalls, 0, String(label)); assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true, String(label)); assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, saved, String(label))
    assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token', String(label))
  }
})

test('the cleanup HTTP route enforces owner, method, body cap, remote guard, validation and fixed error JSON', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'api-token-test')
  saveEnabledConfig(h)
  const calls = instrumentCredentials(h)
  const owner = { principal: { kind: 'owner' } }
  const provisionGetRes = makeResponse()
  await handleApi(h.ctx, { url: '/easydsh/api/provision', method: 'GET', headers: {} }, provisionGetRes, owner)
  assert.equal(provisionGetRes.status, 405); assert.equal(provisionGetRes.headers.allow, 'POST')
  const post = (headers, bodyText = '{}', socket) => makePostRequest('/easydsh/api/cleanup', bodyText, headers, socket)
  const wrongMethodRes = makeResponse()
  await handleApi(h.ctx, { url: '/easydsh/api/cleanup', method: 'GET', headers: {} }, wrongMethodRes, owner)
  assert.equal(wrongMethodRes.status, 405); assert.equal(wrongMethodRes.headers.allow, 'POST')
  const wrongTypeRes = makeResponse()
  await handleApi(h.ctx, post({ 'content-type': 'text/plain' }), wrongTypeRes, owner)
  assert.equal(wrongTypeRes.status, 415)
  const oversizedRes = makeResponse()
  await handleApi(h.ctx, {
    url: '/easydsh/api/cleanup',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(64 * 1024 + 1) },
  }, oversizedRes, owner)
  assert.equal(oversizedRes.status, 413); assert.equal(oversizedRes.headers.connection, 'close')
  const nonOwnerRes = makeResponse()
  await handleApi(h.ctx, post({ 'content-type': 'application/json' }), nonOwnerRes, { principal: { kind: 'share-viewer' } })
  assert.equal(nonOwnerRes.status, 403); assert.equal(JSON.parse(nonOwnerRes.body).code, 'owner-only')
  const remoteHeaderRes = makeResponse()
  await handleApi(h.ctx, post({ 'content-type': 'application/json', 'cf-ray': 'ray-1' }), remoteHeaderRes, owner)
  assert.equal(remoteHeaderRes.status, 403); assert.equal(JSON.parse(remoteHeaderRes.body).code, 'remote-save-disabled')
  const remoteSocketRes = makeResponse()
  await handleApi(h.ctx, post({ 'content-type': 'application/json' }, '{}', { remoteAddress: '192.168.1.20' }), remoteSocketRes, owner)
  assert.equal(remoteSocketRes.status, 403); assert.equal(JSON.parse(remoteSocketRes.body).code, 'remote-save-disabled')
  const invalidBoolRes = makeResponse()
  await handleApi(h.ctx, post({ 'content-type': 'application/json' }, JSON.stringify({ deleteCloudflareResources: 'yes' })), invalidBoolRes, owner)
  assert.equal(invalidBoolRes.status, 400); assert.equal(JSON.parse(invalidBoolRes.body).code, 'invalid-config')
  const invalidRes = makeResponse()
  await handleApi(h.ctx, post({ 'content-type': 'application/json' }, JSON.stringify({ deleteCloudflareResources: true, apiToken: '"bad"' })), invalidRes, owner)
  assert.equal(invalidRes.status, 400)
  const invalidPayload = JSON.parse(invalidRes.body)
  assert.equal(invalidPayload.ok, false); assert.equal(invalidPayload.code, 'invalid-hostname'); assert.equal(typeof invalidPayload.error, 'string'); assert.equal(Object.hasOwn(invalidPayload, 'partial'), false)
  const mismatchRes = makeResponse()
  await handleApi(h.ctx, post({ 'content-type': 'application/json' }, JSON.stringify({ deleteCloudflareResources: true, hostname: 'other.example.com', apiToken: '"bad"' })), mismatchRes, owner)
  assert.equal(mismatchRes.status, 409)
  const mismatchPayload = JSON.parse(mismatchRes.body)
  assert.equal(mismatchPayload.code, 'hostname-mismatch'); assert.equal(Object.hasOwn(mismatchPayload, 'partial'), false); assert.deepEqual(calls, { describe: 0, resolve: 0, set: 0, unset: 0 }); assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, HOST); assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token'); assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'api-token-test')
  const okRes = makeResponse()
  await handleApi(h.ctx, post({ 'content-type': 'application/json' }, '{}', { remoteAddress: '127.0.0.1' }), okRes, owner)
  assert.equal(okRes.status, 200)
  const payload = JSON.parse(okRes.body)
  assert.equal(payload.ok, true); assert.equal(payload.config.enabled, false); assert.equal(payload.cleanup.cloudResourcesDeleted, false); assert.equal(h.credentials.has(TUNNEL_TOKEN_REF), false)
  assert.equal(h.credentials.has(CLOUDFLARE_API_TOKEN_REF), false)
})


test('cleanupFromUi maps aborted cloud failures to non-partial 503 without local changes', async () => {
  const owner = { principal: { kind: 'owner' } }
  const proxied = await loadAdminWithCloudflareFailure('cleanup', 'aborted')
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(h)
  const calls = instrumentCredentials(h)
  const res = makeResponse()
  await proxied.handleApi(
    h.ctx,
    makePostRequest('/easydsh/api/cleanup', JSON.stringify({ deleteCloudflareResources: true, hostname: HOST })),
    res,
    owner,
  )
  assert.equal(res.status, 503)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false); assert.equal(payload.code, 'cleanup-aborted'); assert.equal(typeof payload.error, 'string'); assert.equal(Object.hasOwn(payload, 'partial'), false)
  assert.equal(calls.set, 0); assert.equal(calls.unset, 0); assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, HOST); assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token'); assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'stored-api-token')
})

test('provisionFromUi preserves existing cloud error mappings', async () => {
  const owner = { principal: { kind: 'owner' } }
  for (const [code, statusCode] of [['unsupported-identity', 400], ['access-policy-mismatch', 409], ['shared-tunnel-ambiguous', 409], ['permission', 502]]) {
    const proxied = await loadAdminWithCloudflareFailure('provision', code)
    const h = makeHarness()
    h.credentials.set(TUNNEL_TOKEN_REF, 'old-tunnel-token')
    h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'old-api-token')
    await assert.rejects(
      proxied.provisionFromUi(
        h.ctx,
        { host: '127.0.0.1:3080' },
        { config: uiConfig(), apiToken: 'api-token-test' },
        { fetchImpl: async () => { throw new Error('must not call Cloudflare') } },
      ),
      (error) => error.name === 'AdminError' && error.statusCode === statusCode && error.code === code && error.partial === undefined,
      code,
    )
    assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, false, code); assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, '', code); assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'old-tunnel-token', code); assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'old-api-token', code)
    assert.deepEqual(h.connectionEntry.fiber.effectiveConfig.trustedHosts, [], code)
  }
})

test('cleanupFromUi preflights local save before deleting cloud resources and reports partial if save fails afterwards', async () => {
  const preflightFail = makeHarness()
  preflightFail.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  preflightFail.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(preflightFail)
  const origResolve = preflightFail.ctx.credentials.resolve
  preflightFail.ctx.credentials.resolve = async (ref) => {
    if (ref === TUNNEL_TOKEN_REF) return undefined
    return origResolve(ref)
  }
  let cloudCalled = false
  await assert.rejects(
    cleanupFromUi(
      preflightFail.ctx,
      { host: '127.0.0.1:3080' },
      { deleteCloudflareResources: true, hostname: HOST, apiToken: 'api-token-test' },
      { fetchImpl: async () => { cloudCalled = true; throw new Error('must not call Cloudflare') } },
    ),
    (error) => error.statusCode === 500 && error.code === 'credentials-error' && error.partial === undefined,
  )
  assert.equal(cloudCalled, false)

  const partialFail = makeHarness()
  partialFail.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  partialFail.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(partialFail)
  partialFail.ctx.configEditor.editRow = async () => { throw new Error('disk write failed') }
  const partialCleanup = makeCleanupFetch()
  await assert.rejects(
    cleanupFromUi(
      partialFail.ctx,
      { host: '127.0.0.1:3080' },
      { deleteCloudflareResources: true, hostname: HOST, apiToken: 'api-token-test' },
      { fetchImpl: partialCleanup.fetchImpl },
    ),
    (error) => error.statusCode === 500
      && error.code === 'partial-cleanup'
      && error.partial === true
      && Array.isArray(error.partialDetails)
      && error.partialDetails.length === 2
      && error.partialDetails.some((detail) => detail.includes('disk write failed'))
      && error.partialDetails.some((detail) => detail.startsWith('cloudflare:')),
  )
  assert.equal(partialCleanup.calls.some((c) => c.method === 'PUT' && c.pathname.endsWith('/configurations')), true)
  assert.equal(partialCleanup.calls.some((c) => c.method === 'DELETE' && c.pathname === '/zones/zone-1/dns_records/dns-1'), true)
  assert.equal(partialCleanup.calls.some((c) => c.method === 'DELETE' && c.pathname === '/accounts/acct-1/access/apps/app-1'), true)
  assert.equal(partialFail.mainEntry.fiber.effectiveConfig.enabled, true)
  assert.equal(partialFail.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token')
  assert.equal(partialFail.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'stored-api-token')

  const abortedMidLookup = makeHarness()
  abortedMidLookup.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  abortedMidLookup.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(abortedMidLookup)
  const abortCredCalls = instrumentCredentials(abortedMidLookup)
  const controller = new AbortController()
  const baseCleanup = makeCleanupFetch()
  let abortedLookupCalls = 0
  const abortingFetch = async (url, init = {}) => {
    const pathname = new URL(url).pathname
    if (pathname.endsWith('/cfd_tunnel')) {
      abortedLookupCalls += 1
      controller.abort(new Error('user canceled'))
      assert.equal(init.signal?.aborted, true, 'abort signal must be forwarded to fetch')
      throw new DOMException('The operation was aborted', 'AbortError')
    }
    return baseCleanup.fetchImpl(url, init)
  }
  await assert.rejects(
    cleanupFromUi(
      abortedMidLookup.ctx,
      { host: '127.0.0.1:3080' },
      { deleteCloudflareResources: true, hostname: HOST, apiToken: 'api-token-test' },
      { fetchImpl: abortingFetch, signal: controller.signal },
    ),
    (error) => error.statusCode === 503 && error.code === 'cleanup-aborted' && error.partial === undefined,
  )
  assert.equal(abortedLookupCalls, 1)
  assert.equal(baseCleanup.calls.some((c) => c.method === 'PUT' || c.method === 'DELETE'), false)
  assert.equal(abortCredCalls.set, 0)
  assert.equal(abortCredCalls.unset, 0)
  assert.equal(abortedMidLookup.mainEntry.fiber.effectiveConfig.enabled, true)
  assert.equal(abortedMidLookup.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token')
  assert.equal(abortedMidLookup.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'stored-api-token')
})

async function withGlobalFetch(impl, run) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

function makeEventResponse() {
  const listeners = new Map()
  const res = {
    headersSent: false,
    destroyed: false,
    writableFinished: false,
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return res
    },
    off(event, handler) {
      const list = listeners.get(event) ?? []
      listeners.set(event, list.filter((item) => item !== handler))
      return res
    },
    removeListener(event, handler) { return res.off(event, handler) },
    listenerCount(event) { return (listeners.get(event) ?? []).length },
    emit(event) {
      for (const handler of [...(listeners.get(event) ?? [])]) handler()
    },
    writeHead(status, headers) { this.status = status ; this.headers = headers ; this.headersSent = true },
    end(text) { this.body = text ; this.writableFinished = true },
  }
  return res
}

function makeClosingPostRequest(path, bodyText, res, { finishedFirst = false } = {}) {
  return {
    url: path,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(bodyText)
      if (finishedFirst) res.writableFinished = true
      res.emit('close')
    },
  }
}

test('cleanupFromUi skips deleting a multi-destination Access app, keeps its record and still disables locally', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(h)
  const { fetchImpl, calls } = makeCleanupFetch({
    accessApps: [{
      id: 'app-1',
      name: `EasyDSH ${HOST}`,
      type: 'self_hosted',
      destinations: [
        { type: 'public', uri: `https://${HOST}/` },
        { type: 'public', uri: 'https://other.example.com/' },
      ],
    }],
  })
  const result = await cleanupFromUi(h.ctx, { host: '127.0.0.1:3080' }, { deleteCloudflareResources: true, hostname: HOST, apiToken: 'api-token-test' }, { fetchImpl })
  assert.equal(result.ok, true)
  assert.equal(result.config.enabled, false)
  assert.equal(result.cleanup.accessAppSkipped, 'multi-destination')
  assert.equal(result.cleanup.accessAppDeleted, false)
  assert.equal(result.cleanup.cloudResourcesDeleted, false)
  assert.equal(result.cleanup.ingressRemoved, true)
  assert.equal(result.cleanup.dnsRecordsDeleted, 1)
  assert.equal(calls.some((call) => call.method === 'DELETE' && call.pathname.includes('/access/apps/')), false)
  assert.equal(h.credentials.has(TUNNEL_TOKEN_REF), false)
  assert.equal(h.mainEntry.fiber.effectiveConfig.managedAccessAppId, 'app-1')
})

test('cleanupFromUi skips an external Access app without ownership proof', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(h, { managedAccessAppId: '' })
  const { fetchImpl, calls } = makeCleanupFetch({ accessApps: [{ id: 'app-ext', name: 'My App', type: 'self_hosted', domain: HOST }] })
  const result = await cleanupFromUi(h.ctx, { host: '127.0.0.1:3080' }, { deleteCloudflareResources: true, hostname: HOST, apiToken: 'api-token-test' }, { fetchImpl })
  assert.equal(result.ok, true)
  assert.equal(result.config.enabled, false)
  assert.equal(result.cleanup.accessAppSkipped, 'not-managed')
  assert.equal(result.cleanup.accessAppDeleted, false)
  assert.equal(result.cleanup.cloudResourcesDeleted, false)
  assert.equal(calls.some((call) => call.method === 'DELETE' && call.pathname.includes('/access/apps/')), false)
  assert.equal(calls.some((call) => call.method === 'GET' && call.pathname.endsWith('/policies')), false)
  assert.equal(h.mainEntry.fiber.effectiveConfig.managedAccessAppId, '')
})

test('cleanupFromUi deletes a legacy signature Access app when no id was recorded', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(h, { managedAccessAppId: '' })
  const { fetchImpl, calls } = makeCleanupFetch({
    accessApps: [{ id: 'app-legacy', name: `EasyDSH ${HOST}`, type: 'self_hosted', domain: HOST }],
    accessPolicies: { 'app-legacy': [{ id: 'p1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }] },
  })
  const result = await cleanupFromUi(h.ctx, { host: '127.0.0.1:3080' }, { deleteCloudflareResources: true, hostname: HOST, apiToken: 'api-token-test' }, { fetchImpl })
  assert.equal(result.ok, true)
  assert.equal(result.cleanup.accessAppDeleted, true)
  assert.equal(result.cleanup.accessAppSkipped, undefined)
  assert.equal(result.cleanup.cloudResourcesDeleted, true)
  assert.equal(calls.some((call) => call.method === 'DELETE' && call.pathname === '/accounts/acct-1/access/apps/app-legacy'), true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.managedAccessAppId, '')
})

test('provisionFromUi does not claim an external Access app and clears a stale managed id', async () => {
  const h = makeHarness()
  h.mainEntry.options.config.managedAccessAppId = 'app-stale'
  h.mainEntry.fiber.config.managedAccessAppId = 'app-stale'
  h.mainEntry.fiber.effectiveConfig.managedAccessAppId = 'app-stale'
  const baseFetch = makeFetch()
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const pathname = parsed.pathname.replace(/^\/client\/v4/, '')
    const method = init.method ?? 'GET'
    const send = (result) => ({ ok: true, status: 200, async json() { return { success: true, result } } })
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
      return send([{ id: 'app-ext', name: 'Custom App', aud: 'aud-ext', type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }])
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-ext/policies') {
      return send([{ id: 'p1', name: 'Custom allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }])
    }
    return baseFetch(url, init)
  }
  const result = await provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: 'api-token-test' }, { fetchImpl })
  assert.equal(result.ok, true)
  assert.equal(result.provision.accessAppReused, true)
  assert.equal(result.provision.accessAppManaged, false)
  assert.equal(h.mainEntry.fiber.effectiveConfig.managedAccessAppId, '')
})

test('provisionFromUi keeps the recorded managed id when reusing that exact Access app', async () => {
  const h = makeHarness()
  h.mainEntry.options.config.managedAccessAppId = 'app-recorded'
  h.mainEntry.fiber.config.managedAccessAppId = 'app-recorded'
  h.mainEntry.fiber.effectiveConfig.managedAccessAppId = 'app-recorded'
  const baseFetch = makeFetch()
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const pathname = parsed.pathname.replace(/^\/client\/v4/, '')
    const method = init.method ?? 'GET'
    const send = (result) => ({ ok: true, status: 200, async json() { return { success: true, result } } })
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
      return send([{ id: 'app-recorded', aud: 'aud-rec', type: 'self_hosted', domain: HOST }])
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-recorded/policies') {
      return send([{ id: 'p1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }])
    }
    return baseFetch(url, init)
  }
  const result = await provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: 'api-token-test' }, { fetchImpl })
  assert.equal(result.ok, true)
  assert.equal(result.provision.accessAppReused, true)
  assert.equal(result.provision.accessAppManaged, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.managedAccessAppId, 'app-recorded')
})

test('cleanupFromUi releases plugin-owned trustedHosts while preserving external entries', async () => {
  for (const deleteCloudflareResources of [false, true]) {
    const h = makeHarness()
    h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
    h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
    saveEnabledConfig(h, { managedTrustedHosts: [HOST] })
    h.connectionEntry.options.config.trustedHosts = [HOST, 'external.example.test']
    h.connectionEntry.fiber.effectiveConfig.trustedHosts = [HOST, 'external.example.test']
    const options = deleteCloudflareResources ? { fetchImpl: makeCleanupFetch().fetchImpl } : {}
    const result = await cleanupFromUi(h.ctx, { host: '127.0.0.1:3080' }, { deleteCloudflareResources, hostname: HOST, apiToken: 'api-token-test' }, options)
    assert.equal(result.ok, true, String(deleteCloudflareResources))
    assert.deepEqual(h.connectionEntry.options.config.trustedHosts, ['external.example.test'], String(deleteCloudflareResources))
    assert.deepEqual(h.connectionEntry.fiber.effectiveConfig.trustedHosts, ['external.example.test'], String(deleteCloudflareResources))
    assert.deepEqual(h.mainEntry.fiber.effectiveConfig.managedTrustedHosts, [], String(deleteCloudflareResources))
  }
})

test('provisionFromUi releases the old owned hostname when switching hostnames', async () => {
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'old-tunnel-token')
  saveEnabledConfig(h, { publicHostname: 'old.example.test', managedTrustedHosts: ['old.example.test'], managedAccessAppId: '' })
  h.connectionEntry.options.config.trustedHosts = ['old.example.test', 'external.example.test']
  h.connectionEntry.fiber.effectiveConfig.trustedHosts = ['old.example.test', 'external.example.test']
  const result = await provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig({ publicHostname: HOST }), apiToken: 'api-token-test' }, { fetchImpl: makeFetch() })
  assert.equal(result.ok, true)
  assert.deepEqual(h.connectionEntry.options.config.trustedHosts, ['external.example.test', HOST])
  assert.deepEqual(h.mainEntry.fiber.effectiveConfig.managedTrustedHosts, [HOST])
  assert.equal(h.mainEntry.fiber.effectiveConfig.managedAccessAppId, 'app-1')
})

test('handleApi /provision aborts on client close, maps to 503 provision-aborted and removes the close listener', async () => {
  const owner = { principal: { kind: 'owner' } }
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'old-tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'old-api-token')
  const res = makeEventResponse()
  const baseFetch = makeFetch()
  let appPostAttempts = 0
  let abortedSignalSeen = false
  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(url).pathname.replace(/^\/client\/v4/, '')
    const method = init.method ?? 'GET'
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') {
      appPostAttempts += 1
      res.emit('close')
      abortedSignalSeen = init.signal?.aborted === true
      throw new DOMException('The operation was aborted', 'AbortError')
    }
    if (init.signal?.aborted === true) throw new DOMException('The operation was aborted', 'AbortError')
    return baseFetch(url, init)
  }
  await withGlobalFetch(fetchImpl, async () => {
    await handleApi(h.ctx, makePostRequest('/easydsh/api/provision', JSON.stringify({ config: uiConfig(), apiToken: 'api-token-test' })), res, owner)
  })
  assert.equal(res.status, 503)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.equal(payload.code, 'provision-aborted')
  assert.equal(Object.hasOwn(payload, 'partial'), false)
  assert.equal(appPostAttempts, 1)
  assert.equal(abortedSignalSeen, true)
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'old-tunnel-token')
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'old-api-token')
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, false)
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, '')
  assert.deepEqual(h.connectionEntry.fiber.effectiveConfig.trustedHosts, [])
  assert.equal(res.listenerCount('close'), 0)
})

test('handleApi /provision does not abort when close arrives after writableFinished is true', async () => {
  const owner = { principal: { kind: 'owner' } }
  const h = makeHarness()
  const res = makeEventResponse()
  const baseFetch = makeFetch()
  let closeEmitted = false
  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(url).pathname.replace(/^\/client\/v4/, '')
    const method = init.method ?? 'GET'
    if (!closeEmitted && method === 'POST' && pathname === '/accounts/acct-1/access/apps') {
      closeEmitted = true
      res.writableFinished = true
      res.emit('close')
      assert.equal(init.signal?.aborted, false)
    }
    return baseFetch(url, init)
  }
  await withGlobalFetch(fetchImpl, async () => {
    await handleApi(h.ctx, makePostRequest('/easydsh/api/provision', JSON.stringify({ config: uiConfig(), apiToken: 'api-token-test' })), res, owner)
  })
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.provision.accessAppCreated, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, HOST)
  assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes(HOST), true)
  assert.equal(res.listenerCount('close'), 0)
})

test('handleApi /provision refuses before any cloud or local write when the client closes during body read', async () => {
  const owner = { principal: { kind: 'owner' } }
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'old-tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'old-api-token')
  const credCalls = instrumentCredentials(h)
  const res = makeEventResponse()
  let fetchCalls = 0
  await withGlobalFetch(async () => { fetchCalls += 1 ; throw new Error('must not call Cloudflare') }, async () => {
    const req = makeClosingPostRequest('/easydsh/api/provision', JSON.stringify({ config: uiConfig(), apiToken: 'api-token-test' }), res)
    await handleApi(h.ctx, req, res, owner)
  })
  assert.equal(res.status, 503)
  assert.equal(JSON.parse(res.body).code, 'provision-aborted')
  assert.equal(fetchCalls, 0)
  assert.deepEqual(credCalls, { describe: 0, resolve: 0, set: 0, unset: 0 })
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, false)
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'old-tunnel-token')
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'old-api-token')
  assert.equal(res.listenerCount('close'), 0)
})

test('handleApi /cleanup refuses before any cloud or local change when the client closes during body read', async () => {
  const owner = { principal: { kind: 'owner' } }
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(h)
  const credCalls = instrumentCredentials(h)
  const res = makeEventResponse()
  let fetchCalls = 0
  await withGlobalFetch(async () => { fetchCalls += 1 ; throw new Error('must not call Cloudflare') }, async () => {
    const req = makeClosingPostRequest('/easydsh/api/cleanup', JSON.stringify({ deleteCloudflareResources: true, hostname: HOST, apiToken: 'api-token-test' }), res)
    await handleApi(h.ctx, req, res, owner)
  })
  assert.equal(res.status, 503)
  assert.equal(JSON.parse(res.body).code, 'cleanup-aborted')
  assert.equal(fetchCalls, 0)
  assert.deepEqual(credCalls, { describe: 0, resolve: 0, set: 0, unset: 0 })
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, HOST)
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'tunnel-token')
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'stored-api-token')
  assert.equal(res.listenerCount('close'), 0)
})

test('handleApi /cleanup does not abort when close arrives after writableFinished is true', async () => {
  const owner = { principal: { kind: 'owner' } }
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(h)
  const res = makeEventResponse()
  const req = makeClosingPostRequest('/easydsh/api/cleanup', JSON.stringify({}), res, { finishedFirst: true })
  await handleApi(h.ctx, req, res, owner)
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.config.enabled, false)
  assert.equal(h.credentials.has(TUNNEL_TOKEN_REF), false)
  assert.equal(res.listenerCount('close'), 0)
})

test('handleApi /cleanup aborts during cloud deletion, still disables locally, clears the Tunnel Token and keeps the saved API Token', async () => {
  const owner = { principal: { kind: 'owner' } }
  const h = makeHarness()
  h.credentials.set(TUNNEL_TOKEN_REF, 'tunnel-token')
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'stored-api-token')
  saveEnabledConfig(h)
  const res = makeEventResponse()
  const base = makeCleanupFetch()
  let closeEmitted = false
  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(url).pathname.replace(/^\/client\/v4/, '')
    const method = init.method ?? 'GET'
    if (!closeEmitted && method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      closeEmitted = true
      res.emit('close')
    }
    if (init.signal?.aborted === true) throw new DOMException('The operation was aborted', 'AbortError')
    return base.fetchImpl(url, init)
  }
  await withGlobalFetch(fetchImpl, async () => {
    const req = makePostRequest('/easydsh/api/cleanup', JSON.stringify({ deleteCloudflareResources: true, hostname: HOST, apiToken: 'api-token-test' }))
    await handleApi(h.ctx, req, res, owner)
  })
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.config.enabled, false)
  assert.equal(payload.cleanup.cloudResourcesDeleted, false)
  assert.equal(payload.cleanup.errors.length > 0, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, false)
  assert.equal(h.mainEntry.fiber.effectiveConfig.managedAccessAppId, 'app-1')
  assert.equal(h.credentials.has(TUNNEL_TOKEN_REF), false)
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'stored-api-token')
  assert.equal(res.listenerCount('close'), 0)
})

test('cleanupFromUi returns 503 cleanup-aborted when cleanup made no cloud writes and the client disconnected', async () => {
  const h = makeHarness()
  const tunnelToken = 'w4-cleanup-tunnel-token'
  const apiToken = 'w4-cleanup-api-token'
  const pastedApiToken = 'w4-cleanup-pasted-token'
  h.credentials.set(TUNNEL_TOKEN_REF, tunnelToken)
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiToken)
  saveEnabledConfig(h)
  const credCalls = instrumentCredentials(h)
  const controller = new AbortController()
  const base = makeCleanupFetch({ accessApps: [], tunnels: [], dnsRecords: [] })
  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(url).pathname
    const method = init.method ?? 'GET'
    if (method === 'GET' && pathname.endsWith('/access/apps')) controller.abort(new Error('client disconnected'))
    return base.fetchImpl(url, init)
  }
  await assert.rejects(
    cleanupFromUi(
      h.ctx,
      { host: '127.0.0.1:3080' },
      { deleteCloudflareResources: true, hostname: HOST, apiToken: pastedApiToken },
      { fetchImpl, signal: controller.signal },
    ),
    (error) => error.statusCode === 503 && error.code === 'cleanup-aborted' && error.partial === undefined,
  )
  assert.equal(credCalls.set, 0)
  assert.equal(credCalls.unset, 0)
  assert.equal(base.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, HOST)
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), tunnelToken)
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), apiToken)
})

test('cleanupFromUi reports partial-cleanup when cloud cleanup recorded errors and the local disable save fails', async () => {
  const h = makeHarness()
  const tunnelToken = 'w4-partial-tunnel-token'
  const apiToken = 'w4-partial-api-token'
  const pastedApiToken = 'w4-partial-pasted-token'
  h.credentials.set(TUNNEL_TOKEN_REF, tunnelToken)
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiToken)
  saveEnabledConfig(h)
  h.ctx.configEditor.editRow = async () => { throw new Error('disk write failed') }
  const { fetchImpl, calls } = makeCleanupFetch({ tunnelListStatus: 500, accessApps: [] })
  await assert.rejects(
    cleanupFromUi(
      h.ctx,
      { host: '127.0.0.1:3080' },
      { deleteCloudflareResources: true, hostname: HOST, apiToken: pastedApiToken },
      { fetchImpl },
    ),
    (error) => {
      if (error.statusCode !== 500 || error.code !== 'partial-cleanup' || error.partial !== true) return false
      if (!Array.isArray(error.partialDetails) || error.partialDetails.length !== 2) return false
      const cloudDetail = error.partialDetails.find((detail) => detail.startsWith('cloudflare:'))
      return error.partialDetails.some((detail) => detail.includes('disk write failed'))
        && cloudDetail !== undefined
        && cloudDetail.includes('未确认删除任何云端资源')
        && !cloudDetail.includes('已删除')
        && error.message.includes('未确认删除任何云端资源')
        && !error.message.includes('云端资源已删除')
    },
  )
  assert.equal(calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true)
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), tunnelToken)
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), apiToken)
})

test('cleanupFromUi returns 503 cleanup-aborted when the shared tunnel probe is canceled before any cloud write', async () => {
  const h = makeHarness()
  const tunnelToken = 't0-mpheonv-cqyvhb-mlcaq'
  const apiToken = 'a9-iokfaow-rjl-frbzo'
  const pastedApiToken = 'p6-rjhkobz-geouio-odwaz'
  h.credentials.set(TUNNEL_TOKEN_REF, tunnelToken)
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiToken)
  saveEnabledConfig(h)
  const credCalls = instrumentCredentials(h)
  const controller = new AbortController()
  const base = makeCleanupFetch({ accessApps: [] })
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    if ((init.method ?? 'GET') === 'GET' && parsed.pathname.endsWith('/accounts/acct-1/cfd_tunnel')) {
      controller.abort(new Error('client disconnected'))
    }
    return base.fetchImpl(url, init)
  }
  await assert.rejects(
    cleanupFromUi(
      h.ctx,
      { host: '127.0.0.1:3080' },
      { deleteCloudflareResources: true, hostname: HOST, apiToken: pastedApiToken },
      { fetchImpl, signal: controller.signal },
    ),
    (error) => error.statusCode === 503 && error.code === 'cleanup-aborted' && error.partial === undefined,
  )
  assert.equal(credCalls.set, 0)
  assert.equal(credCalls.unset, 0)
  assert.equal(base.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
  assert.equal(base.calls.some((call) => call.method === 'GET' && call.pathname === '/accounts/acct-1/cfd_tunnel'), true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, HOST)
  assert.equal(h.mainEntry.fiber.effectiveConfig.managedAccessAppId, 'app-1')
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), tunnelToken)
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), apiToken)
})


test('provisionFromUi restores the stored API token before the compensating reload runs', async () => {
  const oldApiToken = 'w4-old-api-token'
  const newApiToken = 'w4-new-api-token'
  const run = async (initialToken) => {
    const h = makeHarness()
    if (initialToken !== undefined) h.credentials.set(CLOUDFLARE_API_TOKEN_REF, initialToken)
    let mainAttempts = 0
    let tokenAtSaveAttempt
    let tokenAtCompensatingReload
    const originalEditRow = h.ctx.configEditor.editRow
    h.ctx.configEditor.editRow = async (entry, change) => {
      if (entry === h.mainEntry) {
        mainAttempts += 1
        if (mainAttempts === 1) {
          tokenAtSaveAttempt = h.credentials.get(CLOUDFLARE_API_TOKEN_REF)
          throw new Error('simulated reload failure')
        }
        if (mainAttempts === 2) tokenAtCompensatingReload = h.credentials.get(CLOUDFLARE_API_TOKEN_REF)
      }
      return originalEditRow(entry, change)
    }
    await assert.rejects(
      provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: newApiToken }, { fetchImpl: makeFetch() }),
      /simulated reload failure/,
    )
    return { h, mainAttempts, tokenAtSaveAttempt, tokenAtCompensatingReload }
  }
  const stored = await run(oldApiToken)
  assert.equal(stored.mainAttempts, 2)
  assert.equal(stored.tokenAtSaveAttempt, newApiToken)
  assert.equal(stored.tokenAtCompensatingReload, oldApiToken)
  assert.notEqual(stored.tokenAtCompensatingReload, newApiToken)
  assert.equal(stored.h.credentials.get(CLOUDFLARE_API_TOKEN_REF), oldApiToken)
  assert.equal(stored.h.credentials.has(TUNNEL_TOKEN_REF), false)
  const absent = await run(undefined)
  assert.equal(absent.mainAttempts, 2)
  assert.equal(absent.tokenAtSaveAttempt, newApiToken)
  assert.equal(absent.tokenAtCompensatingReload, undefined)
  assert.equal(absent.h.credentials.has(CLOUDFLARE_API_TOKEN_REF), false)
})

test('provisionFromUi attempts the pasted API token restore once when the rollback restore fails', async () => {
  const oldApiToken = 'old-api-token-rollback'
  const newApiToken = 'new-api-token-rollback'
  const h = makeHarness()
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, oldApiToken)
  let mainAttempts = 0
  const originalEditRow = h.ctx.configEditor.editRow
  h.ctx.configEditor.editRow = async (entry, change) => {
    if (entry === h.mainEntry && mainAttempts === 0) { mainAttempts += 1 ; throw new Error('simulated reload failure') }
    return originalEditRow(entry, change)
  }
  const originalSet = h.ctx.credentials.set
  let apiTokenSetCalls = 0
  h.ctx.credentials.set = async (ref, value) => {
    if (ref === CLOUDFLARE_API_TOKEN_REF) {
      apiTokenSetCalls += 1
      if (apiTokenSetCalls >= 2) throw new Error('simulated restore failure')
    }
    return originalSet(ref, value)
  }
  await assert.rejects(
    provisionFromUi(h.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig(), apiToken: newApiToken }, { fetchImpl: makeFetch() }),
    (error) => error.statusCode === 500
      && error.code === 'partial-save'
      && error.partial === true
      && Array.isArray(error.partialDetails)
      && error.partialDetails.length === 1
      && error.partialDetails[0].startsWith('credentials:')
      && error.partialDetails[0].includes('simulated restore failure')
      && error.message.includes('simulated reload failure')
      && error.message.split('simulated restore failure').length === 2,
  )
  assert.equal(apiTokenSetCalls, 2, 'initial save plus exactly one restore attempt')
  assert.equal(mainAttempts, 1, 'no compensating reload after the restore hook failed')
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), newApiToken)
  assert.equal(h.credentials.has(TUNNEL_TOKEN_REF), false)
})

test('an enabled legacy dsh-remote row blocks enabling and provisioning before any credential or cloud write', async () => {
  const h = makeHarness()
  const legacyConfig = { enabled: true, publicHostname: HOST }
  const legacyEntry = { options: { id: 'dsh-remote', name: '@local/dsh-pi/remote', config: legacyConfig }, fiber: { effectiveConfig: legacyConfig } }
  const originalEntries = h.ctx.configEditor.entries
  h.ctx.configEditor.entries = () => [...originalEntries(), legacyEntry]
  const credCalls = instrumentCredentials(h)
  const isConflict = (error) => error.statusCode === 409 && error.code === 'legacy-remote-enabled' && /DSH-Remote/.test(error.message)
  await assert.rejects(
    saveConfig(h.ctx, { host: '127.0.0.1:3080' }, {
      config: uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }),
      tunnelToken: 'migration-tunnel-token-1',
    }),
    isConflict,
  )
  let cloudCalls = 0
  await assert.rejects(
    provisionFromUi(
      h.ctx,
      { host: '127.0.0.1:3080' },
      { config: uiConfig({ publicHostname: HOST }), apiToken: 'api-migration-provision-token' },
      { fetchImpl: async () => { cloudCalls += 1; throw new Error('must not call Cloudflare') } },
    ),
    isConflict,
  )
  assert.equal(credCalls.set, 0)
  assert.equal(credCalls.unset, 0)
  assert.equal(cloudCalls, 0)
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, false)
})

test('a disabled legacy dsh-remote row does not block enabling EasyDSH', async () => {
  const h = makeHarness()
  const legacyConfig = { enabled: false, publicHostname: HOST }
  const legacyEntry = { options: { id: 'dsh-remote', name: '@local/dsh-pi/remote', config: legacyConfig }, fiber: { effectiveConfig: legacyConfig } }
  const originalEntries = h.ctx.configEditor.entries
  h.ctx.configEditor.entries = () => [...originalEntries(), legacyEntry]
  const result = await saveConfig(h.ctx, { host: '127.0.0.1:3080' }, {
    config: uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }),
    tunnelToken: 'migration-tunnel-token-2',
  })
  assert.equal(result.ok, true)
  assert.equal(result.config.enabled, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true)
  assert.equal(h.credentials.has(TUNNEL_TOKEN_REF), true)
})

test('raw-enabled and effective-enabled legacy rows both block enabling EasyDSH', async () => {
  for (const [rawEnabled, effectiveEnabled] of [[true, false], [false, true]]) {
    const h = makeHarness()
    const legacyEntry = {
      options: { id: 'dsh-remote', name: '@local/dsh-pi/remote', config: { enabled: rawEnabled, publicHostname: HOST } },
      fiber: { effectiveConfig: { enabled: effectiveEnabled, publicHostname: HOST } },
    }
    const originalEntries = h.ctx.configEditor.entries
    h.ctx.configEditor.entries = () => [...originalEntries(), legacyEntry]
    const credCalls = instrumentCredentials(h)
    await assert.rejects(
      saveConfig(h.ctx, { host: '127.0.0.1:3080' }, {
        config: uiConfig({ enabled: true, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }),
        tunnelToken: 'raw-effective-legacy-guard-token',
      }),
      (error) => error.statusCode === 409 && error.code === 'legacy-remote-enabled',
    )
    assert.equal(credCalls.set, 0)
    assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, false)
  }
})

test('provision keeps missing-entry and remote-save guard precedence over the legacy conflict', async () => {
  const legacyEntry = { options: { id: 'dsh-remote', name: '@local/dsh-pi/remote', config: { enabled: true } }, fiber: { effectiveConfig: { enabled: true } } }
  const proxied = makeHarness()
  const originalProxied = proxied.ctx.configEditor.entries
  proxied.ctx.configEditor.entries = () => [...originalProxied(), legacyEntry]
  let cloudCalls = 0
  const fetchImpl = async () => { cloudCalls += 1; throw new Error('must not call Cloudflare') }
  await assert.rejects(
    provisionFromUi(proxied.ctx, { host: '127.0.0.1:3080', 'cf-ray': 'ray-1' }, { config: uiConfig({ publicHostname: HOST }), apiToken: 'api-guard-precedence-token' }, { fetchImpl }),
    (error) => error.statusCode === 403 && error.code === 'remote-save-disabled',
  )
  const missing = makeHarness()
  missing.ctx.configEditor.entries = () => [missing.connectionEntry, legacyEntry]
  await assert.rejects(
    provisionFromUi(missing.ctx, { host: '127.0.0.1:3080' }, { config: uiConfig({ publicHostname: HOST }), apiToken: 'api-guard-precedence-token' }, { fetchImpl }),
    (error) => error.statusCode === 404 && error.code === 'missing-entry',
  )
  assert.equal(cloudCalls, 0)
})

test('cleanupFromUi fails closed on ambiguous shared tunnels and keeps the saved API token for retry', async () => {
  const h = makeHarness()
  const tunnelToken = 'cleanup-dual-tunnel-token'
  const apiToken = 'cleanup-dual-stored-api-token'
  const pastedApiToken = 'cleanup-dual-pasted-api-token'
  h.credentials.set(TUNNEL_TOKEN_REF, tunnelToken)
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiToken)
  saveEnabledConfig(h)
  const { fetchImpl, calls } = makeCleanupFetch({ tunnels: [
    { id: 'tunnel-new', name: 'easydsh', config_src: 'cloudflare' },
    { id: 'tunnel-old', name: 'dsh-remote', config_src: 'cloudflare' },
  ] })
  const result = await cleanupFromUi(
    h.ctx,
    { host: '127.0.0.1:3080' },
    { deleteCloudflareResources: true, hostname: HOST, apiToken: pastedApiToken },
    { fetchImpl },
  )
  assert.equal(result.ok, true)
  assert.equal(result.config.enabled, false)
  assert.equal(result.cleanup.cloudResourcesDeleted, false)
  assert.equal(result.cleanup.accessAppDeleted, false)
  assert.equal(result.cleanup.ingressRemoved, false)
  assert.equal(result.cleanup.dnsRecordsDeleted, 0)
  assert.equal(result.cleanup.tunnelKept, true)
  assert.equal(result.cleanup.errors.length, 1)
  assert.match(result.cleanup.errors[0], /多个 EasyDSH 共享 Tunnel/)
  assert.equal(calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
  assert.equal(h.credentials.has(TUNNEL_TOKEN_REF), false)
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), apiToken)
})

test('cleanupFromUi reports partial-cleanup without claiming deletion when ambiguous tunnels coincide with a local save failure', async () => {
  const h = makeHarness()
  const tunnelToken = 'cleanup-partial-dual-tunnel-token'
  const apiToken = 'cleanup-partial-dual-api-token'
  const pastedApiToken = 'cleanup-partial-dual-pasted-token'
  h.credentials.set(TUNNEL_TOKEN_REF, tunnelToken)
  h.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiToken)
  saveEnabledConfig(h)
  h.ctx.configEditor.editRow = async () => { throw new Error('disk write failed during ambiguity cleanup') }
  const { fetchImpl, calls } = makeCleanupFetch({ tunnels: [
    { id: 'tunnel-new', name: 'easydsh', config_src: 'cloudflare' },
    { id: 'tunnel-old', name: 'dsh-remote', config_src: 'cloudflare' },
  ] })
  await assert.rejects(
    cleanupFromUi(
      h.ctx,
      { host: '127.0.0.1:3080' },
      { deleteCloudflareResources: true, hostname: HOST, apiToken: pastedApiToken },
      { fetchImpl },
    ),
    (error) => {
      if (error.statusCode !== 500 || error.code !== 'partial-cleanup' || error.partial !== true) return false
      const cloudDetail = error.partialDetails?.find((detail) => detail.startsWith('cloudflare:'))
      return Array.isArray(error.partialDetails) && error.partialDetails.length === 2
        && cloudDetail !== undefined
        && cloudDetail.includes('未确认删除任何云端资源')
        && !cloudDetail.includes('云端资源已删除')
        && error.message.includes('未确认删除任何云端资源')
        && !error.message.includes('云端资源已删除')
    },
  )
  assert.equal(calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), tunnelToken)
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), apiToken)
})

test('disabling and non-destructive cleanup remain available while a legacy row is still enabled', async () => {
  const legacyEntry = { options: { id: 'dsh-remote', name: '@local/dsh-pi/remote', config: { enabled: true } }, fiber: { effectiveConfig: { enabled: true } } }
  const cleanup = makeHarness()
  const originalCleanupEntries = cleanup.ctx.configEditor.entries
  cleanup.ctx.configEditor.entries = () => [...originalCleanupEntries(), legacyEntry]
  cleanup.credentials.set(TUNNEL_TOKEN_REF, 'non-destructive-tunnel-token')
  cleanup.credentials.set(CLOUDFLARE_API_TOKEN_REF, 'non-destructive-api-token')
  saveEnabledConfig(cleanup)
  const cleaned = await cleanupFromUi(cleanup.ctx, { host: '127.0.0.1:3080' }, { deleteCloudflareResources: false })
  assert.equal(cleaned.ok, true)
  assert.equal(cleaned.config.enabled, false)
  assert.equal(cleaned.cleanup.cloudResourcesDeleted, false)
  assert.equal(cleanup.credentials.has(TUNNEL_TOKEN_REF), false)
  assert.equal(cleanup.credentials.has(CLOUDFLARE_API_TOKEN_REF), false)

  const disabling = makeHarness()
  const originalDisablingEntries = disabling.ctx.configEditor.entries
  disabling.ctx.configEditor.entries = () => [...originalDisablingEntries(), legacyEntry]
  disabling.credentials.set(TUNNEL_TOKEN_REF, 'pause-tunnel-token')
  saveEnabledConfig(disabling)
  const saved = await saveConfig(disabling.ctx, { host: '127.0.0.1:3080' }, {
    config: uiConfig({ enabled: false, publicHostname: HOST, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }),
  })
  assert.equal(saved.ok, true)
  assert.equal(saved.config.enabled, false)
  assert.equal(disabling.mainEntry.fiber.effectiveConfig.enabled, false)
})
