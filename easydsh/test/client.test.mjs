import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
const SOURCE = new URL('../src/client.js', import.meta.url)
const CONFIG_URL = 'easydsh/api/config'
const PROVISION_URL = 'easydsh/api/provision'
const CLEANUP_URL = 'easydsh/api/cleanup'
function createElement(type, props, ...children) {
  const nextProps = { ...(props ?? {}) }
  if (children.length === 1) nextProps.children = children[0]
  else if (children.length > 1) nextProps.children = children
  return { type, props: nextProps }
}
function stubReact() {
  return { createElement, useCallback: (fn) => fn, useEffect() {}, useRef: (value) => ({ current: value }), useState: (value) => [value, () => {}] }
}
async function loadClient(React = stubReact(), fetch, globals = {}) {
  const source = await readFile(SOURCE, 'utf8')
  let definition
  const context = {
    window: { __ModuleLoader__: { load(input) { definition = input } }, ...(globals.window ?? {}) },
    console,
    URL,
    AbortController: globals.AbortController ?? AbortController,
    ...(fetch === undefined ? {} : { fetch }),
  }
  vm.runInNewContext(source, context, { filename: 'src/client.js' })
  assert.ok(definition, 'client registers through window.__ModuleLoader__'); assert.equal(definition.id, 'easydsh')
  const plugin = definition.factory((name) => { assert.equal(name, 'react') ; return React })
  assert.deepEqual([...plugin.inject], ['slots', 'locale'])
  return { plugin, source }
}
function findElement(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  if (typeof node.type === 'function') return findElement(node.type(node.props), predicate)
  const children = node.props?.children
  if (Array.isArray(children)) {
    for (const child of children) { const found = findElement(child, predicate) ; if (found !== undefined) return found }
  } else {
    return findElement(children, predicate)
  }
  return undefined
}
function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
function jsonResponse(data, status = 200) { return { ok: status >= 200 && status < 300, status, async json() { return data } } }
function nonJsonResponse(status = 502) { return { ok: false, status, async json() { throw new SyntaxError('not json') } } }
function serverState({ enabled = false, publicHostname = 'dsh.example.com', teamDomain = '', audience = '', apiTokenConfigured = false, hostTrusted = false, tokenSource = null, tunnelMode = 'token', canSave = true } = {}) {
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
    canSave,
    tokenConfigured: false,
    tokenSource,
    hostTrusted,
    viaCloudflare: false,
    apiTokenConfigured,
    apiTokenSource: apiTokenConfigured ? 'stored' : null,
    localOrigin: 'http://127.0.0.1:3080',
  }
}
function deleteCheckbox(page) {
  return findElement(page.tree, (node) => node.type === 'input' && node.props.id === 'cfr-delete-cloudflare')
}
function tokenInput(page) { return findElement(page.tree, (node) => node.type === 'input' && node.props.id === 'cfr-api-token') }
function hostnameInput(page) { return findElement(page.tree, (node) => node.type === 'input' && node.props.id === 'cfr-public-hostname') }
function noticeOf(page) {
  return findElement(page.tree, (node) => node.type === 'p' && String(node.props?.className ?? '').includes('cfr-notice'))
}
async function mountSettings(server, options = {}) {
  let component
  let latestTree
  let dictionaries
  const fetchCalls = []
  const confirmCalls = []
  const slots = []
  let hookIndex = 0
  let dirty = false
  let pendingEffects = []
  let currentView = 'page'
  let unmounted = false
  const timers = new Map()
  let timerSeq = 0
  const React = {
    createElement,
    useCallback(fn, deps = []) {
      const index = hookIndex++
      const slot = slots[index]
      if (slot?.kind === 'callback' && sameDeps(slot.deps, deps)) return slot.fn
      slots[index] = { kind: 'callback', fn, deps }
      return fn
    },
    useEffect(effect, deps) {
      const index = hookIndex++
      const slot = slots[index]
      if (slot?.kind === 'effect' && sameDeps(slot.deps, deps)) return
      const previousCleanup = slot?.kind === 'effect' ? slot.cleanup : undefined
      const nextSlot = { kind: 'effect', deps, cleanup: undefined }
      slots[index] = nextSlot
      pendingEffects.push({ slot: nextSlot, effect, previousCleanup })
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
        if (!Object.is(value, slot.value)) { slot.value = value ; dirty = true }
      }]
    },
  }
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    fetchCalls.push({ url, method, body, signal: init.signal })
    if (method === 'GET' && url === CONFIG_URL) {
      if (options.getResponse !== undefined) return options.getResponse(url, init)
      return jsonResponse(options.getServer?.() ?? server)
    }
    if (options.postResponse !== undefined) return options.postResponse(url, init)
    return jsonResponse({ ok: false, error: 'test stop' }, 400)
  }
  const { plugin } = await loadClient(React, fetchImpl, {
    window: {
      ...(options.noConfirm === true ? {} : {
        confirm: (message) => { confirmCalls.push(message); return options.confirm === undefined ? true : options.confirm(message) },
      }),
      setTimeout: (fn, ms) => {
        timerSeq += 1
        timers.set(timerSeq, { fn, ms })
        return timerSeq
      },
      clearTimeout: (id) => { timers.delete(id) },
    },
    AbortController: options.AbortController,
  })
  plugin.apply({
    effect(callback) { callback() },
    locale: {
      register(namespace, value) {
        assert.equal(namespace, 'easydsh')
        dictionaries = value
      },
    },
    slots: {
      inject(name, callback) {
        assert.equal(name, 'plugins.row.config')
        callback()
      },
      register(slotOptions, render) {
        assert.deepEqual({ ...slotOptions }, {
          name: 'plugins.row.config',
          key: 'easydsh#easydsh',
          locale: 'easydsh',
        })
        component = render
        return () => {}
      },
    },
  })
  assert.equal(typeof component, 'function')
  const translate = (key) => {
    if (options.useDictionary) { const language = options.locale === 'en' ? 'en' : 'zh' ; return dictionaries?.[language]?.[key] ?? key }
    return options.t === undefined ? key : options.t(key)
  }
  function runEffects() {
    const queue = pendingEffects
    pendingEffects = []
    for (const entry of queue) {
      if (typeof entry.previousCleanup === 'function') entry.previousCleanup()
      if (unmounted) continue
      const cleanup = entry.effect()
      if (typeof cleanup === 'function') entry.slot.cleanup = cleanup
    }
  }
  async function settle() {
    if (unmounted) return latestTree
    for (let pass = 0; pass < 50; pass += 1) {
      hookIndex = 0
      dirty = false
      pendingEffects = []
      latestTree = component({ view: currentView, t: translate })
      runEffects()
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
  const buttonByText = (text) => findElement(latestTree, (node) => node.type === 'button' && (node.props.children === text || node.props.children === translate(text)))
  const clickButton = async (text) => {
    const button = buttonByText(text)
    assert.ok(button, `the settings page renders a ${text} button`)
    button.props.onClick()
    await settle()
    return fetchCalls.filter((call) => call.method === 'POST')
  }
  const clickSave = () => clickButton('save')
  const clickProvision = () => clickButton('provision')
  const clickCleanup = () => clickButton('cleanup')
  const toggleDeleteCloudflare = async (checked) => {
    const node = input('cfr-delete-cloudflare')
    assert.ok(node, 'missing delete checkbox')
    node.props.onChange({ target: { checked } })
    await settle()
  }
  const setView = async (view) => { currentView = view ; await settle() }
  const unmount = () => {
    unmounted = true
    for (const slot of slots) {
      if (slot?.kind === 'effect' && typeof slot.cleanup === 'function') { const cleanup = slot.cleanup ; slot.cleanup = undefined ; cleanup() }
    }
  }
  const pendingTimers = () => [...timers.entries()].map(([id, timer]) => ({ id, ms: timer.ms }))
  async function fireTimer(id) {
    const timer = timers.get(id)
    assert.ok(timer, `missing timer ${id}`)
    timers.delete(id)
    timer.fn()
    await settle()
  }
  await settle()
  return { get tree() { return latestTree }, get dictionaries() { return dictionaries }, fetchCalls, confirmCalls, changeText, setEnabled, clickSave, clickProvision, clickCleanup, toggleDeleteCloudflare, setView, unmount, settle, pendingTimers, fireTimer }
}

function sameDeps(a, b) {
  return a !== undefined && b !== undefined && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
}

test('save runs one-click setup when enabled but unconfigured, and keeps normal saves local', async () => {
  const page = await mountSettings(serverState())
  await page.setEnabled(true)
  await page.changeText('cfr-api-token', ['ui', 'token'].join('-'))
  const calls = await page.clickSave()
  assert.equal(calls.length, 1); assert.equal(calls[0].url, PROVISION_URL); assert.equal(calls[0].body.apiToken, 'ui-token'); assert.equal(calls[0].body.config.enabled, true)
  const disabled = await mountSettings(serverState({ enabled: false, teamDomain: '', audience: '' }))
  const disabledCalls = await disabled.clickSave()
  assert.equal(disabledCalls.length, 1); assert.equal(disabledCalls[0].url, CONFIG_URL); assert.equal(disabledCalls[0].body.config.enabled, false)
  const configured = await mountSettings(serverState({
    enabled: true,
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
  }))
  const configuredCalls = await configured.clickSave()
  assert.equal(configuredCalls.length, 1); assert.equal(configuredCalls[0].url, CONFIG_URL); assert.equal(configuredCalls[0].body.config.teamDomain, 'https://team.cloudflareaccess.com')
})

test('equivalent hostname spellings stay local; changed or invalid hostnames re-provision', async () => {
  for (const equivalent of ['  https://DSH.Example.com/  ', 'DSH.EXAMPLE.COM', 'dsh.example.com']) {
    const page = await mountSettings(serverState({
      enabled: true,
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
    }))
    await page.changeText('cfr-public-hostname', equivalent)
    const calls = await page.clickSave()
    assert.equal(calls.length, 1, equivalent); assert.equal(calls[0].url, CONFIG_URL, equivalent); assert.equal(calls[0].body.config.publicHostname, equivalent.trim(), equivalent)
  }
  const changed = await mountSettings(serverState({
    enabled: true,
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    apiTokenConfigured: true,
  }))
  await changed.changeText('cfr-public-hostname', 'new.dsh.example.com')
  const changedCalls = await changed.clickSave()
  assert.equal(changedCalls[0].url, PROVISION_URL); assert.equal(changedCalls[0].body.config.publicHostname, 'new.dsh.example.com')
  for (const invalid of ['https://dsh.example.com/foo', 'https://dsh.example.com:443', 'dsh.example.com.']) {
    const page = await mountSettings(serverState({
      enabled: true,
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      hostTrusted: true,
      apiTokenConfigured: true,
    }))
    await page.changeText('cfr-public-hostname', invalid)
    const hint = findElement(page.tree, (node) => node.props?.id === 'cfr-hostname-hint')
    assert.match(String(hint?.props.children), /hostAutoTrust/, invalid); assert.doesNotMatch(String(hint?.props.children), /hostTrusted/, invalid)
    const calls = await page.clickSave()
    assert.equal(calls[0].url, PROVISION_URL, invalid)
  }
})

test('save with an empty token stays local and reports that an API token is needed', async () => {
  const page = await mountSettings(serverState())
  await page.setEnabled(true)
  const calls = await page.clickSave()
  assert.equal(calls.length, 0)
  const alert = findElement(page.tree, (node) => node.props?.role === 'alert')
  assert.ok(alert); assert.equal(alert.props.children, 'apiTokenNeeded')
})

test('clearing a stored tunnel token is disabled while enabled and available otherwise', async () => {
  const page = await mountSettings(serverState({
    enabled: true,
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    tokenSource: 'stored',
  }))
  const clearButton = () => findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'clearToken')
  let button = clearButton()
  assert.ok(button); assert.equal(button.props.disabled, true)
  const hint = findElement(page.tree, (node) => node.props?.id === button.props['aria-describedby'])
  assert.equal(hint.props.children, 'clearTokenEnabled')
  button.props.onClick()
  await page.settle()
  assert.equal(page.fetchCalls.filter((call) => call.method === 'POST').length, 0)
  await page.changeText('cfr-public-hostname', 'other.dsh.example.com')
  button = clearButton()
  assert.equal(button.props.disabled, true); assert.equal(findElement(page.tree, (node) => node.props?.id === button.props['aria-describedby']).props.children, 'clearTokenDirty')
  const state = serverState({ enabled: false, tokenSource: 'stored' })
  const local = await mountSettings(state)
  const clear = findElement(local.tree, (node) => node.type === 'button' && node.props.children === 'clearToken')
  assert.equal(clear.props.disabled, false)
  clear.props.onClick()
  await local.settle()
  const posts = local.fetchCalls.filter((call) => call.method === 'POST')
  assert.equal(posts.length, 1); assert.equal(posts[0].url, CONFIG_URL); assert.equal(posts[0].body.clearTunnelToken, true); assert.equal(posts[0].body.config.enabled, false)
})

