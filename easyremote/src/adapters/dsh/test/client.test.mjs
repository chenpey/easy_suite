import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const SOURCE = new URL('../src/client.js', import.meta.url)
const CONFIG_URL = 'easy-remote/api/config'
const PROVISION_URL = 'easy-remote/api/provision'

function createElement(type, props, ...children) {
  const nextProps = { ...(props ?? {}) }
  if (children.length === 1) nextProps.children = children[0]
  else if (children.length > 1) nextProps.children = children
  return { type, props: nextProps }
}

function stubReact() {
  return {
    createElement,
    useCallback: (fn) => fn,
    useEffect() {},
    useRef: (value) => ({ current: value }),
    useState: (value) => [value, () => {}],
  }
}

async function loadClient(React = stubReact(), fetch) {
  const source = await readFile(SOURCE, 'utf8')
  let definition
  const context = {
    window: { __ModuleLoader__: { load(input) { definition = input } } },
    console,
    URL,
    ...(fetch === undefined ? {} : { fetch }),
  }
  vm.runInNewContext(source, context, { filename: 'src/client.js' })
  assert.ok(definition, 'client registers through window.__ModuleLoader__')
  assert.equal(definition.id, 'dsh-easy-remote')
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react')
    return React
  })
  return { plugin, source }
}

function findElement(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  if (typeof node.type === 'function') {
    return findElement(node.type(node.props), predicate)
  }
  const children = node.props?.children
  if (Array.isArray(children)) {
    for (const child of children) {
      const found = findElement(child, predicate)
      if (found !== undefined) return found
    }
  } else {
    return findElement(children, predicate)
  }
  return undefined
}

function serverState({
  enabled = false,
  publicHostname = 'dsh.example.com',
  teamDomain = '',
  audience = '',
  apiTokenConfigured = false,
  hostTrusted = false,
  tokenSource = null,
  tunnelMode = 'token',
} = {}) {
  return {
    ok: true,
    config: {
      enabled,
      publicHostname,
      teamDomain,
      audience,
      allowedIdentities: [],
      tunnelMode,
      tunnelId: '',
      credentialsFile: '',
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    },
    canSave: true,
    tokenConfigured: false,
    tokenSource,
    hostTrusted,
    viaCloudflare: false,
    apiTokenConfigured,
    apiTokenSource: apiTokenConfigured ? 'stored' : null,
    localOrigin: 'http://127.0.0.1:3080',
  }
}

