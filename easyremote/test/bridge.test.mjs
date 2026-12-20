import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Bridge, detectShell } from '../src/harnesses/codex/bridge.js'

class FakeAppServer extends EventEmitter {
  constructor() {
    super()
    this.calls = []
    this.responded = []
    this.currentState = 'ready'
    this.failMethods = new Set()
    this.requestHook = undefined
  }

  status() {
    return {
      state: this.currentState,
      ready: this.currentState === 'ready',
      restarts: 0,
      lastError: '',
    }
  }

  async request(method, params, options) {
    this.calls.push({ method, params, ...(options === undefined ? {} : { options }) })
    if (this.failMethods.has(method)) throw new Error(`${method} failed`)
    if (this.requestHook !== undefined) {
      const hooked = await this.requestHook(method, params)
      if (hooked !== undefined) return hooked
    }
    if (method === 'thread/start') return this.threadStartResult ?? { thread: { id: 'thread-1' } }
    if (method === 'thread/resume') return { thread: { id: params.threadId } }
    if (method === 'thread/list') return this.listResult ?? { data: [] }
    if (method === 'thread/read') return this.readResult ?? { thread: { id: params.threadId } }
    return { ok: true }
  }

  respond(rawId, payload) {
    this.responded.push({ rawId, payload })
  }
}

function deferred() {
  let resolve
  const promise = new Promise((res) => {
    resolve = res
  })
  return { promise, resolve }
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for condition')
}

test('thread lifecycle subscriptions are registered once and reused', async () => {
  const appServer = new FakeAppServer()
  const bridge = new Bridge({ appServer })
  await bridge.rpc('thread/start', { cwd: '/tmp' })
  assert.equal(appServer.calls.filter((call) => call.method === 'thread/start').length, 1)

  await bridge.rpc('thread/name/set', { threadId: 'thread-1', name: 'Test' })
  assert.equal(appServer.calls.filter((call) => call.method === 'thread/resume').length, 0)

  await bridge.rpc('easyremote/thread/subscribe', { threadId: 'thread-1' })
  assert.equal(appServer.calls.filter((call) => call.method === 'thread/resume').length, 0)

  await bridge.rpc('easyremote/thread/subscribe', { threadId: 'thread-2' })
  await bridge.rpc('easyremote/thread/subscribe', { threadId: 'thread-2' })
  const resumes = appServer.calls.filter((call) => call.method === 'thread/resume')
  assert.equal(resumes.length, 1)
  assert.deepEqual(resumes[0].params, { threadId: 'thread-2', excludeTurns: true })
})

test('human approval requests are cached until answered exactly once', async () => {
  const appServer = new FakeAppServer()
  const bridge = new Bridge({ appServer })
  const events = []
  bridge.on('event', (event) => events.push(event))

  appServer.emit('serverRequest', 41, 'item/commandExecution/requestApproval', {
    threadId: 'thread-1',
    command: 'ls',
  })
  assert.equal(bridge.getPendingRequests().length, 1)
  assert.equal(events.at(-1).type, 'serverRequest')
  assert.equal(events.at(-1).requestId, '41')

  assert.deepEqual(bridge.respondToServerRequest('41', { result: { decision: 'accept' } }), { ok: true })
  assert.deepEqual(appServer.responded, [{
    rawId: 41,
    payload: { result: { decision: 'accept' } },
  }])
  assert.equal(bridge.getPendingRequests().length, 0)
  assert.throws(() => bridge.respondToServerRequest('41', { result: {} }), /不存在或已处理/)
})

test('unsupported server requests are rejected and lost requests are resolved on restart', async () => {
  const appServer = new FakeAppServer()
  const bridge = new Bridge({ appServer })
  const events = []
  bridge.on('event', (event) => events.push(event))

  appServer.emit('serverRequest', 7, 'item/tool/call', {})
  assert.deepEqual(appServer.responded[0], {
    rawId: 7,
    payload: { error: { code: -32601, message: 'Easy Remote 不支持客户端请求 item/tool/call' } },
  })
  assert.equal(bridge.getPendingRequests().length, 0)

  appServer.emit('serverRequest', 8, 'item/tool/requestUserInput', { threadId: 'thread-1' })
  assert.equal(bridge.getPendingRequests().length, 1)
  appServer.currentState = 'restarting'
  appServer.emit('state', { state: 'restarting', error: 'crashed' })
  assert.equal(bridge.getPendingRequests().length, 0)
  assert.ok(events.some((event) => event.type === 'serverRequestResolved' && event.requestId === '8'))
})

test('watched threads are resubscribed after app-server restart', async () => {
  const appServer = new FakeAppServer()
  const bridge = new Bridge({ appServer })
  await bridge.subscribeThread('thread-1')
  appServer.calls.length = 0
  appServer.emit('ready')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(appServer.calls, [{
    method: 'thread/resume',
    params: { threadId: 'thread-1', excludeTurns: true },
  }])
})

