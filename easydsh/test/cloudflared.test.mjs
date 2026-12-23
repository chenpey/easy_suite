import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import {
  buildChildEnv,
  buildInvocation,
  CloudflaredSupervisor,
  resolveCloudflaredExecutable,
} from '../src/cloudflared.js'

function fakeLogger() {
  const lines = []
  return {
    lines,
    info(message) { lines.push(message) },
    warn(message) { lines.push(message) },
    text() { return lines.join('\n') },
  }
}

function fakeSubprocess(spawnImpl, resolveExecutable = async () => '/fake/cloudflared') {
  return { resolveExecutable, spawn: spawnImpl }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function createFakeTimers() {
  let now = 0
  let nextId = 1
  const timers = new Map()
  const scheduled = []
  const flush = async () => {
    for (let i = 0; i < 15; i += 1) await Promise.resolve()
    await new Promise((resolve) => setImmediate(resolve))
    for (let i = 0; i < 15; i += 1) await Promise.resolve()
  }
  const setTimer = (fn, ms = 0) => {
    const id = nextId
    nextId += 1
    const delay = Math.max(0, Number(ms) || 0)
    const at = now + delay
    timers.set(id, { id, at, fn })
    scheduled.push({ id, ms: delay, at })
    return id
  }
  const clearTimer = (id) => { timers.delete(id) }
  const advance = async (ms) => {
    const target = now + ms
    await flush()
    for (;;) {
      let next
      for (const timer of timers.values()) {
        if (timer.at <= target && (next === undefined || timer.at < next.at || (timer.at === next.at && timer.id < next.id))) {
          next = timer
        }
      }
      if (next === undefined) break
      now = next.at
      timers.delete(next.id)
      next.fn()
      await flush()
    }
    now = target
    await flush()
  }
  return { now: () => now, setTimer, clearTimer, flush, advance, scheduled }
}

function controlledHandle({ pid = 424242, exitOnTerminate = true, exitOnKill = true } = {}) {
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  let exited = false
  const stats = { terminateCalls: 0, killCalls: 0 }
  const finish = (outcome = { exitCode: 0, signal: null }) => {
    if (exited) return
    exited = true
    resolveDone(outcome)
  }
  const handle = {
    pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    done,
    exit: finish,
    terminate() {
      stats.terminateCalls += 1
      if (exitOnTerminate) finish()
    },
    kill(signal) {
      stats.killCalls += 1
      if (exitOnKill) finish({ exitCode: null, signal })
    },
    async waitForExit() {
      return exited
    },
  }
  return { handle, stats, finish, isExited: () => exited }
}

function supervisor(subprocess, logger, timers, token = 'unit-token') {
  return new CloudflaredSupervisor({
    subprocess,
    logger,
    token,
    cwd: process.cwd(),
    clock: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  })
}

test('invocation keeps the token out of argv and child env tombstones ambient tunnel variables', () => {
  const token = 'unit-token'
  const remote = buildInvocation({ executable: '/bin/cloudflared', token })
  assert.deepEqual(remote.argv, ['/bin/cloudflared', 'tunnel', '--no-autoupdate', 'run'])
  assert.equal(remote.argv.some((arg) => arg.includes(token)), false)
  assert.equal(remote.env.TUNNEL_TOKEN, token)
  const env = buildChildEnv({ PATH: '/usr/bin', TUNNEL_TOKEN: 'ambient', TUNNEL_LOGLEVEL: 'debug', CLOUDFLARE_API_TOKEN: 'ambient', Tunnel_Token: 'ambient', cloudflare_Api_Token: 'ambient', HOME: '/home/me' }, { token })
  assert.equal(env.PATH, '/usr/bin'); assert.equal(env.HOME, '/home/me')
  assert.equal(env.TUNNEL_TOKEN, token)
  assert.equal(env.TUNNEL_LOGLEVEL, 'info')
  assert.equal(env.CLOUDFLARE_API_TOKEN, undefined)
  assert.equal(env.Tunnel_Token, undefined)
  assert.equal(env.cloudflare_Api_Token, undefined)
  assert.throws(() => buildInvocation({ executable: '/bin/cloudflared', token: '' }), /token/)
})

test('resolveCloudflaredExecutable falls back to common install paths and throws when nothing resolves', async () => {
  const seen = []
  const resolved = await resolveCloudflaredExecutable({
    async resolveExecutable(candidate) {
      seen.push(candidate)
      if (candidate === '/opt/homebrew/bin/cloudflared') return candidate
      throw new Error('not found')
    },
  })
  assert.equal(resolved, '/opt/homebrew/bin/cloudflared')
  assert.deepEqual(seen, ['cloudflared', '/opt/homebrew/bin/cloudflared'])
  await assert.rejects(
    resolveCloudflaredExecutable({ async resolveExecutable() { throw new Error('missing') } }),
    /missing/,
  )
})

test('supervisor spawns once with a sanitized env, logs connection without credentials, and stops its child', async () => {
  const timers = createFakeTimers()
  const logger = fakeLogger()
  const token = 'unit-token-value'
  let spawnSpec
  let spawned = 0
  const child = controlledHandle()
  const subprocess = fakeSubprocess((spec) => {
    spawned += 1
    spawnSpec = spec
    return child.handle
  })
  const sup = supervisor(subprocess, logger, timers, token)
  sup.start()
  await timers.flush()
  assert.equal(spawned, 1)
  assert.deepEqual(spawnSpec.argv, ['/fake/cloudflared', 'tunnel', '--no-autoupdate', 'run'])
  assert.equal(spawnSpec.argv.includes(token), false)
  assert.equal(spawnSpec.env.TUNNEL_TOKEN, token)
  assert.equal(spawnSpec.env.CLOUDFLARE_API_TOKEN, undefined)
  assert.equal(spawnSpec.stdio.stdin, 'ignore')
  child.handle.stdout.write('INF Registered tunnel connection connIndex=0\n')
  await timers.flush()
  assert.match(logger.text(), /cloudflared 已连接 Cloudflare 边缘/)
  assert.equal(logger.text().includes(token), false)
  await sup.stop()
  assert.equal(child.isExited(), true)
  assert.equal(child.stats.terminateCalls >= 1, true)
  sup.start()
  await timers.flush()
  assert.equal(spawned, 1, 'a stopped supervisor never spawns again')
})

test('supervisor restarts after an unexpected exit with capped backoff', async () => {
  const timers = createFakeTimers()
  const logger = fakeLogger()
  const children = [controlledHandle(), controlledHandle()]
  let spawned = 0
  const subprocess = fakeSubprocess(() => {
    const child = children[spawned]
    spawned += 1
    return child.handle
  })
  const sup = supervisor(subprocess, logger, timers)
  sup.start()
  await timers.flush()
  assert.equal(spawned, 1)
  children[0].finish({ exitCode: 1, signal: null })
  await timers.flush()
  assert.equal(spawned, 1, 'restart waits for the backoff timer')
  assert.match(logger.text(), /cloudflared 退出（code=1 signal=null）/)
  await timers.advance(1500)
  assert.equal(spawned, 2)
  await sup.stop()
  assert.equal(children[1].isExited(), true)
})

test('stop escalates from terminate to SIGKILL when the child ignores termination', async () => {
  const timers = createFakeTimers()
  const logger = fakeLogger()
  const child = controlledHandle({ exitOnTerminate: false, exitOnKill: true })
  const sup = supervisor(fakeSubprocess(() => child.handle), logger, timers)
  sup.start()
  await timers.flush()
  await sup.stop()
  assert.equal(child.isExited(), true)
  assert.equal(child.stats.terminateCalls, 2)
  assert.equal(child.stats.killCalls, 1)
})

test('stop during executable resolution prevents any spawn', async () => {
  const timers = createFakeTimers()
  const logger = fakeLogger()
  const lookup = deferred()
  let spawned = 0
  const subprocess = {
    resolveExecutable: () => lookup.promise,
    spawn: () => { spawned += 1; return controlledHandle().handle },
  }
  const sup = supervisor(subprocess, logger, timers)
  sup.start()
  await timers.flush()
  await sup.stop()
  lookup.reject(new Error('missing'))
  await timers.flush()
  assert.equal(spawned, 0)
})

test('a failing spawn is logged, retried with backoff, and stop prevents further retries', async () => {
  const timers = createFakeTimers()
  const logger = fakeLogger()
  let attempts = 0
  const subprocess = fakeSubprocess(() => {
    attempts += 1
    throw new Error('spawn refused')
  })
  const sup = supervisor(subprocess, logger, timers)
  sup.start()
  await timers.flush()
  assert.equal(attempts, 1)
  assert.match(logger.text(), /cloudflared 启动失败（spawn refused）/)
  await timers.advance(1500)
  assert.equal(attempts, 2)
  await sup.stop()
  await timers.advance(60_000)
  assert.equal(attempts, 2)
})

test('a missing cloudflared executable is retried and never spawns', async () => {
  const timers = createFakeTimers()
  const logger = fakeLogger()
  let lookups = 0
  let spawned = 0
  const subprocess = {
    async resolveExecutable() { lookups += 1; throw new Error('missing') },
    spawn() { spawned += 1; return controlledHandle().handle },
  }
  const sup = supervisor(subprocess, logger, timers)
  sup.start()
  await timers.flush()
  assert.equal(lookups, 3)
  assert.equal(spawned, 0)
  assert.match(logger.text(), /找不到可执行的 cloudflared/)
  await timers.advance(1500)
  assert.equal(lookups, 6)
  await sup.stop()
})

test('stop waits for done when the handle has no waitForExit instead of escalating to SIGKILL', async () => {
  const timers = createFakeTimers()
  const logger = fakeLogger()
  const child = controlledHandle({ exitOnTerminate: false, exitOnKill: true })
  delete child.handle.waitForExit
  child.handle.terminate = () => {
    child.stats.terminateCalls += 1
    timers.setTimer(() => child.finish(), 100)
  }
  const sup = supervisor(fakeSubprocess(() => child.handle), logger, timers)
  sup.start()
  await timers.flush()
  const stopping = sup.stop()
  await timers.advance(150)
  await stopping
  assert.equal(child.isExited(), true)
  assert.equal(child.stats.terminateCalls, 1)
  assert.equal(child.stats.killCalls, 0)
})

test('stop falls back to done confirmation when waitForExit throws', async () => {
  const timers = createFakeTimers()
  const logger = fakeLogger()
  const child = controlledHandle({ exitOnTerminate: false, exitOnKill: true })
  child.handle.waitForExit = async () => { throw new Error('waitForExit unsupported') }
  child.handle.terminate = () => {
    child.stats.terminateCalls += 1
    timers.setTimer(() => child.finish(), 100)
  }
  const sup = supervisor(fakeSubprocess(() => child.handle), logger, timers)
  sup.start()
  await timers.flush()
  const stopping = sup.stop()
  await timers.advance(150)
  await stopping
  assert.equal(child.isExited(), true)
  assert.equal(child.stats.terminateCalls, 1)
  assert.equal(child.stats.killCalls, 0)
})

test('waitForExit shares the stage deadline with the done wait and a false probe does not reopen it', async () => {
  const timers = createFakeTimers()
  const logger = fakeLogger()
  const child = controlledHandle({ exitOnTerminate: false, exitOnKill: true })
  const probe = deferred()
  let probeCalls = 0
  child.handle.waitForExit = async () => {
    probeCalls += 1
    if (probeCalls === 1) return probe.promise
    return false
  }
  const sup = supervisor(fakeSubprocess(() => child.handle), logger, timers)
  sup.start()
  await timers.flush()
  const stopping = sup.stop()
  await timers.flush()
  // Let the probe burn 4s of the first stage's 6s budget before reporting an exit.
  await timers.advance(4000)
  probe.resolve(true)
  await timers.flush()
  assert.equal(probeCalls, 1)
  assert.equal(timers.scheduled.filter((entry) => entry.ms === 2000).length, 1, 'done wait gets only the remaining 2s of the 6s stage budget')
  assert.equal(timers.scheduled.some((entry) => entry.ms === 6000), false, 'no second full-budget done wait is scheduled')
  await timers.advance(2000)
  await stopping
  assert.equal(child.isExited(), true)
  assert.equal(child.stats.terminateCalls, 2)
  assert.equal(child.stats.killCalls, 1)
  assert.equal(timers.scheduled.some((entry) => entry.ms === 3000), false, 'a false waitForExit probe consumes its stage without opening a done wait')
})

test('late output from an exited child never marks the next child connected', async () => {
  const timers = createFakeTimers()
  const logger = fakeLogger()
  const children = [controlledHandle(), controlledHandle()]
  let spawned = 0
  const subprocess = fakeSubprocess(() => {
    const child = children[spawned]
    spawned += 1
    return child.handle
  })
  const sup = supervisor(subprocess, logger, timers)
  sup.start()
  await timers.flush()
  assert.equal(spawned, 1)
  children[0].finish({ exitCode: 1, signal: null })
  await timers.flush()
  await timers.advance(1500)
  assert.equal(spawned, 2)
  children[0].handle.stdout.write('INF Registered tunnel connection connIndex=0\n')
  children[0].handle.stderr.write('INF Registered tunnel connection connIndex=1\n')
  await timers.flush()
  assert.equal(logger.text().includes('cloudflared 已连接 Cloudflare 边缘'), false)
  children[1].handle.stdout.write('INF Registered tunnel connection connIndex=0\n')
  await timers.flush()
  assert.equal(logger.text().includes('cloudflared 已连接 Cloudflare 边缘'), true)
  await sup.stop()
})

test('partial lines from stdout and stderr never combine into a false connection signal', async () => {
  const timers = createFakeTimers()
  const logger = fakeLogger()
  const child = controlledHandle()
  const sup = supervisor(fakeSubprocess(() => child.handle), logger, timers)
  sup.start()
  await timers.flush()
  child.handle.stdout.write('Registered tunnel con')
  child.handle.stderr.write('nection\n')
  await timers.flush()
  assert.equal(logger.text().includes('已连接 Cloudflare 边缘'), false)
  // A line split within a single stream still completes.
  child.handle.stdout.write('Registered tunnel con')
  await timers.flush()
  assert.equal(logger.text().includes('已连接 Cloudflare 边缘'), false)
  child.handle.stdout.write('nection\n')
  await timers.flush()
  assert.equal(logger.text().includes('已连接 Cloudflare 边缘'), true)
  await sup.stop()
  // A complete line on stderr alone also counts.
  const timers2 = createFakeTimers()
  const logger2 = fakeLogger()
  const child2 = controlledHandle()
  const sup2 = supervisor(fakeSubprocess(() => child2.handle), logger2, timers2)
  sup2.start()
  await timers2.flush()
  child2.handle.stderr.write('INF Registered tunnel connection connIndex=0\n')
  await timers2.flush()
  assert.equal(logger2.text().includes('已连接 Cloudflare 边缘'), true)
  await sup2.stop()
})
