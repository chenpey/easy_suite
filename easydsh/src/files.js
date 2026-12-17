import { constants as bufferConstants } from 'node:buffer'
import { constants as fsConstants, promises as fs } from 'node:fs'

/** Hard cap for the legacy tunnel token file; a valid token is far smaller. */
export const MAX_TUNNEL_TOKEN_FILE_BYTES = 64 * 1024

function openReadOnly() {
  // O_NONBLOCK keeps a FIFO or device swapped in after stat() from hanging the
  // activation path; O_NOFOLLOW refuses a symlink swapped in before open();
  // the fstat() below still rejects anything but a regular file.
  return fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0)
}

function assertSecureStat(stat) {
  if (process.platform === 'win32') return
  if ((stat.mode & 0o022) !== 0) {
    throw new Error('文件权限过宽（组或其他用户可写）')
  }
  if (typeof process.getuid === 'function') {
    const uid = process.getuid()
    if (stat.uid !== uid && stat.uid !== 0) {
      throw new Error('文件属主与当前用户不一致')
    }
  }
}

async function openRegularFile(filePath) {
  // Older POSIX platforms or Windows may lack O_NOFOLLOW; reject symlinks
  // explicitly before opening there.
  if (!fsConstants.O_NOFOLLOW) {
    const linkStat = await fs.lstat(filePath)
    if (linkStat.isSymbolicLink()) throw new Error('不能是符号链接')
  }
  let handle
  try {
    handle = await fs.open(filePath, openReadOnly())
  } catch (error) {
    if (error?.code === 'ELOOP' || error?.code === 'EMLINK') throw new Error('不能是符号链接')
    throw error
  }
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('不是普通文件')
    assertSecureStat(stat)
    return { handle, stat }
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

/**
 * Check that a configured path exists, is a regular file, is not writable by
 * group/other users, is owned by the current user (or root), and is readable.
 * @param filePath - absolute configured credentials path.
 */
export async function assertReadableRegularFile(filePath) {
  const { handle } = await openRegularFile(filePath)
  await handle.close()
}

/**
 * Read a bounded UTF-8 file, refusing non-regular files and oversized content.
 * @param filePath - configured token file path.
 * @param options - byte cap and an optional POSIX mode warning callback.
 */
export async function readTunnelTokenFile(filePath, { maxBytes = MAX_TUNNEL_TOKEN_FILE_BYTES, onInsecurePermissions } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError('maxBytes 必须是正整数')
  if (maxBytes > bufferConstants.MAX_LENGTH - 1) throw new RangeError('maxBytes 超过 Buffer 上限')
  const { handle, stat } = await openRegularFile(filePath)
  try {
    if (stat.size > maxBytes) throw new Error('文件过大')
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      onInsecurePermissions?.(stat.mode)
    }
    const buffer = Buffer.alloc(maxBytes + 1)
    try {
      let total = 0
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null)
        if (bytesRead === 0) break
        total += bytesRead
      }
      if (total > maxBytes) throw new Error('文件过大')
      return buffer.subarray(0, total).toString('utf8')
    } finally {
      buffer.fill(0)
    }
  } finally {
    await handle.close()
  }
}
