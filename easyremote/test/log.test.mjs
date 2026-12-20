import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from '../src/runtime/log.js'

test('createLogger rotates files synchronously by size and keeps maxFiles total files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'easyremote-log-'))
  const file = join(dir, 'logs', 'easyremote.log')
  const logger = createLogger({ file, maxBytes: 120, maxFiles: 3, prefix: 'test' })
  for (let index = 0; index < 6; index += 1) {
    logger.info(`line-${index}-${'x'.repeat(30)}`)
  }
  const files = await readdir(join(dir, 'logs'))
  assert.deepEqual(files.sort(), ['easyremote.log', 'easyremote.log.1', 'easyremote.log.2'])
  const current = await readFile(file, 'utf8')
  const first = await readFile(`${file}.1`, 'utf8')
  const second = await readFile(`${file}.2`, 'utf8')
  assert.match(current, /line-5-/)
  assert.match(first, /line-4-/)
  assert.match(second, /line-3-/)
  assert.equal(current.includes('line-0-'), false)
  assert.equal(second.includes('line-2-'), false)
})

test('createLogger falls back to the stream when the log file cannot be opened', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'easyremote-log-fallback-'))
  const blocker = join(dir, 'not-a-directory')
  await writeFile(blocker, 'blocker')
  const chunks = []
  const logger = createLogger({
    file: join(blocker, 'easyremote.log'),
    maxBytes: 64,
    stream: { write: (chunk) => chunks.push(chunk) },
    prefix: 'fallback',
  })
  logger.warn('still delivered')
  assert.equal(chunks.length, 1)
  assert.match(chunks[0], /fallback: still delivered/)
})

test('createLogger safely formats circular objects, BigInt, Error and throwing serializers', () => {
  const chunks = []
  const logger = createLogger({
    stream: { write: (chunk) => chunks.push(chunk) },
    prefix: 'safe',
  })
  const circular = { name: 'loop', count: 3n }
  circular.self = circular
  const throwing = { toJSON() { throw new Error('cannot serialize') } }
  assert.doesNotThrow(() => {
    logger.warn(
      'fmt',
      circular,
      9007199254740993n,
      new Error('boom'),
      { nested: new Error('nested-boom') },
      throwing,
      undefined,
      Symbol('tag'),
    )
  })
  assert.equal(chunks.length, 1)
  assert.match(chunks[0], /safe: fmt/)
  assert.match(chunks[0], /\[Circular\]/)
  assert.match(chunks[0], /"count":"3n"/)
  assert.match(chunks[0], /9007199254740993n/)
  assert.match(chunks[0], /boom/)
  assert.match(chunks[0], /nested-boom/)
  assert.match(chunks[0], /\[object Object\]/)
  assert.match(chunks[0], /Symbol\(tag\)/)
})

test('createLogger retries file writes after a transient failure with backoff and keeps stream fallback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'easyremote-log-retry-'))
  const logsDir = join(dir, 'logs')
  const file = join(logsDir, 'easyremote.log')
  const chunks = []
  const logger = createLogger({
    file,
    maxBytes: 0,
    stream: { write: (chunk) => chunks.push(chunk) },
    prefix: 'retry',
  })
  logger.info('first-line')
  assert.match(await readFile(file, 'utf8'), /first-line/)

  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    await rm(logsDir, { recursive: true, force: true })
    await writeFile(logsDir, 'blocker')
    logger.warn('second-fails')
    assert.match(chunks.join(''), /second-fails/)

    await rm(logsDir, { force: true })
    await mkdir(logsDir)
    now += 100
    logger.info('third-in-backoff')
    assert.match(chunks.join(''), /third-in-backoff/)
    assert.deepEqual(await readdir(logsDir), [])

    now += 2000
    logger.info('fourth-retried')
    assert.match(await readFile(file, 'utf8'), /fourth-retried/)
    const delivered = chunks.length
    logger.info('fifth-file-only')
    assert.equal(chunks.length, delivered)
    assert.match(await readFile(file, 'utf8'), /fifth-file-only/)
  } finally {
    Date.now = realNow
  }
})
