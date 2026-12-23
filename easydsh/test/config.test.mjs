import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig, normalizePublicHostname } from '../src/config.js'
import { Config } from '../src/index.js'
import { accessIncludeRules } from '../src/cloudflare.js'

function base(overrides = {}) {
  return {
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    allowedIdentities: ['you@example.com'],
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
  assert.deepEqual(defaults.allowedIdentities, [])
  assert.throws(() => Config({ clockSkewSeconds: 'thirty' }))
})

test('hostname validation accepts canonical DNS names and rejects broadened forms', () => {
  assert.equal(normalizePublicHostname('DSH.Example.com'), 'dsh.example.com')
  assert.equal(normalizePublicHostname(' dsh.example.com '), 'dsh.example.com')
  assert.equal(normalizePublicHostname('https://DSH.Example.com/'), 'dsh.example.com')
  assert.equal(normalizePublicHostname('例え.jp'), normalizePublicHostname('https://例え.jp'))
  for (const bad of [
    'dsh.example.com/path', 'dsh.example.com:8443', 'https://dsh.example.com/path',
    'https://dsh.example.com\\', 'ftp://dsh.example.com', 'https://user@dsh.example.com',
    '127.0.0.1', 'localhost', 'dsh.localhost', '*.example.com', 'example',
    'dsh.example.com.', '', '.example.com', 'dsh..example.com', `${'a'.repeat(64)}.example.com`,
  ]) {
    assert.throws(() => normalizePublicHostname(bad), undefined, bad)
  }
})

test('normalizeConfig normalizes the issuer, identities and team shorthand', () => {
  const normalized = normalizeConfig(base({
    teamDomain: 'team.cloudflareaccess.com/some/path',
    allowedIdentities: ['you@example.com', ' you@example.com ', '@example.com', 'sub:user-1'],
  }))
  assert.equal(normalized.issuer, 'https://team.cloudflareaccess.com')
  assert.equal(normalized.audience, 'aud-1')
  assert.deepEqual(normalized.allowedIdentities, ['you@example.com', '@example.com', 'sub:user-1'])
  assert.equal(normalized.clockSkewSeconds, 30)
  assert.equal(normalizeConfig(base({ teamDomain: 'My-Team' })).issuer, 'https://my-team.cloudflareaccess.com')
  assert.deepEqual(normalizeConfig(base({ allowedIdentities: [] })).allowedIdentities, [])
  assert.deepEqual(Object.keys(normalized).sort(), ['allowedIdentities', 'audience', 'clockSkewSeconds', 'issuer', 'publicHostname'])
})

test('audience, allowlist, clock skew and team domain are validated when enabled', () => {
  assert.throws(() => normalizeConfig(base({ audience: '' })), /audience/)
  assert.throws(() => normalizeConfig(base({ audience: 'a b' })), /audience/)
  assert.throws(() => normalizeConfig(base({ allowedIdentities: ['alice'] })), /allowedIdentities/)
  assert.throws(() => normalizeConfig(base({ allowedIdentities: [123] })), /allowedIdentities/)
  assert.throws(() => normalizeConfig(base({ allowedIdentities: ['you@example.com', null] })), /allowedIdentities/)
  assert.throws(() => normalizeConfig(base({ clockSkewSeconds: 121 })), /clockSkewSeconds/)
  assert.throws(() => normalizeConfig(base({ clockSkewSeconds: -1 })), /clockSkewSeconds/)
  assert.throws(() => normalizeConfig(base({ teamDomain: 'http://team.cloudflareaccess.com' })), /https/)
})

test('Config allowedIdentities description separates one-click Access from local sub filtering', () => {
  const description = Config.dict.allowedIdentities.meta.description
  assert.match(description, /完整邮箱/)
  assert.match(description, /@域名/)
  assert.match(description, /sub:/)
  assert.match(description, /unsupported-identity/)
  assert.match(description, /本地[^。]*JWT|JWT[^。]*二次过滤/)
  assert.match(description, /已有 Access 应用/)
})

test('local JWT filtering still accepts sub: while one-click Access rejects it', () => {
  const normalized = normalizeConfig(base({ allowedIdentities: ['owner@example.com', ' @example.com ', 'sub:user-1'] }))
  assert.deepEqual(normalized.allowedIdentities, ['owner@example.com', '@example.com', 'sub:user-1'])
  assert.deepEqual(accessIncludeRules(['owner@example.com', '@example.com']), [
    { email: { email: 'owner@example.com' } },
    { email_domain: { domain: 'example.com' } },
  ])
  assert.throws(
    () => accessIncludeRules(['sub:user-1']),
    (error) => error.code === 'unsupported-identity' && /sub:/.test(error.message),
  )
})
