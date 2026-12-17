const CLOUDFLARE_ENV_KEY = /^(?:TUNNEL_|CLOUDFLARE_)/i

/**
 * Return a copy of an environment without inherited Cloudflare/Tunnel variables,
 * so the e2e scripts can add their own explicit test values afterwards.
 * @param env - environment-like record to copy.
 */
export function scrubCloudflareEnv(env) {
  const cleaned = {}
  for (const [key, value] of Object.entries(env)) {
    if (!CLOUDFLARE_ENV_KEY.test(key)) cleaned[key] = value
  }
  return cleaned
}
