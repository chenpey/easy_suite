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

function probeOnce(origin, hostname, timeoutMs) {
  return new Promise((resolve) => {
    let url
    try {
      url = new URL(origin)
    } catch {
      resolve(0)
      return
    }
    const transport = url.protocol === 'https:' ? https : http
    const req = transport.request(url, {
      method: 'GET',
      headers: { host: hostname, connection: 'close' },
      timeout: timeoutMs,
    }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('timeout', () => {
      req.destroy()
    })
    req.on('error', () => {
      resolve(0)
    })
    req.end()
  })
}

/**
 * Probe the local DSH listener until it gives a decisive answer or retries run out.
 * @param origin - `webServer.getOrigin()`.
 * @param hostname - configured public hostname (sent as Host).
 * @param options - per-request deadline, retry count and delay.
 */
export async function probeTrustedHost(origin, hostname, { timeoutMs = 2000, retries = 5, retryDelayMs = 200 } = {}) {
  let status = 0
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    status = await probeOnce(origin, hostname, timeoutMs)
    const verdict = classifyProbeStatus(status)
    if (verdict !== 'unknown') return { verdict, status }
    if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
  }
  return { verdict: 'unknown', status }
}