test('shell detection prefers a valid SHELL and falls back per platform', async () => {
  assert.deepEqual(detectShell({ SHELL: '/bin/zsh' }, 'linux'), ['/bin/zsh', '-l'])
  assert.deepEqual(detectShell({ SHELL: 'zsh' }, 'linux'), ['/bin/bash', '-l'])
  assert.deepEqual(detectShell({ SHELL: '/bin/ba sh' }, 'linux'), ['/bin/bash', '-l'])
  assert.deepEqual(detectShell({}, 'darwin'), ['/bin/bash', '-l'])
  assert.deepEqual(detectShell({ COMSPEC: 'C:\\Windows\\cmd.exe' }, 'win32'), ['C:\\Windows\\cmd.exe'])
  assert.deepEqual(detectShell({}, 'win32'), ['powershell.exe'])

  const bridge = new Bridge({
    appServer: new FakeAppServer(),
    env: { SHELL: '/usr/bin/fish' },
    platform: 'linux',
  })
  assert.equal(bridge.getMaxListeners(), 0)
  assert.deepEqual(await bridge.rpc('easyremote/process/shell'), {
    command: ['/usr/bin/fish', '-l'],
    label: '/usr/bin/fish -l',
  })
})

test('easyremote terminals mirror app-server processes and track lifecycle', async () => {
  const appServer = new FakeAppServer()
  const bridge = new Bridge({ appServer, env: { SHELL: '/bin/bash' }, platform: 'linux' })

  const spawned = await bridge.rpc('easyremote/process/spawn', {
    cwd: '/tmp/project',
    size: { cols: 80, rows: 24 },
  })
  assert.equal(typeof spawned.processHandle, 'string')
  assert.deepEqual(spawned.command, ['/bin/bash', '-l'])
  assert.equal(spawned.label, '/bin/bash -l')
  assert.equal(spawned.cwd, '/tmp/project')
  const spawnCall = appServer.calls.find((call) => call.method === 'process/spawn')
  assert.equal(spawnCall.params.processHandle, spawned.processHandle)
  assert.deepEqual(spawnCall.params.command, ['/bin/bash', '-l'])
  assert.equal(spawnCall.params.cwd, '/tmp/project')
  assert.equal(spawnCall.params.tty, true)
  assert.equal(spawnCall.params.streamStdin, true)
  assert.equal(spawnCall.params.streamStdoutStderr, true)
  assert.deepEqual(spawnCall.params.size, { cols: 80, rows: 24 })
  assert.equal(spawnCall.params.outputBytesCap, 2_000_000)

  const delta = Buffer.from('hello world\n').toString('base64')
  appServer.emit('notification', 'process/outputDelta', {
    processHandle: spawned.processHandle,
    deltaBase64: delta,
  })
  const list = await bridge.rpc('easyremote/process/list')
  assert.equal(list.length, 1)
  assert.equal('chunks' in list[0], false)
  assert.equal(list[0].running, true)
  assert.equal(list[0].bytes, 12)
  assert.deepEqual(await bridge.rpc('easyremote/process/read', { processHandle: spawned.processHandle }), {
    processHandle: spawned.processHandle,
    chunks: [delta],
    bytes: 12,
    running: true,
    exitCode: null,
    truncated: false,
  })

  assert.deepEqual(await bridge.rpc('easyremote/process/kill', { processHandle: spawned.processHandle }), {
    ok: true,
  })
  assert.equal(appServer.calls.at(-1).method, 'process/kill')
  assert.equal(appServer.calls.at(-1).params.processHandle, spawned.processHandle)
  assert.equal((await bridge.rpc('easyremote/process/read', { processHandle: spawned.processHandle })).running, false)

  appServer.emit('notification', 'process/exited', { processHandle: spawned.processHandle, exitCode: 0 })
  const exited = await bridge.rpc('easyremote/process/read', { processHandle: spawned.processHandle })
  assert.equal(exited.exitCode, 0)
  assert.equal(exited.running, false)

  await bridge.rpc('process/spawn', {
    processHandle: 'direct-1',
    command: ['/bin/zsh', '-l'],
    cwd: '/tmp',
    tty: true,
  })
  const direct = (await bridge.rpc('easyremote/process/list')).find((entry) => entry.handle === 'direct-1')
  assert.equal(direct.cwd, '/tmp')
  assert.deepEqual(direct.command, ['/bin/zsh', '-l'])

  appServer.currentState = 'restarting'
  appServer.emit('state', { state: 'restarting', error: 'down' })
  const afterDrop = await bridge.rpc('easyremote/process/read', { processHandle: 'direct-1' })
  assert.equal(afterDrop.running, false)
  assert.equal(afterDrop.bytes, 0)
})

