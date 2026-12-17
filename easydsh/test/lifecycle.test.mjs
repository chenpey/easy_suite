import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertReadableRegularFile } from '../src/index.js'
import { MAX_TUNNEL_TOKEN_FILE_BYTES, readTunnelTokenFile } from '../src/files.js'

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

test('token files are regular, readable and bounded; wider POSIX modes warn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cf-token-'))
  try {
    const file = join(dir, 'token')
    await writeFile(file, 'token-from-file\n')
    await chmod(file, 0o644)
    const modes = []
    assert.equal((await readTunnelTokenFile(file, { onInsecurePermissions: (mode) => modes.push(mode) })).trim(), 'token-from-file')
    if (process.platform !== 'win32') assert.equal(modes.length, 1)
    await chmod(file, 0o600)
    await readTunnelTokenFile(file, { onInsecurePermissions: (mode) => modes.push(mode) })
    assert.equal(modes.length, process.platform === 'win32' ? 0 : 1)
    await assert.rejects(readTunnelTokenFile(file, { maxBytes: Number.MAX_SAFE_INTEGER }), /Buffer 上限/)

    if (process.platform !== 'win32') {
      await chmod(file, 0o620)
      await assert.rejects(readTunnelTokenFile(file), /权限/)
      await chmod(file, 0o600)
      const link = join(dir, 'token-link')
      await symlink(file, link)
      await assert.rejects(readTunnelTokenFile(link))
    }

    await writeFile(file, Buffer.alloc(MAX_TUNNEL_TOKEN_FILE_BYTES + 1, 97))
    await assert.rejects(readTunnelTokenFile(file), /过大/)
    await mkdir(join(dir, 'sub'))
    await assert.rejects(readTunnelTokenFile(join(dir, 'sub')), /普通文件/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
