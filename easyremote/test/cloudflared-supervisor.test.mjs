import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CloudflaredSupervisor as DshCloudflaredSupervisor } from '../src/adapters/dsh/src/cloudflared.js'
import { inspectCloudflaredLease } from '../src/core/cloudflared-lease.js'

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return false
}

function createFakeHandle({ pid = process.pid, failFirstStop = false } = {}) {
  let resolveDone
  const done = new Promise((resolve) => {
    resolveDone = resolve
  })
  let exited = false
  let killCalls = 0
  let terminateCalls = 0
  const finish = () => {
    if (exited) return
    exited = true
    resolveDone({ exitCode: 0, signal: null })
  }
  const handle = {
    pid,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    done,
    terminate() {
      terminateCalls += 1
      if (!failFirstStop) finish()
    },
    kill(signal) {
      killCalls += 1
      if (signal === 'SIGKILL' && !failFirstStop) finish()
      if (signal === 'SIGKILL' && failFirstStop && killCalls >= 2) finish()
    },
    async waitForExit(signal) {
      if (exited) return true
      if (failFirstStop && killCalls < 2) return false
      if (signal?.aborted) return false
      return exited
    },
    stats() {
      return { terminateCalls, killCalls, exited }
    },
  }
  return handle
}

test('DSH CloudflaredSupervisor retries lingering handle on second stop() and cleans up tempDir and lease', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'easyremote-sup-'))
  const tempDir = join(root, 'temp')
  const sharedStateDir = join(root, 'shared')
  await mkdir(tempDir, { recursive: true })
  await mkdir(sharedStateDir, { recursive: true })
  t.after(() => rm(root, { recursive: true, force: true }))

  const fakeHandle = createFakeHandle({ pid: process.pid, failFirstStop: true })
  let spawned = false
  const subprocess = {
    async resolveExecutable(name) {
      return `/usr/local/bin/${name}`
    },
    spawn() {
      spawned = true
      return fakeHandle
    },
  }
  const warnings = []
  const supervisor = new DshCloudflaredSupervisor({
    subprocess,
    logger: { info() {}, warn(msg) { warnings.push(msg) } },
    config: { tunnelMode: 'token', cloudflaredPath: '' },
    token: 'test-shared-token',
    tempDir,
    configPath: '',
    sharedStateDir,
  })

  supervisor.start()
  const leaseActive = await waitFor(async () => {
    if (!spawned) return false
    const lease = await inspectCloudflaredLease({ stateDir: sharedStateDir, token: 'test-shared-token' })
    return lease.active
  })
  assert.equal(leaseActive, true, 'shared lease should become active before stop()')

  const beforeStop = await inspectCloudflaredLease({ stateDir: sharedStateDir, token: 'test-shared-token' })
  assert.equal(beforeStop.active, true)

  // First stop(): handle refuses to exit -> tempDir and lease must be preserved.
  await supervisor.stop()
  assert.equal(await exists(tempDir), true)
  const afterFirstStop = await inspectCloudflaredLease({ stateDir: sharedStateDir, token: 'test-shared-token' })
  assert.equal(afterFirstStop.active, true)
  assert.ok(warnings.some((w) => w.includes('未在期限内退出')))

  // Second stop(): handle now exits on retry -> tempDir removed cleanly.
  await supervisor.stop()
  assert.equal(fakeHandle.stats().exited, true)
  assert.equal(await exists(tempDir), false)
})
