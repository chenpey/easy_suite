import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { tunnelNameFor } from '../src/core/cloudflare-api.js'
import { buildChildEnv } from '../src/core/cloudflared-env.js'
import { resolveSharedStateDir } from '../src/core/config.js'
import { CloudflaredSupervisor, sanitizeChildEnv } from '../src/runtime/cloudflared.js'

function fakeCloudflaredScript({ logFile, releaseFile }) {
  return `#!/usr/bin/env node
const fs = require('node:fs')
const logFile = ${JSON.stringify(logFile)}
const releaseFile = ${JSON.stringify(releaseFile)}
const record = (line) => fs.appendFileSync(logFile, line + '\\n')
record('spawn ' + process.pid)
process.stdout.write('Registered tunnel connection\\n')
process.on('SIGTERM', () => {
  record('sigterm ' + process.pid)
  const wait = () => {
    if (!fs.existsSync(releaseFile)) {
      setTimeout(wait, 10)
      return
    }
    record('exit ' + process.pid)
    process.exit(0)
  }
  wait()
})
setInterval(() => {}, 1000)
`
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for condition')
}

test('shared core uses one Tunnel name for all adapters', () => {
  assert.equal(tunnelNameFor(), 'easyremote')
})

test('buildChildEnv inherits ambient env and tombstones tunnel/cloudflare keys', () => {
  const env = buildChildEnv({
    PATH: '/usr/bin',
    HOME: '/tmp/home',
    OTHER: 'ok',
    TUNNEL_TOKEN: 'old-tunnel-token',
    CLOUDFLARE_API_TOKEN: 'old-api-token',
    CLOUDFLARE_ACCOUNT_ID: 'acct',
    tunnel_loglevel: 'debug',
  }, { token: 'new-tunnel-token' })
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.HOME, '/tmp/home')
  assert.equal(env.OTHER, 'ok')
  assert.equal(env.TUNNEL_TOKEN, 'new-tunnel-token')
  assert.equal(env.TUNNEL_LOGLEVEL, 'info')
  for (const key of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'tunnel_loglevel']) {
    assert.ok(Object.hasOwn(env, key), key)
    assert.equal(env[key], undefined, key)
  }
})

test('buildChildEnv keeps the TUNNEL_TOKEN tombstone when no token is provided', () => {
  const env = buildChildEnv({ PATH: '/bin', TUNNEL_TOKEN: 'old-tunnel-token' })
  assert.ok(Object.hasOwn(env, 'TUNNEL_TOKEN'))
  assert.equal(env.TUNNEL_TOKEN, undefined)
  assert.equal(env.TUNNEL_LOGLEVEL, 'info')
})

test('sanitizeChildEnv deletes tunnel/cloudflare keys without tombstones', () => {
  const env = sanitizeChildEnv({
    PATH: '/bin',
    KEEP: '1',
    TUNNEL_TOKEN: 'x',
    CLOUDFLARE_API_TOKEN: 'y',
    cloudflare_account_id: 'z',
  })
  assert.deepEqual(env, { PATH: '/bin', KEEP: '1' })
})

test('resolveSharedStateDir honors EASYREMOTE_HOME and defaults to ~/.easyremote', () => {
  assert.equal(resolveSharedStateDir({}), join(homedir(), '.easyremote'))
  assert.equal(resolveSharedStateDir({ EASYREMOTE_HOME: '~/custom-state' }), join(homedir(), 'custom-state'))
  assert.equal(resolveSharedStateDir({ EASYREMOTE_HOME: ' /tmp/state ' }), '/tmp/state')
})

test('CloudflaredSupervisor switches generations only after the old child exits', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'easyremote-cloudflared-'))
  const binary = join(dir, 'fake-cloudflared.cjs')
  const logFile = join(dir, 'events.log')
  const releaseFile = join(dir, 'release')
  await writeFile(binary, fakeCloudflaredScript({ logFile, releaseFile }))
  await chmod(binary, 0o755)
  const events = async () => {
    try {
      return (await readFile(logFile, 'utf8')).split('\n').filter(Boolean)
    } catch {
      return []
    }
  }
  const countEvents = async (prefix) => (await events()).filter((line) => line.startsWith(prefix)).length
  const logger = { info() {}, warn() {} }
  const supervisor = new CloudflaredSupervisor({ logger, home: dir })
  t.after(async () => {
    await supervisor.stop()
    await rm(dir, { recursive: true, force: true })
  })

  await supervisor.apply({ enabled: true, token: 'token-1', configuredPath: binary })
  await waitFor(async () => (await countEvents('spawn')) === 1)
  await waitFor(() => supervisor.status().phase === 'connected')

  const switched = supervisor.apply({ enabled: true, token: 'token-2', configuredPath: binary })
  await waitFor(async () => (await countEvents('sigterm')) === 1)
  assert.equal(await countEvents('spawn'), 1)
  await writeFile(releaseFile, 'go')
  await switched
  await waitFor(async () => (await countEvents('spawn')) === 2)
  const log = await events()
  const firstExit = log.findIndex((line) => line.startsWith('exit'))
  const spawns = log.map((line, index) => (line.startsWith('spawn') ? index : -1)).filter((index) => index !== -1)
  assert.equal(spawns.length, 2)
  assert.ok(firstExit !== -1 && firstExit < spawns[1])
  await waitFor(() => supervisor.status().phase === 'connected')

  // A stop queued behind a pending start must win before the new child is spawned.
  await rm(releaseFile, { force: true })
  const queuedStart = supervisor.apply({ enabled: true, token: 'token-3', configuredPath: binary })
  const stopping = supervisor.stop()
  await waitFor(async () => (await countEvents('sigterm')) === 2)
  assert.equal(await countEvents('spawn'), 2)
  await writeFile(releaseFile, 'go')
  await stopping
  await queuedStart
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(await countEvents('spawn'), 2)
  assert.equal(supervisor.status().phase, 'disabled')
  assert.equal(supervisor.status().connected, false)
})

test('CloudflaredSupervisor stop cancels a queued backoff retry', async (t) => {
  const supervisor = new CloudflaredSupervisor({ logger: { info() {}, warn() {} }, home: tmpdir() })
  t.after(async () => {
    await supervisor.stop()
  })
  const missingPath = join(tmpdir(), 'missing-cloudflared-easyremote-test')
  await supervisor.apply({ enabled: true, token: 'token-1', configuredPath: missingPath })
  await waitFor(() => supervisor.status().phase === 'error')
  assert.equal(supervisor.status().restarts, 1)
  await supervisor.stop()
  await new Promise((resolve) => setTimeout(resolve, 1400))
  assert.equal(supervisor.status().restarts, 1)
  assert.equal(supervisor.status().phase, 'disabled')
})