test('a partial auto-provision state-read failure shows server text, refreshes, and keeps the token input', async () => {
  const initial = serverState()
  const updated = serverState({ enabled: true, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true, tokenSource: 'stored' })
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
  assert.equal(posts.length, 1); assert.equal(posts[0].body.apiToken, 'pasted-token')
  const alert = findElement(page.tree, (node) => node.props?.role === 'alert')
  assert.equal(alert.props.children, '远程访问配置已保存，但读取最新状态失败。请刷新页面确认已保存状态。 state: describe failed'); assert.equal(page.fetchCalls.filter((call) => call.method === 'GET').length, 2); assert.equal(tokenInput(page).props.value, 'pasted-token')
})

test('non-JSON config load and provision failures use fixed error prefixes', async () => {
  const load = await mountSettings(serverState(), { getResponse: async () => nonJsonResponse(502) })
  assert.equal(findElement(load.tree, (node) => node.props?.role === 'alert').props.children, 'loadFailed: HTTP 502')
  const provision = await mountSettings(serverState(), { postResponse: async () => nonJsonResponse(502) })
  await provision.clickProvision()
  assert.equal(findElement(provision.tree, (node) => node.props?.role === 'alert').props.children, 'provisionFailed: HTTP 502')
})

test('destructive cleanup is only offered for the clean saved target; edits clear it and paste token keeps it', async () => {
  const initial = serverState({
    enabled: true,
    publicHostname: 'https://DSH.Example.com/',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    apiTokenConfigured: true,
  })
  const cleaned = serverState({ enabled: false, publicHostname: 'https://DSH.Example.com/', apiTokenConfigured: false })
  const page = await mountSettings(initial, {
    useDictionary: true,
    locale: 'zh',
    postResponse: async (url) => {
      assert.equal(url, CLEANUP_URL)
      return jsonResponse({ ...cleaned, cleanup: { cloudResourcesDeleted: true, errors: [] } })
    },
  })
  const box = deleteCheckbox(page)
  assert.equal(box.props.disabled, false)
  await page.toggleDeleteCloudflare(true)
  assert.equal(deleteCheckbox(page).props.checked, true)
  await page.setEnabled(false)
  assert.equal(deleteCheckbox(page).props.checked, false); assert.equal(deleteCheckbox(page).props.disabled, true)
  const dirtyHint = findElement(page.tree, (node) => node.props?.id === 'cfr-delete-cloudflare-dirty')
  assert.ok(dirtyHint)
  await page.toggleDeleteCloudflare(true)
  assert.equal(deleteCheckbox(page).props.checked, false)
  await page.setEnabled(true)
  assert.equal(deleteCheckbox(page).props.disabled, false); assert.equal(deleteCheckbox(page).props.checked, false)
  await page.toggleDeleteCloudflare(true)
  await page.changeText('cfr-public-hostname', 'other.dsh.example.com')
  assert.equal(deleteCheckbox(page).props.checked, false); assert.equal(deleteCheckbox(page).props.disabled, true)
  await page.changeText('cfr-public-hostname', 'https://DSH.Example.com/')
  assert.equal(deleteCheckbox(page).props.disabled, false); assert.equal(deleteCheckbox(page).props.checked, false)
  await page.toggleDeleteCloudflare(true)
  await page.changeText('cfr-api-token', ' new-token ')
  assert.equal(deleteCheckbox(page).props.disabled, false); assert.equal(deleteCheckbox(page).props.checked, true)
  const posts = await page.clickCleanup()
  assert.equal(page.confirmCalls.length, 1); assert.ok(page.confirmCalls[0].includes('dsh.example.com')); assert.equal(page.confirmCalls[0].includes('https://'), false)
  const cleanupCalls = posts.filter((call) => call.url === CLEANUP_URL)
  assert.equal(cleanupCalls.length, 1); assert.equal(cleanupCalls[0].body.deleteCloudflareResources, true); assert.equal(cleanupCalls[0].body.hostname, 'dsh.example.com'); assert.equal(cleanupCalls[0].body.apiToken, 'new-token')
  assert.equal(tokenInput(page).props.value, ''); assert.equal(deleteCheckbox(page).props.checked, false); assert.equal(noticeOf(page).props.children, page.dictionaries.zh.cleanupDeleted)
  for (const bad of ['', 'bad host', 'https://dsh.example.com/path']) {
    const invalid = await mountSettings(serverState({ enabled: false, publicHostname: bad }))
    assert.equal(deleteCheckbox(invalid).props.disabled, true, bad)
    await invalid.toggleDeleteCloudflare(true)
    assert.equal(deleteCheckbox(invalid).props.checked, false, bad)
  }
})

