import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_LEASE_TTL_MS,
  inspectCloudflaredLease,
  refreshCloudflaredLease,
  releaseCloudflaredLease,
  tryClaimCloudflaredLease,
  tunnelTokenHash,
  updateCloudflaredLeasePid,
} from '../src/core/cloudflared-lease.js'

test('tunnelTokenHash returns stable 16-char hex without exposing raw token', () => {
  const token = 'secret-tunnel-token-value'
  const hash = tunnelTokenHash(token)
  assert.match(hash, /^[0-9a-f]{16}$/)
  assert.equal(tunnelTokenHash(`  ${token}  `), hash)
  assert.equal(tunnelTokenHash(''), '')
})

test('second adapter becomes follower while leader cloudflared PID is alive, then takes over when dead', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'easyremote-lease-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const token = 'shared-tunnel-token'
  const alivePids = new Set([process.pid, 424242])
  const isAlive = (pid) => alivePids.has(pid)
  const verifyCloudflared = (pid) => pid === 424242

  const first = await tryClaimCloudflaredLease({ stateDir: dir, token, ownerId: 'dsh-1', isAlive, verifyCloudflared })
  assert.equal(first.role, 'leader')
  await updateCloudflaredLeasePid({ stateDir: dir, token, ownerId: 'dsh-1', pid: 424242 })

  const second = await tryClaimCloudflaredLease({ stateDir: dir, token, ownerId: 'codex-1', isAlive, verifyCloudflared })
  assert.equal(second.role, 'follower')
  assert.equal(second.holderPid, 424242)

  const info = await inspectCloudflaredLease({ stateDir: dir, token, isAlive, verifyCloudflared })
  assert.equal(info.active, true)
  assert.equal(info.pid, 424242)

  // Leader process dies -> follower takes over seamlessly.
  alivePids.delete(424242)
  const takeover = await tryClaimCloudflaredLease({ stateDir: dir, token, ownerId: 'codex-1', isAlive, verifyCloudflared })
  assert.equal(takeover.role, 'leader')

  // Stale release by previous owner must not clear the new owner's lease.
  await releaseCloudflaredLease({ stateDir: dir, token, ownerId: 'dsh-1' })
  const stillHeld = await inspectCloudflaredLease({ stateDir: dir, token, isAlive, verifyCloudflared })
  assert.equal(stillHeld.active, true)
  assert.equal(stillHeld.ownerId, 'codex-1')

  await releaseCloudflaredLease({ stateDir: dir, token, ownerId: 'codex-1' })
  const cleared = await inspectCloudflaredLease({ stateDir: dir, token, isAlive, verifyCloudflared })
  assert.equal(cleared.active, false)
})

test('PID reuse by unrelated process and expired heartbeat TTL both trigger lease takeover', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'easyremote-lease-ttl-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const token = 'shared-tunnel-token-ttl'
  const alivePids = new Set([process.pid, 515151])
  const isAlive = (pid) => alivePids.has(pid)
  const t0 = 1_700_000_000_000

  await tryClaimCloudflaredLease({
    stateDir: dir,
    token,
    ownerId: 'dsh-1',
    isAlive,
    verifyCloudflared: () => true,
    now: t0,
  })
  await updateCloudflaredLeasePid({
    stateDir: dir,
    token,
    ownerId: 'dsh-1',
    pid: 515151,
    now: t0,
  })

  // Heartbeat refresh extends the lease before TTL expires.
  const t1 = t0 + DEFAULT_LEASE_TTL_MS - 5_000
  const refreshed = await refreshCloudflaredLease({
    stateDir: dir,
    token,
    ownerId: 'dsh-1',
    pid: 515151,
    now: t1,
  })
  assert.equal(refreshed, true)

  const stillAlive = await inspectCloudflaredLease({
    stateDir: dir,
    token,
    isAlive,
    verifyCloudflared: () => true,
    now: t1 + 10_000,
  })
  assert.equal(stillAlive.active, true)

  // If the OS reused PID 515151 for an unrelated command, lease is considered dead.
  const reusedPid = await inspectCloudflaredLease({
    stateDir: dir,
    token,
    isAlive,
    verifyCloudflared: () => false,
    now: t1 + 10_000,
  })
  assert.equal(reusedPid.active, false)

  // Once heartbeat TTL expires, another adapter takes over even if PID still responds.
  const expired = await tryClaimCloudflaredLease({
    stateDir: dir,
    token,
    ownerId: 'codex-2',
    isAlive,
    verifyCloudflared: () => true,
    now: t1 + DEFAULT_LEASE_TTL_MS + 1_000,
  })
  assert.equal(expired.role, 'leader')

  // Old leader attempting to refresh after takeover gets false (fencing signal).
  const staleRefresh = await refreshCloudflaredLease({
    stateDir: dir,
    token,
    ownerId: 'dsh-1',
    pid: 515151,
    now: t1 + DEFAULT_LEASE_TTL_MS + 2_000,
  })
  assert.equal(staleRefresh, false)

  // Invalid child PID must be rejected rather than falling back to owner process.pid.
  const badPid = await updateCloudflaredLeasePid({
    stateDir: dir,
    token,
    ownerId: 'codex-2',
    pid: undefined,
    now: t1 + DEFAULT_LEASE_TTL_MS + 2_000,
  })
  assert.equal(badPid, false)

  // Custom cloudflaredPath basename is passed through to verifyCloudflared.
  await updateCloudflaredLeasePid({
    stateDir: dir,
    token,
    ownerId: 'codex-2',
    pid: 515151,
    executableName: '/opt/bin/my-cf-wrapper',
    now: t1 + DEFAULT_LEASE_TTL_MS + 2_000,
  })
  let seenExpectedName = ''
  const customCheck = await inspectCloudflaredLease({
    stateDir: dir,
    token,
    isAlive,
    verifyCloudflared: (_pid, expectedName) => {
      seenExpectedName = expectedName
      return expectedName === 'my-cf-wrapper'
    },
    now: t1 + DEFAULT_LEASE_TTL_MS + 3_000,
  })
  assert.equal(customCheck.active, true)
  assert.equal(seenExpectedName, 'my-cf-wrapper')
})
