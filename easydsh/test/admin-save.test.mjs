import test from 'node:test'
import assert from 'node:assert/strict'
import { handleApi, saveConfig } from '../src/admin.js'
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
function uiConfig(overrides = {}) {
  return { enabled: true, publicHostname: 'dsh.example.test', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud', allowedIdentities: ['alice@example.test'], clockSkewSeconds: 0, ...overrides }
}
function makeHarness(options = {}) {
  let stored = options.stored
  const envToken = options.envToken
  const calls = { set: [], unset: 0, editRowAttempts: [], editRows: [] }
  const initialTrusted = [...(options.trustedHosts ?? [])]
  const initial = { ...uiConfig({ publicHostname: '', ...(options.mainConfig ?? {}) }), credentialRevision: '' }
  const mainEntry = { options: { id: 'easydsh', name: 'easydsh', config: { ...initial } }, fiber: { state: 2, config: { ...initial }, effectiveConfig: { ...initial } } }
  const connectionEntry = { options: { id: 'connection', name: '@deepseek-ai/dsh-client-connection', config: { trustedHosts: options.connectionRawTrustedHosts ?? { __jsExpr: 'ctx.webStartup.trustedHosts' } } }, fiber: { effectiveConfig: { trustedHosts: [...initialTrusted] } } }
  const ctx = {
    webServer: { getOrigin: () => 'http://127.0.0.1:3080' },
    configEditor: {
      entries: () => [mainEntry, connectionEntry],
      async edit(entry, change) {
        if (options.failConnectionEdit) throw new Error('connection edit failed')
        await tick(options.delay ?? 0)
        const next = change(structuredClone(entry.options.config))
        entry.options.config = next
        entry.fiber.effectiveConfig = {
          ...entry.fiber.effectiveConfig,
          trustedHosts: Array.isArray(next.trustedHosts) ? [...next.trustedHosts] : [...initialTrusted],
        }
      },
      async editRow(entry, change) {
        await tick(options.delay ?? 0)
        const next = change(structuredClone(entry.options.config))
        calls.editRowAttempts.push(next)
        if (options.failEditRow?.(next, calls.editRowAttempts.length)) {
          if (options.touchMainConfigOnFailure) entry.fiber.config = { ...entry.fiber.config, credentialRevision: 'rolled-back' }
          throw new Error('easydsh: apply failed (simulated)')
        }
        entry.options.config = next
        entry.fiber.config = next
        entry.fiber.effectiveConfig = { ...next }
        calls.editRows.push(next)
      },
    },
    credentials: {
      async describe() {
        if (options.failDescribeAfterWrite && calls.editRows.length > 0) throw new Error('state backend unavailable')
        if (stored !== undefined) return { configured: true, source: 'file' }
        if (envToken !== undefined) return { configured: true, source: 'env' }
        return { configured: false }
      },
      async resolve() {
        if (stored !== undefined) return { value: stored, source: 'file' }
        if (envToken !== undefined) return { value: envToken, source: 'env' }
        return undefined
      },
      async set(ref, value) {
        await tick(options.credentialDelay ?? 0)
        if (options.failCredentialRestore && calls.set.length > 0) throw new Error('credentials restore failed')
        stored = value
        calls.set.push(value)
      },
      async unset() { await tick(options.credentialDelay ?? 0) ; stored = undefined ; calls.unset += 1 },
    },
  }
  return { ctx, mainEntry, connectionEntry, calls, get stored() { return stored } }
}
const headers = { host: '127.0.0.1:3080' }

test('concurrent saves are serialized: a failing save cannot roll back a later successful token/config', async () => {
  const h = makeHarness({ delay: 2, credentialDelay: 2, failEditRow: (next) => next.publicHostname === 'bad.example.test' })
  const bad = saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: 'bad.example.test' }), tunnelToken: 'bad-token' })
  const good = saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: 'good.example.test' }), tunnelToken: 'good-token' })
  await assert.rejects(bad, /simulated/)
  const result = await good
  assert.equal(result.ok, true); assert.equal(h.stored, 'good-token'); assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, 'good.example.test'); assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes('good.example.test'), true)
  assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes('bad.example.test'), false)
})

