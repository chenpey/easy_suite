import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

export const PACKAGE_NAME = 'easydsh'

/** `npm_execpath` basenames that are a pnpm JS entry runnable through node. */
export const PNPM_JS_ENTRY_RE = /^pnpm(?:[-.]?\w+)?\.(?:c?js|mjs)$/iu

export function profilePackageFile(profileDir) {
  return join(profileDir, 'node_modules', PACKAGE_NAME, 'package.json')
}

export function readInstalledVersion(profileDir) {
  try {
    const parsed = JSON.parse(readFileSync(profilePackageFile(profileDir), 'utf8'))
    return typeof parsed.version === 'string' ? parsed.version : ''
  } catch {
    return ''
  }
}

export function runUpdate(argv = [], {
  cwd = process.cwd(),
  env = process.env,
  spawn = spawnSync,
  stdout = (...args) => console.log(...args),
  stderr = (...args) => console.error(...args),
} = {}) {
  if (argv.length > 0) {
    stderr('usage: easydsh-update')
    return 2
  }
  const before = readInstalledVersion(cwd)
  const pnpm = env.npm_execpath
  if (!pnpm) {
    stderr('easydsh: run through `dsh plugin`')
    return 1
  }
  if (!PNPM_JS_ENTRY_RE.test(basename(pnpm))) {
    stderr(`easydsh: npm_execpath 不是 pnpm 的 JS 入口（${pnpm}）；请在 dsh plugin 环境中运行：dsh plugin --profile desktop exec easydsh-update`)
    return 1
  }
  const result = spawn(process.execPath, [pnpm, 'update', PACKAGE_NAME], {
    cwd,
    stdio: 'inherit',
    env,
  })
  if (result.error) {
    stderr(`easydsh: ${result.error.message}`)
    return 1
  }
  if (result.status !== 0) return result.status ?? 1

  const after = readInstalledVersion(cwd)
  if (after === '') stdout('EasyDSH 未安装')
  else if (before === after) stdout(`EasyDSH 版本未变化：${after}`)
  else stdout(`EasyDSH 已更新：${before || '未知'} → ${after}`)
  return 0
}
