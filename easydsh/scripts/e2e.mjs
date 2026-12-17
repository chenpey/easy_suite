#!/usr/bin/env node
/**
 * Isolated end-to-end check against an installed DSH Web profile.
 *
 * Requires: DSH_E2E=1, DSH_NODE_EXECUTABLE, DSH_INSTALL_DIR, pnpm on PATH, openssl.
 * Usage: DSH_E2E=1 node scripts/e2e.mjs [install spec]     (default: this package directory)
 * The spec can be a GitHub subdirectory spec such as
 *   github:chenpey/easy_suite#main&path:/easydsh
 * Nothing outside the temporary DSH_HOME is touched.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { promises as fs, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { scrubCloudflareEnv } from './e2e-env.mjs'
import { issuerPreloadSource, startJwksProxy } from './e2e-jwks-proxy.mjs'

if (process.env.DSH_E2E !== '1') {
  console.log('e2e skipped: set DSH_E2E=1 to run the isolated DSH check')
  process.exit(0)
}

const node = process.env.DSH_NODE_EXECUTABLE
const installDir = process.env.DSH_INSTALL_DIR
if (!node || !installDir) {
  console.error('DSH_NODE_EXECUTABLE and DSH_INSTALL_DIR must point at the running DSH installation')
  process.exit(2)
}
const cli = join(installDir, 'lib', 'bin.js')
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const spec = process.argv[2] ?? packageRoot
const work = await fs.mkdtemp(join(tmpdir(), 'dsh-cf-e2e-'))
const home = join(work, 'home')
const publicHost = 'dsh.example.test'
const issuerHost = 'team.cloudflareaccess.test'
const dnsPreload = join(work, 'dns-preload.cjs')
await fs.writeFile(dnsPreload, issuerPreloadSource(issuerHost))
let dsh
let output = ''
let jwksServer
let jwksProxy

function scrub(text) {
  return text
    .replace(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g, '[jwt]')
    .replace(/token=[^\s&"'<>]+/gi, 'token=[redacted]')
}

async function waitFor(predicate, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const value = await predicate()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out: ${description}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function runDsh(args) {
  const result = spawnSync(node, [cli, ...args], {
    env: dshEnv(),
    encoding: 'utf8',
    timeout: 120_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`dsh ${args.slice(0, 3).join(' ')} failed (${result.status}):\n${scrub(result.stdout + result.stderr).slice(-2000)}`)
  }
  return result.stdout
}

function dshEnv() {
  const env = { ...scrubCloudflareEnv(process.env), ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home }
  delete env.DSH_PROFILE
  delete env.DSH_PROFILE_DIR
  return env
}

function webEnv(certPath) {
  const env = { ...dshEnv(), NODE_EXTRA_CA_CERTS: certPath }
  env.NODE_USE_ENV_PROXY = '1'
  env.HTTPS_PROXY = jwksProxy.url
  env.https_proxy = jwksProxy.url
  env.NO_PROXY = '127.0.0.1,localhost,::1'
  env.no_proxy = '127.0.0.1,localhost,::1'
  return env
}

function request(port, { method = 'GET', path = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    req.end()
  })
}

function wsConnect(port, headers) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/remote.mux`, { headers, handshakeTimeout: 5000 })
    ws.once('open', () => resolve(ws))
    ws.once('unexpected-response', (req, res) => {
      res.resume()
      reject(Object.assign(new Error(`WebSocket rejected with HTTP ${res.statusCode}`), { statusCode: res.statusCode }))
    })
    ws.once('error', reject)
  })
}

function wsRejected(port, headers) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/remote.mux`, { headers, handshakeTimeout: 5000 })
    ws.once('open', () => { ws.terminate(); reject(new Error('WebSocket handshake unexpectedly opened')) })
    ws.once('unexpected-response', (req, res) => { res.resume(); resolve(res.statusCode) })
    ws.once('error', reject)
  })
}

function parseWebUrl(text) {
  const line = text.split('\n').find((item) => item.startsWith('dsh web: '))
  if (line === undefined) return undefined
  const url = new URL(line.slice('dsh web: '.length).trim())
  return { port: Number(url.port), token: url.searchParams.get('token') }
}

/**
 * Optional real-Chrome check of the Cloudflare Access return navigation. The
 * local "edge" rewrites Host to the public hostname and injects the Access JWT
 * exactly like Cloudflare does; a page on another site (localhost) then
 * navigates to the app, so Chrome itself produces Sec-Fetch-Site: cross-site.
 * Enabled with E2E_BROWSER=1 (requires a Chrome/Chromium executable).
 */
