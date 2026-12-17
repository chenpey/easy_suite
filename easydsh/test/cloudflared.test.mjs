import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildChildEnv,
  buildIngressConfig,
  buildInvocation,
  CloudflaredSupervisor,
  resolveCloudflaredExecutable,
} from '../src/cloudflared.js'

test('local ingress config preserves Host and points at the live DSH origin', () => {
  const config = buildIngressConfig({
    tunnelId: '11111111-2222-3333-4444-555555555555',
    credentialsFile: '/Users/you/.cloudflared/11111111-2222-3333-4444-555555555555.json',
    publicHostname: 'dsh.example.com',
    origin: 'http://127.0.0.1:3080',
  })
  assert.match(config, /^tunnel: "11111111-2222-3333-4444-555555555555"$/m)
  assert.match(config, /^credentials-file: "\/Users\/you\/\.cloudflared\/11111111-2222-3333-4444-555555555555\.json"$/m)
  assert.match(config, /^  - hostname: "dsh\.example\.com"$/m)
  assert.match(config, /^    service: "http:\/\/127\.0\.0\.1:3080"$/m)
  assert.match(config, /^  - service: http_status:404$/m)
  assert.equal(config.includes('httpHostHeader'), false)

  const quoted = buildIngressConfig({ tunnelId: 'a"b', credentialsFile: 'c"d', publicHostname: 'x.example.com', origin: 'http://127.0.0.1:1' })
  assert.match(quoted, /tunnel: "a\\"b"/)
  assert.match(quoted, /credentials-file: "c\\"d"/)
})

test('invocation keeps the tunnel token out of argv', () => {
  const local = buildInvocation({ mode: 'local', executable: '/bin/cloudflared', configPath: '/tmp/x/config.yml', tunnelId: 'dsh' })
  assert.deepEqual(local.argv, ['/bin/cloudflared', 'tunnel', '--no-autoupdate', '--config', '/tmp/x/config.yml', 'run', 'dsh'])
  assert.deepEqual(local.env, {})

  const token = buildInvocation({ mode: 'token', executable: '/bin/cloudflared', token: 'my-token' })
  assert.deepEqual(token.argv, ['/bin/cloudflared', 'tunnel', '--no-autoupdate', 'run'])
  assert.equal(token.argv.includes('my-token'), false)
  assert.deepEqual(token.env, { TUNNEL_TOKEN: 'my-token' })

  assert.throws(() => buildInvocation({ mode: 'token', executable: '/bin/cloudflared' }), /token/)
  assert.throws(() => buildInvocation({ mode: 'local', executable: '/bin/cloudflared' }), /configPath/)
  assert.throws(() => buildInvocation({ mode: 'x', executable: '/bin/cloudflared' }), /tunnelMode/)
})

test('child env pins info logging and tombstones every ambient TUNNEL_* and CLOUDFLARE_* knob', () => {
  const ambient = {
    PATH: '/usr/bin',
    TUNNEL_LOGLEVEL: 'debug',
    TUNNEL_LOGFILE: '/tmp/cloudflared.log',
    TUNNEL_LOGDIRECTORY: '/tmp/logs',
    TUNNEL_METRICS: '127.0.0.1:9999',
    TUNNEL_TOKEN: 'ambient-token',
    TUNNEL_CRED_FILE: '/tmp/creds',
    tunnel_token: 'lowercase-token',
    CLOUDFLARE_API_TOKEN: 'ambient-api-token',
    cloudflare_account_id: 'ambient-account',
  }
  const env = buildChildEnv(ambient, { token: 'configured-token' })
  assert.equal(env.TUNNEL_LOGLEVEL, 'info')
  assert.equal(env.TUNNEL_TOKEN, 'configured-token')
  for (const key of ['TUNNEL_LOGFILE', 'TUNNEL_LOGDIRECTORY', 'TUNNEL_METRICS', 'TUNNEL_CRED_FILE', 'tunnel_token', 'CLOUDFLARE_API_TOKEN', 'cloudflare_account_id']) {
    assert.equal(Object.hasOwn(env, key), true)
    assert.equal(env[key], undefined)
  }
  assert.equal(Object.hasOwn(env, 'PATH'), false, 'ambient non-TUNNEL variables are inherited by DSH, not copied here')
  assert.equal(buildChildEnv(ambient).TUNNEL_TOKEN, undefined)
  assert.equal(buildChildEnv(ambient).TUNNEL_LOGLEVEL, 'info')
})

test('cloudflared resolution falls back to common install locations unless a path is configured', async () => {
  const requested = []
  const subprocess = {
    async resolveExecutable(command) {
      requested.push(command)
      if (command === 'cloudflared' || command === '/opt/homebrew/bin/cloudflared') {
        throw new Error(`${command} not found`)
      }
      return command
    },
  }
  assert.equal(await resolveCloudflaredExecutable(subprocess), '/usr/local/bin/cloudflared')
  assert.deepEqual(requested, ['cloudflared', '/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared'])

  requested.length = 0
  assert.equal(await resolveCloudflaredExecutable(subprocess, '/custom/cloudflared'), '/custom/cloudflared')
  assert.deepEqual(requested, ['/custom/cloudflared'])
})

function fakeHandle({ onTerminate, onKill, waitResult = true, stdout = new PassThrough(), stderr = new PassThrough() } = {}) {
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const handle = {
    stdout,
    stderr,
    done,
    exit(outcome = { exitCode: 1, signal: null }) { resolveDone(outcome) },
    terminate() { if (onTerminate !== undefined) onTerminate() },
    kill(signal) { if (onKill !== undefined) onKill(signal) },
    async waitForExit() { return typeof waitResult === 'function' ? waitResult() : waitResult },
  }
  return handle
}

function fakeSubprocess({ spawnImpl }) {
  return {
    async resolveExecutable(command) {
      assert.equal(command, 'cloudflared')
      return '/fake/cloudflared'
    },
    spawn(spec) {
      return spawnImpl(spec)
    },
  }
}

function fakeLogger() {
  const lines = []
  return {
    lines,
    info(message) { lines.push(['info', message]) },
    warn(message) { lines.push(['warn', message]) },
    text() { return lines.map(([, message]) => message).join('\n') },
  }
}

function tokenConfig() {
  return {
    publicHostname: 'dsh.example.com',
    issuer: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    allowedIdentities: ['you@example.com'],
    clockSkewSeconds: 30,
    tunnelMode: 'token',
    tunnelId: '',
    credentialsFile: '',
    cloudflaredPath: '',
  }
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('supervisor spawns, logs only state, and stops its child and state directory', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-cf-test-'))
  const spawned = []
  let handle
  const logger = fakeLogger()
  const supervisor = new CloudflaredSupervisor({
    subprocess: fakeSubprocess({
      spawnImpl(spec) {
        spawned.push(spec)
        handle = fakeHandle()
        return handle
      },
    }),
    logger,
    config: tokenConfig(),
    token: 'test-token',
    tempDir,
    configPath: undefined,
  })
  supervisor.start()
  await waitFor(() => spawned.length === 1)
  const spec = spawned[0]
  assert.deepEqual(spec.argv.slice(0, 4), ['/fake/cloudflared', 'tunnel', '--no-autoupdate', 'run'])
  assert.equal(spec.argv.includes('test-token'), false)
  assert.equal(spec.env.TUNNEL_LOGLEVEL, 'info')
  assert.equal(spec.env.TUNNEL_TOKEN, 'test-token')
  assert.equal(spec.graceMs, 5000)
  assert.deepEqual(spec.stdio, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })

  handle.stderr.write('Cookie: CF_Authorization=eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.c2ln; Authorization: Bearer raw-secret\n')
  handle.stderr.write('Registered tunnel connection\n')
  await waitFor(() => logger.lines.some(([, message]) => message.includes('已连接 Cloudflare 边缘')))
  assert.equal(logger.text().includes('raw-secret'), false)
  assert.equal(logger.text().includes('CF_Authorization'), false)

  await supervisor.stop()
  await assert.rejects(access(tempDir))
})

test('supervisor restarts after an unexpected exit with backoff', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-cf-test-'))
  const spawned = []
  let handle
  const logger = fakeLogger()
  const supervisor = new CloudflaredSupervisor({
    subprocess: fakeSubprocess({
      spawnImpl(spec) {
        spawned.push(spec)
        handle = fakeHandle()
        return handle
      },
    }),
    logger,
    config: tokenConfig(),
    token: 'test-token',
    tempDir,
  })
  supervisor.start()
  await waitFor(() => spawned.length === 1)
  handle.exit({ exitCode: 1, signal: null })
  await waitFor(() => spawned.length === 2, 3000)
  assert.equal(spawned.length, 2)
  assert.equal(logger.text().includes('cloudflared 退出'), true)
  await supervisor.stop()
  await rm(tempDir, { recursive: true, force: true })
})

