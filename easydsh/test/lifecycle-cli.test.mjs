import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../scripts/easydsh.mjs', import.meta.url))
const updateCli = fileURLToPath(new URL('../scripts/easydsh-update.mjs', import.meta.url))
const installSpec = 'github:chenpey/easy_suite#main&path:/easydsh'

async function withProfile({ installed = true, version = '0.7.0' } = {}, run) {
  const dir = await mkdtemp(join(tmpdir(), 'easydsh-lifecycle-'))
  try {
    if (installed) {
      const pkgDir = join(dir, 'node_modules', 'easydsh')
      await mkdir(pkgDir, { recursive: true })
      await writeFile(join(pkgDir, 'package.json'), JSON.stringify({ version }))
    }
    return await run({ dir })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function writeFakePnpm(dir) {
  const file = join(dir, 'fake-pnpm.mjs')
  const argsFile = join(dir, 'pnpm-args.log')
  await writeFile(file, [
    "import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'",
    "import { dirname } from 'node:path'",
    "const args = process.argv.slice(2)",
    "if (process.env.FAKE_ARGS_FILE) appendFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(args) + '\\n')",
    "if (process.env.FAKE_MODE === 'fail') process.exit(3)",
    "const pkg = 'node_modules/easydsh/package.json'",
    "if (args[0] === 'add') {",
    "  mkdirSync(dirname(pkg), { recursive: true })",
    "  writeFileSync(pkg, JSON.stringify({ version: process.env.FAKE_TARGET_VERSION ?? '0.7.0' }))",
    "}",
    "if (args[0] === 'update' && process.env.FAKE_TARGET_VERSION) {",
    "  const data = JSON.parse(readFileSync(pkg, 'utf8'))",
    "  data.version = process.env.FAKE_TARGET_VERSION",
    "  writeFileSync(pkg, JSON.stringify(data))",
    "}",
    "if (args[0] === 'remove') rmSync('node_modules/easydsh', { recursive: true, force: true })",
    '',
  ].join('\n'))
  return { file, argsFile }
}

function runScript(script, args, { dir, pnpm, env = {} }) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, npm_execpath: pnpm, ...env },
  })
}

async function recordedArgs(argsFile) {
  return (await readFile(argsFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
}

async function installedVersion(dir) {
  const pkg = JSON.parse(await readFile(join(dir, 'node_modules', 'easydsh', 'package.json'), 'utf8'))
  return pkg.version
}

test('easydsh and easydsh-update print the installed version', async () => {
  await withProfile({ version: '1.2.3' }, async ({ dir }) => {
    for (const [script, args] of [[cli, ['--version']], [cli, ['version']], [updateCli, ['--version']]]) {
      const result = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout.trim(), '1.2.3')
    }
  })
  await withProfile({ installed: false }, async ({ dir }) => {
    const result = spawnSync(process.execPath, [cli, '--version'], { cwd: dir, encoding: 'utf8' })
    assert.equal(result.status, 0)
    assert.equal(result.stdout.trim(), '未知')
  })
})

test('easydsh help and invalid invocations are handled predictably', async () => {
  await withProfile({}, async ({ dir }) => {
    const help = spawnSync(process.execPath, [cli, '--help'], { cwd: dir, encoding: 'utf8' })
    assert.equal(help.status, 0)
    assert.match(help.stdout, /install[\s\S]*update[\s\S]*uninstall[\s\S]*version/)
    const unknown = spawnSync(process.execPath, [cli, 'frobnicate'], { cwd: dir, encoding: 'utf8' })
    assert.equal(unknown.status, 2)
    assert.match(unknown.stderr, /未知命令 frobnicate/)
    const extra = spawnSync(process.execPath, [cli, 'update', '--force'], { cwd: dir, encoding: 'utf8' })
    assert.equal(extra.status, 2)
    assert.match(extra.stderr, /不接受额外参数/)
    const badAlias = spawnSync(process.execPath, [updateCli, '--force'], { cwd: dir, encoding: 'utf8' })
    assert.equal(badAlias.status, 2)
    assert.equal(badAlias.stderr.trim(), 'usage: easydsh-update [--version]')
    const noProfile = spawnSync(process.execPath, [cli, 'update'], { cwd: dir, encoding: 'utf8', env: {} })
    assert.equal(noProfile.status, 1)
    assert.match(noProfile.stderr, /请在 dsh plugin 环境中运行/)
  })
})

test('easydsh install wraps pnpm add with the GitHub package path and reports the installed version', async () => {
  await withProfile({ installed: false }, async ({ dir }) => {
    const { file, argsFile } = await writeFakePnpm(dir)
    const result = runScript(cli, ['install'], { dir, pnpm: file, env: { FAKE_ARGS_FILE: argsFile, FAKE_TARGET_VERSION: '0.8.0' } })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /EasyDSH 已安装：0\.8\.0/)
    assert.equal(await installedVersion(dir), '0.8.0')
    assert.deepEqual(await recordedArgs(argsFile), [['add', installSpec]])
  })
})

