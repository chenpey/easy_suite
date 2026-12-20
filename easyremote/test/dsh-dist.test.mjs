import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

test('DSH adapter dist matches a fresh build of src', (t) => {
  const esbuildPath = join(repoRoot, 'src', 'adapters', 'dsh', 'node_modules', 'esbuild')
  if (!existsSync(esbuildPath)) {
    t.skip('DSH devDependencies missing; run npm install in src/adapters/dsh to enable the dist freshness check')
    return
  }
  const result = spawnSync(process.execPath, [join('src', 'adapters', 'dsh', 'scripts', 'check-dist.mjs')], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, [
    'dist is out of date with src; run npm run build:dsh',
    result.stdout?.trim(),
    result.stderr?.trim(),
  ].filter(Boolean).join('\n'))
})