test('terminal output ring drops oldest chunks and marks truncated', async () => {
  const appServer = new FakeAppServer()
  const bridge = new Bridge({ appServer })
  const spawned = await bridge.rpc('easyremote/process/spawn', { cwd: '/tmp' })
  const encoded = Buffer.alloc(900_000, 97).toString('base64')
  const emit = () => appServer.emit('notification', 'process/outputDelta', {
    processHandle: spawned.processHandle,
    deltaBase64: encoded,
  })

  emit()
  emit()
  let read = await bridge.rpc('easyremote/process/read', { processHandle: spawned.processHandle })
  assert.equal(read.truncated, false)
  assert.equal(read.chunks.length, 2)
  assert.equal(read.bytes, 1_800_000)

  emit()
  read = await bridge.rpc('easyremote/process/read', { processHandle: spawned.processHandle })
  assert.equal(read.truncated, true)
  assert.equal(read.chunks.length, 2)
  assert.equal(read.bytes, 1_800_000)

  const big = Buffer.alloc(2_000_100, 98).toString('base64')
  appServer.emit('notification', 'process/outputDelta', {
    processHandle: spawned.processHandle,
    deltaBase64: big,
  })
  read = await bridge.rpc('easyremote/process/read', { processHandle: spawned.processHandle })
  assert.equal(read.truncated, true)
  assert.equal(read.chunks.length, 1)
  assert.equal(read.bytes, 2_000_000)
  assert.equal(Buffer.from(read.chunks[0], 'base64').length, 2_000_000)
})

test('terminal registry caps entries by rejecting new spawns while keeping running terminals', async () => {
  const appServer = new FakeAppServer()
  const bridge = new Bridge({ appServer })
  const handles = []
  for (let index = 0; index < 16; index += 1) {
    const spawned = await bridge.rpc('easyremote/process/spawn', { cwd: '/tmp' })
    handles.push(spawned.processHandle)
  }
  await assert.rejects(
    bridge.rpc('easyremote/process/spawn', { cwd: '/tmp' }),
    (error) => error.code === -32000 && /上限/.test(error.message),
  )
  assert.equal((await bridge.rpc('easyremote/process/list')).length, 16)

  await bridge.rpc('easyremote/process/kill', { processHandle: handles[0] })
  const replacement = await bridge.rpc('easyremote/process/spawn', { cwd: '/tmp' })
  const list = await bridge.rpc('easyremote/process/list')
  assert.equal(list.length, 16)
  assert.equal(list.some((entry) => entry.handle === handles[0]), false)
  assert.equal(list.some((entry) => entry.handle === handles[1]), true)
  assert.equal(list.some((entry) => entry.handle === replacement.processHandle), true)
})

test('thread deletion cleans subscriptions and thread cwds feed workspace roots', async () => {
  const appServer = new FakeAppServer()
  appServer.threadStartResult = { thread: { id: 'thread-1', cwd: '/work/project' } }
  appServer.listResult = { data: [{ id: 'thread-2', cwd: '/work/other' }] }
  appServer.readResult = { thread: { id: 'thread-3', cwd: '/work/third' } }
  const bridge = new Bridge({ appServer })

  await bridge.rpc('thread/start', {})
  assert.equal(bridge.status().subscribedThreads, 1)
  assert.deepEqual(bridge.getWorkspaceRoots(), ['/work/project'])

  await bridge.rpc('thread/archive', { threadId: 'thread-1' })
  assert.equal(bridge.status().subscribedThreads, 0)

  await bridge.subscribeThread('thread-1')
  appServer.emit('notification', 'thread/deleted', { threadId: 'thread-1' })
  assert.equal(bridge.status().subscribedThreads, 0)

  await bridge.subscribeThread('thread-4')
  await bridge.rpc('thread/delete', { threadId: 'thread-4' })
  assert.equal(bridge.status().subscribedThreads, 0)

  appServer.emit('notification', 'thread/started', { thread: { id: 'thread-5', cwd: '/work/started' } })
  assert.equal(bridge.status().subscribedThreads, 1)
  assert.ok(bridge.getWorkspaceRoots().includes('/work/started'))

  await bridge.rpc('thread/list', {})
  await bridge.rpc('thread/read', { threadId: 'thread-3' })
  await bridge.rpc('fs/readDirectory', { path: '/work/browsed' })
  const roots = bridge.getWorkspaceRoots()
  assert.ok(roots.includes('/work/other'))
  assert.ok(roots.includes('/work/third'))
  assert.ok(roots.includes('/work/browsed'))
})

