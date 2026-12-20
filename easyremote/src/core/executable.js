/**
 * Resolve an executable from an explicit path, PATH, or platform fallback dirs.
 */
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { delimiter, join } from 'node:path'

const DEFAULT_FALLBACK_DIRS = ['/opt/homebrew/bin', '/usr/local/bin']

async function isExecutable(path) {
  if (path === '') return false
  try {
    await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function resolveExecutable(name, configuredPath = '', extraDirs = []) {
  if (configuredPath !== '') {
    if (await isExecutable(configuredPath)) return configuredPath
    throw new Error(`指定的可执行文件不存在或不可执行：${configuredPath}`)
  }
  const dirs = [
    ...(typeof process.env.PATH === 'string' ? process.env.PATH.split(delimiter) : []),
    ...extraDirs,
    ...DEFAULT_FALLBACK_DIRS,
  ]
  const seen = new Set()
  for (const dir of dirs) {
    if (dir === '' || seen.has(dir)) continue
    seen.add(dir)
    const candidate = join(dir, name)
    if (await isExecutable(candidate)) return candidate
  }
  throw new Error(`找不到可执行的 ${name}；请在设置中填写绝对路径，或确认它已加入 PATH`)
}