async function mountSettings(server, options = {}) {
  let component
  let latestTree
  const fetchCalls = []
  const slots = []
  let hookIndex = 0
  let dirty = false
  let pendingEffects = []

  const React = {
    createElement,
    useCallback(fn, deps = []) {
      const index = hookIndex++
      const slot = slots[index]
      if (slot?.kind === 'callback' && slot.deps.length === deps.length
        && deps.every((value, i) => Object.is(value, slot.deps[i]))) {
        return slot.fn
      }
      slots[index] = { kind: 'callback', fn, deps }
      return fn
    },
    useEffect(effect, deps) {
      const index = hookIndex++
      const slot = slots[index]
      if (slot?.kind === 'effect' && deps !== undefined && slot.deps !== undefined
        && slot.deps.length === deps.length && deps.every((value, i) => Object.is(value, slot.deps[i]))) {
        return
      }
      slots[index] = { kind: 'effect', deps }
      pendingEffects.push(effect)
    },
    useRef(initial) {
      const index = hookIndex++
      if (slots[index] === undefined) slots[index] = { kind: 'ref', current: initial }
      return slots[index]
    },
    useState(initial) {
      const index = hookIndex++
      if (slots[index] === undefined) slots[index] = { kind: 'state', value: initial }
      const slot = slots[index]
      return [slot.value, (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (!Object.is(value, slot.value)) {
          slot.value = value
          dirty = true
        }
      }]
    },
  }

  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    fetchCalls.push({ url, method, body })
    if (method === 'GET' && url === CONFIG_URL) {
      if (options.getResponse !== undefined) return options.getResponse()
      return { ok: true, status: 200, async json() { return options.getServer?.() ?? server } }
    }
    if (options.postResponse !== undefined) return options.postResponse(url, init)
    return { ok: false, status: 400, async json() { return { ok: false, error: 'test stop' } } }
  }

  const { plugin } = await loadClient(React, fetchImpl)
  plugin.apply({
    effect(callback) { callback() },
    locale: { register() {} },
    slots: {
      inject(_name, callback) { callback() },
      register(_options, render) {
        component = render
        return () => {}
      },
    },
  })
  assert.equal(typeof component, 'function')

  async function settle() {
    for (let pass = 0; pass < 30; pass += 1) {
      hookIndex = 0
      dirty = false
      pendingEffects = []
      latestTree = component({ view: 'page', t: (key) => key })
      for (const effect of pendingEffects) effect()
      await new Promise((resolve) => setTimeout(resolve, 0))
      await Promise.resolve()
      if (!dirty) return latestTree
    }
    throw new Error('settings page did not settle')
  }

  const input = (id) => findElement(latestTree, (node) => node.type === 'input' && node.props.id === id)
  const changeText = async (id, value) => {
    const node = input(id)
    assert.ok(node, `missing input ${id}`)
    node.props.onChange({ target: { value } })
    await settle()
  }
  const setEnabled = async (checked) => {
    const node = input('cfr-enabled')
    assert.ok(node, 'missing enabled checkbox')
    node.props.onChange({ target: { checked } })
    await settle()
  }
  const clickSave = async () => {
    const button = findElement(latestTree, (node) => node.type === 'button' && node.props.children === 'save')
    assert.ok(button, 'the settings page renders a save button')
    button.props.onClick()
    await settle()
    return fetchCalls.filter((call) => call.method === 'POST')
  }
  const clickProvision = async () => {
    const button = findElement(latestTree, (node) => node.type === 'button' && node.props.children === 'provision')
    assert.ok(button, 'the settings page renders a provision button')
    button.props.onClick()
    await settle()
    return fetchCalls.filter((call) => call.method === 'POST')
  }

  await settle()
  return { get tree() { return latestTree }, fetchCalls, changeText, setEnabled, clickSave, clickProvision, settle }
}

