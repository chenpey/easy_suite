import net from 'node:net'

/**
 * Child preload source for the isolated e2e issuer: resolve the fake public
 * issuer hostname locally and trust only the test child's self-signed cert.
 */
export function issuerPreloadSource(issuerHost) {
  return [
    "const dns = require('node:dns')",
    'const original = dns.lookup',
    'dns.lookup = function lookup(hostname, options, callback) {',
    `  if (hostname === '${issuerHost}') {`,
    "    if (typeof options === 'function') { callback = options; options = {} }",
    "    if (options && options.all) return process.nextTick(callback, null, [{ address: '127.0.0.1', family: 4 }])",
    "    return process.nextTick(callback, null, '127.0.0.1', 4)",
    '  }',
    '  return original.call(this, hostname, options, callback)',
    '}',
    '',
  ].join('\n')
}

/**
 * Local CONNECT proxy that forwards the fake issuer's standard https port
 * (`issuerHost:443`) to the random-port local JWKS server. This lets e2e use
 * a port-less issuer URL, as required by the production config validation.
 */
export async function startJwksProxy({ targetPort, issuerHost }) {
  const openSockets = new Set()
  const server = net.createServer((client) => {
    openSockets.add(client)
    let upstream
    client.on('close', () => {
      openSockets.delete(client)
      upstream?.destroy()
    })
    client.on('error', () => upstream?.destroy())
    let buffer = ''
    const onData = (chunk) => {
      buffer += chunk.toString('latin1')
      const end = buffer.indexOf('\r\n\r\n')
      if (end === -1) return
      client.off('data', onData)
      client.pause()
      const line = buffer.slice(0, buffer.indexOf('\r\n')).split(' ')
      if (line[0] !== 'CONNECT' || line[1] !== `${issuerHost}:443`) {
        client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
        return
      }
      upstream = net.connect(targetPort, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        const rest = buffer.slice(end + 4)
        if (rest !== '') upstream.write(Buffer.from(rest, 'latin1'))
        client.pipe(upstream)
        upstream.pipe(client)
      })
      upstream.on('error', () => client.destroy())
      upstream.on('close', () => client.destroy())
    }
    client.on('data', onData)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close() {
      for (const socket of openSockets) socket.destroy()
      server.close()
    },
  }
}