test('supervisor start is reentrant-safe and concurrent stops share one termination', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-cf-test-'))
  const spawned = []
  let handle
  let terminations = 0
  const logger = fakeLogger()
  let releaseExit
  const supervisor = new CloudflaredSupervisor({
    subprocess: fakeSubprocess({
      spawnImpl() {
        spawned.push(1)
        handle = fakeHandle({
          onTerminate() {
            terminations += 1
            releaseExit?.()
          },
        })
        return handle
      },
    }),
    logger,
    config: tokenConfig(),
    token: 'configured-token',
    tempDir,
  })
  supervisor.start()
  supervisor.start()
  await waitFor(() => spawned.length === 1)
  assert.equal(spawned.length, 1)
  const first = supervisor.stop()
  const second = supervisor.stop()
  assert.equal(first, second)
  assert.equal(terminations, 1)
  await first
  await assert.rejects(access(tempDir))
})

test('the output ring stops decoding chunks after a connection is observed', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-cf-test-'))
  const stdout = new EventEmitter()
  const stderr = new EventEmitter()
  const spawned = []
  const logger = fakeLogger()
  const supervisor = new CloudflaredSupervisor({
    subprocess: fakeSubprocess({
      spawnImpl() {
        const handle = fakeHandle({ stdout, stderr })
        spawned.push(handle)
        return handle
      },
    }),
    logger,
    config: tokenConfig(),
    token: 'test-token',
    tempDir,
  })
  supervisor.start()
  try {
    await waitFor(() => spawned.length === 1)
    stderr.emit('data', Buffer.from('Registered tunnel connection\n'))
    await waitFor(() => logger.lines.some(([, message]) => message.includes('已连接 Cloudflare 边缘')))
    assert.doesNotThrow(() => {
      stderr.emit('data', { toString() { throw new Error('chunk decoded after connected') } })
    })
  } finally {
    await supervisor.stop()
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('a child that refuses to exit is reported and its state directory is kept', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-cf-test-'))
  const logger = fakeLogger()
  let terminations = 0
  let spawns = 0
  const supervisor = new CloudflaredSupervisor({
    subprocess: fakeSubprocess({
      spawnImpl() {
        spawns += 1
        return fakeHandle({ waitResult: false, onTerminate: () => { terminations += 1 } })
      },
    }),
    logger,
    config: tokenConfig(),
    token: 'test-token',
    tempDir,
  })
  supervisor.start()
  await waitFor(() => spawns === 1)
  await supervisor.stop()
  assert.equal(terminations, 2)
  assert.equal(logger.text().includes('未在期限内退出'), true)
  await access(tempDir)
  await rm(tempDir, { recursive: true, force: true })
})

test('a child that exits after SIGKILL still has its state directory removed', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-cf-test-'))
  const logger = fakeLogger()
  let killed = false
  let signals = []
  let spawned = 0
  const supervisor = new CloudflaredSupervisor({
    subprocess: fakeSubprocess({
      spawnImpl() {
        spawned += 1
        return fakeHandle({
          waitResult: () => killed,
          onKill(signal) { signals.push(signal); killed = true },
        })
      },
    }),
    logger,
    config: tokenConfig(),
    token: 'configured-token',
    tempDir,
  })
  supervisor.start()
  await waitFor(() => spawned === 1)
  await supervisor.stop()
  assert.deepEqual(signals, ['SIGKILL'])
  await assert.rejects(access(tempDir))
  assert.equal(logger.text().includes('未在期限内退出'), false)
})

test('a child that already exited with ESRCH on SIGKILL still cleans its state directory', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-cf-test-'))
  const logger = fakeLogger()
  let exited = false
  let spawned = 0
  const supervisor = new CloudflaredSupervisor({
    subprocess: fakeSubprocess({
      spawnImpl() {
        spawned += 1
        return fakeHandle({
          waitResult: () => exited,
          onKill() {
            exited = true
            const error = new Error('kill ESRCH')
            error.code = 'ESRCH'
            throw error
          },
        })
      },
    }),
    logger,
    config: tokenConfig(),
    token: 'configured-token',
    tempDir,
  })
  supervisor.start()
  await waitFor(() => spawned === 1)
  await supervisor.stop()
  await assert.rejects(access(tempDir))
  assert.equal(logger.text().includes('未在期限内退出'), false)
})
