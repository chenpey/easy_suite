import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const PACKAGE_NAME = 'easydsh'
export const INSTALL_SPEC = 'github:chenpey/easy_suite#main&path:/easydsh'

const COMMANDS = new Map([
  ['install', { action: 'install', args: ['add', INSTALL_SPEC] }],
  ['update', { action: 'update', args: ['update', PACKAGE_NAME] }],
  ['uninstall', { action: 'uninstall', args: ['remove', PACKAGE_NAME] }],
])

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

export function runLifecycle(argv, {
  cwd = process.cwd(),
  env = process.env,
  spawn = spawnSync,
  stdout = (...args) => console.log(...args),
  stderr = (...args) => console.error(...args),
} = {}) {
  const [name, ...rest] = argv
  const command = COMMANDS.get(name)
  if (command === undefined || rest.length > 0) {
    stderr('usage: easydsh <install|update|uninstall>')
    return 2
  }

  const before = readInstalledVersion(cwd)
  const pnpm = env.npm_execpath
  if (!pnpm) {
    stderr('easydsh: run through `dsh plugin`')
    return 1
  }
  const result = spawn(process.execPath, [pnpm, ...command.args], {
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
  if (command.action === 'install') {
    stdout(`EasyDSH 已安装：${after || '未知'}`)
  } else if (command.action === 'update') {
    if (after === '') stdout('EasyDSH 未安装')
    else if (before === after) stdout(`EasyDSH 版本未变化：${after}`)
    else stdout(`EasyDSH 已更新：${before || '未知'} → ${after}`)
  } else if (after === '') {
    stdout(`EasyDSH 已卸载${before ? `：${before}` : ''}`)
  } else {
    stdout(`EasyDSH 卸载完成，仍检测到版本：${after}`)
  }
  return 0
}
