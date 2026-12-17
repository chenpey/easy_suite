import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getTokenState,
  handleApi,
  isOwnerPeer,
  isPublicHostTrusted,
  isViaCloudflare,
  projectConfig,
  sanitizeUiConfig,
} from '../src/admin.js'

test('only an owner Peer may manage the settings API', async () => {
  assert.equal(isOwnerPeer({ principal: { kind: 'owner' } }), true)
  assert.equal(isOwnerPeer({ principal: { kind: 'share-viewer' } }), false)
  assert.equal(isOwnerPeer(undefined), false)

  const res = {
    headersSent: false,
    destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(text) { this.body = text },
  }
  await handleApi(undefined, { url: '/cloudflare-remote/api/config', method: 'GET', headers: {} }, res, { principal: { kind: 'share-viewer' } })
  assert.equal(res.status, 403)
  assert.equal(JSON.parse(res.body).code, 'owner-only')
})

test('trusted-host comparison mirrors DSH authority normalization (case and explicit ports)', () => {
  assert.equal(isPublicHostTrusted(['dsh.example.test'], 'DSH.Example.TEST'), true)
  assert.equal(isPublicHostTrusted(['DSH.Example.TEST'], 'dsh.example.test'), true)
  assert.equal(isPublicHostTrusted(['dsh.example.test:80'], 'dsh.example.test'), true)
  assert.equal(isPublicHostTrusted(['dsh.example.test:443'], 'dsh.example.test'), false)
  assert.equal(isPublicHostTrusted(['other.example.test'], 'dsh.example.test'), false)
  assert.equal(isPublicHostTrusted([{ __jsExpr: 'ctx.webStartup.trustedHosts' }], 'dsh.example.test'), false)
  assert.equal(isPublicHostTrusted(['dsh.example.test'], ''), false)
})

test('requests arriving through Cloudflare are detected by headers or the public Host', () => {
  assert.equal(isViaCloudflare({ 'cf-ray': 'abc' }), true)
  assert.equal(isViaCloudflare({ 'cf-connecting-ip': '203.0.113.1' }), true)
  assert.equal(isViaCloudflare({ 'cf-access-jwt-assertion': 'jwt' }), true)
  assert.equal(isViaCloudflare({ host: 'dsh.example.com' }, 'dsh.example.com'), true)
  assert.equal(isViaCloudflare({ host: 'dsh.example.com:443' }, 'dsh.example.com'), true)
  assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com'), false)
  assert.equal(isViaCloudflare({}, ''), false)
})

test('projectConfig coerces every bad type to a form-safe default', () => {
  const projected = projectConfig({
    enabled: 'yes',
    publicHostname: 42,
    teamDomain: null,
    allowedIdentities: ['alice@example.com', 7, ' bob@example.com '],
    tunnelMode: 'strange',
    clockSkewSeconds: '30',
  })
  assert.deepEqual(projected, {
    enabled: false,
    publicHostname: '',
    teamDomain: '',
    audience: '',
    allowedIdentities: ['alice@example.com', 'bob@example.com'],
    tunnelMode: 'token',
    tunnelId: '',
    credentialsFile: '',
    cloudflaredPath: '',
    clockSkewSeconds: 30,
  })
  assert.equal(projectConfig(null).allowedIdentities.length, 0)
})

test('sanitizeUiConfig whitelists, trims and deduplicates form fields', () => {
  const clean = sanitizeUiConfig({
    enabled: true,
    publicHostname: ' dsh.example.com ',
    teamDomain: ' https://team.cloudflareaccess.com ',
    audience: ' aud ',
    allowedIdentities: [' alice@example.com ', '', 'alice@example.com', 'sub:u,1'],
    tunnelMode: 'local',
    tunnelId: ' easydsh ',
    credentialsFile: ' /tmp/creds.json ',
    cloudflaredPath: ' /opt/homebrew/bin/cloudflared ',
    clockSkewSeconds: 0,
    ignored: 'value',
  })
  assert.deepEqual(clean, {
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud',
    allowedIdentities: ['alice@example.com', 'sub:u,1'],
    tunnelMode: 'local',
    tunnelId: 'easydsh',
    credentialsFile: '/tmp/creds.json',
    cloudflaredPath: '/opt/homebrew/bin/cloudflared',
    clockSkewSeconds: 0,
  })
  for (const input of [
    { enabled: 'yes', allowedIdentities: [] },
    { enabled: false, allowedIdentities: 'alice@example.com' },
    { enabled: false, allowedIdentities: ['alice@example.com'], tunnelMode: 'other' },
    { enabled: false, allowedIdentities: ['alice@example.com'], clockSkewSeconds: '30' },
    { enabled: false, allowedIdentities: ['alice@example.com'], publicHostname: 7 },
  ]) {
    assert.throws(() => sanitizeUiConfig(input), /必须|只能/)
  }
})

test('token state distinguishes stored, environment, token-file fallback and missing values', async () => {
  const credentials = (info) => ({ async describe() { return info } })
  assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'file' })), { tokenConfigured: true, tokenSource: 'stored' })
  assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'env' })), { tokenConfigured: true, tokenSource: 'env' })
  assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'project-env' })), { tokenConfigured: true, tokenSource: 'project-env' })
  assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'user-env' })), { tokenConfigured: true, tokenSource: 'user-env' })
  assert.deepEqual(await getTokenState(credentials({ configured: false }), ''), { tokenConfigured: false, tokenSource: null })

  const dir = await mkdtemp(join(tmpdir(), 'dsh-cf-admin-'))
  try {
    const file = join(dir, 'token')
    await writeFile(file, 'token-from-file\n')
    assert.deepEqual(await getTokenState(credentials({ configured: false }), file), { tokenConfigured: true, tokenSource: 'token-file' })
    await writeFile(file, '   \n')
    assert.deepEqual(await getTokenState(credentials({ configured: false }), file), { tokenConfigured: false, tokenSource: null })
    await assert.rejects(getTokenState({ async describe() { throw new Error('offline') } }, ''), /DSH Credentials/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