test('local non-destructive cleanup runs on a dirty form and never carries deletion fields', async () => {
  const initial = serverState({
    enabled: true,
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    apiTokenConfigured: true,
  })
  const after = serverState({ enabled: false })
  const page = await mountSettings(initial, { useDictionary: true, locale: 'zh', postResponse: async () => jsonResponse(after), })
  await page.changeText('cfr-public-hostname', 'unsaved.example.com')
  assert.equal(deleteCheckbox(page).props.disabled, true)
  const posts = await page.clickCleanup()
  const cleanupCalls = posts.filter((call) => call.url === CLEANUP_URL)
  assert.equal(cleanupCalls.length, 1); assert.equal(cleanupCalls[0].body.deleteCloudflareResources, false); assert.equal(Object.hasOwn(cleanupCalls[0].body, 'hostname'), false); assert.equal(Object.hasOwn(cleanupCalls[0].body, 'apiToken'), false)
  assert.equal(page.confirmCalls.length, 1); assert.equal(page.confirmCalls[0], page.dictionaries.zh.cleanupConfirm); assert.equal(page.confirmCalls[0].includes('unsaved.example.com'), false)
})

test('partial destructive cleanup notice explains the stored API Token is kept for retry', async () => {
  const initial = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const cleaned = serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: true })
  const page = await mountSettings(initial, {
    useDictionary: true,
    locale: 'zh',
    postResponse: async (url) => {
      assert.equal(url, CLEANUP_URL)
      return jsonResponse({ ...cleaned, cleanup: { cloudResourcesDeleted: false, errors: ['DNS 删除失败'] } })
    },
  })
  await page.toggleDeleteCloudflare(true)
  await page.clickCleanup()
  const notice = noticeOf(page)
  assert.equal(notice.props.children, `${page.dictionaries.zh.cleanupPartialDelete} DNS 删除失败`)
  assert.match(page.dictionaries.zh.cleanupPartialDelete, /清除 Tunnel Token/)
  assert.match(page.dictionaries.zh.cleanupPartialDelete, /Cloudflare API Token 由服务端保留以便重试/)
  assert.match(page.dictionaries.zh.cleanupPartialDelete, /仍保留在输入框中/)
  assert.match(page.dictionaries.en.cleanupPartialDelete, /Tunnel Token is cleared/)
  assert.match(page.dictionaries.en.cleanupPartialDelete, /stored Cloudflare API Token is kept by the server for retry/)
  assert.match(page.dictionaries.en.cleanupPartialDelete, /stays in the input/)
  assert.equal(deleteCheckbox(page).props.checked, true)
})

test('destructive cleanup is re-validated before confirm after a partial provision refresh', async () => {
  const initial = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const brokenTarget = serverState({ enabled: false, publicHostname: '', apiTokenConfigured: true })
  let getCount = 0
  const page = await mountSettings(initial, {
    getResponse: () => jsonResponse(++getCount === 1 ? initial : brokenTarget),
    postResponse: async (url) => {
      if (url === PROVISION_URL) return jsonResponse({ ok: false, error: 'partial boom', partial: true, partialDetails: ['detail'] }, 500)
      if (url === CLEANUP_URL) return jsonResponse({ ...brokenTarget, cleanup: { cloudResourcesDeleted: false, errors: [] } })
      return jsonResponse({ ok: false, error: 'stop' }, 400)
    },
  })
  await page.changeText('cfr-api-token', 'tok')
  await page.toggleDeleteCloudflare(true)
  assert.equal(deleteCheckbox(page).props.checked, true)
  await page.clickProvision()
  const box = deleteCheckbox(page)
  assert.equal(box.props.checked, false); assert.equal(box.props.disabled, true)
  const beforeConfirm = page.confirmCalls.length
  const posts = await page.clickCleanup()
  const cleanupCalls = posts.filter((call) => call.url === CLEANUP_URL)
  assert.deepEqual(cleanupCalls[0].body, { deleteCloudflareResources: false }); assert.equal(page.confirmCalls.length, beforeConfirm + 1); assert.equal(page.confirmCalls.at(-1), 'cleanupConfirm'); assert.equal(tokenInput(page).props.value, '')
  assert.equal(deleteCheckbox(page).props.checked, false); assert.equal(noticeOf(page).props.children, 'cleanupDone')
})

test('overlapping config loads only apply the latest ticket and late old success or failure is ignored', async () => {
  const serverA = serverState({ enabled: false, publicHostname: 'a.example.com' })
  const serverB = serverState({ enabled: false, publicHostname: 'b.example.com', apiTokenConfigured: true })
  const first = deferred()
  const second = deferred()
  let getCount = 0
  const page = await mountSettings(serverA, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return first.promise
      if (getCount === 2) return second.promise
      throw new Error('unexpected GET')
    },
  })
  const firstSignal = page.fetchCalls[0].signal
  await page.setView('summary')
  assert.equal(firstSignal.aborted, true)
  await page.setView('page')
  const gets = page.fetchCalls.filter((call) => call.method === 'GET')
  assert.equal(gets.length, 2)
  second.resolve(jsonResponse(serverB))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com')
  await page.changeText('cfr-api-token', 'keep-token')
  await page.toggleDeleteCloudflare(true)
  first.resolve(jsonResponse({ ...serverA, config: { ...serverA.config, publicHostname: 'stale.example.com' } }))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com'); assert.equal(tokenInput(page).props.value, 'keep-token'); assert.equal(deleteCheckbox(page).props.checked, true); assert.equal(noticeOf(page), undefined)
  const failFirst = deferred()
  const failSecond = deferred()
  let failGets = 0
  const failing = await mountSettings(serverA, {
    getResponse: () => {
      failGets += 1
      if (failGets === 1) return failFirst.promise
      if (failGets === 2) return failSecond.promise
      throw new Error('unexpected GET')
    },
  })
  await failing.setView('summary')
  await failing.setView('page')
  failSecond.resolve(jsonResponse(serverB))
  await failing.settle()
  await failing.changeText('cfr-api-token', 'keep-token')
  await failing.toggleDeleteCloudflare(true)
  failFirst.resolve(jsonResponse({ ok: false, error: 'old failure' }, 500))
  await failing.settle()
  assert.equal(hostnameInput(failing).props.value, 'b.example.com'); assert.equal(tokenInput(failing).props.value, 'keep-token'); assert.equal(deleteCheckbox(failing).props.checked, true); assert.equal(findElement(failing.tree, (node) => node.props?.role === 'alert'), undefined)
})

