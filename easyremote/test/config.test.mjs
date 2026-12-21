import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultConfig,
  loadConfig,
  normalizeAllowedIdentities,
  normalizePublicHostname,
  saveConfig,
  configPath,
} from '../src/runtime/config.js'
import { createServiceConfigSummary } from '../src/runtime/cli.js'

test('defaultConfig uses the documented port and no remote access', () => {
  assert.deepEqual(defaultConfig(), {
    port: 4780,
    cloudflaredPath: '',
    harness: {
      name: 'codex',
      binaryPath: '',
    },
    remote: {
      enabled: false,
      publicHostname: '',
      teamDomain: '',
      audience: '',
      allowedIdentities: [],
      clockSkewSeconds: 30,
      tunnelId: '',
    },
    notifications: {
      webhookUrl: '',
      events: ['approval', 'turnCompleted', 'desktopStop'],
    },
  })
})

test('config round-trips and is written with owner-only permissions', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-config-'))
  const saved = await saveConfig(home, {
    port: 5000,
    harness: { name: 'codex', binaryPath: '~/bin/codex' },
    remote: {
      enabled: true,
      publicHostname: 'codex.example.com',
      teamDomain: 'team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: ['owner@example.com'],
      tunnelId: 'tunnel-1',
    },
  })
  assert.equal(saved.port, 5000)
  assert.equal(saved.harness.name, 'codex')
  assert.ok(saved.harness.binaryPath.endsWith('/bin/codex'))
  assert.equal(saved.remote.publicHostname, 'codex.example.com')
  const loaded = await loadConfig(home)
  assert.deepEqual(loaded, saved)
  assert.match(await readFile(configPath(home), 'utf8'), /"audience": "aud-1"/)
  if (process.platform !== 'win32') {
    const mode = (await stat(configPath(home))).mode & 0o777
    assert.equal(mode, 0o600)
  }
})

test('normalizePublicHostname accepts URLs and rejects unsafe hostnames', () => {
  assert.equal(normalizePublicHostname('https://Codex.Example.com/'), 'codex.example.com')
  assert.equal(normalizePublicHostname('codex.example.com'), 'codex.example.com')
  for (const value of [
    '',
    'localhost',
    '127.0.0.1',
    'https://codex.example.com:8443',
    'https://codex.example.com/path',
    'https://user:pass@codex.example.com',
    'codex..example.com',
    '-bad.example.com',
    'codex_example.com',
  ]) {
    assert.throws(() => normalizePublicHostname(value), value)
  }
})

test('normalizeAllowedIdentities validates and de-duplicates entries', () => {
  assert.deepEqual(
    normalizeAllowedIdentities([' Alice@Example.com ', 'alice@example.com', '@example.com', 'sub:user-1']),
    ['Alice@Example.com', 'alice@example.com', '@example.com', 'sub:user-1'],
  )
  assert.throws(() => normalizeAllowedIdentities('alice@example.com'))
  assert.throws(() => normalizeAllowedIdentities(['not an identity']))
})

test('saveConfig serializes concurrent writes per home and leaves no temp files', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-config-race-'))
  const saved = await Promise.all(
    Array.from({ length: 12 }, (_, index) => saveConfig(home, { port: 5000 + index })),
  )
  assert.equal(saved.at(-1).port, 5011)
  assert.equal((await loadConfig(home)).port, 5011)
  const files = await readdir(home)
  assert.deepEqual(files.filter((name) => name.endsWith('.tmp')), [])
  if (process.platform !== 'win32') {
    assert.equal((await stat(configPath(home))).mode & 0o777, 0o600)
  }
})

test('loadConfig migrates legacy codexPath into harness.binaryPath and saveConfig writes only the new schema', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-config-legacy-'))
  await writeFile(configPath(home), JSON.stringify({
    port: 4880,
    codexPath: '~/custom/bin/codex',
  }, null, 2))
  const loaded = await loadConfig(home)
  assert.equal(loaded.port, 4880)
  assert.equal(loaded.harness.name, 'codex')
  assert.ok(loaded.harness.binaryPath.endsWith('/custom/bin/codex'))

  const saved = await saveConfig(home, loaded)
  assert.equal(saved.harness.binaryPath, loaded.harness.binaryPath)
  const raw = JSON.parse(await readFile(configPath(home), 'utf8'))
  assert.equal('codexPath' in raw, false)
  assert.equal(raw.harness.binaryPath, loaded.harness.binaryPath)
})

test('doctor config summary reuses normalizeAppConfig to migrate legacy codexPath', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-doctor-legacy-'))
  await writeFile(configPath(home), JSON.stringify({
    port: 4990,
    codexPath: '~/legacy/bin/codex',
  }, null, 2))
  const summary = await createServiceConfigSummary(home)
  assert.equal(summary.port, 4990)
  assert.equal(summary.harness.name, 'codex')
  assert.ok(summary.harness.binaryPath.endsWith('/legacy/bin/codex'))
  assert.match(summary.summary, /远程访问未启用/)
})
