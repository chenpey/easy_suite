import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexAppServer, JsonLineReader } from '../src/harnesses/codex/codex-app-server.js'

function fakeAppServerScript({ logFile, releaseFile }) {
  return `#!/usr/bin/env node
const fs = require('node:fs')
const logFile = ${JSON.stringify(logFile)}
const releaseFile = ${JSON.stringify(releaseFile)}
const record = (line) => fs.appendFileSync(logFile, line + '\\n')
record('spawn ' + process.pid)
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (line.trim() === '') continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (message.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { userAgent: 'fake' } }) + '\\n')
    }
  }
})
process.stdin.on('end', () => process.exit(0))
process.on('SIGTERM', () => {
  record('sigterm ' + process.pid)
  const wait = () => {
    if (!fs.existsSync(releaseFile)) {
      setTimeout(wait, 10)
      return
    }
    record('exit ' + process.pid)
    process.exit(0)
  }
  wait()
})
`
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for condition')
}

test('JsonLineReader drops an oversized newline-free chunk and resumes after the next newline', () => {
  const lines = []
  let overflows = 0
  const reader = new JsonLineReader({
    maxLineBytes: 64,
    onLine: (line) => lines.push(line),
    onOverflow: () => {
      overflows += 1
    },
  })
  // Oversized data with no newline is discarded immediately instead of buffered.
  reader.push(Buffer.alloc(1024 * 1024, 0x78))
  assert.equal(overflows, 1)
  assert.deepEqual(lines, [])
  // Remaining bytes are discarded until the terminating newline arrives...
  reader.push(Buffer.from('still-oversized'))
  assert.equal(overflows, 1)
  // ...and the following valid JSON line in the same chunk is still parsed.
  reader.push(Buffer.from('\n{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n'))
  assert.equal(lines.length, 1)
  assert.deepEqual(JSON.parse(lines[0]), { jsonrpc: '2.0', id: 1, result: { ok: true } })
})

test('JsonLineReader drops an oversized terminated line but keeps later lines in the same chunk', () => {
  const lines = []
  let overflows = 0
  const reader = new JsonLineReader({
    maxLineBytes: 16,
    onLine: (line) => lines.push(line),
    onOverflow: () => {
      overflows += 1
    },
  })
  reader.push(Buffer.concat([
    Buffer.alloc(64, 0x61),
    Buffer.from('\n{"a":1}\n{"b":2}\n'),
  ]))
  assert.equal(overflows, 1)
  assert.deepEqual(lines.map((line) => JSON.parse(line)), [{ a: 1 }, { b: 2 }])
})

test('JsonLineReader reassembles lines split across chunks and resets on spawn', () => {
  const lines = []
  const reader = new JsonLineReader({ maxLineBytes: 1024, onLine: (line) => lines.push(line) })
  reader.push(Buffer.from('{"a":'))
  reader.push(Buffer.from('1}\n'))
  assert.deepEqual(lines, ['{"a":1}'])
  reader.push(Buffer.from('partial-line'))
  reader.reset()
  reader.push(Buffer.from('{"b":2}\n'))
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}'])
})

test('restart rejects pending RPCs before stopping and only spawns after the old child exits', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'easyremote-app-server-'))
  const binary = join(dir, 'fake-app-server.cjs')
  const logFile = join(dir, 'events.log')
  const releaseFile = join(dir, 'release')
  await writeFile(binary, fakeAppServerScript({ logFile, releaseFile }))
  await chmod(binary, 0o755)
  const events = async () => {
    try {
      return (await readFile(logFile, 'utf8')).split('\n').filter(Boolean)
    } catch {
      return []
    }
  }
  const countEvents = async (prefix) => (await events()).filter((line) => line.startsWith(prefix)).length
  const server = new CodexAppServer({ binary })
  t.after(async () => {
    await server.stop()
    await rm(dir, { recursive: true, force: true })
  })

  const firstReady = new Promise((resolve) => server.once('ready', resolve))
  server.start()
  await firstReady

  const pending = server.request('test/hang', {})
  const pendingOutcome = pending.then(
    () => new Error('expected rejection'),
    (error) => error,
  )
  const secondReady = new Promise((resolve) => server.once('ready', resolve))
  const restarted = server.restart()
  const outcome = await Promise.race([
    pendingOutcome,
    new Promise((resolve) => setTimeout(() => resolve(new Error('timeout')), 300)),
  ])
  assert.match(outcome.message, /重启/)
  assert.equal(outcome.code, -32000)
  assert.equal(await countEvents('spawn'), 1)

  await waitFor(async () => (await countEvents('sigterm')) === 1)
  assert.equal(await countEvents('spawn'), 1)
  await writeFile(releaseFile, 'go')
  await restarted
  await secondReady
  const afterRestart = await events()
  const firstExit = afterRestart.findIndex((line) => line.startsWith('exit'))
  const spawns = afterRestart.map((line, index) => (line.startsWith('spawn') ? index : -1)).filter((index) => index !== -1)
  assert.equal(spawns.length, 2)
  assert.ok(firstExit !== -1 && firstExit < spawns[1])

  // Overlapping lifecycle operations must not spawn a second child for the superseded generation.
  await rm(releaseFile, { force: true })
  const thirdReady = new Promise((resolve) => server.once('ready', resolve))
  const firstCycle = server.restart()
  const secondCycle = server.restart()
  await waitFor(async () => (await countEvents('sigterm')) === 2)
  assert.equal(await countEvents('spawn'), 2)
  await writeFile(releaseFile, 'go')
  await firstCycle
  await secondCycle
  await thirdReady
  assert.equal(await countEvents('spawn'), 3)

  // stop() also rejects pending RPCs immediately and waits for the child to exit.
  await rm(releaseFile, { force: true })
  const pendingStop = server.request('test/hang-again', {})
  const pendingStopOutcome = pendingStop.then(
    () => new Error('expected rejection'),
    (error) => error,
  )
  const stopping = server.stop()
  const stopOutcome = await Promise.race([
    pendingStopOutcome,
    new Promise((resolve) => setTimeout(() => resolve(new Error('timeout')), 300)),
  ])
  assert.match(stopOutcome.message, /已停止/)
  assert.equal(await countEvents('spawn'), 3)
  await writeFile(releaseFile, 'go')
  await stopping
  assert.equal(await countEvents('exit'), 3)
})