async function runBrowserLoginCheck({ port, valid, publicHost }) {
  const executable = process.env.E2E_BROWSER_EXECUTABLE ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  let proxyPort
  const records = []
  const proxy = http.createServer((req, res) => {
    const record = {
      url: req.url,
      method: req.method,
      site: req.headers['sec-fetch-site'],
      mode: req.headers['sec-fetch-mode'],
      dest: req.headers['sec-fetch-dest'],
      status: undefined,
    }
    records.push(record)
    const upstream = http.request({
      host: '127.0.0.1',
      port,
      method: req.method,
      path: req.url,
      headers: { ...req.headers, host: publicHost, 'cf-access-jwt-assertion': valid },
    }, (up) => {
      record.status = up.statusCode
      res.writeHead(up.statusCode ?? 502, up.headers)
      up.pipe(res)
    })
    upstream.on('error', () => {
      record.status = 502
      res.writeHead(502)
      res.end('bad gateway')
    })
    req.pipe(upstream)
  })
  const idp = http.createServer((req, res) => {
    const target = new URL(req.url ?? '/', 'http://idp.invalid').searchParams.get('to') ?? '/'
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><meta charset="utf-8"><script>location.href=${JSON.stringify(`http://${publicHost}:${proxyPort}${target}`)}</script>`)
  })
  try {
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    proxyPort = proxy.address().port
    await new Promise((resolve) => idp.listen(0, '127.0.0.1', resolve))
    const idpPort = idp.address().port
    for (const [name, target] of [['plain', '/'], ['fragment', '/#section']]) {
      records.length = 0
      const profile = await fs.mkdtemp(join(work, 'chrome-'))
      const args = [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        // macOS headless check: don't prompt for (or create) a login-keychain item.
        '--use-mock-keychain',
        '--disable-crash-reporter',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        `--user-data-dir=${profile}`,
        `--host-resolver-rules=MAP ${publicHost} 127.0.0.1`,
        `--unsafely-treat-insecure-origin-as-secure=http://${publicHost}:${proxyPort}`,
        '--virtual-time-budget=10000',
        '--dump-dom',
        `http://localhost:${idpPort}/?to=${encodeURIComponent(target)}`,
      ]
      const chrome = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      chrome.stdout.on('data', (chunk) => { stdout += chunk })
      chrome.stderr.on('data', (chunk) => { stderr += chunk })
      const code = await new Promise((resolve) => {
        const timer = setTimeout(() => chrome.kill('SIGKILL'), 60000)
        chrome.on('close', (exitCode) => { clearTimeout(timer); resolve(exitCode) })
      })
      assert.equal(code, 0, `${name}: Chrome exited ${code}: ${scrub(stderr).slice(-500)}`)
      assert.match(stdout, /<title>DeepSeek Harness<\/title>/, `${name}: browser did not reach the DSH page without a manual reload`)
      assert.equal(stdout.includes('Continue to EasyDSH'), false, `${name}: browser stayed on the retry page`)
      const documents = records.filter((record) => record.dest === 'document')
      assert.equal(documents.length, 2, `${name}: expected the Access navigation plus one same-origin reload, got ${JSON.stringify(documents)}`)
      assert.equal(documents[0].site, 'cross-site', `${name}: the first navigation must be the browser's cross-site one`)
      assert.equal(documents[0].status, 200, `${name}: the retry page answers the cross-site navigation`)
      assert.notEqual(documents[1].site, 'cross-site', `${name}: the reload must not be cross-site`)
      assert.equal(documents[1].status, 200, `${name}: the same-origin reload reaches DSH`)
    }
  } finally {
    proxy.closeAllConnections?.()
    idp.closeAllConnections?.()
    await new Promise((resolve) => proxy.close(resolve))
    await new Promise((resolve) => idp.close(resolve))
  }
}

