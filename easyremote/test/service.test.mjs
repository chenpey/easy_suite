import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createService } from '../src/runtime/service.js'

const silentLogger = { info() {}, warn() {}, error() {} }

function fakeCodexScript(logFile) {
  return `#!/usr/bin/env node
const fs = require('node:fs')
fs.appendFileSync(${JSON.stringify(logFile)}, 'spawn ' + process.pid + '\\n')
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
process.on('SIGTERM', () => process.exit(0))
`
}

function nextReady(appServer) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      appServer.off('ready', onReady)
      reject(new Error('timed out waiting for Codex app-server to reconnect'))
    }, 3000)
    const onReady = () => {
      clearTimeout(timer)
      resolve()
    }
    appServer.once('ready', onReady)
  })
}

test('restartHarness reconnects when the resolved binary path is unchanged', { skip: process.platform === 'win32' }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-service-restart-'))
  const binary = join(home, 'fake-codex.cjs')
  const logFile = join(home, 'spawns.log')
  await mkdir(home, { recursive: true })
  await writeFile(binary, fakeCodexScript(logFile))
  await chmod(binary, 0o755)
  await writeFile(join(home, 'config.json'), JSON.stringify({
    port: 4780,
    cloudflaredPath: '',
    harness: { name: 'codex', binaryPath: binary },
    remote: { enabled: false },
  }))

  const service = await createService({
    home,
    logger: silentLogger,
    platform: 'linux',
    env: { ...process.env },
  })
  t.after(async () => {
    await service.gateway.stop()
    await service.harness.stop()
    await rm(home, { recursive: true, force: true })
  })
  try {
    await service.gateway.start(0)
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      t.skip('当前沙箱不允许监听回环端口')
      return
    }
    throw error
  }

  const spawns = async () => {
    try {
      return (await readFile(logFile, 'utf8')).split('\n').filter((line) => line !== '')
    } catch {
      return []
    }
  }
  const firstReady = nextReady(service.harness.appServer)
  service.harness.start()
  await firstReady
  assert.equal((await spawns()).length, 1)

  const secondReady = nextReady(service.harness.appServer)
  const response = await fetch(`${service.gateway.address()}/api/setup/restart-harness`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'easyremote' },
    body: '{}',
  })
  assert.equal(response.status, 200)
  await secondReady

  const afterRestart = await spawns()
  assert.equal(afterRestart.length, 2)
  assert.notEqual(afterRestart[0], afterRestart[1])
})
