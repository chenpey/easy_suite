#!/usr/bin/env node
/**
 * End-to-end check of the graphical settings backend on a real, isolated DSH
 * Web profile. It installs the bundle from `spec` (default: this package),
 * exercises the admin HTTP API and, in a second fresh profile, the failure
 * compensation path. No browser is required; the Client module itself is
 * checked separately.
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
import { scrubCloudflareEnv } from './e2e-env.mjs'
import { issuerPreloadSource, startJwksProxy } from './e2e-jwks-proxy.mjs'

if (process.env.DSH_E2E !== '1') {
  console.log('e2e-admin skipped: set DSH_E2E=1 to run the isolated DSH check')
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
const work = await fs.mkdtemp(join(tmpdir(), 'dsh-cf-admin-e2e-'))
const publicHost = 'dsh.example.test'
const newHost = 'new.dsh.example.test'
const issuerHost = 'team.cloudflareaccess.test'
const dnsPreload = join(work, 'dns-preload.cjs')
await fs.writeFile(dnsPreload, issuerPreloadSource(issuerHost))
let jwksServer
let jwksProxy
let dsh
let output = ''

function scrub(text) {
  return text
    .replace(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g, '[jwt]')
    .replace(/token=[^\s&"'<>]+/gi, 'token=[redacted]')
}
function waitFor(predicate, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs
  return (async () => {
    for (;;) {
      const value = await predicate()
      if (value !== undefined && value !== false) return value
      if (Date.now() > deadline) throw new Error(`timed out: ${description}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  })()
}
function parseWebUrl(text) {
  const line = text.split('\n').find((item) => item.startsWith('dsh web: '))
  if (line === undefined) return undefined
  const url = new URL(line.slice('dsh web: '.length).trim())
  return { port: Number(url.port), token: url.searchParams.get('token') }
}
function httpRequest(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json
        try { json = JSON.parse(text) } catch { json = undefined }
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}
function dshEnv(home) {
  const env = { ...scrubCloudflareEnv(process.env), ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home }
  delete env.DSH_PROFILE
  delete env.DSH_PROFILE_DIR
  return env
}
function webEnv(home, certPath) {
  const env = { ...dshEnv(home), NODE_EXTRA_CA_CERTS: certPath }
  env.NODE_USE_ENV_PROXY = '1'
  env.HTTPS_PROXY = jwksProxy.url
  env.https_proxy = jwksProxy.url
  env.NO_PROXY = '127.0.0.1,localhost,::1'
  env.no_proxy = '127.0.0.1,localhost,::1'
  return env
}
function runDsh(home, args) {
  const result = spawnSync(node, [cli, ...args], { env: dshEnv(home), encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`dsh ${args.slice(0, 3).join(' ')} failed (${result.status}):\n${scrub(result.stdout + result.stderr).slice(-2000)}`)
}
function startWeb(home, certPath, extraArgs = []) {
  output = ''
  const child = spawn(node, ['--require', dnsPreload, cli, 'web', '--no-open', '--port', '0', ...extraArgs], {
    env: webEnv(home, certPath),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  return child
}
async function login(port, launchToken) {
  const res = await httpRequest(port, { path: `/?token=${encodeURIComponent(launchToken)}` })
  assert.equal(res.status, 303, 'local token login must redirect')
  const cookies = res.headers['set-cookie']
  assert.ok(Array.isArray(cookies) && cookies.length > 0, 'local token login sets a cookie')
  return cookies.map((value) => value.split(';')[0]).join('; ')
}
function apiClient(port, cookie) {
  return async (method, sub, { json, text, headers = {}, auth = true } = {}) => {
    const merged = { accept: 'application/json', ...headers }
    if (auth) merged.cookie = cookie
    let body
    if (json !== undefined) {
      merged['content-type'] = 'application/json'
      body = JSON.stringify(json)
    } else if (text !== undefined) {
      body = text
    }
    return httpRequest(port, { method, path: `/cloudflare-remote/api${sub}`, headers: merged, body })
  }
}
function alive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}
async function readPid(file) {
  try { return Number((await fs.readFile(file, 'utf8')).trim()) } catch { return 0 }
}
async function waitForToken(file, expected) {
  await waitFor(async () => {
    try { return (await fs.readFile(file, 'utf8')) === expected ? true : undefined } catch { return undefined }
  }, 15_000, `fake cloudflared TUNNEL_TOKEN = ${expected}`)
}
function signWith(privateKey, claims) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'e2e-key' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  const signature = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url')
  return `${header}.${payload}.${signature}`
}

async function main() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'e2e-key', alg: 'RS256', use: 'sig' }
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(work, 'key.pem'), '-out', join(work, 'cert.pem'),
    '-days', '1', '-subj', `/CN=${issuerHost}`, '-addext', `subjectAltName=IP:127.0.0.1,DNS:${issuerHost}`,
  ], { stdio: 'ignore' })
  const certPath = join(work, 'cert.pem')
  jwksServer = https.createServer({ key: await fs.readFile(join(work, 'key.pem')), cert: await fs.readFile(certPath) }, (req, res) => {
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
  const claims = (overrides = {}) => {
    const nowS = Math.floor(Date.now() / 1000)
    return { iss: issuer, aud: [aud], sub: 'alice', email: 'alice@example.test', iat: nowS - 5, nbf: nowS - 5, exp: nowS + 3600, ...overrides }
  }
  const validJwt = signWith(privateKey, claims())

  const fakeCf = join(work, 'fake-cloudflared.sh')
  const fakeArgs = join(work, 'fake-args.txt')
  const fakePid = join(work, 'fake-pid.txt')
  const fakeToken = join(work, 'fake-token.txt')
  const fakeLogLevel = join(work, 'fake-loglevel.txt')
  writeFileSync(fakeCf, [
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

  const cleanFake = async () => {
    for (const file of [fakeArgs, fakePid, fakeToken, fakeLogLevel]) await fs.rm(file, { force: true })
  }
  const validUiConfig = (overrides = {}) => ({
    enabled: true,
    publicHostname: publicHost,
    teamDomain: issuer,
    audience: aud,
    allowedIdentities: ['alice@example.test'],
    tunnelMode: 'local',
    tunnelId: 'e2e-tunnel',
    credentialsFile,
    cloudflaredPath: fakeCf,
    clockSkewSeconds: 0,
    ...overrides,
  })

  // ---------- Run A: fresh profile, bad YAML repair, normal save, token, clear ----------
  const homeA = join(work, 'homeA')
  await fs.mkdir(homeA)
  runDsh(homeA, ['--profile', 'web', '--help'])
  runDsh(homeA, ['plugin', '--profile', 'web', 'add', spec])
  const patchA = join(homeA, 'profiles', 'web', 'cordis.patch.yml')
  // Intentionally ill-typed values: the plugin row fails, but the admin row loads
  // and the settings GET must project them into safe form values.
  const badConfig = {
    enabled: 'yes', publicHostname: 123, teamDomain: issuer, audience: aud,
    allowedIdentities: 'alice@example.test', tunnelMode: 'local', tunnelId: 'e2e-tunnel',
    credentialsFile, cloudflaredPath: fakeCf, clockSkewSeconds: '30',
  }
  await fs.writeFile(patchA, `- id: cloudflare-remote\n  name: dsh-cloudflare-remote\n  config: ${JSON.stringify(badConfig)}\n`)

  dsh = startWeb(homeA, certPath)
  const readyA = await waitFor(() => {
    if (dsh.exitCode !== null) throw new Error(`DSH exited early (${dsh.exitCode}):\n${scrub(output).slice(-3000)}`)
    return parseWebUrl(output)
  }, 40_000, 'DSH web startup (run A)')
  const portA = readyA.port
  const cookieA = await login(portA, readyA.token)
  const apiA = apiClient(portA, cookieA)
  console.log('run A listening; bad YAML row planted')

  const initial = await apiA('GET', '/config')
  assert.equal(initial.status, 200, 'GET with bad YAML still returns a form-safe projection')
  assert.equal(initial.json.ok, true)
  assert.equal(initial.json.config.enabled, false, 'ill-typed enabled is projected to false')
  assert.equal(initial.json.config.publicHostname, '', 'ill-typed publicHostname is projected to empty')
  assert.deepEqual(initial.json.config.allowedIdentities, [])
  assert.equal(initial.json.config.clockSkewSeconds, 30)
  assert.equal(initial.json.tokenSource, null)
  assert.equal(initial.json.hostTrusted, false)
  assert.equal(initial.json.canSave, true)
  assert.match(initial.json.localOrigin, /^http:\/\/127\.0\.0\.1:\d+$/)

  assert.equal((await apiA('GET', '/config', { auth: false })).status, 401, 'API requires DSH authentication')
  const nonJson = await apiA('POST', '/config', { text: 'x', headers: { 'content-type': 'text/plain' } })
  assert.equal(nonJson.status, 415, 'non-JSON POST is refused')
  const put = await apiA('PUT', '/config')
  assert.equal(put.status, 405)
  assert.match(String(put.headers.allow), /GET/)
  assert.equal((await apiA('GET', '/nope')).status, 404)
  const viaGet = await apiA('GET', '/config', { headers: { 'cf-ray': 'e2e-ray' } })
  assert.equal(viaGet.status, 200)
  assert.equal(viaGet.json.viaCloudflare, true)
  assert.equal(viaGet.json.canSave, false)
  const viaPost = await apiA('POST', '/config', { headers: { 'cf-ray': 'e2e-ray' }, json: { config: validUiConfig() } })
  assert.equal(viaPost.status, 403)
  assert.equal(viaPost.json.code, 'remote-save-disabled')
  assert.equal((await apiA('GET', '/config')).json.config.enabled, false, 'a remote save attempt writes nothing')

  const savedLocal = await apiA('POST', '/config', { json: { config: validUiConfig() } })
  assert.equal(savedLocal.status, 200, `first valid local save: ${savedLocal.status} ${savedLocal.text.slice(0, 300)}`)
  assert.equal(savedLocal.json.ok, true)
  assert.equal(savedLocal.json.config.enabled, true)
  assert.equal(savedLocal.json.config.publicHostname, publicHost)
  assert.equal(savedLocal.json.hostTrusted, true, 'saving enabled automatically adds connection.trustedHosts')
  const patchAfterLocal = await fs.readFile(patchA, 'utf8')
  assert.match(patchAfterLocal, /trustedHosts/)
  assert.match(patchAfterLocal, new RegExp(publicHost.replaceAll('.', '\\.')))
  assert.match(patchAfterLocal, /id: cloudflare-remote/)
  const jwtPage = await httpRequest(portA, { path: '/', headers: { host: publicHost, origin: `https://${publicHost}`, 'cf-access-jwt-assertion': validJwt } })
  assert.equal(jwtPage.status, 200, 'after local save the Access JWT reaches DSH')
  await waitFor(async () => {
    try { return (await fs.readFile(fakeArgs, 'utf8')).trim().split('\n') } catch { return undefined }
  }, 5000, 'fake cloudflared started in local mode')
  const localArgs = (await fs.readFile(fakeArgs, 'utf8')).trim().split('\n')
  assert.ok(localArgs.includes('--config'))
  const ingress = await fs.readFile(localArgs[localArgs.indexOf('--config') + 1], 'utf8')
  assert.match(ingress, /ingress:/)
  assert.match(ingress, new RegExp(`hostname: "${publicHost.replaceAll('.', '\\.')}"`))

  const tokenConfig = validUiConfig({ tunnelMode: 'token', tunnelId: '', credentialsFile: '' })
  await cleanFake()
  const savedToken1 = await apiA('POST', '/config', { json: { config: tokenConfig, tunnelToken: 'ui-token-one' } })
  assert.equal(savedToken1.status, 200, `token mode save: ${savedToken1.status} ${savedToken1.text.slice(0, 300)}`)
  assert.equal(savedToken1.json.tokenSource, 'stored')
  assert.equal(savedToken1.json.tokenConfigured, true)
  assert.equal(savedToken1.json.config.tunnelMode, 'token')
  await waitForToken(fakeToken, 'ui-token-one')
  const beforeRejectedClear = (await apiA('GET', '/config')).json
  assert.equal(beforeRejectedClear.tokenSource, 'stored')
  const clearWhileEnabled = await apiA('POST', '/config', {
    json: { config: tokenConfig, clearTunnelToken: true },
  })
  assert.equal(clearWhileEnabled.status, 400, `clear while enabled: ${clearWhileEnabled.status} ${clearWhileEnabled.text.slice(0, 300)}`)
  assert.equal(clearWhileEnabled.json.code, 'token-missing')
  assert.match(String(clearWhileEnabled.json.error), /请先取消勾选「启用远程访问」并保存/)
  const afterRejectedClear = (await apiA('GET', '/config')).json
  assert.equal(afterRejectedClear.tokenSource, 'stored')
  assert.deepEqual(afterRejectedClear.config, beforeRejectedClear.config, 'a rejected clear changes no config field')
  const tokenArgs = (await fs.readFile(fakeArgs, 'utf8')).trim().split('\n')
  assert.deepEqual(tokenArgs, ['tunnel', '--no-autoupdate', 'run'])
  assert.equal((await fs.readFile(patchA, 'utf8')).includes('ui-token-one'), false, 'the token is not written to the profile')
  assert.equal((await fs.readFile(fakeLogLevel, 'utf8')), 'info')

  const tokenOnly = await apiA('POST', '/config', { json: { config: tokenConfig, tunnelToken: 'ui-token-two' } })
  assert.equal(tokenOnly.status, 200, `token-only save: ${tokenOnly.status} ${tokenOnly.text.slice(0, 300)}`)
  await waitForToken(fakeToken, 'ui-token-two')
  assert.equal((await fs.readFile(patchA, 'utf8')).includes('ui-token-two'), false)
  console.log('token-only change reloaded the main plugin and reached the child')

  const disabled = await apiA('POST', '/config', { json: { config: { ...tokenConfig, enabled: false } } })
  assert.equal(disabled.status, 200)
  assert.equal(disabled.json.config.enabled, false)
  await waitFor(async () => (alive(await readPid(fakePid)) ? undefined : true), 10_000, 'fake cloudflared stopped when disabled')
  const beforeClear = (await apiA('GET', '/config')).json
  assert.equal(beforeClear.tokenSource, 'stored')
  const cleared = await apiA('POST', '/config', { json: { config: beforeClear.config, clearTunnelToken: true } })
  assert.equal(cleared.status, 200, `clear token: ${cleared.status} ${cleared.text.slice(0, 300)}`)
  assert.equal(cleared.json.tokenConfigured, false)
  assert.equal(cleared.json.tokenSource, null)
  assert.deepEqual(cleared.json.config, beforeClear.config, 'clearing the token changes no other config field')
  console.log('clear-token path passed')

  dsh.kill('SIGTERM')
  await waitFor(() => dsh.exitCode !== null, 10_000, 'DSH run A exit')
  await cleanFake()

  // ---------- Run B: trusted via --trusted-host, rollback with a real apply failure ----------
  const homeB = join(work, 'homeB')
  await fs.mkdir(homeB)
  runDsh(homeB, ['--profile', 'web', '--help'])
  runDsh(homeB, ['plugin', '--profile', 'web', 'add', spec])
  const patchB = join(homeB, 'profiles', 'web', 'cordis.patch.yml')
  dsh = startWeb(homeB, certPath, ['--trusted-host', publicHost])
  const readyB = await waitFor(() => {
    if (dsh.exitCode !== null) throw new Error(`DSH exited early (${dsh.exitCode}):\n${scrub(output).slice(-3000)}`)
    return parseWebUrl(output)
  }, 40_000, 'DSH web startup (run B)')
  const portB = readyB.port
  const cookieB = await login(portB, readyB.token)
  const apiB = apiClient(portB, cookieB)

  const oldTokenConfig = validUiConfig({ tunnelMode: 'token', tunnelId: '', credentialsFile: '' })
  const oldSaved = await apiB('POST', '/config', { json: { config: oldTokenConfig, tunnelToken: 'old-token' } })
  assert.equal(oldSaved.status, 200, `old token config: ${oldSaved.status} ${oldSaved.text.slice(0, 300)}`)
  assert.equal(oldSaved.json.hostTrusted, true)
  assert.equal(oldSaved.json.tokenSource, 'stored')
  assert.equal((await fs.readFile(patchB, 'utf8')).includes('trustedHosts'), false, 'with --trusted-host no connection row was edited')
  await waitForToken(fakeToken, 'old-token')
  const oldPid = await readPid(fakePid)
  assert.ok(oldPid > 0)
  // Clear the fake child's files so the post-failure assertions cannot pass on
  // the stale old-token value written by the child that started before the
  // failed save. The forced reload must produce a fresh child and token file.
  await cleanFake()

  const failed = await apiB('POST', '/config', {
    json: {
      config: { ...oldTokenConfig, publicHostname: newHost, cloudflaredPath: '/nonexistent/dsh-cf-e2e/cloudflared' },
      tunnelToken: 'new-token',
    },
  })
  assert.equal(failed.status, 400, `apply failure after writes: ${failed.status} ${failed.text.slice(0, 500)}`)
  assert.equal(failed.json.ok, false)
  assert.match(String(failed.json.error), /cloudflared/)
  const afterFailure = await apiB('GET', '/config')
  assert.equal(afterFailure.status, 200)
  assert.equal(afterFailure.json.config.publicHostname, publicHost, 'main config rolled back to the old hostname')
  assert.equal(afterFailure.json.config.cloudflaredPath, fakeCf, 'main config rolled back to the old cloudflared path')
  assert.equal(afterFailure.json.tokenSource, 'stored')
  assert.equal(afterFailure.json.hostTrusted, true)
  const patchAfterFailure = await fs.readFile(patchB, 'utf8')
  // The original connection row came from the bundle with a `!!js` expression.
  // configEditor may restore it either as an override carrying that expression
  // or by removing the override we added; both mean the raw config is back.
  assert.ok(
    !patchAfterFailure.includes('trustedHosts')
      || /trustedHosts:\s*!!js\s+ctx\.webStartup\.trustedHosts/.test(patchAfterFailure),
    'connection raw config is restored as the original !!js expression (or by removing the override)',
  )
  assert.equal(patchAfterFailure.includes(newHost), false, 'the failed hostname left no trace in the profile')
  const untrustedAfterFailure = await httpRequest(portB, { path: '/', headers: { host: newHost, origin: `https://${newHost}`, 'cf-access-jwt-assertion': validJwt } })
  assert.equal(untrustedAfterFailure.status, 403, 'the failed hostname is no longer trusted after compensation')
  const oldHostAfterFailure = await httpRequest(portB, { path: '/', headers: { host: publicHost, origin: `https://${publicHost}`, 'cf-access-jwt-assertion': validJwt } })
  assert.equal(oldHostAfterFailure.status, 200, 'the old hostname remains usable after compensation')
  assert.equal(patchAfterFailure.includes('new-token'), false)
  await waitForToken(fakeToken, 'old-token')
  const afterPid = await waitFor(async () => {
    const pid = await readPid(fakePid)
    return pid > 0 && pid !== oldPid && alive(pid) ? pid : undefined
  }, 10_000, 'a cloudflared child restarted with the restored old token')
  assert.ok(afterPid > 0)
  console.log('failure compensation restored connection !!js, config, credential and the old child token')

  dsh.kill('SIGTERM')
  await waitFor(() => dsh.exitCode !== null, 10_000, 'DSH run B exit')
}

try {
  await main()
  console.log('e2e-admin PASS')
} catch (error) {
  console.error('e2e-admin FAIL:', error?.stack ?? error)
  if (output !== '') console.error('--- DSH output (scrubbed) ---\n' + scrub(output).slice(-4000))
  process.exitCode = 1
} finally {
  if (dsh && dsh.exitCode === null) dsh.kill('SIGKILL')
  const pidText = await fs.readFile(join(work, 'fake-pid.txt'), 'utf8').catch(() => '')
  const leftoverPid = Number(pidText.trim())
  if (Number.isInteger(leftoverPid) && leftoverPid > 0 && leftoverPid !== process.pid) {
    try { process.kill(leftoverPid, 'SIGKILL') } catch (error) { if (error?.code !== 'ESRCH') console.error('could not stop fake cloudflared', error) }
  }
  jwksProxy?.close()
  jwksServer?.close()
  await fs.rm(work, { recursive: true, force: true }).catch(() => {})
}
