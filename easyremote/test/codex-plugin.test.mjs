import test from 'node:test'
import assert from 'node:assert/strict'
import { access, constants, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const marketRoot = join(repoRoot, 'src', 'adapters', 'codex')
const pluginRoot = join(marketRoot, 'plugins', 'easyremote')

test('Codex plugin marketplace and manifest conform to Agent Plugins spec', async () => {
  const pkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'))
  const market = JSON.parse(await readFile(join(marketRoot, '.agents', 'plugins', 'marketplace.json'), 'utf8'))
  assert.equal(market.name, 'easyremote')
  assert.equal(market.plugins.length, 1)
  assert.equal(market.plugins[0].source.source, 'local')
  assert.equal(market.plugins[0].source.path, './plugins/easyremote')

  const manifest = JSON.parse(await readFile(join(pluginRoot, 'plugin.json'), 'utf8'))
  assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json')
  assert.equal(manifest.name, 'easyremote')
  assert.equal(manifest.version, pkg.version)
  assert.equal(manifest.extensions['com.openai'].onboardingSkill, './skills/setup/SKILL.md')
  assert.equal(manifest.extensions['com.openai'].hooks, './hooks/hooks.json')

  const launcher = await readFile(join(pluginRoot, 'scripts', 'launcher.sh'), 'utf8')
  assert.ok(
    launcher.includes(`VERSION="\${EASYREMOTE_VERSION:-${pkg.version}}"`),
    'launcher.sh default version must match package.json for GitHub Release download tags',
  )

  const hooks = JSON.parse(await readFile(join(pluginRoot, 'hooks', 'hooks.json'), 'utf8'))
  assert.ok(Array.isArray(hooks.hooks.Stop))

  await access(join(pluginRoot, 'skills', 'setup', 'SKILL.md'), constants.R_OK)
  await access(join(pluginRoot, 'skills', 'remote', 'SKILL.md'), constants.R_OK)
  await access(join(pluginRoot, 'scripts', 'launcher.sh'), constants.X_OK)
  await access(join(pluginRoot, 'scripts', 'notify-hook.sh'), constants.X_OK)
})
