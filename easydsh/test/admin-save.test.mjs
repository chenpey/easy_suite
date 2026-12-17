import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectConfig, saveConfig } from '../src/admin.js'

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

function uiConfig(overrides = {}) {
  return {
    enabled: true,
    publicHostname: 'dsh.example.test',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud',
    allowedIdentities: ['alice@example.test'],
    tunnelMode: 'token',
    tunnelId: '',
    credentialsFile: '',
    cloudflaredPath: '/fake/cloudflared',
    clockSkewSeconds: 0,
    ...overrides,
  }
}

function makeHarness(options = {}) {
  let stored = options.stored
  const envToken = options.envToken
  const calls = { set: [], unset: 0, edits: [], editRows: [], editRowAttempts: [] }
  const initialTrusted = [...(options.trustedHosts ?? [])]
  const initial = {
    enabled: false,
    publicHostname: '',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud',
    allowedIdentities: ['alice@example.test'],
    tunnelMode: 'token',
    tunnelId: '',
    credentialsFile: '',
    cloudflaredPath: '/fake/cloudflared',
    clockSkewSeconds: 0,
    tunnelTokenFile: '',
    credentialRevision: '',
    ...(options.mainConfig ?? {}),
  }
  const mainEntry = {
    options: { id: 'cloudflare-remote', name: 'dsh-cloudflare-remote', config: { ...initial } },
    fiber: { state: 2, config: { ...initial }, effectiveConfig: { ...initial } },
  }
  const connectionEntry = {
    options: { id: 'connection', name: '@deepseek-ai/dsh-client-connection', config: { trustedHosts: options.connectionRawTrustedHosts ?? { __jsExpr: 'ctx.webStartup.trustedHosts' } } },
    fiber: { effectiveConfig: { trustedHosts: [...initialTrusted] } },
  }
  const ctx = {
    webServer: { getOrigin: () => 'http://127.0.0.1:3080' },
    configEditor: {
      entries: () => [mainEntry, connectionEntry],
      async edit(entry, change) {
        if (options.failConnectionEdit) throw new Error('connection edit failed')
        await tick(options.delay ?? 0)
        const next = change(structuredClone(entry.options.config))
        entry.options.config = next
        if (Array.isArray(next.trustedHosts)) {
          entry.fiber.effectiveConfig = { ...entry.fiber.effectiveConfig, trustedHosts: [...next.trustedHosts] }
        } else {
          entry.fiber.effectiveConfig = { ...entry.fiber.effectiveConfig, trustedHosts: [...initialTrusted] }
        }
        calls.edits.push(next)
      },
      async editRow(entry, change) {
        await tick(options.delay ?? 0)
        const next = change(structuredClone(entry.options.config))
        calls.editRowAttempts.push(next)
        if (options.failEditRow?.(next, calls.editRowAttempts.length)) {
          if (options.touchMainConfigOnFailure) entry.fiber.config = { ...entry.fiber.config, credentialRevision: 'rolled-back' }
          throw new Error('cloudflare-remote: apply failed (simulated)')
        }
        entry.options.config = next
        entry.fiber.config = next
        entry.fiber.effectiveConfig = { ...next }
        calls.editRows.push(next)
      },
    },
    credentials: {
      async describe() {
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
      async unset() {
        await tick(options.credentialDelay ?? 0)
        stored = undefined
        calls.unset += 1
      },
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
  assert.equal(result.ok, true)
  assert.equal(h.stored, 'good-token')
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, 'good.example.test')
  assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes('good.example.test'), true)
  assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes('bad.example.test'), false)
})

test('a pasted public URL and bare team name are saved in canonical form and auto-trusted', async () => {
  const h = makeHarness({ stored: 'token-1' })
  const result = await saveConfig(h.ctx, headers, {
    config: uiConfig({ publicHostname: 'https://DSH.Example.test/', teamDomain: 'my-team' }),
  })
  assert.equal(result.ok, true)
  assert.equal(result.config.publicHostname, 'dsh.example.test')
  assert.equal(result.config.teamDomain, 'https://my-team.cloudflareaccess.com')
  assert.equal(result.hostTrusted, true)
  assert.equal(h.mainEntry.fiber.effectiveConfig.publicHostname, 'dsh.example.test')
  assert.equal(h.mainEntry.fiber.effectiveConfig.teamDomain, 'https://my-team.cloudflareaccess.com')
  assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes('dsh.example.test'), true)
})