test('a pasted public URL and bare team name are saved in canonical form and auto-trusted', async () => {
  const h = makeHarness({ stored: 'token-1' })
  const result = await saveConfig(h.ctx, headers, {
    config: uiConfig({ publicHostname: 'https://DSH.Example.test/', teamDomain: 'my-team' }),
  })
  assert.equal(result.ok, true); assert.equal(result.config.publicHostname, 'dsh.example.test'); assert.equal(result.config.teamDomain, 'https://my-team.cloudflareaccess.com'); assert.equal(result.hostTrusted, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, 'dsh.example.test'); assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes('dsh.example.test'), true)
})

test('clearing a stored token while enabled is rejected with token-missing and an actionable, action-specific prompt', async () => {
  const host = 'dsh.example.test'
  const harness = () => makeHarness({
    stored: 'stored-token',
    trustedHosts: [host],
    mainConfig: { enabled: true, publicHostname: host, tunnelMode: 'token' },
  })
  const h = harness()
  const configBefore = structuredClone(h.mainEntry.fiber.effectiveConfig)
  await assert.rejects(
    saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: host }), clearTunnelToken: true }),
    (error) => error.statusCode === 400 && error.code === 'token-missing' && /不能清除 Tunnel Token/.test(error.message),
  )
  assert.equal(h.stored, 'stored-token'); assert.deepEqual(h.mainEntry.fiber.effectiveConfig, configBefore); assert.equal(h.calls.unset, 0); assert.equal(h.calls.editRowAttempts.length, 0)
  const noAction = makeHarness({ trustedHosts: [host], mainConfig: { enabled: true, publicHostname: host, tunnelMode: 'token' }, })
  await assert.rejects(
    saveConfig(noAction.ctx, headers, { config: uiConfig({ publicHostname: host }) }),
    (error) => error.statusCode === 400 && error.code === 'token-missing' && /Tunnel Token 不可用/.test(error.message) && !/清除/.test(error.message),
  )
  assert.equal(noAction.calls.unset, 0); assert.equal(noAction.calls.editRowAttempts.length, 0)
})

test('a final state read failure after a complete save returns state-read-failed and keeps the new values', async () => {
  const host = 'new.dsh.example.test'
  const h = makeHarness({
    stored: 'old-stored-token',
    trustedHosts: ['old.dsh.example.test'],
    mainConfig: { enabled: true, publicHostname: 'old.dsh.example.test', tunnelMode: 'token' },
    failDescribeAfterWrite: true,
  })
  const res = {
    headersSent: false,
    destroyed: false,
    writeHead(status, responseHeaders) { this.status = status ; this.headers = responseHeaders ; this.headersSent = true },
    end(text) { this.body = text },
  }
  const body = { config: uiConfig({ publicHostname: host }), tunnelToken: 'new-tunnel-token', apiToken: 'api-token-test', }
  const req = {
    url: '/easydsh/api/config',
    method: 'POST',
    headers: { host: '127.0.0.1:3080', 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
  }
  await handleApi(h.ctx, req, res, { principal: { kind: 'owner' } })
  const payload = JSON.parse(res.body)
  assert.equal(res.status, 500); assert.equal(payload.code, 'state-read-failed'); assert.equal(payload.partial, true); assert.equal(payload.partialDetails.length, 1)
  assert.match(payload.partialDetails[0], /state: .*state backend unavailable/i); assert.equal(Object.hasOwn(payload, 'config'), false); assert.equal(Object.hasOwn(payload, 'tokenSource'), false); assert.equal(h.mainEntry.fiber.effectiveConfig.enabled, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, host); assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes(host), true); assert.deepEqual(h.calls.set, ['new-tunnel-token', 'api-token-test']); assert.equal(h.calls.unset, 0)
})