test('retry after a failed load only allows the newest attempt to succeed', async () => {
  const serverA = serverState({ enabled: false, publicHostname: 'a.example.com' })
  const serverB = serverState({ enabled: false, publicHostname: 'b.example.com' })
  const serverC = serverState({ enabled: false, publicHostname: 'c.example.com' })
  const retryA = deferred()
  const retryB = deferred()
  let getCount = 0
  const page = await mountSettings(serverA, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return jsonResponse({ ok: false, error: 'first boom' }, 500)
      if (getCount === 2) return retryA.promise
      if (getCount === 3) return retryB.promise
      throw new Error('unexpected GET')
    },
  })
  assert.equal(noticeOf(page).props.children, 'loadFailed: first boom')
  const retryButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'retry')
  retryButton.props.onClick()
  retryButton.props.onClick()
  await page.settle()
  const gets = page.fetchCalls.filter((call) => call.method === 'GET')
  assert.equal(gets.length, 3); assert.equal(gets[1].signal.aborted, true); assert.equal(gets[2].signal.aborted, false)
  retryB.resolve(jsonResponse(serverC))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'c.example.com')
  await page.changeText('cfr-api-token', 'keep-token')
  retryA.resolve(jsonResponse(serverB))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'c.example.com'); assert.equal(tokenInput(page).props.value, 'keep-token')
})

test('partial provision refresh aborts the older GET, applies server state, and keeps token and delete selection', async () => {
  const initial = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const refreshed = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const stale = serverState({ enabled: false, publicHostname: 'stale.example.com' })
  const oldLoad = deferred()
  const refresh = deferred()
  let getCount = 0
  const page = await mountSettings(initial, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return jsonResponse(initial)
      if (getCount === 2) return oldLoad.promise
      if (getCount === 3) return refresh.promise
      throw new Error('unexpected GET')
    },
    postResponse: async () => jsonResponse({
      ok: false,
      code: 'state-read-failed',
      error: 'partial save failed',
      partial: true,
      partialDetails: ['state: failed'],
    }, 500),
  })
  await page.changeText('cfr-api-token', 'kept-token')
  await page.toggleDeleteCloudflare(true)
  const provisionButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'provision')
  await page.setView('summary')
  await page.setView('page')
  const oldSignal = page.fetchCalls.filter((call) => call.method === 'GET')[1].signal
  await provisionButton.props.onClick()
  await page.settle()
  assert.equal(oldSignal.aborted, true)
  const gets = page.fetchCalls.filter((call) => call.method === 'GET')
  assert.equal(gets.length, 3); assert.notEqual(gets[2].signal, oldSignal)
  oldLoad.resolve(jsonResponse(stale))
  await page.settle()
  refresh.resolve(jsonResponse(refreshed))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'dsh.example.com'); assert.equal(tokenInput(page).props.value, 'kept-token'); assert.equal(deleteCheckbox(page).props.checked, true); assert.equal(noticeOf(page).props.children, 'partial save failed state: failed')
  assert.equal(noticeOf(page).props.role, 'alert')
  assert.equal(page.pendingTimers().length, 0)
})

test('partial refresh failure or non-JSON keeps the partial error notice, inputs and previous view', async () => {
  for (const makeRefresh of [
    () => jsonResponse({ ok: false, error: 'refresh failed' }, 500),
    () => nonJsonResponse(502),
    () => { const d = deferred(); d.reject(new Error('network down')); return d.promise },
  ]) {
    const initial = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
    let getCount = 0
    const page = await mountSettings(initial, {
      getResponse: () => ++getCount === 1 ? jsonResponse(initial) : makeRefresh(),
      postResponse: async () => jsonResponse({ ok: false, code: 'state-read-failed', error: 'partial save failed', partial: true, partialDetails: ['state: down'] }, 500),
    })
    await page.changeText('cfr-api-token', 'kept-token')
    await page.toggleDeleteCloudflare(true)
    await page.clickProvision()
    assert.equal(noticeOf(page).props.children, 'partial save failed state: down'); assert.equal(hostnameInput(page).props.value, 'dsh.example.com'); assert.equal(tokenInput(page).props.value, 'kept-token'); assert.equal(deleteCheckbox(page).props.checked, true)
    assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-loading'), undefined)
  }
})

for (const scenario of [
  {
    name: 'save',
    button: 'save',
    initial: serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    response: serverState({ enabled: false, publicHostname: 'b.example.com', apiTokenConfigured: true }),
    url: CONFIG_URL,
    notice: 'saved',
    host: 'b.example.com',
    checked: true,
  },
  {
    name: 'provision',
    button: 'provision',
    initial: serverState({ enabled: false, publicHostname: 'new.example.com' }),
    response: { ...serverState({ enabled: true, publicHostname: 'new.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true }), provision: { accessAppReused: false, apiTokenSaved: true, ownerEmail: 'owner@example.com' } },
    url: PROVISION_URL,
    notice: 'provisioned',
    host: 'new.example.com',
    checked: true,
  },
  {
    name: 'cleanup',
    button: 'cleanup',
    initial: serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    response: { ...serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } },
    url: CLEANUP_URL,
    notice: 'cleanupDeleted',
    host: 'a.example.com',
    checked: false,
  },
]) {
  test(`a successful ${scenario.name} aborts an older GET and its late response cannot roll back state`, async () => {
    const stale = serverState({ enabled: false, publicHostname: 'stale.example.com' })
    const oldLoad = deferred()
    let getCount = 0
    const page = await mountSettings(scenario.initial, {
      getResponse: () => {
        getCount += 1
        if (getCount === 1) return jsonResponse(scenario.initial)
        if (getCount === 2) return oldLoad.promise
        throw new Error('unexpected GET')
      },
      postResponse: async (url) => { assert.equal(url, scenario.url) ; return jsonResponse(scenario.response) },
    })
    await page.changeText('cfr-api-token', 'save-token')
    await page.toggleDeleteCloudflare(true)
    const button = findElement(page.tree, (node) => node.type === 'button' && node.props.children === scenario.button)
    await page.setView('summary')
    await page.setView('page')
    const oldSignal = page.fetchCalls.filter((call) => call.method === 'GET')[1].signal
    assert.equal(oldSignal.aborted, false)
    await button.props.onClick()
    await page.settle()
    assert.equal(oldSignal.aborted, true); assert.equal(hostnameInput(page).props.value, scenario.host); assert.equal(tokenInput(page).props.value, ''); assert.equal(deleteCheckbox(page).props.checked, scenario.checked)
    assert.ok(String(noticeOf(page).props.children).startsWith(scenario.notice))
    oldLoad.resolve(jsonResponse(stale))
    await page.settle()
    assert.equal(hostnameInput(page).props.value, scenario.host); assert.equal(deleteCheckbox(page).props.checked, scenario.checked); assert.ok(String(noticeOf(page).props.children).startsWith(scenario.notice))
  })
}

test('leaving the page and unmounting abort in-flight loads; late responses are ignored and remount starts fresh', async () => {
  const serverA = serverState({ enabled: false, publicHostname: 'a.example.com' })
  const serverC = serverState({ enabled: false, publicHostname: 'c.example.com' })
  const pending = deferred()
  let getCount = 0
  const page = await mountSettings(serverA, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return jsonResponse(serverA)
      if (getCount === 2) return pending.promise
      return jsonResponse(serverC)
    },
  })
  const initialSignal = page.fetchCalls[0].signal
  await page.setView('summary')
  assert.equal(initialSignal.aborted, true)
  await page.setView('page')
  const second = page.fetchCalls.filter((call) => call.method === 'GET')[1]
  await page.setView('summary')
  assert.equal(second.signal.aborted, true); assert.equal(page.tree, 'summary')
  assert.equal(page.pendingTimers().length, 0)
  pending.resolve(jsonResponse(serverState({ enabled: false, publicHostname: 'stale.example.com' })))
  await page.settle()
  assert.equal(page.tree, 'summary')
  await page.setView('page')
  assert.equal(hostnameInput(page).props.value, 'c.example.com')
  const resetLoad = deferred(); let resetGets = 0
  const resetPage = await mountSettings(serverA, { getResponse: () => (++resetGets === 1 ? jsonResponse(serverA) : resetLoad.promise) })
  await resetPage.changeText('cfr-public-hostname', 'edited.example.com')
  await resetPage.changeText('cfr-api-token', 'typed-token')
  const resetButton = findElement(resetPage.tree, (node) => node.type === 'button' && node.props.children === 'resetForm')
  await resetPage.setView('summary'); await resetPage.setView('page')
  const resetSignal = resetPage.fetchCalls.filter((call) => call.method === 'GET')[1].signal
  resetButton.props.onClick(); await resetPage.settle()
  assert.equal(resetSignal.aborted, true); assert.equal(hostnameInput(resetPage).props.value, 'a.example.com'); assert.equal(tokenInput(resetPage).props.value, ''); assert.equal(noticeOf(resetPage), undefined)
  resetLoad.resolve(jsonResponse(serverState({ enabled: false, publicHostname: 'stale.example.com' })))
  await resetPage.settle()
  assert.equal(hostnameInput(resetPage).props.value, 'a.example.com'); assert.equal(tokenInput(resetPage).props.value, '')
  let abortSeen = 0
  const mounted = await mountSettings(serverA, {
    getResponse: (url, init) => {
      const attempt = deferred()
      init.signal.addEventListener('abort', () => {
        abortSeen += 1
        const error = new Error('aborted')
        error.name = 'AbortError'
        attempt.reject(error)
      })
      return attempt.promise
    },
  })
  const signal = mounted.fetchCalls[0].signal
  mounted.unmount()
  assert.equal(signal.aborted, true)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(abortSeen, 1)
  assert.equal(mounted.pendingTimers().length, 0)
  const remounted = await mountSettings(serverA, {
    getResponse: () => jsonResponse(serverState({ enabled: false, publicHostname: 'fresh.example.com' })),
  })
  assert.equal(hostnameInput(remounted).props.value, 'fresh.example.com')
})

