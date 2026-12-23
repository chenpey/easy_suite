import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const PACKAGE_NAME = 'easydsh'
export const INSTALL_SPEC = 'github:chenpey/easy_suite#main&path:/easydsh'

export const USAGE = [
  'Usage: easydsh <command>',
  '',
  'Commands:',
  '  install      Install or refresh EasyDSH from the latest main branch',
  '  update       Update EasyDSH to the latest main branch',
  '  uninstall    Uninstall EasyDSH from this DSH profile',
  '  version      Print the installed EasyDSH version (--version)',
  '  help         Show this help',
  '',
  'Run inside a DSH profile, for example:',
  '  dsh plugin --profile desktop exec easydsh install',
  '  dsh plugin --profile desktop exec easydsh update',
  '  dsh plugin --profile desktop exec easydsh uninstall',
  '  dsh plugin --profile desktop exec easydsh --version',
].join('\n')

const COMMANDS = new Map([
  ['install', { action: 'install', args: ['add', INSTALL_SPEC] }],
  ['update', { action: 'update', args: ['update', PACKAGE_NAME] }],
  ['upgrade', { action: 'update', args: ['update', PACKAGE_NAME] }],
  ['uninstall', { action: 'uninstall', args: ['remove', PACKAGE_NAME] }],
  ['remove', { action: 'uninstall', args: ['remove', PACKAGE_NAME] }],
  ['version', { action: 'version', args: [] }],
  ['--version', { action: 'version', args: [] }],
  ['-v', { action: 'version', args: [] }],
  ['help', { action: 'help', args: [] }],
  ['--help', { action: 'help', args: [] }],
  ['-h', { action: 'help', args: [] }],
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
  const [name = 'help', ...rest] = argv
  const command = COMMANDS.get(name)
  if (command === undefined) {
    stderr(`easydsh: 未知命令 ${name}\n${USAGE}`)
    return 2
  }
  if (rest.length > 0) {
    stderr(`easydsh: ${name} 不接受额外参数\n${USAGE}`)
    return 2
  }
  if (command.action === 'help') {
    stdout(USAGE)
    return 0
  }
  if (command.action === 'version') {
    stdout(readInstalledVersion(cwd) || '未知')
    return 0
  }

  const before = readInstalledVersion(cwd)
  const pnpm = env.npm_execpath
  if (!pnpm) {
    stderr(`easydsh: 请在 dsh plugin 环境中运行（例如 dsh plugin --profile desktop exec easydsh ${name}）`)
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
    if (after === '') {
      stdout(`EasyDSH 版本：未知（未找到已安装的 ${PACKAGE_NAME}）`)
    } else if (before === after) {
      stdout(`EasyDSH 版本未变化：${after}`)
    } else {
      stdout(`EasyDSH 已更新：${before || '未知'} → ${after}`)
    }
  } else if (after === '') {
    stdout(`EasyDSH 已卸载${before ? `：${before}` : ''}`)
  } else {
    stdout(`EasyDSH 卸载完成，仍检测到版本：${after}`)
  }
  return 0
}
