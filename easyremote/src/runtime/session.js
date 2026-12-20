/**
 * Owner session cookie signed with a per-install secret. Cloudflare Access
 * authenticates the edge; this cookie keeps the browser signed in after the
 * Access assertion is no longer attached to every subresource request.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'

export const SESSION_COOKIE = '__Host-easyremote_session'
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60
const BASE64URL = /^[A-Za-z0-9_-]+$/
const SECRET_PATTERN = /^[0-9a-f]{64}$/i
const SECRET_FILE = 'session-secret'

async function readSecret(path) {
  try {
    const text = (await fs.readFile(path, 'utf8')).trim()
    return SECRET_PATTERN.test(text) ? Buffer.from(text, 'hex') : undefined
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return undefined
  }
}

async function ensurePrivateMode(path) {
  if (process.platform === 'win32') return
  await fs.chmod(path, 0o600)
}

async function writeSecretAtomically(path, secret) {
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  await fs.writeFile(temp, `${secret.toString('hex')}\n`, { mode: 0o600, flag: 'wx' })
  await ensurePrivateMode(temp)
  await fs.rename(temp, path)
  return secret
}

async function createSecretExclusive(path) {
  const secret = randomBytes(32)
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  await fs.writeFile(temp, `${secret.toString('hex')}\n`, { mode: 0o600, flag: 'wx' })
  await ensurePrivateMode(temp)
  try {
    await fs.link(temp, path)
    return secret
  } catch (error) {
    if (error?.code === 'EEXIST') return undefined
    throw error
  } finally {
    await fs.rm(temp, { force: true })
  }
}

export async function loadSessionSecret(home) {
  const path = join(home, SECRET_FILE)
  await fs.mkdir(home, { recursive: true, mode: 0o700 })
  const existing = await readSecret(path)
  if (existing !== undefined) {
    await ensurePrivateMode(path)
    return existing
  }
  const created = await createSecretExclusive(path)
  if (created !== undefined) return created
  const raced = await readSecret(path)
  if (raced !== undefined) {
    await ensurePrivateMode(path)
    return raced
  }
  return writeSecretAtomically(path, randomBytes(32))
}

export async function rotateSessionSecret(home) {
  const path = join(home, SECRET_FILE)
  await fs.mkdir(home, { recursive: true, mode: 0o700 })
  return writeSecretAtomically(path, randomBytes(32))
}

function signature(secret, payloadB64) {
  return createHmac('sha256', secret).update(payloadB64).digest('base64url')
}

export function createSessionToken(secret, claims, { now = Date.now(), ttlSeconds = SESSION_TTL_SECONDS } = {}) {
  const issuedAt = Math.floor(now / 1000)
  const payload = {
    sub: String(claims.sub ?? ''),
    email: typeof claims.email === 'string' ? claims.email : '',
    iat: issuedAt,
    exp: issuedAt + ttlSeconds,
  }
  if (typeof claims.host === 'string' && claims.host !== '') payload.host = claims.host
  if (typeof claims.aud === 'string' && claims.aud !== '') payload.aud = claims.aud
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${payloadB64}.${signature(secret, payloadB64)}`
}

export function verifySessionToken(secret, token, { now = Date.now() } = {}) {
  if (typeof token !== 'string' || token.length > 4 * 1024) return undefined
  const dot = token.indexOf('.')
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return undefined
  const payloadB64 = token.slice(0, dot)
  const provided = token.slice(dot + 1)
  if (!BASE64URL.test(payloadB64) || !BASE64URL.test(provided)) return undefined
  const expected = Buffer.from(signature(secret, payloadB64))
  const actual = Buffer.from(provided)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return undefined
  let payload
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
  if (payload === null || typeof payload !== 'object') return undefined
  if (typeof payload.sub !== 'string' || payload.sub === '') return undefined
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return undefined
  if (now >= payload.exp * 1000) return undefined
  return payload
}

export function readCookie(headers, name) {
  const raw = headers?.cookie
  if (typeof raw !== 'string') return undefined
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim()
  }
  return undefined
}

export function buildSessionCookie(token, { maxAge = SESSION_TTL_SECONDS } = {}) {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax; Secure`
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`
}