test('a legacy tunnelTokenFile remains a valid token source when clearing a stored token while enabled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cf-save-'))
  try {
    const tokenFile = join(dir, 'token')
    await writeFile(tokenFile, 'token-from-legacy-file\n')
    const host = 'dsh.example.test'
    const h = makeHarness({
      stored: 'legacy-stored-token',
      trustedHosts: [host],
      mainConfig: { enabled: true, publicHostname: host, tunnelMode: 'token', tunnelTokenFile: tokenFile },
    })
    const result = await saveConfig(h.ctx, headers, { config: { ...projectConfig(h.mainEntry.fiber.effectiveConfig), allowedIdentities: ['alice@example.test'] }, clearTunnelToken: true })
    assert.equal(result.ok, true)
    assert.equal(result.tokenSource, 'token-file')
    assert.equal(result.tokenConfigured, true)
    assert.equal(h.stored, undefined)
    assert.equal(h.mainEntry.fiber.effectiveConfig.tunnelTokenFile, tokenFile)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('tokenAction none with no credential change does not touch credentials on a failed main apply', async () => {
  const host = 'dsh.example.test'
  const h = makeHarness({
    stored: 'keep-token',
    trustedHosts: [host],
    mainConfig: { enabled: true, publicHostname: host, tunnelMode: 'token' },
    failEditRow: (next) => next.cloudflaredPath === '/other/cloudflared',
  })
  await assert.rejects(
    saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: host, cloudflaredPath: '/other/cloudflared' }) }),
    /simulated/,
  )
  assert.equal(h.stored, 'keep-token')
  assert.equal(h.calls.set.length, 0)
  assert.equal(h.calls.unset, 0)
  assert.equal(h.mainEntry.fiber.effectiveConfig.cloudflaredPath, '/fake/cloudflared')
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
    (error) => {
      assert.equal(error.statusCode, 500)
      assert.equal(error.code, 'partial-save')
      assert.equal(error.partial, true)
      assert.match(String(error.partialDetails?.join(' ')), /credentials/)
      return true
    },
  )
})

test('a token set from an env fallback is rolled back with unset (no old stored token)', async () => {
  const host = 'dsh.example.test'
  const h = makeHarness({
    envToken: 'env-token',
    trustedHosts: [host],
    mainConfig: { enabled: true, publicHostname: host, tunnelMode: 'token' },
    failEditRow: (next) => next.cloudflaredPath === '/fail/cloudflared',
  })
  await assert.rejects(
    saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: host, cloudflaredPath: '/fail/cloudflared' }), tunnelToken: 'temporary-token' }),
    /simulated/,
  )
  assert.equal(h.stored, undefined)
  assert.equal(h.calls.unset, 1)
})

test('a rejected main edit that never touched the running config is not turned into a partial save', async () => {
  const host = 'dsh.example.test'
  const h = makeHarness({
    stored: 'old-token',
    trustedHosts: [host],
    mainConfig: { enabled: true, publicHostname: host, tunnelMode: 'token' },
    failEditRow: () => true,
  })
  await assert.rejects(
    saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: host }), tunnelToken: 'new-token' }),
    (error) => {
      assert.equal(error.statusCode, 400)
      assert.equal(error.partial, undefined)
      return true
    },
  )
  assert.equal(h.calls.editRowAttempts.length, 1)
  assert.equal(h.stored, 'old-token')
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
  await assert.rejects(
    saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: host }), tunnelToken: 'new-token' }),
    /simulated/,
  )
  assert.equal(h.calls.editRowAttempts.length, 2)
  assert.equal(h.stored, 'old-token')
  assert.equal(h.mainEntry.fiber.effectiveConfig.credentialRevision !== '', true)
})

test('a failed save restores the raw connection trustedHosts expression', async () => {
  const h = makeHarness({ failEditRow: (next) => next.publicHostname === 'bad.example.test' })
  await assert.rejects(
    saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: 'bad.example.test' }), tunnelToken: 'new-token' }),
    /simulated/,
  )
  assert.deepEqual(h.connectionEntry.options.config.trustedHosts, { __jsExpr: 'ctx.webStartup.trustedHosts' })
})

test('a failed save with a static trustedHosts array removes only the hostname it added', async () => {
  const h = makeHarness({
    stored: 'tunnel-token',
    trustedHosts: ['keep.example.test'],
    connectionRawTrustedHosts: ['keep.example.test'],
    mainConfig: { enabled: true, publicHostname: 'old.example.test', tunnelMode: 'token' },
    failEditRow: (next) => next.publicHostname === 'bad.example.test',
  })
  await assert.rejects(
    saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: 'bad.example.test' }) }),
    /simulated/,
  )
  assert.deepEqual(h.connectionEntry.options.config.trustedHosts, ['keep.example.test'])
})

test('a system filesystem error during save is reported as HTTP 500', async () => {
  const h = makeHarness({ stored: 'tunnel-token', trustedHosts: ['dsh.example.test'], mainConfig: { enabled: true, publicHostname: 'dsh.example.test', tunnelMode: 'token' } })
  const original = h.ctx.configEditor.editRow
  h.ctx.configEditor.editRow = async () => {
    const error = new Error('disk failure')
    error.code = 'EACCES'
    throw error
  }
  await assert.rejects(
    saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: 'dsh.example.test' }) }),
    (error) => error.statusCode === 500,
  )
  h.ctx.configEditor.editRow = original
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
    if (entry === h.connectionEntry) {
      entry.options.config.trustedHosts = [host]
      entry.fiber.effectiveConfig.trustedHosts = [host]
    }
    return originalEdit(entry, change)
  }
  await assert.rejects(
    saveConfig(h.ctx, headers, { config: uiConfig({ publicHostname: host }) }),
    /simulated/,
  )
  assert.deepEqual(h.connectionEntry.options.config.trustedHosts, [host])
  assert.equal(h.connectionEntry.fiber.effectiveConfig.trustedHosts.includes(host), true)
})
