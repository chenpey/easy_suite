import { constants as fsConstants, promises as fs } from 'node:fs'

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