test('ok:true responses without a plain-object config are protocol errors and never success', async () => {
  for (const badConfig of [undefined, null, 'nope', [], 7]) {
    const payload = { ok: true }
    if (badConfig !== undefined) payload.config = badConfig
    const page = await mountSettings(serverState(), { getResponse: async () => jsonResponse(payload) })
    assert.equal(noticeOf(page).props.children, 'loadFailed: invalidResponse', String(badConfig)); assert.ok(findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'retry')); assert.equal(hostnameInput(page), undefined)
  }
  const initial = serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true })
  const page = await mountSettings(initial, { postResponse: async () => jsonResponse({ ok: true, config: null }) })
  await page.changeText('cfr-api-token', 'keep-token')
  await page.toggleDeleteCloudflare(true)
  const posts = await page.clickSave()
  assert.equal(posts.filter((call) => call.url === CONFIG_URL).length, 1); assert.equal(noticeOf(page).props.children, 'invalidResponse'); assert.equal(noticeOf(page).props.role, 'alert'); assert.equal(tokenInput(page).props.value, 'keep-token')
  assert.equal(deleteCheckbox(page).props.checked, true); assert.equal(hostnameInput(page).props.value, 'a.example.com')
  const provision = await mountSettings(serverState({ enabled: false, publicHostname: 'a.example.com' }), {
    postResponse: async () => jsonResponse({ ok: true, config: 'nope', provision: { accessAppReused: false, apiTokenSaved: true } }),
  })
  await provision.changeText('cfr-api-token', 'keep-token')
  await provision.toggleDeleteCloudflare(true)
  await provision.clickProvision()
  assert.equal(noticeOf(provision).props.children, 'invalidResponse'); assert.equal(tokenInput(provision).props.value, 'keep-token'); assert.equal(deleteCheckbox(provision).props.checked, true)
  const cleanup = await mountSettings(initial, {
    postResponse: async () => jsonResponse({ ok: true, cleanup: { cloudResourcesDeleted: true, errors: [] } }),
  })
  await cleanup.changeText('cfr-api-token', 'keep-token')
  await cleanup.toggleDeleteCloudflare(true)
  await cleanup.clickCleanup()
  assert.equal(noticeOf(cleanup).props.children, 'invalidResponse'); assert.equal(tokenInput(cleanup).props.value, 'keep-token'); assert.equal(deleteCheckbox(cleanup).props.checked, true)
  const partialInitial = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  let getCount = 0
  const partial = await mountSettings(partialInitial, {
    getResponse: () => ++getCount === 1
      ? jsonResponse(partialInitial)
      : jsonResponse({ ok: true, config: 'not-an-object' }),
    postResponse: async () => jsonResponse({ ok: false, error: 'partial save failed', partial: true, partialDetails: ['state: failed'] }, 500),
  })
  await partial.changeText('cfr-api-token', 'kept-token')
  await partial.toggleDeleteCloudflare(true)
  await partial.clickProvision()
  assert.equal(noticeOf(partial).props.children, 'partial save failed state: failed'); assert.equal(tokenInput(partial).props.value, 'kept-token'); assert.equal(deleteCheckbox(partial).props.checked, true); assert.equal(hostnameInput(partial).props.value, 'dsh.example.com')
})

test('reused Access application notices follow policy facts and never claim policies were kept when updated or unknown', async () => {
  const probe = await mountSettings(serverState(), { useDictionary: true, locale: 'zh' })
  for (const key of ['provisionedReusedUpdated', 'provisionedReusedUnknown']) {
    assert.equal(typeof probe.dictionaries.zh[key], 'string'); assert.ok(probe.dictionaries.zh[key].length > 0)
    assert.equal(typeof probe.dictionaries.en[key], 'string'); assert.ok(probe.dictionaries.en[key].length > 0)
  }
  assert.doesNotMatch(probe.dictionaries.zh.provisionedReusedUpdated, /保留其现有策略/)
  assert.doesNotMatch(probe.dictionaries.zh.provisionedReusedUnknown, /保留其现有策略/)
  assert.doesNotMatch(probe.dictionaries.en.provisionedReusedUpdated, /keeps its current policies/i)
  assert.doesNotMatch(probe.dictionaries.en.provisionedReusedUnknown, /keeps its current policies/i)
  const run = async (provision, locale = 'zh') => {
    const payload = { ...serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true, tokenSource: 'stored' }), provision }
    const page = await mountSettings(serverState({ enabled: false, publicHostname: 'dsh.example.com' }), {
      useDictionary: true,
      locale,
      postResponse: async (url) => { assert.equal(url, PROVISION_URL); return jsonResponse(payload) },
    })
    await page.changeText('cfr-api-token', 'pasted-token')
    await page.clickProvision()
    return { page, notice: noticeOf(page), dict: page.dictionaries[locale] }
  }
  const updated = await run({ accessAppReused: true, accessPoliciesUnchanged: false, accessPoliciesUpdated: true, apiTokenSaved: true })
  assert.equal(updated.notice.props.children, updated.dict.provisionedReusedUpdated)
  assert.equal(updated.notice.props.role, 'status')
  assert.doesNotMatch(updated.notice.props.children, /保留其现有策略/)
  assert.equal(tokenInput(updated.page).props.value, '')
  const unchanged = await run({ accessAppReused: true, accessPoliciesUnchanged: true, accessPoliciesUpdated: false, apiTokenSaved: true })
  assert.equal(unchanged.notice.props.children, unchanged.dict.provisionedReused)
  assert.match(unchanged.notice.props.children, /保留其现有策略/)
  const unknown = await run({ accessAppReused: true, apiTokenSaved: true })
  assert.equal(unknown.notice.props.children, unknown.dict.provisionedReusedUnknown)
  assert.doesNotMatch(unknown.notice.props.children, /保留其现有策略/)
  const strict = await run({ accessAppReused: true, accessPoliciesUnchanged: 'true', accessPoliciesUpdated: 1, apiTokenSaved: true })
  assert.equal(strict.notice.props.children, strict.dict.provisionedReusedUnknown)
  assert.doesNotMatch(strict.notice.props.children, /保留其现有策略/)
  const created = await run({ accessAppReused: false, accessPoliciesUnchanged: true, accessPoliciesUpdated: false, apiTokenSaved: true })
  assert.equal(created.notice.props.children, created.dict.provisioned)
  const updatedEn = await run({ accessAppReused: true, accessPoliciesUnchanged: false, accessPoliciesUpdated: true, apiTokenSaved: false, ownerEmail: 'owner@example.com' }, 'en')
  assert.equal(updatedEn.notice.props.role, 'alert')
  assert.equal(updatedEn.notice.props.children, `${updatedEn.dict.provisionTokenFailed} ${updatedEn.dict.provisionedReusedUpdated} ${updatedEn.dict.provisionedOwnerEmail} owner@example.com`)
  assert.doesNotMatch(updatedEn.notice.props.children, /keeps its current policies/i)
  assert.equal(tokenInput(updatedEn.page).props.value, 'pasted-token')
})