test('a rejected main edit is not turned into partial: untouched credentials stay and a clean 400 is kept', async () => {
  const host = 'dsh.example.test'
  const env = makeHarness({
    stored: 'keep-token',
    trustedHosts: [host],
    mainConfig: { enabled: true, publicHostname: host, tunnelMode: 'token' },
    failEditRow: (next) => next.teamDomain === 'https://other.cloudflareaccess.com',
  })
  await assert.rejects(
    saveConfig(env.ctx, headers, { config: uiConfig({ publicHostname: host, teamDomain: 'https://other.cloudflareaccess.com' }) }),
    /simulated/,
  )
  assert.equal(env.stored, 'keep-token'); assert.equal(env.calls.set.length, 0); assert.equal(env.calls.unset, 0); assert.equal(env.mainEntry.fiber.effectiveConfig.teamDomain, 'https://team.cloudflareaccess.com')
  const h = makeHarness({
    stored: 'old-token',
    trustedHosts: [host],
    mainConfig: { enabled: true, publicHostname: host, tunnelMode: 'token' },
    failEditRow: () => true,
  })
  await assert.rejects(
    saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: host }), tunnelToken: 'new-token' }),
    (error) => error.statusCode === 400 && error.partial === undefined,
  )
  assert.equal(h.calls.editRowAttempts.length, 1); assert.equal(h.stored, 'old-token')
})

test('a failed credentials restore returns partial and reports the unrestored store', async () => {
  const host = 'dsh.example.test'
  const h = makeHarness({
    stored: 'old-token',
    trustedHosts: [host],
    mainConfig: { enabled: true, publicHostname: host, tunnelMode: 'token' },
    failEditRow: (next) => next.publicHostname === 'partial.example.test',
    failCredentialRestore: true,
  })
  await assert.rejects(
    saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: 'partial.example.test' }), tunnelToken: 'new-token' }),
    (error) => error.statusCode === 500
      && error.code === 'partial-save'
      && error.partial === true
      && /credentials/.test(String(error.partialDetails?.join(' '))),
  )
})

test('a token set from an env fallback is rolled back with unset (no old stored token)', async () => {
  const host = 'dsh.example.test'
  const h = makeHarness({
    envToken: 'env-token',
    trustedHosts: [host],
    mainConfig: { enabled: true, publicHostname: host, tunnelMode: 'token' },
    failEditRow: (next) => next.teamDomain === 'https://fail.cloudflareaccess.com',
  })
  await assert.rejects(
    saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: host, teamDomain: 'https://fail.cloudflareaccess.com' }), tunnelToken: 'temporary-token' }),
    /simulated/,
  )
  assert.equal(h.stored, undefined); assert.equal(h.calls.unset, 1)
})

test('a main plugin config rolled back after a restart is reloaded once to drop the new token', async () => {
  const host = 'dsh.example.test'
  const h = makeHarness({
    stored: 'old-token',
    trustedHosts: [host],
    mainConfig: { enabled: true, publicHostname: host, tunnelMode: 'token' },
    failEditRow: (_next, attempt) => attempt === 1,
    touchMainConfigOnFailure: true,
  })
  await assert.rejects( saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: host }), tunnelToken: 'new-token' }), /simulated/, )
  assert.equal(h.calls.editRowAttempts.length, 2); assert.equal(h.stored, 'old-token'); assert.notEqual(h.mainEntry.fiber.effectiveConfig.credentialRevision, '')
})

test('a failed save restores the raw trustedHosts expression and removes only the hostname it added', async () => {
  const expression = makeHarness({ failEditRow: (next) => next.publicHostname === 'bad.example.test' })
  await assert.rejects(
    saveConfig(expression.ctx, headers, { config: uiConfig({ publicHostname: 'bad.example.test' }), tunnelToken: 'new-token' }),
    /simulated/,
  )
  assert.deepEqual(expression.connectionEntry.options.config.trustedHosts, { __jsExpr: 'ctx.webStartup.trustedHosts' })
  const array = makeHarness({
    stored: 'tunnel-token',
    trustedHosts: ['keep.example.test'],
    connectionRawTrustedHosts: ['keep.example.test'],
    mainConfig: { enabled: true, publicHostname: 'old.example.test', tunnelMode: 'token' },
    failEditRow: (next) => next.publicHostname === 'bad.example.test',
  })
  await assert.rejects( saveConfig(array.ctx, headers, { config: uiConfig({ publicHostname: 'bad.example.test' }) }), /simulated/, )
  assert.deepEqual(array.connectionEntry.options.config.trustedHosts, ['keep.example.test'])
})