test('easydsh and easydsh-update wrap pnpm update and report upgraded, unchanged and failed results', async () => {
  await withProfile({ version: '0.7.0' }, async ({ dir }) => {
    const { file, argsFile } = await writeFakePnpm(dir)
    const upgraded = runScript(cli, ['update'], { dir, pnpm: file, env: { FAKE_ARGS_FILE: argsFile, FAKE_TARGET_VERSION: '0.8.0' } })
    assert.equal(upgraded.status, 0, upgraded.stderr)
    assert.match(upgraded.stdout, /EasyDSH 已更新：0\.7\.0 → 0\.8\.0/)
    assert.equal(await installedVersion(dir), '0.8.0')

    const unchanged = runScript(cli, ['update'], { dir, pnpm: file, env: { FAKE_ARGS_FILE: argsFile, FAKE_TARGET_VERSION: '0.8.0' } })
    assert.equal(unchanged.status, 0, unchanged.stderr)
    assert.match(unchanged.stdout, /EasyDSH 版本未变化：0\.8\.0/)

    const viaAlias = runScript(updateCli, [], { dir, pnpm: file, env: { FAKE_ARGS_FILE: argsFile, FAKE_TARGET_VERSION: '0.9.0' } })
    assert.equal(viaAlias.status, 0, viaAlias.stderr)
    assert.match(viaAlias.stdout, /EasyDSH 已更新：0\.8\.0 → 0\.9\.0/)
    assert.equal(await installedVersion(dir), '0.9.0')

    const failed = runScript(cli, ['update'], { dir, pnpm: file, env: { FAKE_ARGS_FILE: argsFile, FAKE_MODE: 'fail' } })
    assert.equal(failed.status, 3)
    assert.doesNotMatch(failed.stdout, /EasyDSH (?:版本未变化|已更新|已安装|已卸载)/)

    const aliasFailed = runScript(updateCli, [], { dir, pnpm: file, env: { FAKE_ARGS_FILE: argsFile, FAKE_MODE: 'fail' } })
    assert.equal(aliasFailed.status, 3)
    assert.doesNotMatch(aliasFailed.stdout, /EasyDSH (?:版本未变化|已更新|已安装|已卸载)/)

    assert.deepEqual(await recordedArgs(argsFile), [['update', 'easydsh'], ['update', 'easydsh'], ['update', 'easydsh'], ['update', 'easydsh'], ['update', 'easydsh']])
  })
})

test('easydsh uninstall wraps pnpm remove and confirms removal from the profile', async () => {
  await withProfile({ version: '0.8.0' }, async ({ dir }) => {
    const { file, argsFile } = await writeFakePnpm(dir)
    const result = runScript(cli, ['uninstall'], { dir, pnpm: file, env: { FAKE_ARGS_FILE: argsFile } })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /EasyDSH 已卸载：0\.8\.0/)
    assert.equal(existsSync(join(dir, 'node_modules', 'easydsh')), false)
    assert.deepEqual(await recordedArgs(argsFile), [['remove', 'easydsh']])
    const versionAfter = spawnSync(process.execPath, [cli, '--version'], { cwd: dir, encoding: 'utf8' })
    assert.equal(versionAfter.stdout.trim(), '未知')
  })
})