async function main() {
  await fs.mkdir(home)
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'e2e-key', alg: 'RS256', use: 'sig' }

  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', join(work, 'key.pem'), '-out', join(work, 'cert.pem'),
    '-days', '1', '-subj', `/CN=${issuerHost}`, '-addext', `subjectAltName=IP:127.0.0.1,DNS:${issuerHost}`,
  ], { stdio: 'ignore' })
  const certPath = join(work, 'cert.pem')

  jwksServer = https.createServer({
    key: await fs.readFile(join(work, 'key.pem')),
    cert: await fs.readFile(certPath),
  }, (req, res) => {
    if (req.url === '/cdn-cgi/access/certs') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ keys: [jwk] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => jwksServer.listen(0, '127.0.0.1', resolve))
  jwksProxy = await startJwksProxy({ targetPort: jwksServer.address().port, issuerHost })
  const issuer = `https://${issuerHost}`
  const aud = 'e2e-aud'
  function claims(overrides = {}) {
    const nowS = Math.floor(Date.now() / 1000)
    return {
      iss: issuer,
      aud: [aud],
      sub: 'alice',
      email: 'alice@example.test',
      iat: nowS - 5,
      nbf: nowS - 5,
      exp: nowS + 3600,
      ...overrides,
    }
  }
  function sign(tokenClaims) {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'e2e-key' })).toString('base64url')
    const payload = Buffer.from(JSON.stringify(tokenClaims)).toString('base64url')
    const signature = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url')
    return `${header}.${payload}.${signature}`
  }

  const fakeCloudflared = join(work, 'fake-cloudflared.sh')
  const fakeArgs = join(work, 'fake-args.txt')
  const fakePid = join(work, 'fake-pid.txt')
  const fakeToken = join(work, 'fake-token.txt')
  const fakeLogLevel = join(work, 'fake-loglevel.txt')
  writeFileSync(fakeCloudflared, [
    '#!/bin/sh',
    `printf '%s\\n' "$@" > ${JSON.stringify(fakeArgs)}`,
    `echo $$ > ${JSON.stringify(fakePid)}`,
    `printf '%s' "\${TUNNEL_TOKEN-}" > ${JSON.stringify(fakeToken)}`,
    `printf '%s' "\${TUNNEL_LOGLEVEL-}" > ${JSON.stringify(fakeLogLevel)}`,
    'echo "Registered tunnel connection" >&2',
    'trap "exit 0" TERM INT',
    'while true; do sleep 1; done',
    '',
  ].join('\n'), { mode: 0o700 })
  const credentialsFile = join(work, 'credentials.json')
  await fs.writeFile(credentialsFile, '{"AccountTag":"e2e"}', { mode: 0o600 })

  runDsh(['--profile', 'web', '--help'])
  runDsh(['plugin', '--profile', 'web', 'add', spec])

  const pluginConfig = {
    enabled: true,
    publicHostname: publicHost,
    teamDomain: issuer,
    audience: aud,
    allowedIdentities: ['alice@example.test'],
    tunnelMode: 'local',
    tunnelId: 'e2e-tunnel',
    credentialsFile,
    cloudflaredPath: fakeCloudflared,
    clockSkewSeconds: 0,
  }
  const profileDir = join(home, 'profiles', 'web')
  await fs.writeFile(join(profileDir, 'cordis.patch.yml'),
    `- id: cloudflare-remote\n  name: dsh-cloudflare-remote\n  config: ${JSON.stringify(pluginConfig)}\n`)

  dsh = spawn(node, ['--require', dnsPreload, cli, 'web', '--no-open', '--port', '0', '--trusted-host', publicHost], {
    env: webEnv(certPath),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  dsh.stdout.on('data', (chunk) => { output += chunk })
  dsh.stderr.on('data', (chunk) => { output += chunk })
  const ready = await waitFor(() => {
    if (dsh.exitCode !== null) throw new Error(`DSH exited early (${dsh.exitCode}):\n${scrub(output).slice(-3000)}`)
    return parseWebUrl(output)
  }, 40_000, 'DSH web startup line')
  const port = ready.port
  const launchToken = ready.token
  console.log(`DSH web profile is listening on 127.0.0.1:${port}`)

  const publicHeaders = { host: publicHost, origin: `https://${publicHost}` }
  const valid = sign(claims())
  assert.equal((await request(port)).status, 401, 'loopback without credentials is unauthenticated')
  assert.equal((await request(port, { headers: { host: publicHost } })).status, 401, 'no Access JWT is rejected')
  const admitted = await request(port, { headers: { ...publicHeaders, 'cf-access-jwt-assertion': valid } })
  assert.equal(admitted.status, 200, 'valid Access JWT reaches the DSH page')
  assert.match(admitted.body, /<html|<!doctype html/i)

  for (const [name, token] of [
    ['wrong audience', sign(claims({ aud: ['other-aud'] }))],
    ['wrong issuer', sign(claims({ iss: 'https://other.cloudflareaccess.com' }))],
    ['expired token', sign(claims({ exp: Math.floor(Date.now() / 1000) - 60 }))],
    ['disallowed identity', sign(claims({ email: 'mallory@example.test', sub: 'mallory' }))],
    ['tampered token', `${valid.slice(0, -2)}${valid.endsWith('AA') ? 'BB' : 'AA'}`],
  ]) {
    assert.equal((await request(port, { headers: { ...publicHeaders, 'cf-access-jwt-assertion': token } })).status, 401, name)
  }
  assert.equal((await request(port, { headers: { host: 'evil.example.test', origin: 'https://evil.example.test', 'cf-access-jwt-assertion': valid } })).status, 403, 'untrusted Host stays refused')
  assert.equal((await request(port, { headers: { host: publicHost, cookie: `CF_Authorization=${valid}` } })).status, 200, 'cookie fallback admits the same token')

  const loginNavigation = {
    ...publicHeaders,
    'cf-access-jwt-assertion': valid,
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
  }
  const loginRetry = await request(port, { headers: loginNavigation })
  assert.equal(loginRetry.status, 200, 'Access post-login navigation gets a same-origin reload page instead of 403')
  assert.equal(loginRetry.headers['content-type'], 'text/html; charset=utf-8')
  assert.equal(loginRetry.headers['cache-control'], 'no-store')
  assert.match(loginRetry.body, /location\.reload\(\)/)
  const retrySetCookie = loginRetry.headers['set-cookie'] ?? []
  assert.equal(retrySetCookie.length, 1, 'the retry page sets exactly one loop-guard cookie')
  assert.match(retrySetCookie[0], /^__Host-[^=;]+=1;.*Path=\/.*Max-Age=30.*HttpOnly.*SameSite=Lax.*Secure/)
  const retryCookie = retrySetCookie[0].split(';')[0]

  assert.equal((await request(port, { headers: { ...loginNavigation, cookie: retryCookie } })).status, 403, 'the loop guard stops a second consecutive cross-site retry')
  const sameOriginRetry = await request(port, { headers: { ...publicHeaders, 'cf-access-jwt-assertion': valid, cookie: retryCookie } })
  assert.equal(sameOriginRetry.status, 200, 'the same-origin reload reaches DSH with the Access JWT')
  const clearedCookies = sameOriginRetry.headers['set-cookie'] ?? []
  assert.equal(clearedCookies.length, 1, 'the same-origin reload clears the loop guard')
  assert.match(clearedCookies[0], /^__Host-[^=;]+=;.*Path=\/.*Max-Age=0.*HttpOnly.*SameSite=Lax.*Secure/)
  assert.equal((await request(port, { headers: loginNavigation })).status, 200, 'a later Access return navigation still gets a retry page')

  assert.equal((await request(port, { path: '/api/remote.mux', headers: loginNavigation })).status, 403, 'non-index paths are not turned into same-origin navigations')
  assert.equal((await request(port, { method: 'POST', headers: loginNavigation })).status, 403, 'cross-site POST stays refused')
  assert.equal((await request(port, { headers: { ...publicHeaders, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'empty', 'cf-access-jwt-assertion': valid } })).status, 403, 'cross-site fetches stay refused')
  assert.equal((await request(port, { headers: { ...loginNavigation, 'cf-access-jwt-assertion': sign(claims({ aud: ['other-aud'] })) } })).status, 403, 'an invalid Access identity gets no retry page')
  assert.equal((await request(port, { headers: { ...publicHeaders, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } })).status, 403, 'a cross-site navigation without an Access identity is still refused')

  if (process.env.E2E_BROWSER === '1') {
    await runBrowserLoginCheck({ port, valid, publicHost })
    console.log('browser login-retry check passed')
  }

  const localLogin = await request(port, { path: `/?token=${encodeURIComponent(launchToken)}` })
  assert.equal(localLogin.status, 303, 'the local launch-token exchange still works')
  const setCookie = localLogin.headers['set-cookie']
  assert.ok(Array.isArray(setCookie) && setCookie.length > 0, 'local login sets a session cookie')
  assert.equal((await request(port, { headers: { cookie: setCookie.map((value) => value.split(';')[0]).join('; ') } })).status, 200, 'local session cookie reaches the page')

  const ws = await wsConnect(port, { ...publicHeaders, 'cf-access-jwt-assertion': valid })
  ws.close()
  assert.equal(await wsRejected(port, publicHeaders), 401, 'WebSocket without an Access JWT is refused')

  const shortExpSeconds = Math.floor(Date.now() / 1000) + 4
  const shortLived = sign(claims({ sub: 'expiring-user', exp: shortExpSeconds }))
  const expiringWs = await wsConnect(port, { ...publicHeaders, 'cf-access-jwt-assertion': shortLived })
  const tokenExpiresAt = shortExpSeconds * 1000
  assert.equal(expiringWs.readyState, WebSocket.OPEN, 'the short-lived WebSocket is open before its token expires')
  assert.ok(Date.now() < tokenExpiresAt, 'the expiry check must connect before the token expires')
  const closedAt = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      expiringWs.terminate()
      reject(new Error('the WebSocket stayed open after its Access token expired'))
    }, 9000)
    expiringWs.once('close', () => {
      clearTimeout(timer)
      resolve(Date.now())
    })
  })
  assert.ok(closedAt >= tokenExpiresAt, `the WebSocket closed before the token expired (${closedAt} < ${tokenExpiresAt})`)
  assert.equal((await request(port, { headers: { ...publicHeaders, 'cf-access-jwt-assertion': shortLived } })).status, 401, 'an expired token is rejected on a later request')

  const args = await waitFor(async () => {
    try { return (await fs.readFile(fakeArgs, 'utf8')).trim().split('\n') } catch { return undefined }
  }, 5000, 'fake cloudflared invocation')
  const configIndex = args.indexOf('--config')
  assert.ok(configIndex >= 0, 'local mode passes --config')
  assert.ok(args.includes('--no-autoupdate'))
  assert.equal(args[configIndex + 2], 'run')
  assert.equal(args[configIndex + 3], 'e2e-tunnel')
  const ingress = await fs.readFile(args[configIndex + 1], 'utf8')
  assert.match(ingress, new RegExp(`hostname: "${publicHost.replaceAll('.', '\\.')}"`))
  assert.match(ingress, /service: "http:\/\/127\.0\.0\.1:\d+"/)
  assert.equal(ingress.includes('httpHostHeader'), false)
  const fakePidValue = Number((await fs.readFile(fakePid, 'utf8')).trim())
  assert.ok(fakePidValue > 0)
  process.kill(fakePidValue, 0)

  console.log('all authenticated / unauthenticated HTTP and WebSocket checks passed')

  dsh.kill('SIGTERM')
  await waitFor(() => dsh.exitCode !== null, 10_000, 'DSH web exit after SIGTERM')
  await waitFor(() => {
    try { process.kill(fakePidValue, 0); return false } catch { return true }
  }, 10_000, 'fake cloudflared exit after DSH stopped')
  await waitFor(async () => {
    try { await fs.access(dirname(args[configIndex + 1])); return false } catch { return true }
  }, 3000, 'temporary ingress directory removed')
  console.log('shutdown cleanup passed')

  // Phase 2: without --trusted-host the plugin must refuse to activate and must not start cloudflared.
  await fs.rm(fakeArgs, { force: true })
  await fs.rm(fakePid, { force: true })
  output = ''
  dsh = spawn(node, ['--require', dnsPreload, cli, 'web', '--no-open', '--port', '0'], {
    env: webEnv(certPath),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  dsh.stdout.on('data', (chunk) => { output += chunk })
  dsh.stderr.on('data', (chunk) => { output += chunk })
  const ready2 = await waitFor(() => parseWebUrl(output), 40_000, 'DSH web startup line (untrusted host)')
  await waitFor(() => (output.includes('尚未接受公网主机名') ? true : undefined), 10_000, 'untrusted-host diagnostic')
  const denied = await request(ready2.port, {
    headers: { host: publicHost, origin: `https://${publicHost}`, 'cf-access-jwt-assertion': valid },
  })
  assert.equal(denied.status, 403, 'DSH source fence refuses an untrusted host before any JWT check')
  let spawnedWithoutTrust = true
  try {
    await fs.access(fakeArgs)
  } catch {
    spawnedWithoutTrust = false
  }
  assert.equal(spawnedWithoutTrust, false, 'the plugin must not start cloudflared when the hostname is not trusted')
  console.log('untrusted-host fail-closed check passed')
  dsh.kill('SIGTERM')
  await waitFor(() => dsh.exitCode !== null, 10_000, 'second DSH web exit after SIGTERM')

  // Phase 3: token mode passes the tunnel token only through the child environment.
  await fs.rm(fakeArgs, { force: true })
  await fs.rm(fakePid, { force: true })
  await fs.rm(fakeToken, { force: true })
  await fs.rm(fakeLogLevel, { force: true })
  const tokenValue = 'e2e-tunnel-token-not-real'
  const tokenConfig = { ...pluginConfig, tunnelMode: 'token', tunnelId: '', credentialsFile: '' }
  await fs.writeFile(join(profileDir, 'cordis.patch.yml'),
    `- id: cloudflare-remote\n  name: dsh-cloudflare-remote\n  config: ${JSON.stringify(tokenConfig)}\n`)
  output = ''
  dsh = spawn(node, ['--require', dnsPreload, cli, 'web', '--no-open', '--port', '0', '--trusted-host', publicHost], {
    env: { ...webEnv(certPath), CLOUDFLARE_TUNNEL_TOKEN: tokenValue },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  dsh.stdout.on('data', (chunk) => { output += chunk })
  dsh.stderr.on('data', (chunk) => { output += chunk })
  const ready3 = await waitFor(() => parseWebUrl(output), 40_000, 'DSH web startup line (token mode)')
  const tokenArgs = await waitFor(async () => {
    try { return (await fs.readFile(fakeArgs, 'utf8')).trim().split('\n') } catch { return undefined }
  }, 5000, 'fake cloudflared invocation (token mode)')
  assert.deepEqual(tokenArgs, ['tunnel', '--no-autoupdate', 'run'])
  assert.equal(tokenArgs.includes(tokenValue), false, 'the tunnel token never appears in argv')
  assert.equal(await fs.readFile(fakeToken, 'utf8'), tokenValue, 'the child receives TUNNEL_TOKEN')
  assert.equal(await fs.readFile(fakeLogLevel, 'utf8'), 'info', 'the child loglevel is pinned to info')
  assert.equal((await request(ready3.port, { headers: { host: publicHost, origin: `https://${publicHost}`, 'cf-access-jwt-assertion': valid } })).status, 200)
  const tokenPid = Number((await fs.readFile(fakePid, 'utf8')).trim())
  console.log('token-mode environment check passed')
  dsh.kill('SIGTERM')
  await waitFor(() => dsh.exitCode !== null, 10_000, 'third DSH web exit after SIGTERM')
  await waitFor(() => {
    try { process.kill(tokenPid, 0); return false } catch { return true }
  }, 10_000, 'fake cloudflared exit after DSH stopped (token mode)')
}

try {
  await main()
  console.log('e2e PASS')
} catch (error) {
  console.error('e2e FAIL:', error?.stack ?? error)
  if (output !== '') console.error('--- DSH output (scrubbed) ---\n' + scrub(output).slice(-4000))
  process.exitCode = 1
} finally {
  if (dsh && dsh.exitCode === null) dsh.kill('SIGKILL')
  const pidText = await fs.readFile(join(work, 'fake-pid.txt'), 'utf8').catch(() => '')
  const leftoverPid = Number(pidText.trim())
  if (Number.isInteger(leftoverPid) && leftoverPid > 0 && leftoverPid !== process.pid) {
    try {
      process.kill(leftoverPid, 'SIGKILL')
    } catch (error) {
      if (error?.code !== 'ESRCH') console.error('could not stop a leftover fake cloudflared process', error)
    }
  }
  jwksProxy?.close()
  jwksServer?.close()
  await fs.rm(work, { recursive: true, force: true }).catch(() => {})
}
