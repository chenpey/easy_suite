import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { classifyProbeStatus, probeTrustedHost } from '../src/trust-probe.js'

async function withServer(handler, run) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    await run(origin)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('probe classification is decisive only for 401 and 403', () => {
  assert.equal(classifyProbeStatus(401), 'trusted')
  assert.equal(classifyProbeStatus(403), 'untrusted')
  assert.equal(classifyProbeStatus(404), 'unknown')
  assert.equal(classifyProbeStatus(500), 'unknown')
  assert.equal(classifyProbeStatus(0), 'unknown')
})

test('a 401 answer with the public Host header means the hostname is trusted', async () => {
  let seenHost
  await withServer((req, res) => {
    seenHost = req.headers.host
    res.writeHead(401)
    res.end()
  }, async (origin) => {
    assert.deepEqual(await probeTrustedHost(origin, 'dsh.example.com'), { verdict: 'trusted', status: 401 })
    assert.equal(seenHost, 'dsh.example.com')
  })
})

test('a 403 answer means DSH does not trust the hostname', async () => {
  await withServer((req, res) => {
    res.writeHead(403)
    res.end()
  }, async (origin) => {
    assert.deepEqual(await probeTrustedHost(origin, 'dsh.example.com'), { verdict: 'untrusted', status: 403 })
  })
})

test('unknown statuses retry and may become decisive', async () => {
  let calls = 0
  await withServer((req, res) => {
    calls += 1
    res.writeHead(calls === 1 ? 404 : 401)
    res.end()
  }, async (origin) => {
    const result = await probeTrustedHost(origin, 'dsh.example.com', { retries: 2, retryDelayMs: 1 })
    assert.deepEqual(result, { verdict: 'trusted', status: 401 })
    assert.equal(calls, 2)
  })
})

test('persistent unknown statuses end as unknown', async () => {
  let calls = 0
  await withServer((req, res) => {
    calls += 1
    res.writeHead(500)
    res.end()
  }, async (origin) => {
    const result = await probeTrustedHost(origin, 'dsh.example.com', { retries: 1, retryDelayMs: 1 })
    assert.deepEqual(result, { verdict: 'unknown', status: 500 })
    assert.equal(calls, 2)
  })
})

test('a listener that accepts but never answers times out and resolves unknown', async () => {
  const sockets = new Set()
  const server = http.createServer(() => {
    // Intentionally never write a response.
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    const result = await Promise.race([
      probeTrustedHost(origin, 'dsh.example.com', { timeoutMs: 50, retries: 0 }),
      new Promise((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ])
    assert.deepEqual(result, { verdict: 'unknown', status: 0 })
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('unsupported probe origins and invalid headers resolve unknown without throwing', async () => {
  assert.deepEqual(
    await probeTrustedHost('ftp://127.0.0.1:1', 'dsh.example.com', { retries: 1, retryDelayMs: 1 }),
    { verdict: 'unknown', status: 0 },
  )
  assert.deepEqual(
    await probeTrustedHost('http://127.0.0.1:1', 'bad\nhost', { retries: 0, timeoutMs: 50 }),
    { verdict: 'unknown', status: 0 },
  )
})

test('an aborted probe signal stops retries and releases a hanging request promptly', async () => {
  const sockets = new Set()
  const server = http.createServer(() => {
    // Intentionally never write a response.
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const controller = new AbortController()
  try {
    const started = Date.now()
    const pending = probeTrustedHost(origin, 'dsh.example.com', {
      timeoutMs: 5000,
      retries: 5,
      retryDelayMs: 200,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 30)
    const result = await pending
    assert.deepEqual(result, { verdict: 'unknown', status: 0 })
    assert.ok(Date.now() - started < 1000, 'abort must not wait for probe timeouts or retries')
    const preAborted = new AbortController()
    preAborted.abort()
    assert.deepEqual(
      await probeTrustedHost(origin, 'dsh.example.com', { signal: preAborted.signal, retries: 5 }),
      { verdict: 'unknown', status: 0 },
    )
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
})
