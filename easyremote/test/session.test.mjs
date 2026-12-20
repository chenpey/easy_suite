import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SESSION_COOKIE,
  buildSessionCookie,
  clearSessionCookie,
  createSessionToken,
  loadSessionSecret,
  readCookie,
  rotateSessionSecret,
  verifySessionToken,
} from '../src/runtime/session.js'

test('session tokens verify, expire and reject tampering', () => {
  const secret = randomBytes(32)
  const now = 1_800_000_000_000
  const token = createSessionToken(secret, { sub: 'user-1', email: 'a@example.com' }, { now })
  const verified = verifySessionToken(secret, token, { now: now + 1000 })
  assert.equal(verified.sub, 'user-1')
  assert.equal(verified.email, 'a@example.com')
  assert.equal(verifySessionToken(secret, `${token.slice(0, -1)}x`, { now }), undefined)
  assert.equal(verifySessionToken(randomBytes(32), token, { now }), undefined)
  assert.equal(verifySessionToken(secret, token, { now: now + 31 * 24 * 60 * 60 * 1000 }), undefined)
  assert.equal(verifySessionToken(secret, 'bad-token', { now }), undefined)
})

test('cookie helpers read the session cookie and emit secure attributes', () => {
  const token = createSessionToken(randomBytes(32), { sub: 'user-1' })
  assert.equal(readCookie({ cookie: `a=1; ${SESSION_COOKIE}=${token}; b=2` }, SESSION_COOKIE), token)
  assert.equal(readCookie({}, SESSION_COOKIE), undefined)
  const cookie = buildSessionCookie(token)
  assert.ok(cookie.startsWith(`${SESSION_COOKIE}=${token};`))
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /SameSite=Lax/)
  assert.match(cookie, /Secure/)
})

test('loadSessionSecret persists a 32-byte secret with owner-only permissions', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-session-'))
  const first = await loadSessionSecret(home)
  const second = await loadSessionSecret(home)
  assert.equal(first.length, 32)
  assert.deepEqual(second, first)
  if (process.platform !== 'win32') {
    const mode = (await stat(join(home, 'session-secret'))).mode & 0o777
    assert.equal(mode, 0o600)
  }
})

test('session tokens carry optional host and audience claims', () => {
  const secret = randomBytes(32)
  const now = 1_800_000_000_000
  const scoped = createSessionToken(secret, {
    sub: 'user-1',
    email: 'a@example.com',
    host: 'codex.example.com',
    aud: 'aud-1',
  }, { now })
  const verified = verifySessionToken(secret, scoped, { now: now + 1000 })
  assert.equal(verified.host, 'codex.example.com')
  assert.equal(verified.aud, 'aud-1')

  const legacy = createSessionToken(secret, { sub: 'user-1' }, { now })
  const legacyVerified = verifySessionToken(secret, legacy, { now: now + 1000 })
  assert.equal('host' in legacyVerified, false)
  assert.equal('aud' in legacyVerified, false)
})

test('clearSessionCookie expires the session cookie with secure attributes', () => {
  const cookie = clearSessionCookie()
  assert.ok(cookie.startsWith(`${SESSION_COOKIE}=;`))
  assert.match(cookie, /Max-Age=0/)
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /SameSite=Lax/)
  assert.match(cookie, /Secure/)
})

test('loadSessionSecret is race-safe and enforces owner-only permissions', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-session-race-'))
  const results = await Promise.all([
    loadSessionSecret(home),
    loadSessionSecret(home),
    loadSessionSecret(home),
  ])
  assert.deepEqual(results[1], results[0])
  assert.deepEqual(results[2], results[0])
  const path = join(home, 'session-secret')
  if (process.platform !== 'win32') {
    await chmod(path, 0o644)
    const reloaded = await loadSessionSecret(home)
    assert.deepEqual(reloaded, results[0])
    assert.equal((await stat(path)).mode & 0o777, 0o600)
  }
  assert.deepEqual(await readdir(home), ['session-secret'])
})

test('loadSessionSecret atomically replaces an invalid secret file', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-session-invalid-'))
  const path = join(home, 'session-secret')
  await writeFile(path, 'not-a-valid-secret\n', { mode: 0o600 })
  const secret = await loadSessionSecret(home)
  assert.equal(secret.length, 32)
  assert.equal((await readFile(path, 'utf8')).trim(), secret.toString('hex'))
  assert.deepEqual(await readdir(home), ['session-secret'])
})

test('rotateSessionSecret atomically replaces the stored secret and returns the new buffer', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-session-rotate-'))
  const first = await loadSessionSecret(home)
  const next = await rotateSessionSecret(home)
  assert.equal(next.length, 32)
  assert.notEqual(next.toString('hex'), first.toString('hex'))
  assert.equal((await readFile(join(home, 'session-secret'), 'utf8')).trim(), next.toString('hex'))
  assert.deepEqual(await loadSessionSecret(home), next)
  assert.deepEqual(await readdir(home), ['session-secret'])
})