test('client inline zh/en dictionaries stay key-for-key aligned', async () => {
  const { plugin, source } = await loadClient()
  let dictionaries
  plugin.apply({
    effect(callback) { callback() },
    locale: {
      register(namespace, value) {
        assert.equal(namespace, 'easyRemote')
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
  assert.equal(
    dictionaries.zh.clearTokenEnabled,
    '当前已启用 token 模式。请先取消勾选「启用远程访问」并保存，再清除已保存的 Token；清除本身不会修改其它配置。',
  )
  assert.equal(
    dictionaries.en.clearTokenEnabled,
    'Remote access is enabled in token mode. Uncheck "Enable remote access", save, then clear the saved token. Clearing the token itself does not change other settings.',
  )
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

test('save on an enabled but not-yet-configured page runs one-click setup instead of failing hidden team-domain validation', async () => {
  const page = await mountSettings(serverState())
  await page.setEnabled(true)
  await page.changeText('cfr-api-token', ['ui', 'token'].join('-'))
  const calls = await page.clickSave()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, PROVISION_URL)
  assert.equal(calls[0].body.apiToken, 'ui-token')
  assert.equal(calls[0].body.config.enabled, true)
})

test('the save button has an explanation that one-click setup already saved the settings', async () => {
  const page = await mountSettings(serverState())
  const hint = findElement(page.tree, (node) => node.props?.id === 'cfr-save-hint')
  assert.ok(hint, 'the settings page renders the save hint')
  assert.equal(hint.props.children, 'saveHint')
  const saveButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'save')
  assert.ok(saveButton, 'the settings page renders a save button')
  assert.equal(saveButton.props['aria-describedby'], 'cfr-save-hint')
})

test('save with an empty token stays local and explains that an API token is needed', async () => {
  const page = await mountSettings(serverState())
  await page.setEnabled(true)
  const calls = await page.clickSave()
  assert.equal(calls.length, 0)
  const alert = findElement(page.tree, (node) => node.props?.role === 'alert')
  assert.ok(alert, 'the page renders the missing-token alert')
  assert.equal(alert.props.children, 'apiTokenNeeded')
})

test('save does not trigger Cloudflare provisioning while remote access is disabled', async () => {
  const page = await mountSettings(serverState({ enabled: false, teamDomain: '', audience: '' }))
  const calls = await page.clickSave()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, CONFIG_URL)
  assert.equal(calls[0].body.config.enabled, false)
})

test('save still uses the normal config endpoint for an already configured hostname', async () => {
  const page = await mountSettings(serverState({
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
  }))
  const calls = await page.clickSave()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, CONFIG_URL)
  assert.equal(calls[0].body.config.teamDomain, 'https://team.cloudflareaccess.com')
})

test('equivalent hostname spellings, case and scheme or trailing slash do not trigger provisioning', async () => {
  for (const equivalent of [
    '  https://DSH.Example.com/  ',
    'DSH.EXAMPLE.COM',
    'https://dsh.example.com/',
    'http://dsh.example.com',
    '  dsh.example.com  ',
  ]) {
    const page = await mountSettings(serverState({
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
    }))
    await page.changeText('cfr-public-hostname', equivalent)
    const calls = await page.clickSave()
    assert.equal(calls.length, 1, equivalent)
    assert.equal(calls[0].url, CONFIG_URL, equivalent)
    assert.equal(calls[0].body.config.publicHostname, equivalent.trim(), equivalent)
  }
})

test('invalid hostname forms are not normalized into a trusted or unchanged hostname', async () => {
  for (const invalid of [
    'dsh.example.com.',
    'dsh.example.com/',
    'https://dsh.example.com/foo',
    'https://dsh.example.com//',
    'https://dsh.example.com/?a=1',
    'https://dsh.example.com/#x',
    'https://dsh.example.com:443',
  ]) {
    const page = await mountSettings(serverState({
      enabled: true,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      hostTrusted: true,
      apiTokenConfigured: true,
    }))
    await page.changeText('cfr-public-hostname', invalid)
    const hint = findElement(page.tree, (node) => node.type === 'p' && node.props?.id === 'cfr-hostname-hint')
    assert.ok(hint, invalid)
    assert.match(String(hint.props.children), /hostAutoTrust/, invalid)
    assert.doesNotMatch(String(hint.props.children), /hostTrusted/, invalid)
    const calls = await page.clickSave()
    assert.equal(calls.length, 1, invalid)
    assert.equal(calls[0].url, PROVISION_URL, invalid)
  }
})

test('save with an already configured setup but a changed hostname runs one-click setup again', async () => {
  const page = await mountSettings(serverState({
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    apiTokenConfigured: true,
  }))
  await page.changeText('cfr-public-hostname', 'new.dsh.example.com')
  const calls = await page.clickSave()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, PROVISION_URL)
  assert.equal(calls[0].body.config.publicHostname, 'new.dsh.example.com')
})

function tokenClearButton(tree) {
  return findElement(tree, (node) => node.type === 'button' && node.props.children === 'clearToken')
}

test('clearing a stored tunnel token is disabled while the saved configuration enables token mode', async () => {
  const page = await mountSettings(serverState({
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    tokenSource: 'stored',
  }))
  const button = tokenClearButton(page.tree)
  assert.ok(button, 'the page renders the tunnel-token clear button')
  assert.equal(button.props.disabled, true)
  const hintId = button.props['aria-describedby']
  assert.ok(hintId, 'the disabled clear button has an associated explanation')
  const hint = findElement(page.tree, (node) => node.props?.id === hintId)
  assert.ok(hint, 'the explanation referenced by the clear button is rendered')
  assert.equal(hint.props.children, 'clearTokenEnabled')
  assert.equal(button.props.title, 'clearTokenEnabled')

  button.props.onClick()
  await page.settle()
  assert.equal(page.fetchCalls.filter((call) => call.method === 'POST').length, 0)

  await page.changeText('cfr-public-hostname', 'other.dsh.example.com')
  const dirtyButton = tokenClearButton(page.tree)
  assert.equal(dirtyButton.props.disabled, true)
  const dirtyHint = findElement(page.tree, (node) => node.props?.id === dirtyButton.props['aria-describedby'])
  assert.equal(dirtyHint.props.children, 'clearTokenDirty')
  assert.equal(dirtyButton.props.title, 'clearTokenDirty')
})

test('clearing a stored tunnel token remains available when disabled or in local mode', async () => {
  for (const state of [
    serverState({ enabled: false, tunnelMode: 'token', tokenSource: 'stored' }),
    serverState({
      enabled: true,
      tunnelMode: 'local',
      tokenSource: 'stored',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
    }),
  ]) {
    const page = await mountSettings(state)
    const button = tokenClearButton(page.tree)
    assert.ok(button)
    assert.equal(button.props.disabled, false)
    button.props.onClick()
    await page.settle()
    const posts = page.fetchCalls.filter((call) => call.method === 'POST')
    assert.equal(posts.length, 1)
    assert.equal(posts[0].url, CONFIG_URL)
    assert.equal(posts[0].body.clearTunnelToken, true)
    assert.equal(posts[0].body.config.enabled, state.config.enabled)
    assert.equal(posts[0].body.config.tunnelMode, state.config.tunnelMode)
  }
})

test('a partial auto-provision state-read failure shows server text, refreshes, and keeps the token input', async () => {
  const initial = serverState()
  const updated = serverState({
    enabled: true,
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    apiTokenConfigured: true,
    tokenSource: 'stored',
  })
  let provisioned = false
  const page = await mountSettings(initial, {
    getServer: () => provisioned ? updated : initial,
    postResponse: async (url) => {
      if (url === PROVISION_URL) {
        provisioned = true
        return {
          ok: false,
          status: 500,
          async json() {
            return {
              ok: false,
              code: 'state-read-failed',
              error: '远程访问配置已保存，但读取最新状态失败。请刷新页面确认已保存状态。',
              partial: true,
              partialDetails: ['state: describe failed'],
            }
          },
        }
      }
      return { ok: false, status: 400, async json() { return { ok: false, error: 'test stop' } } }
    },
  })
  await page.changeText('cfr-api-token', 'pasted-token')
  const posts = await page.clickProvision()
  assert.equal(posts.length, 1)
  assert.equal(posts[0].url, PROVISION_URL)
  assert.equal(posts[0].body.apiToken, 'pasted-token')
  const alert = findElement(page.tree, (node) => node.props?.role === 'alert')
  assert.ok(alert)
  assert.equal(
    alert.props.children,
    '远程访问配置已保存，但读取最新状态失败。请刷新页面确认已保存状态。 state: describe failed',
  )
  assert.equal(String(alert.props.children).includes('provisionFailed'), false)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET').length, 2, 'the client refreshes once after a partial provision')
  assert.equal(page.fetchCalls.filter((call) => call.method === 'POST' && call.url === PROVISION_URL).length, 1)
  const tokenInput = findElement(page.tree, (node) => node.type === 'input' && node.props.id === 'cfr-api-token')
  assert.equal(tokenInput.props.value, 'pasted-token')
})

test('a non-JSON config load falls back to one load-failed prefix', async () => {
  const page = await mountSettings(serverState(), {
    getResponse: async () => ({
      ok: false,
      status: 502,
      async json() { throw new SyntaxError('not json') },
    }),
  })
  const alert = findElement(page.tree, (node) => node.props?.role === 'alert')
  assert.ok(alert)
  assert.equal(alert.props.children, 'loadFailed: HTTP 502')
})

test('a non-JSON auto-provision failure falls back to one provision-failed prefix', async () => {
  const page = await mountSettings(serverState(), {
    postResponse: async () => ({
      ok: false,
      status: 502,
      async json() { throw new SyntaxError('not json') },
    }),
  })
  await page.clickProvision()
  const alert = findElement(page.tree, (node) => node.props?.role === 'alert')
  assert.ok(alert)
  assert.equal(alert.props.children, 'provisionFailed: HTTP 502')
})
