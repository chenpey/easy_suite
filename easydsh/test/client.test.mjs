import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const SOURCE = new URL('../src/client.js', import.meta.url)

async function loadClient() {
  const source = await readFile(SOURCE, 'utf8')
  let definition
  const React = {
    createElement() { return null },
    useCallback: (fn) => fn,
    useEffect() {},
    useRef: (value) => ({ current: value }),
    useState: (value) => [value, () => {}],
  }
  const context = {
    window: { __ModuleLoader__: { load(input) { definition = input } } },
    console,
  }
  vm.runInNewContext(source, context, { filename: 'src/client.js' })
  assert.ok(definition, 'client registers through window.__ModuleLoader__')
  assert.equal(definition.id, 'dsh-cloudflare-remote')
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react')
    return React
  })
  return { plugin, source }
}

test('client inline zh/en dictionaries stay key-for-key aligned', async () => {
  const { plugin, source } = await loadClient()
  let dictionaries
  plugin.apply({
    effect(callback) { callback() },
    locale: {
      register(namespace, value) {
        assert.equal(namespace, 'cloudflareRemote')
        dictionaries = value
      },
    },
    slots: {
      inject() {},
      register() { return () => {} },
    },
  })
  assert.ok(dictionaries)
  const zhKeys = Object.keys(dictionaries.zh).sort()
  const enKeys = Object.keys(dictionaries.en).sort()
  assert.deepEqual(zhKeys, enKeys)
  assert.ok(zhKeys.length > 0)
  assert.equal(source.includes('innerHTML'), false)
  assert.equal(source.includes('dangerouslySetInnerHTML'), false)
  for (const key of [
    'manualGuideLink',
    'advancedSummary',
    'teamDomain',
    'audience',
    'allowedIdentities',
    'tunnelMode',
    'tunnelToken',
    'tunnelId',
    'credentialsFile',
    'cloudflaredPath',
    'clockSkewSeconds',
  ]) {
    assert.equal(Object.hasOwn(dictionaries.zh, key), false, `${key} is no longer exposed`)
    assert.equal(Object.hasOwn(dictionaries.en, key), false, `${key} is no longer exposed`)
  }
  assert.equal(source.includes('GUIDE_URL'), false)
  assert.ok(source.includes("id: 'cfr-public-hostname'"))
  assert.ok(source.includes("id: 'cfr-api-token'"))
  assert.ok(source.includes("id: 'cfr-enabled'"))
  for (const id of ['cfr-team-domain', 'cfr-audience', 'cfr-tunnel-token', 'cfr-identities', 'cfr-tunnel-mode', 'cfr-cloudflared-path', 'cfr-clock-skew']) {
    assert.equal(source.includes(id), false, `${id} is no longer rendered`)
  }
})
