import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { chmod, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildKeychainAddCommand,
  createCredentialStore,
  quoteKeychainArg,
} from '../src/adapters/codex/credentials.js'

test('buildKeychainAddCommand quotes and escapes values for security -i', () => {
  const command = buildKeychainAddCommand('CLOUDFLARE_API_TOKEN', 'abc"def\\ghi')
  assert.equal(
    command,
    'add-generic-password -U -s "easyremote" -a "CLOUDFLARE_API_TOKEN" -w "abc\\"def\\\\ghi"\n',
  )
  assert.equal(quoteKeychainArg('a b'), '"a b"')
})

test('buildKeychainAddCommand rejects newlines and empty inputs', () => {
  assert.throws(() => buildKeychainAddCommand('ref', 'line1\nline2'), /换行/)
  assert.throws(() => buildKeychainAddCommand('ref\r', 'value'), /换行/)
  assert.throws(() => buildKeychainAddCommand('ref', 'a\0b'), /NUL/)
  assert.throws(() => buildKeychainAddCommand('re\0f', 'value'), /NUL/)
  assert.throws(() => quoteKeychainArg('a\tb'), /控制字符/)
  assert.throws(() => buildKeychainAddCommand('ref', ''), /不能为空/)
  assert.throws(() => buildKeychainAddCommand('', 'value'), /不能为空/)
  assert.throws(() => quoteKeychainArg('a\nb'), /换行/)
})

test('file credential store persists values with owner-only permissions', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-credentials-'))
  const store = createCredentialStore({ home, platform: 'linux' })
  await store.set('CLOUDFLARE_API_TOKEN', 'token-value')
  assert.equal(await store.get('CLOUDFLARE_API_TOKEN'), 'token-value')
  assert.equal(await store.has('CLOUDFLARE_API_TOKEN'), true)
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(home, 'credentials.json'))).mode & 0o777, 0o600)
  }
  await store.delete('CLOUDFLARE_API_TOKEN')
  assert.equal(await store.get('CLOUDFLARE_API_TOKEN'), undefined)
})

test('file credential store tightens an existing target file to 0600', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-credentials-mode-'))
  const target = join(home, 'credentials.json')
  await writeFile(target, '{"CLOUDFLARE_API_TOKEN":"old-value"}\n', { mode: 0o644 })
  await chmod(target, 0o644)
  const store = createCredentialStore({ home, platform: 'linux' })
  await store.set('CLOUDFLARE_API_TOKEN', 'new-value')
  if (process.platform !== 'win32') {
    assert.equal((await stat(target)).mode & 0o777, 0o600)
  }
  assert.equal(await store.get('CLOUDFLARE_API_TOKEN'), 'new-value')
})

test('file credential store uses an unpredictable temp name and removes it on failure', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easyremote-credentials-temp-'))
  const target = join(home, 'credentials.json')
  const store = createCredentialStore({ home, platform: 'linux' })
  await store.set('CLOUDFLARE_API_TOKEN', 'old-value')
  const originalRename = fs.rename
  let tempName
  fs.rename = async (from, to) => {
    tempName = from
    throw new Error('simulated rename failure')
  }
  try {
    await assert.rejects(store.set('CLOUDFLARE_API_TOKEN', 'new-value'), /simulated rename failure/)
  } finally {
    fs.rename = originalRename
  }
  assert.match(tempName, /credentials\.json\.\d+\.[0-9a-f]{16}\.tmp$/)
  assert.deepEqual(await readdir(home), ['credentials.json'])
  assert.equal(JSON.parse(await readFile(target, 'utf8')).CLOUDFLARE_API_TOKEN, 'old-value')
})
