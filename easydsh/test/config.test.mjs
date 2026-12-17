import test from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { expandHome, isLoopbackHostname, normalizeConfig, normalizePublicHostname } from '../src/config.js'
import { Config } from '../src/index.js'

function base(overrides = {}) {
  return {
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    allowedIdentities: ['you@example.com'],
    tunnelMode: 'token',
    tunnelTokenFile: '/Users/you/.cloudflared/dsh.token',
    tunnelId: '',
    credentialsFile: '',
    cloudflaredPath: '',
    clockSkewSeconds: 30,
    ...overrides,
  }
}

test('disabled config is inert even with other invalid fields', () => {
  assert.equal(normalizeConfig({ enabled: false, publicHostname: 'http://bad' }), undefined)
  assert.equal(normalizeConfig({}), undefined)
  assert.equal(normalizeConfig(undefined), undefined)
})

test('Config schema fills defaults and validates types', () => {
  const defaults = Config({})
  assert.equal(defaults.enabled, false)
  assert.equal(defaults.tunnelMode, 'token')
  assert.deepEqual(defaults.allowedIdentities, [])
  assert.equal(defaults.clockSkewSeconds, 30)
  assert.throws(() => Config({ clockSkewSeconds: 'thirty' }))
  assert.throws(() => Config({ tunnelMode: 'other' }))
})

test('hostname validation accepts canonical DNS names and rejects broadened forms', () => {
  assert.equal(normalizePublicHostname('DSH.Example.com'), 'dsh.example.com')
  assert.equal(normalizePublicHostname(' dsh.example.com '), 'dsh.example.com')
  assert.equal(normalizePublicHostname('https://DSH.Example.com/'), 'dsh.example.com')
  assert.equal(normalizePublicHostname('http://dsh.example.com'), 'dsh.example.com')
  assert.equal(normalizePublicHostname('例え.jp'), normalizePublicHostname('https://例え.jp'))
  for (const bad of [
    'dsh.example.com/path', 'dsh.example.com:8443', 'dsh.example.com:80', 'https://dsh.example.com/path',
    'https://dsh.example.com:8443', 'https://dsh.example.com:443', 'http://dsh.example.com:80',
    'https://dsh.example.com\\', 'dsh.example.com\\', 'ftp://dsh.example.com', 'https://user@dsh.example.com',
    'user@dsh.example.com', '127.0.0.1', 'localhost', 'dsh.localhost',
    '*.example.com', 'example', 'dsh.example.com.', '', '.example.com', 'dsh..example.com',
    `${'a'.repeat(64)}.example.com`, `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(20)}.com`,
  ]) {
    assert.throws(() => normalizePublicHostname(bad), undefined, bad)
  }
})

test('loopback hostname detection covers localhost, 127/8 and IPv6 loopback only', () => {
  for (const host of ['localhost', 'localhost.', 'dsh.localhost', '127.0.0.1', '127.0.0.2', '127.0.0.1.', '[::1]']) {
    assert.equal(isLoopbackHostname(host), true, host)
  }
  for (const host of ['0.0.0.0', 'dsh.example.com', '192.168.1.1', '[::]']) {
    assert.equal(isLoopbackHostname(host), false, host)
  }
})

test('expandHome accepts POSIX and Windows tilde prefixes', () => {
  assert.equal(expandHome('~/token'), join(homedir(), 'token'))
  assert.equal(expandHome('~\\token'), join(homedir(), 'token'))
  assert.equal(expandHome('~'), homedir())
  assert.equal(expandHome('relative'), 'relative')
})

test('normalization of a token-mode config', () => {
  const normalized = normalizeConfig(base({ teamDomain: 'team.cloudflareaccess.com/some/path', allowedIdentities: ['you@example.com', ' you@example.com ', '@example.com', 'sub:user-1'] }))
  assert.equal(normalized.issuer, 'https://team.cloudflareaccess.com')
  assert.equal(normalized.audience, 'aud-1')
  assert.deepEqual(normalized.allowedIdentities, ['you@example.com', '@example.com', 'sub:user-1'])
  assert.equal(normalized.tunnelMode, 'token')
  assert.equal(normalized.tunnelTokenFile, '/Users/you/.cloudflared/dsh.token')
  assert.equal(normalized.clockSkewSeconds, 30)
})

test('team name shorthand expands to the Cloudflare Access team domain', () => {
  assert.equal(normalizeConfig(base({ teamDomain: 'my-team' })).issuer, 'https://my-team.cloudflareaccess.com')
  assert.equal(normalizeConfig(base({ teamDomain: 'My-Team' })).issuer, 'https://my-team.cloudflareaccess.com')
})

