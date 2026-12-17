import test from 'node:test'
import assert from 'node:assert/strict'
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