test('command/exec uses a long timeout while normal RPCs stay bounded', async () => {
  const appServer = new FakeAppServer()
  const bridge = new Bridge({ appServer })
  await bridge.rpc('command/exec', { command: 'ls' })
  await bridge.rpc('thread/read', { threadId: 'thread-1' })
  const execCall = appServer.calls.find((call) => call.method === 'command/exec')
  assert.equal(execCall.options.timeoutMs, 30 * 60 * 1000)
  const readCall = appServer.calls.filter((call) => call.method === 'thread/read').at(-1)
  assert.equal(readCall.options.timeoutMs, 120_000)
})

test('terminal buffer keeps base64 chunk output while trimming raw bytes from the front', async () => {
  const appServer = new FakeAppServer()
  const bridge = new Bridge({ appServer })
  const spawned = await bridge.rpc('easyremote/process/spawn', { cwd: '/tmp' })
  const emitBytes = (buffer) => appServer.emit('notification', 'process/outputDelta', {
    processHandle: spawned.processHandle,
    deltaBase64: buffer.toString('base64'),
  })
  const first = Buffer.alloc(1_200_000, 0x61)
  const second = Buffer.alloc(1_200_000, 0x62)
  emitBytes(first)
  emitBytes(second)
  const read = await bridge.rpc('easyremote/process/read', { processHandle: spawned.processHandle })
  assert.ok(read.chunks.every((chunk) => typeof chunk === 'string'))
  assert.equal(read.bytes, 1_200_000)
  assert.equal(read.truncated, true)
  assert.equal(read.chunks.length, 1)
  assert.ok(Buffer.from(read.chunks[0], 'base64').equals(second))

  const third = Buffer.from('tail-bytes')
  emitBytes(third)
  const after = await bridge.rpc('easyremote/process/read', { processHandle: spawned.processHandle })
  assert.equal(after.chunks.length, 2)
  assert.equal(after.bytes, 1_200_010)
  assert.ok(Buffer.concat(after.chunks.map((chunk) => Buffer.from(chunk, 'base64'))).equals(Buffer.concat([second, third])))
})

test('failed spawns leave no ghost terminals and release their slots', async () => {
  const appServer = new FakeAppServer()
  const bridge = new Bridge({ appServer })
  appServer.failMethods.add('process/spawn')
  await assert.rejects(bridge.rpc('easyremote/process/spawn', { cwd: '/tmp' }), /failed/)
  await assert.rejects(
    bridge.rpc('process/spawn', { processHandle: 'direct-fail', command: ['/bin/sh'], cwd: '/tmp' }),
    /failed/,
  )
  assert.deepEqual(await bridge.rpc('easyremote/process/list'), [])
  await assert.rejects(bridge.rpc('easyremote/process/read', { processHandle: 'direct-fail' }), /终端不存在/)

  appServer.failMethods.delete('process/spawn')
  for (let index = 0; index < 16; index += 1) {
    await bridge.rpc('easyremote/process/spawn', { cwd: '/tmp' })
  }
  assert.equal((await bridge.rpc('easyremote/process/list')).length, 16)
})

test('ready recovery bounds concurrent resubscribes and stops when the generation changes', async () => {
  const appServer = new FakeAppServer()
  const bridge = new Bridge({ appServer })
  const threadIds = Array.from({ length: 20 }, (_, index) => `thread-${index}`)
  for (const threadId of threadIds) await bridge.subscribeThread(threadId)
  appServer.calls.length = 0
  const gate = deferred()
  const started = []
  let active = 0
  let maxActive = 0
  appServer.requestHook = async (method, params) => {
    if (method !== 'thread/resume') return undefined
    active += 1
    maxActive = Math.max(maxActive, active)
    started.push(params.threadId)
    try {
      await gate.promise
      return { thread: { id: params.threadId } }
    } finally {
      active -= 1
    }
  }
  appServer.emit('ready')
  await waitFor(() => started.length === 6)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(started.length, 6)
  assert.equal(maxActive, 6)

  appServer.currentState = 'restarting'
  appServer.emit('state', { state: 'restarting', error: 'restart' })
  gate.resolve()
  await waitFor(() => active === 0)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(started.length, 6)
})

test('ready recovery isolates a single thread resume failure', async () => {
  const appServer = new FakeAppServer()
  const warnings = []
  const bridge = new Bridge({ appServer, logger: { warn: (message) => warnings.push(message), info() {} } })
  const threadIds = Array.from({ length: 12 }, (_, index) => `thread-${index}`)
  for (const threadId of threadIds) await bridge.subscribeThread(threadId)
  appServer.calls.length = 0
  const started = []
  appServer.requestHook = async (method, params) => {
    if (method !== 'thread/resume') return undefined
    started.push(params.threadId)
    if (params.threadId === 'thread-2') throw new Error('boom')
    return { thread: { id: params.threadId } }
  }
  appServer.emit('ready')
  await waitFor(() => started.length === threadIds.length)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /thread-2/)
  assert.deepEqual([...started].sort(), [...threadIds].sort())
})