test('partial destructive cleanup without a stored token keeps the pasted token and retries with it', async () => {
  const initial = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: false })
  const cleaned = serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: false })
  let cleanupCalls = 0
  const page = await mountSettings(initial, {
    useDictionary: true,
    locale: 'zh',
    postResponse: async (url) => {
      assert.equal(url, CLEANUP_URL)
      cleanupCalls += 1
      if (cleanupCalls === 1) return jsonResponse({ ...cleaned, cleanup: { cloudResourcesDeleted: false, errors: ['DNS 删除失败', 42, '', 'ingress 删除失败'] } })
      return jsonResponse({ ...cleaned, cleanup: { cloudResourcesDeleted: true, errors: [] } })
    },
  })
  await page.changeText('cfr-api-token', 'pasted-unsaved-token')
  await page.toggleDeleteCloudflare(true)
  const firstPosts = await page.clickCleanup()
  assert.equal(firstPosts[0].body.apiToken, 'pasted-unsaved-token', 'first cleanup carries the pasted token')
  assert.equal(tokenInput(page).props.value, 'pasted-unsaved-token')
  assert.equal(deleteCheckbox(page).props.checked, true)
  const notice = noticeOf(page)
  assert.equal(notice.props.role, 'alert')
  assert.equal(notice.props.children, `${page.dictionaries.zh.cleanupPartialDelete} DNS 删除失败; ingress 删除失败`)
  assert.match(page.dictionaries.zh.cleanupPartialDelete, /Cloudflare API Token 由服务端保留以便重试/)
  assert.match(page.dictionaries.zh.cleanupPartialDelete, /本次粘贴但尚未保存的 Token 仍保留在输入框中/)
  assert.match(page.dictionaries.en.cleanupPartialDelete, /stored Cloudflare API Token is kept by the server for retry/)
  assert.match(page.dictionaries.en.cleanupPartialDelete, /stays in the input/)
  const retryPosts = await page.clickCleanup()
  assert.equal(retryPosts.length, 2)
  assert.equal(retryPosts[1].body.apiToken, 'pasted-unsaved-token', 'retry carries the retained input token')
  assert.equal(retryPosts[1].body.deleteCloudflareResources, true)
  assert.equal(tokenInput(page).props.value, '')
  assert.equal(deleteCheckbox(page).props.checked, false)
  assert.equal(noticeOf(page).props.children, page.dictionaries.zh.cleanupDeleted)
})

test('cleanup with only an Access application skipped clears inputs and warns with the reason', async () => {
  const initial = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true, tokenSource: 'stored' })
  const cleaned = serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: false })
  const page = await mountSettings(initial, {
    useDictionary: true,
    locale: 'zh',
    postResponse: async () => jsonResponse({ ...cleaned, cleanup: { cloudResourcesDeleted: false, errors: [], accessAppSkipped: 'multi-destination' } }),
  })
  await page.changeText('cfr-api-token', 'new-token')
  await page.toggleDeleteCloudflare(true)
  await page.clickCleanup()
  const notice = noticeOf(page)
  assert.equal(notice.props.role, 'alert')
  assert.equal(notice.props.children, page.dictionaries.zh.cleanupAccessSkipped.replace('{reason}', 'multi-destination'))
  assert.match(notice.props.children, /multi-destination/)
  assert.match(page.dictionaries.zh.cleanupAccessSkipped, /Access 应用未自动删除/)
  assert.match(page.dictionaries.zh.cleanupAccessSkipped, /人工核对/)
  assert.match(page.dictionaries.en.cleanupAccessSkipped, /\{reason\}/)
  assert.match(page.dictionaries.zh.cleanupAccessSkipped, /Tunnel Token/)
  assert.match(page.dictionaries.zh.cleanupAccessSkipped, /API Token/)
  assert.match(page.dictionaries.en.cleanupAccessSkipped, /Tunnel Token/)
  assert.match(page.dictionaries.en.cleanupAccessSkipped, /API Token/)
  assert.doesNotMatch(page.dictionaries.zh.cleanupAccessSkipped, /已删除云端资源/)
  assert.doesNotMatch(page.dictionaries.en.cleanupAccessSkipped, /cloud resources were deleted/)
  assert.equal(notice.props.children.includes(page.dictionaries.zh.cleanupDeleted), false)
  assert.equal(tokenInput(page).props.value, '')
  assert.equal(deleteCheckbox(page).props.checked, false)
  for (const nonSkip of [42, null, '', ['multi-destination']]) {
    const other = await mountSettings(initial, {
      useDictionary: true,
      locale: 'zh',
      postResponse: async () => jsonResponse({ ...cleaned, cleanup: { cloudResourcesDeleted: true, errors: [], accessAppSkipped: nonSkip } }),
    })
    await other.toggleDeleteCloudflare(true)
    await other.clickCleanup()
    assert.equal(noticeOf(other).props.children, other.dictionaries.zh.cleanupDeleted, String(nonSkip))
    assert.equal(deleteCheckbox(other).props.checked, false)
  }
})

for (const scenario of [
  {
    name: 'save',
    initial: serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    button: 'save',
    timeoutMs: 30000,
    busyLabel: 'saving',
    success: serverState({ enabled: false, publicHostname: 'b.example.com', apiTokenConfigured: true }),
    expected: 'saved',
  },
  {
    name: 'provision',
    initial: serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    button: 'provision',
    timeoutMs: 310000,
    busyLabel: 'provisioning',
    success: { ...serverState({ enabled: true, publicHostname: 'b.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true }), provision: { accessAppReused: false, accessPoliciesUnchanged: false, accessPoliciesUpdated: false, apiTokenSaved: true } },
    expected: 'provisioned',
  },
  {
    name: 'cleanup',
    initial: serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true }),
    button: 'cleanup',
    timeoutMs: 190000,
    busyLabel: 'cleaning',
    before: (page) => page.toggleDeleteCloudflare(true),
    success: { ...serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } },
    expected: 'cleanupDeleted',
  },
]) {
  test(`a hanging ${scenario.name} write times out after its budget, releases the lock, and can be retried`, async () => {
    const first = deferred()
    let postCount = 0
    const page = await mountSettings(scenario.initial, {
      postResponse: async () => {
        postCount += 1
        if (postCount === 1) return first.promise
        return jsonResponse(scenario.success)
      },
    })
    if (scenario.before !== undefined) await scenario.before(page)
    const click = () => scenario.button === 'save' ? page.clickSave() : scenario.button === 'provision' ? page.clickProvision() : page.clickCleanup()
    await click()
    assert.equal(postCount, 1)
    const firstSignal = page.fetchCalls.filter((call) => call.method === 'POST')[0].signal
    let aborted = 0
    firstSignal.addEventListener('abort', () => { aborted += 1 })
    const timers = page.pendingTimers()
    assert.equal(timers.length, 1); assert.equal(timers[0].ms, scenario.timeoutMs)
    const busyButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === scenario.busyLabel)
    assert.ok(busyButton); assert.equal(busyButton.props.disabled, true)
    await page.fireTimer(timers[0].id)
    assert.equal(firstSignal.aborted, true); assert.equal(aborted, 1)
    assert.equal(page.pendingTimers().length, 0)
    const timeoutNotice = noticeOf(page)
    assert.equal(timeoutNotice.props.role, 'alert'); assert.equal(timeoutNotice.props.children, 'requestTimeout')
    assert.equal(findElement(page.tree, (node) => node.type === 'button' && node.props.children === scenario.busyLabel), undefined)
    const postsAfterTimeout = await click()
    assert.equal(postsAfterTimeout.length, 2)
    assert.equal(page.pendingTimers().length, 0)
    assert.ok(String(noticeOf(page).props.children).startsWith(scenario.expected))
  })
}

