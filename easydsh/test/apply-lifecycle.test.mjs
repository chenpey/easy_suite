import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.js'

test('apply registers its lifecycle cleanup before the first await and survives an early failure', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(401)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const missingToken = join(tmpdir(), `dsh-cf-missing-${process.pid}-${Date.now()}.token`)

  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    credentials: { async resolve() { return undefined } },
    effect(callback) {
      const dispose = callback()
      disposers.push(dispose)
      return () => Promise.resolve()
    },
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error('offline')
  }
  try {
    const pending = apply(ctx, {
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: ['you@example.com'],
      tunnelMode: 'token',
      tunnelTokenFile: missingToken,
      tunnelId: '',
      credentialsFile: '',
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    })
    assert.equal(disposers.length, 1, 'lifecycle cleanup must exist before the first await')
    await assert.rejects(pending, /tunnelTokenFile|未配置 Tunnel Token/)
    await disposers[0]()
  } finally {
    globalThis.fetch = originalFetch
    await new Promise((resolve) => server.close(resolve))
  }
})

test('a failed mkdtemp does not attempt to clean an undefined temp directory', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(401)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }
  const warnings = []
  const disposers = []
  let registerCalls = 0
  const ctx = {
    logger: { info() {}, warn(...args) { warnings.push(args) } },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    credentials: { async resolve() { return { value: 'token' } } },
    effect(callback) {
      const dispose = callback()
      disposers.push(dispose)
      return () => Promise.resolve()
    },
    subprocess: { async resolveExecutable() { return '/fake/cloudflared' } },
    connection: { authentication: { register() { registerCalls += 1 } } },
    on() {},
  }
  const originalFetch = globalThis.fetch
  const originalMkdtemp = fs.mkdtemp
  try {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      async text() { return JSON.stringify({ keys: [jwk] }) },
    })
    fs.mkdtemp = async () => { throw new Error('mkdtemp failed') }
    await assert.rejects(apply(ctx, {
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: ['you@example.com'],
      tunnelMode: 'token',
      tunnelTokenFile: '',
      tunnelId: '',
      credentialsFile: '',
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    }), /无法准备 cloudflared 临时配置/)
    assert.equal(warnings.some((args) => String(args[0]).includes('清理临时目录失败')), false)
    assert.equal(registerCalls, 0, 'a failed preparation must not register the auth provider')
  } finally {
    fs.mkdtemp = originalMkdtemp
    globalThis.fetch = originalFetch
    await disposers[0]?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('a 200 probe response refuses activation instead of exposing the tunnel', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200)
    res.end('public')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    effect(callback) {
      const dispose = callback()
      disposers.push(dispose)
      return () => Promise.resolve()
    },
  }
  try {
    await assert.rejects(apply(ctx, {
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: [],
      tunnelMode: 'token',
      tunnelTokenFile: '',
      tunnelId: '',
      credentialsFile: '',
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    }), /HTTP 200/)
    await disposers[0]()
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('apply refuses non-http listeners and untrusted host probes', async () => {
  const disposers = []
  const makeCtx = (protocol, origin) => ({
    logger: { info() {}, warn() {} },
    webServer: { protocol, getOrigin: () => origin },
    effect(callback) {
      disposers.push(callback())
      return () => Promise.resolve()
    },
  })
  await assert.rejects(apply(makeCtx('https:', 'https://127.0.0.1:3080'), {
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    allowedIdentities: [],
    tunnelMode: 'token',
    tunnelTokenFile: '',
    tunnelId: '',
    credentialsFile: '',
    cloudflaredPath: '',
    clockSkewSeconds: 30,
  }), /仅支持/)

  const server = http.createServer((req, res) => {
    res.writeHead(403)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    await assert.rejects(apply(makeCtx('http:', origin), {
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: [],
      tunnelMode: 'token',
      tunnelTokenFile: '',
      tunnelId: '',
      credentialsFile: '',
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    }), /尚未接受公网主机名/)
    for (const dispose of disposers.splice(0)) await dispose?.()
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('local mode writes config.yml 0600 inside a 0700 temporary directory', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-cf-local-'))
  const credentialsFile = join(dir, 'creds.json')
  const server = http.createServer((req, res) => {
    res.writeHead(401)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }
  let captured
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    credentials: { async resolve() { return undefined } },
    effect(callback) {
      disposers.push(callback())
      return () => Promise.resolve()
    },
    subprocess: {
      async resolveExecutable() { return '/fake/cloudflared' },
      spawn(spec) {
        captured = spec
        return {
          stdout: null,
          stderr: null,
          done: new Promise(() => {}),
          terminate() {},
          async waitForExit() { return true },
        }
      },
    },
    connection: {
      authentication: { register() { return () => {} } },
      createPeer() { throw new Error('unused') },
    },
    on() {},
  }
  const originalFetch = globalThis.fetch
  try {
    await fs.writeFile(credentialsFile, '{}')
    await fs.chmod(credentialsFile, 0o600)
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      async text() { return JSON.stringify({ keys: [jwk] }) },
    })
    const tunnelId = '11111111-2222-3333-4444-555555555555'
    await apply(ctx, {
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: ['you@example.com'],
      tunnelMode: 'local',
      tunnelTokenFile: '',
      tunnelId,
      credentialsFile,
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    })
    assert.ok(captured)
    const configPath = captured.argv[captured.argv.indexOf('--config') + 1]
    const configStat = await fs.stat(configPath)
    assert.equal(configStat.mode & 0o777, 0o600)
    const dirStat = await fs.stat(captured.cwd)
    assert.equal(dirStat.mode & 0o777, 0o700)
    const content = await fs.readFile(configPath, 'utf8')
    assert.match(content, /tunnel: "11111111-2222-3333-4444-555555555555"/)
    assert.match(content, /service: "http:\/\/127\.0\.0\.1:/)
    await disposers[0]?.()
  } finally {
    globalThis.fetch = originalFetch
    await new Promise((resolve) => server.close(resolve))
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('unload during the local config write still removes the temporary directory', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-cf-race-'))
  const credentialsFile = join(dir, 'creds.json')
  const server = http.createServer((req, res) => {
    res.writeHead(401)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    credentials: { async resolve() { return undefined } },
    effect(callback) {
      disposers.push(callback())
      return () => Promise.resolve()
    },
    subprocess: { async resolveExecutable() { return '/fake/cloudflared' } },
    connection: { authentication: { register() { return () => {} } } },
    on() {},
  }
  const originalFetch = globalThis.fetch
  const originalMkdtemp = fs.mkdtemp
  const originalWriteFile = fs.writeFile
  let createdDir
  let releaseWrite
  const gate = new Promise((resolve) => { releaseWrite = resolve })
  let signalEntered
  const entered = new Promise((resolve) => { signalEntered = resolve })
  let blocked = false
  try {
    await fs.writeFile(credentialsFile, '{}')
    await fs.chmod(credentialsFile, 0o600)
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      async text() { return JSON.stringify({ keys: [jwk] }) },
    })
    fs.mkdtemp = async (...args) => {
      createdDir = await originalMkdtemp(...args)
      return createdDir
    }
    fs.writeFile = async (...args) => {
      if (!blocked) {
        blocked = true
        signalEntered()
        await gate
      }
      return originalWriteFile(...args)
    }
    const pending = apply(ctx, {
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: ['you@example.com'],
      tunnelMode: 'local',
      tunnelTokenFile: '',
      tunnelId: '11111111-2222-3333-4444-555555555555',
      credentialsFile,
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    })
    await entered
    const disposing = disposers[0]()
    await new Promise((resolve) => setTimeout(resolve, 20))
    releaseWrite()
    await pending
    await disposing
    await assert.rejects(fs.access(createdDir))
  } finally {
    fs.mkdtemp = originalMkdtemp
    fs.writeFile = originalWriteFile
    globalThis.fetch = originalFetch
    await new Promise((resolve) => server.close(resolve))
    await fs.rm(dir, { recursive: true, force: true })
  }
})