test('a system filesystem error during save is reported as HTTP 500', async () => {
  const h = makeHarness({ stored: 'tunnel-token', trustedHosts: ['dsh.example.test'], mainConfig: { enabled: true, publicHostname: 'dsh.example.test', tunnelMode: 'token' } })
  h.ctx.configEditor.editRow = async () => { const error = new Error('disk failure') ; error.code = 'EACCES' ; throw error }
  await assert.rejects(
    saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: 'dsh.example.test' }) }),
    (error) => error.statusCode === 500,
  )
})

test('rollback does not remove a trustedHosts entry added externally before the connection edit', async () => {
  const host = 'external.example.test'
  const h = makeHarness({
    stored: 'tunnel-token',
    trustedHosts: [],
    mainConfig: { enabled: true, publicHostname: 'old.example.test', tunnelMode: 'token' },
    failEditRow: (next) => next.publicHostname === host,
  })
  const originalEdit = h.ctx.configEditor.edit
  h.ctx.configEditor.edit = async (entry, change) => {
    if (entry === h.connectionEntry) { entry.options.config.trustedHosts = [host] ; entry.fiber.effectiveConfig.trustedHosts = [host] }
    return originalEdit(entry, change)
  }
  await assert.rejects( saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: host }) }), /simulated/, )
  assert.deepEqual(h.connectionEntry.options.config.trustedHosts, [host]); assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes(host), true)
})

test('saving enabled records the auto-added hostname in managedTrustedHosts and ignores body internal fields', async () => {
  const host = 'dsh.example.test'
  const h = makeHarness({ stored: 'token-1', trustedHosts: [], connectionRawTrustedHosts: [] })
  const result = await saveConfig(h.ctx, headers, {
    config: {
      ...uiConfig({ publicHostname: host }),
      managedAccessAppId: 'evil-app',
      managedTrustedHosts: ['evil.example.test'],
    },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(h.connectionEntry.options.config.trustedHosts, [host])
  assert.deepEqual(h.mainEntry.fiber.effectiveConfig.managedTrustedHosts, [host])
  assert.equal(Object.hasOwn(h.mainEntry.fiber.effectiveConfig, 'managedAccessAppId'), false)
  const withInternal = await saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: host }) }, { internalPatch: { managedAccessAppId: 'app-internal-1' } })
  assert.equal(withInternal.ok, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.managedAccessAppId, 'app-internal-1')
})

test('disabling removes only plugin-owned trustedHosts entries and preserves external entries', async () => {
  const host = 'dsh.example.test'
  const h = makeHarness({
    stored: 'token-1',
    trustedHosts: [host, 'external.example.test', `${host}:8443`],
    connectionRawTrustedHosts: [host, 'external.example.test', `${host}:8443`],
    mainConfig: { enabled: true, publicHostname: host, managedTrustedHosts: [host] },
  })
  const result = await saveConfig(h.ctx, headers, { config: uiConfig({ enabled: false, publicHostname: host }) })
  assert.equal(result.ok, true)
  assert.equal(result.trustedHostsCleanup, undefined)
  assert.deepEqual(h.connectionEntry.options.config.trustedHosts, ['external.example.test', `${host}:8443`])
  assert.deepEqual(h.mainEntry.fiber.effectiveConfig.managedTrustedHosts, [])
})