test('a late timed-out provision response cannot touch the UI and its finally cannot release the newer write lock', async () => {
  const initial = serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true })
  const stale = { ...serverState({ enabled: true, publicHostname: 'stale.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: false }), provision: { accessAppReused: false, apiTokenSaved: true } }
  const fresh = { ...serverState({ enabled: true, publicHostname: 'b.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true, tokenSource: 'stored' }), provision: { accessAppReused: false, accessPoliciesUnchanged: false, accessPoliciesUpdated: false, apiTokenSaved: true, ownerEmail: 'owner@example.com' } }
  const first = deferred()
  const second = deferred()
  let postCount = 0
  const page = await mountSettings(initial, {
    postResponse: async () => {
      postCount += 1
      return postCount === 1 ? first.promise : second.promise
    },
  })
  await page.changeText('cfr-api-token', 'pasted-token')
  await page.toggleDeleteCloudflare(true)
  await page.clickProvision()
  const firstTimer = page.pendingTimers()[0]
  assert.equal(firstTimer.ms, 310000)
  await page.fireTimer(firstTimer.id)
  assert.equal(noticeOf(page).props.children, 'requestTimeout')
  assert.equal(tokenInput(page).props.value, 'pasted-token'); assert.equal(deleteCheckbox(page).props.checked, true)
  await page.clickProvision()
  assert.equal(postCount, 2)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 310000)
  first.resolve(jsonResponse(stale))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'a.example.com')
  assert.equal(tokenInput(page).props.value, 'pasted-token')
  assert.equal(deleteCheckbox(page).props.checked, true)
  assert.equal(noticeOf(page), undefined)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET').length, 1)
  const busy = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'provisioning')
  assert.ok(busy); assert.equal(busy.props.disabled, true)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 310000)
  second.resolve(jsonResponse(fresh))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com')
  assert.equal(tokenInput(page).props.value, '')
  assert.ok(String(noticeOf(page).props.children).startsWith('provisioned'))
  assert.ok(String(noticeOf(page).props.children).includes('owner@example.com'))
  assert.equal(page.pendingTimers().length, 0)
  const idle = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'provision')
  assert.ok(idle); assert.equal(idle.props.disabled, false)
})

test('a late timed-out cleanup response cannot clear new input or selection and its finally cannot release the newer write lock', async () => {
  const initial = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const stale = { ...serverState({ enabled: false, publicHostname: 'stale.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } }
  const fresh = { ...serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } }
  const first = deferred()
  const second = deferred()
  let postCount = 0
  const page = await mountSettings(initial, {
    postResponse: async () => {
      postCount += 1
      return postCount === 1 ? first.promise : second.promise
    },
  })
  await page.toggleDeleteCloudflare(true)
  await page.changeText('cfr-api-token', 'pasted-token')
  await page.clickCleanup()
  const firstTimer = page.pendingTimers()[0]
  assert.equal(firstTimer.ms, 190000)
  await page.fireTimer(firstTimer.id)
  assert.equal(noticeOf(page).props.children, 'requestTimeout')
  assert.equal(tokenInput(page).props.value, 'pasted-token'); assert.equal(deleteCheckbox(page).props.checked, true)
  await page.clickCleanup()
  assert.equal(postCount, 2)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 190000)
  first.resolve(jsonResponse(stale))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'dsh.example.com')
  assert.equal(tokenInput(page).props.value, 'pasted-token')
  assert.equal(deleteCheckbox(page).props.checked, true)
  assert.equal(noticeOf(page), undefined)
  const busy = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'cleaning')
  assert.ok(busy); assert.equal(busy.props.disabled, true)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 190000)
  second.resolve(jsonResponse(fresh))
  await page.settle()
  assert.equal(tokenInput(page).props.value, '')
  assert.equal(deleteCheckbox(page).props.checked, false)
  assert.equal(noticeOf(page).props.children, 'cleanupDeleted')
  assert.equal(page.pendingTimers().length, 0)
})