test('an empty allowedIdentities list accepts every identity admitted by the Access application', () => {
  const normalized = normalizeConfig(base({ allowedIdentities: [] }))
  assert.deepEqual(normalized.allowedIdentities, [])
})

test('token mode accepts a credential-backed token and an optional absolute token file path', () => {
  assert.throws(() => normalizeConfig(base({ tunnelTokenFile: 'relative.token' })), /tunnelTokenFile/)
  assert.equal(normalizeConfig(base({ tunnelTokenFile: '' })).tunnelTokenFile, '')
  assert.equal(normalizeConfig(base({ tunnelTokenFile: '~/.cloudflared/token' })).tunnelTokenFile, join(homedir(), '.cloudflared/token'))
})

test('local mode derives the default credentials path only for UUID tunnel ids', () => {
  const uuid = '11111111-2222-3333-4444-555555555555'
  const normalized = normalizeConfig(base({ tunnelMode: 'local', tunnelId: uuid, tunnelTokenFile: '', credentialsFile: '' }))
  assert.equal(normalized.tunnelId, uuid)
  assert.equal(normalized.credentialsFile, join(homedir(), '.cloudflared', `${uuid}.json`))
  assert.throws(
    () => normalizeConfig(base({ tunnelMode: 'local', tunnelId: 'easydsh', tunnelTokenFile: '', credentialsFile: '' })),
    /credentialsFile/,
  )
  const named = normalizeConfig(base({ tunnelMode: 'local', tunnelId: 'easydsh', credentialsFile: '~/creds.json' }))
  assert.equal(named.tunnelId, 'easydsh')
  assert.equal(named.credentialsFile, join(homedir(), 'creds.json'))
  assert.throws(() => normalizeConfig(base({ tunnelMode: 'local', tunnelId: 'bad id' })), /tunnelId/)
  assert.throws(() => normalizeConfig(base({ tunnelMode: 'local', tunnelId: '' })), /tunnelId/)
  assert.throws(() => normalizeConfig(base({ tunnelMode: 'local', tunnelId: 'dsh', credentialsFile: 'rel/creds.json' })), /credentialsFile/)
})

test('audience, allowlist, clock skew and team domain are validated when enabled', () => {
  assert.throws(() => normalizeConfig(base({ audience: '' })), /audience/)
  assert.throws(() => normalizeConfig(base({ audience: 'a b' })), /audience/)
  assert.throws(() => normalizeConfig(base({ allowedIdentities: ['alice'] })), /allowedIdentities/)
  assert.throws(() => normalizeConfig(base({ clockSkewSeconds: 121 })), /clockSkewSeconds/)
  assert.throws(() => normalizeConfig(base({ clockSkewSeconds: -1 })), /clockSkewSeconds/)
  assert.throws(() => normalizeConfig(base({ teamDomain: 'http://team.cloudflareaccess.com' })), /https/)
  assert.throws(() => normalizeConfig(base({ tunnelMode: 'other' })), /tunnelMode/)
})

test('cloudflaredPath is trimmed, expanded and may stay empty for PATH lookup', () => {
  assert.equal(normalizeConfig(base({ cloudflaredPath: '  /opt/homebrew/bin/cloudflared  ' })).cloudflaredPath, '/opt/homebrew/bin/cloudflared')
  assert.equal(normalizeConfig(base({ cloudflaredPath: '~/bin/cloudflared' })).cloudflaredPath, join(homedir(), 'bin/cloudflared'))
  assert.equal(normalizeConfig(base({ cloudflaredPath: '   ' })).cloudflaredPath, '')
  assert.throws(() => normalizeConfig(base({ cloudflaredPath: 123 })), /cloudflaredPath/)
})

test('token-mode and local-mode paths reject non-string values', () => {
  assert.throws(() => normalizeConfig(base({ tunnelTokenFile: 123 })), /tunnelTokenFile/)
  assert.throws(() => normalizeConfig(base({ tunnelMode: 'local', tunnelId: 'easydsh', credentialsFile: 123 })), /credentialsFile/)
})

test('allowedIdentities rejects non-string entries instead of dropping them', () => {
  assert.throws(() => normalizeConfig(base({ allowedIdentities: [123] })), /allowedIdentities/)
  assert.throws(() => normalizeConfig(base({ allowedIdentities: ['you@example.com', null] })), /allowedIdentities/)
})
