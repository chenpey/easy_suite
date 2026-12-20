/**
 * Shared environment builder for cloudflared child processes across adapters.
 */

export function buildChildEnv(ambient = process.env, { token } = {}) {
  const env = { ...ambient }
  for (const key of Object.keys(env)) {
    // Intentional undefined tombstones: DSH merges this env over the host env,
    // so deleting the key would let the host's TUNNEL_*/CLOUDFLARE_* value leak through.
    if (/^(?:TUNNEL_|CLOUDFLARE_)/i.test(key)) env[key] = undefined
  }
  env.TUNNEL_LOGLEVEL = 'info'
  if (token !== undefined) env.TUNNEL_TOKEN = token
  return env
}
