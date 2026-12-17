import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertReadableRegularFile } from '../src/index.js'

test('credentials must be a readable regular file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cf-life-'))
  try {
    const file = join(dir, 'creds.json')
    await writeFile(file, '{}')
    await assertReadableRegularFile(file)
    await chmod(file, 0o000)
    if (process.getuid?.() !== 0) await assert.rejects(assertReadableRegularFile(file))
    await chmod(file, 0o600)
    await mkdir(join(dir, 'sub'))
    await assert.rejects(assertReadableRegularFile(join(dir, 'sub')), /普通文件/)
    if (process.platform !== 'win32') {
      await chmod(file, 0o620)
      await assert.rejects(assertReadableRegularFile(file), /权限/)
      await chmod(file, 0o600)
      const link = join(dir, 'link.json')
      await symlink(file, link)
      await assert.rejects(assertReadableRegularFile(link))
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
