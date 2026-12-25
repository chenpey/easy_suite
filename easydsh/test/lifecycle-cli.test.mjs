import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const updateCli = fileURLToPath(new URL('../scripts/easydsh-update.mjs', import.meta.url))

async function withProfile({ installed = true, version = '0.8.0' } = {}, run) {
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
  const file = join(dir, 'pnpm-fake.mjs')
  const argsFile = join(dir, 'pnpm-args.log')
  await writeFile(file, [
    "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'",
    "const args = process.argv.slice(2)",
    "if (process.env.FAKE_ARGS_FILE) appendFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(args) + '\\n')",
    "if (process.env.FAKE_MODE === 'fail') process.exit(3)",
    "const pkg = 'node_modules/easydsh/package.json'",
    "if (args[0] === 'update' && process.env.FAKE_TARGET_VERSION && existsSync(pkg)) {",
    "  const data = JSON.parse(readFileSync(pkg, 'utf8'))",
    "  data.version = process.env.FAKE_TARGET_VERSION",
    "  writeFileSync(pkg, JSON.stringify(data))",
    "}",
    '',
  ].join('\n'))
  return { file, argsFile }
}

function runScript(cli, args, { dir, pnpm, env = {} }) {
  return spawnSync(process.execPath, [cli, ...args], {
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

test('easydsh-update rejects arguments and requires the dsh plugin environment', async () => {
  await withProfile({}, async ({ dir }) => {
    for (const args of [['--version'], ['--help'], ['update'], ['install', 'extra']]) {
      const result = spawnSync(process.execPath, [updateCli, ...args], { cwd: dir, encoding: 'utf8', env: {} })
      assert.equal(result.status, 2, args.join(' '))
      assert.equal(result.stderr.trim(), 'usage: easydsh-update')
      assert.equal(result.stdout, '')
    }
    const noProfile = spawnSync(process.execPath, [updateCli], { cwd: dir, encoding: 'utf8', env: {} })
    assert.equal(noProfile.status, 1)
    assert.equal(noProfile.stderr.trim(), 'easydsh: run through `dsh plugin`')
  })
})

test('easydsh-update rejects npm_execpath values that are not a pnpm JS entry', async () => {
  await withProfile({}, async ({ dir }) => {
    for (const pnpm of ['/usr/local/bin/pnpm', '/usr/bin/pnpm.cmd', '/usr/lib/node_modules/npm/bin/npm-cli.js']) {
      const result = spawnSync(process.execPath, [updateCli], { cwd: dir, encoding: 'utf8', env: { npm_execpath: pnpm } })
      assert.equal(result.status, 1, pnpm)
      assert.match(result.stderr, /npm_execpath 不是 pnpm 的 JS 入口/)
      assert.equal(result.stdout, '')
    }
  })
})

test('easydsh-update wraps pnpm update and reports upgraded, unchanged, missing and failed results', async () => {
  await withProfile({ version: '0.8.0' }, async ({ dir }) => {
    const { file, argsFile } = await writeFakePnpm(dir)
    const upgraded = runScript(updateCli, [], { dir, pnpm: file, env: { FAKE_ARGS_FILE: argsFile, FAKE_TARGET_VERSION: '0.9.0' } })
    assert.equal(upgraded.status, 0, upgraded.stderr)
    assert.match(upgraded.stdout, /EasyDSH 已更新：0\.8\.0 → 0\.9\.0/)
    assert.equal(await installedVersion(dir), '0.9.0')

    const unchanged = runScript(updateCli, [], { dir, pnpm: file, env: { FAKE_ARGS_FILE: argsFile, FAKE_TARGET_VERSION: '0.9.0' } })
    assert.equal(unchanged.status, 0, unchanged.stderr)
    assert.match(unchanged.stdout, /EasyDSH 版本未变化：0\.9\.0/)

    const failed = runScript(updateCli, [], { dir, pnpm: file, env: { FAKE_ARGS_FILE: argsFile, FAKE_MODE: 'fail' } })
    assert.equal(failed.status, 3)
    assert.doesNotMatch(failed.stdout, /EasyDSH (?:版本未变化|已更新|已安装|已卸载)/)
    assert.deepEqual(await recordedArgs(argsFile), [['update', 'easydsh'], ['update', 'easydsh'], ['update', 'easydsh']])
  })

  await withProfile({ installed: false }, async ({ dir }) => {
    const { file, argsFile } = await writeFakePnpm(dir)
    const missing = runScript(updateCli, [], { dir, pnpm: file, env: { FAKE_ARGS_FILE: argsFile } })
    assert.equal(missing.status, 0, missing.stderr)
    assert.equal(missing.stdout.trim(), 'EasyDSH 未安装')
    assert.deepEqual(await recordedArgs(argsFile), [['update', 'easydsh']])
  })
})
