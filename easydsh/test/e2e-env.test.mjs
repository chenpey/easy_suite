import test from 'node:test'
import assert from 'node:assert/strict'
import { scrubCloudflareEnv } from '../scripts/e2e-env.mjs'

test('e2e environment cleaning removes inherited Cloudflare and Tunnel variables without mutating its input', () => {
  const input = {
    PATH: '/usr/bin',
    HOME: '/tmp/example-home',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    DSH_NODE_EXECUTABLE: '/fake/node',
    DSH_INSTALL_DIR: '/fake/dsh',
    CLOUDFLARE_TUNNEL_TOKEN: 'fixed-placeholder-tunnel-a',
    CLOUDFLARE_API_TOKEN: 'not-a-real-api-token-placeholder',
    TUNNEL_TOKEN: 'fixed-placeholder-tunnel-c',
    TUNNEL_LOGLEVEL: 'debug',
    cloudflare_api_token: 'lowercase-variant',
    tunnel_loglevel: 'trace',
    TuNnEl_MiXeD_CaSe: 'mixed-case-variant',
    Mixed_Tunnel_Prefix: 'not-a-prefix',
    NOT_CLOUDFLARE: 'kept',
  }
  const before = { ...input }
  const cleaned = scrubCloudflareEnv(input)
  assert.notEqual(cleaned, input)
  for (const key of [
    'CLOUDFLARE_TUNNEL_TOKEN',
    'CLOUDFLARE_API_TOKEN',
    'TUNNEL_TOKEN',
    'TUNNEL_LOGLEVEL',
    'cloudflare_api_token',
    'tunnel_loglevel',
    'TuNnEl_MiXeD_CaSe',
  ]) {
    assert.equal(Object.hasOwn(cleaned, key), false, `${key} must be removed`)
  }
  for (const key of ['PATH', 'HOME', 'HTTPS_PROXY', 'DSH_NODE_EXECUTABLE', 'DSH_INSTALL_DIR', 'NOT_CLOUDFLARE', 'Mixed_Tunnel_Prefix']) {
    assert.equal(cleaned[key], input[key], `${key} must be preserved`)
  }
  assert.deepEqual(input, before, 'the input environment must not be mutated')

  cleaned.CLOUDFLARE_TUNNEL_TOKEN = 'explicit-test-token'
  assert.equal(cleaned.CLOUDFLARE_TUNNEL_TOKEN, 'explicit-test-token')
  assert.equal(Object.hasOwn(input, 'CLOUDFLARE_TUNNEL_TOKEN'), true)
})
