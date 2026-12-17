/**
 * Check whether DSH's own source fence accepts the public hostname without
 * touching the user's configuration. The probe carries no credentials, so a
 * trusted hostname answers 401 and an untrusted one is refused with 403.
 */
import http from 'node:http'
import https from 'node:https'

/**
 * @param status - HTTP status from a credential-free `Host: <publicHostname>` request.
 * @returns trusted only for 401; untrusted only for 403; everything else is unknown.
 */
export function classifyProbeStatus(status) {
  if (status === 401) return 'trusted'
  if (status === 403) return 'untrusted'
  return 'unknown'
}

function probeOnce(origin, hostname, timeoutMs, signal) {
  return new Promise((resolve) => {
    let settled = false
    let req
    const onAbort = () => {
      finish(0)
      req?.destroy()
    }
    const finish = (status) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolve(status)
    }
    if (signal?.aborted) {
      finish(0)
      return
    }
    let url
    try {
      url = new URL(origin)
    } catch {
      finish(0)
      return
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      finish(0)
      return
    }
    const transport = url.protocol === 'https:' ? https : http
    try {
      req = transport.request(url, {
        method: 'GET',
        // Probe the local listener directly: never route this through an ambient
        // HTTP(S)_PROXY agent, which would also rewrite/validate the Host header.
        agent: false,
        headers: { host: hostname, connection: 'close' },
        timeout: timeoutMs,
      }, (res) => {
        res.resume()
        finish(res.statusCode ?? 0)
      })
    } catch {
      finish(0)
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
      return
    }
    req.on('timeout', () => {
      finish(0)
      req.destroy()
    })
    req.on('error', () => {
      finish(0)
    })
    req.on('close', () => {
      finish(0)
    })
    try {
      req.end()
    } catch {
      finish(0)
    }
  })
}

function wait(ms, signal) {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

/**
 * Probe the local DSH listener until it gives a decisive answer or retries run out.
 * @param origin - `webServer.getOrigin()`.
 * @param hostname - configured public hostname (sent as Host).
 * @param options - per-request deadline, retry count, delay and optional abort signal.
 */
export async function probeTrustedHost(origin, hostname, { timeoutMs = 2000, retries = 5, retryDelayMs = 200, signal } = {}) {
  let status = 0
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (signal?.aborted) return { verdict: 'unknown', status }
    status = await probeOnce(origin, hostname, timeoutMs, signal)
    if (signal?.aborted) return { verdict: 'unknown', status }
    const verdict = classifyProbeStatus(status)
    if (verdict !== 'unknown') return { verdict, status }
    if (attempt < retries) await wait(retryDelayMs, signal)
  }
  return { verdict: 'unknown', status }
}