test('leaving the page aborts in-flight provision and cleanup writes; late responses cannot overwrite fresh inputs', async () => {
  const initial = serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true })
  const fresh = serverState({ enabled: false, publicHostname: 'fresh.example.com', apiTokenConfigured: true })
  const pendingProvision = deferred()
  let getCount = 0
  const page = await mountSettings(initial, {
    getResponse: () => ++getCount === 1 ? jsonResponse(initial) : jsonResponse(fresh),
    postResponse: async (url) => { assert.equal(url, PROVISION_URL); return pendingProvision.promise },
  })
  await page.changeText('cfr-api-token', 'old-token')
  await page.toggleDeleteCloudflare(true)
  await page.clickProvision()
  const provisionSignal = page.fetchCalls.filter((call) => call.method === 'POST')[0].signal
  assert.equal(provisionSignal.aborted, false)
  assert.equal(page.pendingTimers().length, 1)
  await page.setView('summary')
  assert.equal(page.tree, 'summary')
  assert.equal(provisionSignal.aborted, true)
  assert.equal(page.pendingTimers().length, 0)
  await page.setView('page')
  assert.equal(hostnameInput(page).props.value, 'fresh.example.com')
  assert.equal(tokenInput(page).props.value, '')
  assert.equal(deleteCheckbox(page).props.checked, false)
  const provisionButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'provision')
  assert.equal(provisionButton.props.disabled, false)
  await page.changeText('cfr-public-hostname', 'new.example.com')
  await page.changeText('cfr-api-token', 'new-token')
  pendingProvision.resolve(jsonResponse({ ...serverState({ enabled: true, publicHostname: 'stale.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: false }), provision: { accessAppReused: false, apiTokenSaved: true } }))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'new.example.com')
  assert.equal(tokenInput(page).props.value, 'new-token')
  assert.equal(noticeOf(page), undefined)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET').length, 2)
  const initialClean = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const pendingCleanup = deferred()
  let cleanGets = 0
  const cleaning = await mountSettings(initialClean, {
    getResponse: () => { cleanGets += 1; return jsonResponse(initialClean) },
    postResponse: async (url) => { assert.equal(url, CLEANUP_URL); return pendingCleanup.promise },
  })
  await cleaning.clickCleanup()
  const cleanupSignal = cleaning.fetchCalls.filter((call) => call.method === 'POST')[0].signal
  assert.equal(cleaning.pendingTimers().length, 1)
  await cleaning.setView('summary')
  assert.equal(cleanupSignal.aborted, true)
  assert.equal(cleaning.pendingTimers().length, 0)
  await cleaning.setView('page')
  assert.equal(cleanGets, 2)
  await cleaning.toggleDeleteCloudflare(true)
  await cleaning.changeText('cfr-api-token', 'new-token')
  pendingCleanup.resolve(jsonResponse({ ...serverState({ enabled: false, publicHostname: 'stale.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } }))
  await cleaning.settle()
  assert.equal(hostnameInput(cleaning).props.value, 'dsh.example.com')
  assert.equal(tokenInput(cleaning).props.value, 'new-token')
  assert.equal(deleteCheckbox(cleaning).props.checked, true)
  assert.equal(noticeOf(cleaning), undefined)
  assert.equal(cleaning.fetchCalls.filter((call) => call.method === 'GET').length, 2)
})

test('unmounting aborts an in-flight save write and clears its timer without a cancel notice', async () => {
  let abortSeen = 0
  const page = await mountSettings(serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }), {
    postResponse: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        abortSeen += 1
        const error = new Error('aborted'); error.name = 'AbortError'
        reject(error)
      })
    }),
  })
  await page.clickSave()
  const signal = page.fetchCalls.filter((call) => call.method === 'POST')[0].signal
  assert.equal(signal.aborted, false)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 30000)
  page.unmount()
  assert.equal(signal.aborted, true)
  assert.equal(abortSeen, 1)
  assert.equal(page.pendingTimers().length, 0)
  await new Promise((resolve) => setTimeout(resolve, 0))
})

test('protocol defense rejects non-array allowedIdentities and filters non-string partial details', async () => {
  for (const badIdentities of ['all', {}, 7, null]) {
    const payload = { ...serverState(), config: { ...serverState().config, allowedIdentities: badIdentities } }
    const load = await mountSettings(serverState(), { getResponse: async () => jsonResponse(payload) })
    assert.equal(noticeOf(load).props.children, 'loadFailed: invalidResponse', String(badIdentities))
    assert.equal(hostnameInput(load), undefined)
  }
  const initial = serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true })
  const badPayload = { ...serverState({ enabled: true, publicHostname: 'bad.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true }), config: { ...serverState().config, allowedIdentities: 'all' } }
  for (const kind of ['save', 'provision', 'cleanup']) {
    const page = await mountSettings(initial, { postResponse: async () => jsonResponse(badPayload) })
    await page.changeText('cfr-api-token', 'keep-token')
    await page.toggleDeleteCloudflare(true)
    if (kind === 'save') await page.clickSave()
    else if (kind === 'provision') await page.clickProvision()
    else await page.clickCleanup()
    assert.equal(noticeOf(page).props.children, 'invalidResponse', kind)
    assert.equal(noticeOf(page).props.role, 'alert')
    assert.equal(tokenInput(page).props.value, 'keep-token', kind)
    assert.equal(hostnameInput(page).props.value, 'a.example.com', kind)
    assert.equal(deleteCheckbox(page).props.checked, true, kind)
  }
  const partialInitial = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  let getCount = 0
  const partial = await mountSettings(partialInitial, {
    getResponse: () => ++getCount === 1 ? jsonResponse(partialInitial) : jsonResponse({ ok: false, error: 'refresh failed' }, 500),
    postResponse: async () => jsonResponse({ ok: false, error: 'partial save failed', partial: true, partialDetails: ['state: failed', 42, { detail: 'x' }, '', null, Symbol('x')] }, 500),
  })
  await partial.changeText('cfr-api-token', 'kept-token')
  await partial.toggleDeleteCloudflare(true)
  await partial.clickProvision()
  assert.equal(noticeOf(partial).props.children, 'partial save failed state: failed')
  assert.equal(tokenInput(partial).props.value, 'kept-token')
  assert.equal(deleteCheckbox(partial).props.checked, true)
})

test('save notice warns manually about expression-preserved trustedHosts', async () => {
  const initial = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' })
  const saved = { ...serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }), trustedHostsCleanup: 'expression-preserved' }
  const page = await mountSettings(initial, { useDictionary: true, locale: 'zh', postResponse: async () => jsonResponse(saved) })
  await page.clickSave()
  assert.equal(noticeOf(page).props.role, 'alert')
  assert.ok(noticeOf(page).props.children.includes(page.dictionaries.zh.trustedHostsExpressionPreserved))
  assert.ok(page.dictionaries.en.trustedHostsExpressionPreserved.length > 0)
})

test('the clear API token button points to a distinct dirty hint when the form is edited', async () => {
  const page = await mountSettings(serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }), { useDictionary: true, locale: 'zh' })
  const apiButton = () => findElement(page.tree, (node) => node.type === 'button' && node.props.children === page.dictionaries.zh.clearApiToken)
  let button = apiButton()
  assert.ok(button)
  assert.equal(button.props.disabled, false)
  assert.equal(button.props['aria-describedby'], undefined)
  assert.equal(button.props.title, undefined)
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-clear-api-token-hint'), undefined)
  await page.changeText('cfr-public-hostname', 'other.example.com')
  button = apiButton()
  assert.equal(button.props.disabled, true)
  assert.equal(button.props['aria-describedby'], 'cfr-clear-api-token-hint')
  assert.equal(button.props.title, page.dictionaries.zh.clearApiTokenDirty)
  const hint = findElement(page.tree, (node) => node.props?.id === 'cfr-clear-api-token-hint')
  assert.ok(hint)
  assert.equal(hint.props.children, page.dictionaries.zh.clearApiTokenDirty)
  assert.notEqual(page.dictionaries.zh.clearApiTokenDirty, page.dictionaries.zh.clearTokenDirty)
  assert.notEqual(page.dictionaries.en.clearApiTokenDirty, page.dictionaries.en.clearTokenDirty)
  assert.match(page.dictionaries.zh.clearApiTokenDirty, /API Token/)
  assert.match(page.dictionaries.en.clearApiTokenDirty, /API token/i)
})

test('a config load that never resolves times out after 30s, aborts the GET, and can be retried', async () => {
  const serverA = serverState({ enabled: false, publicHostname: 'a.example.com' })
  const serverB = serverState({ enabled: false, publicHostname: 'b.example.com', apiTokenConfigured: true })
  const stale = serverState({ enabled: false, publicHostname: 'stale.example.com' })
  const first = deferred()
  let getCount = 0
  const page = await mountSettings(serverA, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return first.promise
      return jsonResponse(serverB)
    },
  })
  assert.ok(findElement(page.tree, (node) => node.props?.className === 'cfr-loading'))
  const firstCall = page.fetchCalls.filter((call) => call.method === 'GET')[0]
  assert.equal(firstCall.signal.aborted, false)
  const pending = page.pendingTimers()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].ms, 30000)
  await page.fireTimer(pending[0].id)
  assert.equal(firstCall.signal.aborted, true)
  assert.equal(page.pendingTimers().length, 0)
  const alert = findElement(page.tree, (node) => node.props?.role === 'alert')
  assert.equal(alert.props.children, 'loadFailed: requestTimeout')
  const retryButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'retry')
  assert.ok(retryButton)
  retryButton.props.onClick()
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com')
  assert.equal(tokenInput(page).props.value, '')
  assert.equal(page.pendingTimers().length, 0)
  // A late response from the timed-out GET cannot overwrite the retried state.
  await page.changeText('cfr-api-token', 'keep-token')
  first.resolve(jsonResponse(stale))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com')
  assert.equal(tokenInput(page).props.value, 'keep-token')
  assert.equal(noticeOf(page), undefined)
})

test('destructive actions fail closed when window.confirm is unavailable or does not return true', async () => {
  const stored = serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: true, tokenSource: 'stored' })
  const page = await mountSettings(stored, { noConfirm: true })
  const clearToken = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'clearToken')
  const clearApiToken = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'clearApiToken')
  assert.ok(clearToken); assert.ok(clearApiToken)
  clearToken.props.onClick()
  await page.settle()
  clearApiToken.props.onClick()
  await page.settle()
  await page.clickCleanup()
  assert.equal(page.confirmCalls.length, 0)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'POST').length, 0)
  const truthy = await mountSettings(stored, { confirm: () => 'yes' })
  const truthyClear = findElement(truthy.tree, (node) => node.type === 'button' && node.props.children === 'clearToken')
  truthyClear.props.onClick()
  await truthy.settle()
  assert.equal(truthy.fetchCalls.filter((call) => call.method === 'POST').length, 0)
})