test('changing hostname removes the old owned entry and adds the new one in a single edit', async () => {
  const h = makeHarness({
    stored: 'token-1',
    trustedHosts: ['old.example.test', 'external.example.test'],
    connectionRawTrustedHosts: ['old.example.test', 'external.example.test'],
    mainConfig: { enabled: true, publicHostname: 'old.example.test', managedTrustedHosts: ['old.example.test'] },
  })
  let connectionEdits = 0
  const originalEdit = h.ctx.configEditor.edit
  h.ctx.configEditor.edit = async (entry, change) => {
    if (entry === h.connectionEntry) connectionEdits += 1
    return originalEdit(entry, change)
  }
  const result = await saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: 'new.example.test' }) })
  assert.equal(result.ok, true)
  assert.equal(connectionEdits, 1)
  assert.deepEqual(h.connectionEntry.options.config.trustedHosts, ['external.example.test', 'new.example.test'])
  assert.deepEqual(h.mainEntry.fiber.effectiveConfig.managedTrustedHosts, ['new.example.test'])
})

test('an expression trustedHosts form is preserved with a warning when only removing owned hosts', async () => {
  const host = 'dsh.example.test'
  const h = makeHarness({
    stored: 'token-1',
    trustedHosts: [host, 'external.example.test'],
    mainConfig: { enabled: true, publicHostname: host, managedTrustedHosts: [host] },
  })
  const result = await saveConfig(h.ctx, headers, { config: uiConfig({ enabled: false, publicHostname: host }) })
  assert.equal(result.ok, true)
  assert.equal(result.trustedHostsCleanup, 'expression-preserved')
  assert.deepEqual(h.connectionEntry.options.config.trustedHosts, { __jsExpr: 'ctx.webStartup.trustedHosts' })
  assert.deepEqual(h.mainEntry.fiber.effectiveConfig.managedTrustedHosts, [host])
})

test('a failed main save restores removed owned entries, drops only the new entry and preserves concurrent external additions', async () => {
  const h = makeHarness({
    stored: 'token-1',
    trustedHosts: ['old.example.test', 'external.example.test'],
    connectionRawTrustedHosts: ['old.example.test', 'external.example.test'],
    mainConfig: { enabled: true, publicHostname: 'old.example.test', managedTrustedHosts: ['old.example.test'] },
    failEditRow: (next) => next.publicHostname === 'new.example.test',
  })
  let injected = false
  const originalEdit = h.ctx.configEditor.edit
  h.ctx.configEditor.edit = async (entry, change) => {
    if (entry === h.connectionEntry && !injected) {
      injected = true
      entry.options.config.trustedHosts = ['old.example.test', 'external.example.test', 'concurrent.example.test']
      entry.fiber.effectiveConfig.trustedHosts = [...entry.options.config.trustedHosts]
    }
    return originalEdit(entry, change)
  }
  await assert.rejects(
    saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: 'new.example.test' }), tunnelToken: 'new-token' }),
    /simulated/,
  )
  assert.deepEqual(h.connectionEntry.options.config.trustedHosts, ['old.example.test', 'external.example.test', 'concurrent.example.test'])
  assert.equal(h.connectionEntry.options.config.trustedHosts.includes('new.example.test'), false)
  assert.equal(h.mainEntry.fiber.effectiveConfig.managedTrustedHosts.includes('old.example.test'), true)
  assert.equal(h.stored, 'token-1')
})

test('legacy configs without managedTrustedHosts do not remove existing trusted host entries', async () => {
  const host = 'dsh.example.test'
  const h = makeHarness({
    stored: 'token-1',
    trustedHosts: [host, 'external.example.test'],
    connectionRawTrustedHosts: [host, 'external.example.test'],
    mainConfig: { enabled: true, publicHostname: host },
  })
  const result = await saveConfig(h.ctx, headers, { config: uiConfig({ enabled: false, publicHostname: host }) })
  assert.equal(result.ok, true)
  assert.equal(result.trustedHostsCleanup, undefined)
  assert.deepEqual(h.connectionEntry.options.config.trustedHosts, [host, 'external.example.test'])
})
