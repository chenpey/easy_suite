import test from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Config, normalizeConfig, normalizePublicHostname } from '../src/config.js'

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
  for (const bad of [
    'https://dsh.example.com', 'dsh.example.com/path', 'dsh.example.com:8443',
    'user@dsh.example.com', '127.0.0.1', 'localhost', 'dsh.localhost',
    '*.example.com', 'example', 'dsh.example.com.', '',
  ]) {
    assert.throws(() => normalizePublicHostname(bad), undefined, bad)
  }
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
  assert.throws(() => normalizeConfig(base({ allowedIdentities: [] })), /allowedIdentities/)
  assert.throws(() => normalizeConfig(base({ allowedIdentities: ['alice'] })), /allowedIdentities/)
  assert.throws(() => normalizeConfig(base({ clockSkewSeconds: 121 })), /clockSkewSeconds/)
  assert.throws(() => normalizeConfig(base({ clockSkewSeconds: -1 })), /clockSkewSeconds/)
  assert.throws(() => normalizeConfig(base({ teamDomain: 'http://team.cloudflareaccess.com' })), /https/)
  assert.throws(() => normalizeConfig(base({ tunnelMode: 'other' })), /tunnelMode/)
})

test('cloudflaredPath is trimmed and may stay empty for PATH lookup', () => {
  assert.equal(normalizeConfig(base({ cloudflaredPath: '  /opt/homebrew/bin/cloudflared  ' })).cloudflaredPath, '/opt/homebrew/bin/cloudflared')
  assert.equal(normalizeConfig(base({ cloudflaredPath: '   ' })).cloudflaredPath, '')
})
