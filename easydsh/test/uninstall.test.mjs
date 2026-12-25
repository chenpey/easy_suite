import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  applyUninstall,
  parseUninstallArgs,
  planUninstall,
  rewriteCredentialRefs,
  rewriteProfilePatch,
  rewriteWorkspaceAllowBuilds,
  runUninstallCli,
} from '../scripts/uninstall-core.mjs'

const cli = fileURLToPath(new URL('../scripts/easydsh-uninstall.mjs', import.meta.url))
const API_TOKEN = 'cf-api-token-for-tests'
const TUNNEL_TOKEN = 'tunnel-token-for-tests'

const PROJECT_PATCH = `# header comment stays
- id: keep-row
  name: some-plugin
  config:
    enabled: true

- id: connection
  name: "@deepseek-ai/dsh-client-connection"
  config:
    trustedHosts:
      - dsh.example.com
      - keep.example.org
- id: cloudflare-remote
  name: dsh-cloudflare-remote
  config:
    enabled: true
    publicHostname: dsh.example.com
- id: easydsh
  name: easydsh/main
  config:
    enabled: true
    publicHostname: dsh.example.com
    audience: aud-1
    managedAccessAppId: app-1
    managedTrustedHosts:
      - dsh.example.com
- id: other-row
  name: other-plugin
  config:
    value: 1
`

const PROJECT_PATCH_AFTER = `# header comment stays
- id: keep-row
  name: some-plugin
  config:
    enabled: true

- id: connection
  name: "@deepseek-ai/dsh-client-connection"
  config:
    trustedHosts:
      - keep.example.org
- id: other-row
  name: other-plugin
  config:
    value: 1
`

const PROJECT_CREDENTIALS = `version: 1
records:
  scope/id:
    kind: api-key
    key: keep-record
refs:
  CLOUDFLARE_TUNNEL_TOKEN: ${TUNNEL_TOKEN}
  MAGPIE_GATEWAY_KEY: magpie-secret
  CLOUDFLARE_API_TOKEN: ${API_TOKEN}
`
const PROJECT_CREDENTIALS_AFTER = `version: 1
records:
  scope/id:
    kind: api-key
    key: keep-record
refs:
  MAGPIE_GATEWAY_KEY: magpie-secret
`

const PROJECT_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
allowBuilds:
  dsh-cloudflare-remote@https://codeload.github.com/chenpey/easy_suite/tar.gz/abc123#path:/easydsh: true
  other-pkg@https://github.com/example/other/tar.gz/def: true
`
const PROJECT_WORKSPACE_AFTER = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
allowBuilds:
  other-pkg@https://github.com/example/other/tar.gz/def: true
`

const ARCHIVED_BUILD_KEY = 'dsh-cloudflare-remote@https://codeload.github.com/chenpey/easy_suite/tar.gz/abc123#path:/easydsh'
const ARCHIVED_LOCATION_KEY = 'easydsh@https://codeload.github.com/chenpey/easy_suite/tar.gz/abc123#path:/easydsh'

function defaultManifest() {
  return {
    name: 'dsh-profile-desktop',
    private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'easydsh', '@local/dsh-pure'] } },
    dependencies: {
      '@local/dsh-pure': 'github:chenpey/DSH-Pure',
      easydsh: 'github:chenpey/easy_suite#main&path:/easydsh',
    },
  }
}

function makeFixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'easydsh-uninstall-'))
  const profileDir = join(root, 'profiles', 'desktop')
  mkdirSync(join(profileDir, 'node_modules', 'easydsh', 'scripts'), { recursive: true })
  mkdirSync(join(profileDir, 'node_modules', '.bin'), { recursive: true })
  const write = (path, text) => writeFileSync(path, text)
  write(join(profileDir, 'package.json'), `${JSON.stringify(options.manifest ?? defaultManifest(), undefined, 2)}\n`)
  if (options.patch !== null) write(join(profileDir, 'cordis.patch.yml'), options.patch ?? PROJECT_PATCH)
  if (options.workspace !== null) write(join(profileDir, 'pnpm-workspace.yaml'), options.workspace ?? PROJECT_WORKSPACE)
  if (options.credentials !== null) {
    write(join(root, '.credentials.yaml'), options.credentials ?? PROJECT_CREDENTIALS)
    chmodSync(join(root, '.credentials.yaml'), 0o600)
  }
  write(join(profileDir, 'node_modules', 'easydsh', 'package.json'), JSON.stringify({
    name: 'easydsh',
    version: '0.9.1',
    bin: { 'easydsh-update': './scripts/easydsh-update.mjs', 'easydsh-uninstall': './scripts/easydsh-uninstall.mjs' },
  }))
  write(join(profileDir, 'node_modules', 'easydsh', 'scripts', 'easydsh-update.mjs'), '#!/usr/bin/env node\n')
  write(join(profileDir, 'node_modules', 'easydsh', 'scripts', 'easydsh-uninstall.mjs'), '#!/usr/bin/env node\n')
  symlinkSync('../easydsh/scripts/easydsh.mjs', join(profileDir, 'node_modules', '.bin', 'easydsh'))
  symlinkSync('../easydsh/scripts/easydsh-update.mjs', join(profileDir, 'node_modules', '.bin', 'easydsh-update'))
  symlinkSync('../easydsh/scripts/easydsh-uninstall.mjs', join(profileDir, 'node_modules', '.bin', 'easydsh-uninstall'))
  symlinkSync('../some-other/cli.js', join(profileDir, 'node_modules', '.bin', 'unrelated'))
  if (options.modulesState === undefined) {
    write(join(profileDir, 'node_modules', '.modules.yaml'), JSON.stringify({
      hoistedLocations: {
        [ARCHIVED_LOCATION_KEY]: ['node_modules/easydsh'],
        '@local/dsh-pure@github:chenpey/DSH-Pure': ['node_modules/@local/dsh-pure'],
      },
      allowBuilds: {
        [ARCHIVED_BUILD_KEY]: true,
        'other-pkg@https://example.com/other': true,
      },
      storeDir: '/tmp/pnpm-store',
    }))
  } else if (options.modulesState !== null) {
    write(join(profileDir, 'node_modules', '.modules.yaml'), options.modulesState)
  }
  if (options.workspaceState === undefined) {
    write(join(profileDir, 'node_modules', '.pnpm-workspace-state-v1.json'), JSON.stringify({
      projects: {},
      settings: {
        allowBuilds: {
          [ARCHIVED_BUILD_KEY]: true,
          'other-pkg@https://example.com/other': true,
        },
        nodeLinker: 'hoisted',
      },
    }))
  } else if (options.workspaceState !== null) {
    write(join(profileDir, 'node_modules', '.pnpm-workspace-state-v1.json'), options.workspaceState)
  }
  return {
    root,
    profileDir,
    credentialsPath: join(root, '.credentials.yaml'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function pnpmStub({ remove = true } = {}) {
  const calls = []
  return {
    calls,
    run(profileDir, keys) {
      calls.push(keys)
      if (!remove) return { ok: false, output: 'fake pnpm failure' }
      const manifestPath = join(profileDir, 'package.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      for (const key of keys) delete manifest.dependencies[key]
      writeFileSync(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`)
      for (const key of keys) rmSync(join(profileDir, 'node_modules', key), { recursive: true, force: true })
      return { ok: true, output: '' }
    },
  }
}

function cleanupStub(result = {}) {
  const calls = []
  return {
    calls,
    async cleanup(params) {
      calls.push(params)
      return { accessAppDeleted: true, dnsRecordsDeleted: 1, ingressRemoved: true, tunnelKept: true, errors: [], ...result }
    },
  }
}

test('planUninstall reports every removal and touches nothing', () => {
  const fixture = makeFixture()
  try {
    const before = readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8')
    const plan = planUninstall({ profileDir: fixture.profileDir, env: {} })
    assert.equal(plan.ok, true)
    assert.deepEqual(plan.depKeys, ['easydsh'])
    assert.deepEqual(plan.bundleEntries, ['easydsh'])
    assert.deepEqual(plan.files.patch.removedRows.map((row) => row.id), ['cloudflare-remote', 'easydsh'])
    assert.deepEqual(plan.files.patch.hostnames, [{ hostname: 'dsh.example.com', managedAccessAppId: 'app-1' }])
    assert.deepEqual(plan.files.patch.trustedHostsRemoved, ['dsh.example.com'])
    assert.deepEqual(plan.files.credentials.removedKeys, ['CLOUDFLARE_TUNNEL_TOKEN', 'CLOUDFLARE_API_TOKEN'])
    assert.equal(plan.files.credentials.apiToken, 'stored')
    assert.equal(plan.files.workspace.removedKeys.length, 1)
    assert.equal(plan.files.stateFiles.length, 2)
    assert.ok(plan.binShims.some((shim) => shim.endsWith('.bin/easydsh')))
    assert.ok(plan.binShims.some((shim) => shim.endsWith('.bin/easydsh-update')))
    assert.ok(!plan.binShims.some((shim) => shim.endsWith('.bin/unrelated')))
    assert.equal(plan.cloud.blocked, false)
    assert.equal(readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), before)
    assert.equal(existsSync(join(fixture.profileDir, 'node_modules', 'easydsh')), true)
  } finally {
    fixture.cleanup()
  }
})

test('applyUninstall cleans Cloudflare, profile config, credentials, approvals, dependency and state files', async () => {
  const fixture = makeFixture()
  try {
    const cloud = cleanupStub()
    const pnpm = pnpmStub()
    const order = []
    let stateAtPnpm
    const outcome = await applyUninstall({
      profileDir: fixture.profileDir,
      env: {},
      cleanupCloudflare: async (params) => {
        order.push('cloud')
        assert.match(readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), /- id: easydsh/u)
        assert.match(readFileSync(fixture.credentialsPath, 'utf8'), /CLOUDFLARE_API_TOKEN/u)
        return cloud.cleanup(params)
      },
      runPnpm: (dir, keys) => {
        order.push('pnpm')
        stateAtPnpm = {
          modules: readFileSync(join(fixture.profileDir, 'node_modules', '.modules.yaml'), 'utf8'),
          workspaceYaml: readFileSync(join(fixture.profileDir, 'pnpm-workspace.yaml'), 'utf8'),
        }
        return pnpm.run(dir, keys)
      },
    })
    assert.equal(outcome.ok, true, outcome.error)
    assert.equal(outcome.exitCode, 0)
    assert.equal(cloud.calls.length, 1)
    assert.equal(cloud.calls[0].token, API_TOKEN)
    assert.equal(cloud.calls[0].hostname, 'dsh.example.com')
    assert.equal(cloud.calls[0].managedAccessAppId, 'app-1')
    assert.equal(cloud.calls[0].displayName, 'EasyDSH')
    assert.deepEqual(pnpm.calls, [['easydsh']])
    assert.deepEqual(order, ['cloud', 'pnpm'])
    assert.match(stateAtPnpm.modules, /dsh-cloudflare-remote@/u, 'pnpm state must stay intact until after pnpm remove')
    assert.doesNotMatch(stateAtPnpm.workspaceYaml, /dsh-cloudflare-remote@/u, 'workspace approvals are cleaned before pnpm remove')
    assert.equal(readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), PROJECT_PATCH_AFTER)
    assert.equal(readFileSync(fixture.credentialsPath, 'utf8'), PROJECT_CREDENTIALS_AFTER)
    assert.equal(statSync(fixture.credentialsPath).mode & 0o777, 0o600)
    assert.equal(readFileSync(join(fixture.profileDir, 'pnpm-workspace.yaml'), 'utf8'), PROJECT_WORKSPACE_AFTER)
    const manifest = JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'))
    assert.deepEqual(manifest.dependencies, { '@local/dsh-pure': 'github:chenpey/DSH-Pure' })
    assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@local/dsh-pure'])
    assert.equal(existsSync(join(fixture.profileDir, 'node_modules', 'easydsh')), false)
    for (const name of ['easydsh', 'easydsh-update', 'easydsh-uninstall']) {
      assert.equal(existsSync(join(fixture.profileDir, 'node_modules', '.bin', name)), false, name)
    }
    assert.equal(lstatSync(join(fixture.profileDir, 'node_modules', '.bin', 'unrelated')).isSymbolicLink(), true)
    const modules = JSON.parse(readFileSync(join(fixture.profileDir, 'node_modules', '.modules.yaml'), 'utf8'))
    assert.equal(Object.hasOwn(modules.allowBuilds, ARCHIVED_BUILD_KEY), false)
    assert.equal(Object.hasOwn(modules.hoistedLocations, ARCHIVED_LOCATION_KEY), false)
    assert.equal(modules.allowBuilds['other-pkg@https://example.com/other'], true)
    assert.deepEqual(modules.hoistedLocations['@local/dsh-pure@github:chenpey/DSH-Pure'], ['node_modules/@local/dsh-pure'])
    const workspaceState = JSON.parse(readFileSync(join(fixture.profileDir, 'node_modules', '.pnpm-workspace-state-v1.json'), 'utf8'))
    assert.equal(Object.hasOwn(workspaceState.settings.allowBuilds, ARCHIVED_BUILD_KEY), false)
    assert.equal(workspaceState.settings.allowBuilds['other-pkg@https://example.com/other'], true)
    assert.ok(outcome.notes.some((note) => /Access 应用已删除/u.test(note)))
    assert.ok(outcome.notes.some((note) => /已从 DSH Credentials 移除/u.test(note)))
    assert.ok(outcome.notes.some((note) => /pnpm-workspace\.yaml 移除 1 条构建许可/u.test(note)))
  } finally {
    fixture.cleanup()
  }
})

test('cloud failures abort before any local change and redact the token', async () => {
  const fixture = makeFixture()
  try {
    const beforePatch = readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8')
    const beforeCredentials = readFileSync(fixture.credentialsPath, 'utf8')
    const pnpm = pnpmStub()
    const errored = await applyUninstall({
      profileDir: fixture.profileDir,
      env: {},
      cleanupCloudflare: async () => ({ errors: ['解析 Zone 失败：boom'], accessAppDeleted: false, dnsRecordsDeleted: 0, ingressRemoved: false, tunnelKept: true }),
      runPnpm: pnpm.run,
    })
    assert.equal(errored.ok, false)
    assert.equal(errored.exitCode, 1)
    assert.match(errored.error, /本地未做任何改动/u)
    assert.deepEqual(pnpm.calls, [])
    assert.equal(readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), beforePatch)
    assert.equal(readFileSync(fixture.credentialsPath, 'utf8'), beforeCredentials)
    assert.equal(existsSync(join(fixture.profileDir, 'node_modules', 'easydsh')), true)

    const thrown = await applyUninstall({
      profileDir: fixture.profileDir,
      env: {},
      cleanupCloudflare: async () => {
        throw new Error(`network down for ${API_TOKEN}`)
      },
      runPnpm: pnpm.run,
    })
    assert.equal(thrown.ok, false)
    assert.match(thrown.error, /本地未做任何改动/u)
    assert.equal(thrown.error.includes(API_TOKEN), false)
    assert.match(thrown.error, /\*\*\*/u)
    assert.equal(readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), beforePatch)
    assert.equal(readFileSync(fixture.credentialsPath, 'utf8'), beforeCredentials)
    assert.deepEqual(pnpm.calls, [])
  } finally {
    fixture.cleanup()
  }
})

test('a failing second hostname aborts and leaves every local file untouched', async () => {
  const patch = `- id: easydsh
  name: easydsh/main
  config:
    enabled: true
    publicHostname: one.example.com
    managedAccessAppId: app-1
- id: easydsh
  name: easydsh/main
  config:
    enabled: true
    publicHostname: two.example.com
    managedAccessAppId: app-2
- id: other-row
  name: other-plugin
  config:
    value: 1
`
  const fixture = makeFixture({ patch })
  try {
    const cleaned = []
    const outcome = await applyUninstall({
      profileDir: fixture.profileDir,
      env: {},
      cleanupCloudflare: async (params) => {
        cleaned.push(params.hostname)
        if (params.hostname === 'two.example.com') throw new Error('second hostname failed')
        return { accessAppDeleted: true, dnsRecordsDeleted: 1, ingressRemoved: true, tunnelKept: true, errors: [] }
      },
      runPnpm: pnpmStub().run,
    })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.exitCode, 1)
    assert.deepEqual(cleaned, ['one.example.com', 'two.example.com'])
    assert.equal(readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), patch)
    assert.equal(readFileSync(fixture.credentialsPath, 'utf8'), PROJECT_CREDENTIALS)
    assert.equal(existsSync(join(fixture.profileDir, 'node_modules', 'easydsh')), true)
  } finally {
    fixture.cleanup()
  }
})

test('missing Cloudflare API token blocks apply unless --skip-cloud is given', async () => {
  const credentials = `${PROJECT_CREDENTIALS.replace(`  CLOUDFLARE_API_TOKEN: ${API_TOKEN}\n`, '')}`
  const fixture = makeFixture({ credentials })
  try {
    const plan = planUninstall({ profileDir: fixture.profileDir, env: {} })
    assert.equal(plan.cloud.tokenSource, 'none')
    assert.equal(plan.cloud.blocked, true)
    const blocked = await applyUninstall({ profileDir: fixture.profileDir, env: {}, runPnpm: pnpmStub().run })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.exitCode, 1)
    assert.match(blocked.error, /Cloudflare API Token/u)
    assert.equal(readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), PROJECT_PATCH)
    assert.equal(readFileSync(fixture.credentialsPath, 'utf8'), credentials)

    const cleaned = []
    const skipped = await applyUninstall({
      profileDir: fixture.profileDir,
      env: {},
      skipCloud: true,
      cleanupCloudflare: async (params) => {
        cleaned.push(params)
        return { errors: [] }
      },
      runPnpm: pnpmStub().run,
    })
    assert.equal(skipped.ok, true, skipped.error)
    assert.deepEqual(cleaned, [])
    assert.equal(readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), PROJECT_PATCH_AFTER)
    assert.equal(readFileSync(fixture.credentialsPath, 'utf8').includes('CLOUDFLARE_TUNNEL_TOKEN'), false)
    assert.ok(skipped.notes.some((note) => /--skip-cloud/u.test(note)))
  } finally {
    fixture.cleanup()
  }
})

test('a skipped Access application is reported with manual instructions and local cleanup continues', async () => {
  const fixture = makeFixture()
  try {
    const cloud = cleanupStub({ accessAppDeleted: false, dnsRecordsDeleted: 1, ingressRemoved: true, accessAppSkipped: 'multi-destination' })
    const outcome = await applyUninstall({
      profileDir: fixture.profileDir,
      env: {},
      cleanupCloudflare: cloud.cleanup,
      runPnpm: pnpmStub().run,
    })
    assert.equal(outcome.ok, true, outcome.error)
    const note = outcome.notes.find((item) => /Access 应用/u.test(item))
    assert.match(note, /dsh\.example\.com/u)
    assert.match(note, /多个目标主机名或包含子路径/u)
    assert.doesNotMatch(note, /multi-destination/u)
    assert.match(note, /Cloudflare Zero Trust → Access → Applications/u)
    assert.equal(readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), PROJECT_PATCH_AFTER)
  } finally {
    fixture.cleanup()
  }
})

test('historical cloudflare-remote row is kept when that package is still installed', async () => {
  const manifest = defaultManifest()
  manifest.dependencies['dsh-cloudflare-remote'] = 'github:chenpey/easy_suite#main&path:/easydsh'
  const patch = `- id: connection
  name: "@deepseek-ai/dsh-client-connection"
  config:
    trustedHosts:
      - dsh.example.com
      - old.example.com
      - keep.example.org
- id: cloudflare-remote
  name: dsh-cloudflare-remote
  config:
    enabled: true
    publicHostname: old.example.com
- id: easydsh
  name: easydsh/main
  config:
    enabled: true
    publicHostname: dsh.example.com
    managedTrustedHosts:
      - dsh.example.com
`
  const workspace = `packages:
  - .
allowBuilds:
  dsh-cloudflare-remote@https://codeload.github.com/chenpey/easy_suite/tar.gz/abc123#path:/easydsh: true
  easydsh@https://codeload.github.com/chenpey/easy_suite/tar.gz/new123#path:/easydsh: true
  other-pkg@https://example.com/other: true
`
  const fixture = makeFixture({ manifest, patch, workspace })
  mkdirSync(join(fixture.profileDir, 'node_modules', 'dsh-cloudflare-remote'), { recursive: true })
  writeFileSync(join(fixture.profileDir, 'node_modules', 'dsh-cloudflare-remote', 'package.json'), JSON.stringify({ name: 'dsh-cloudflare-remote' }))
  try {
    const plan = planUninstall({ profileDir: fixture.profileDir, env: {} })
    assert.deepEqual(plan.files.patch.removedRows.map((row) => row.id), ['easydsh'])
    assert.deepEqual(plan.files.patch.keptLegacyRows.map((row) => row.id), ['cloudflare-remote'])
    assert.deepEqual(plan.files.patch.hostnames, [{ hostname: 'dsh.example.com', managedAccessAppId: '' }])
    assert.deepEqual(plan.files.patch.removalHosts, ['dsh.example.com'])

    const cloud = cleanupStub()
    const outcome = await applyUninstall({
      profileDir: fixture.profileDir,
      env: {},
      cleanupCloudflare: cloud.cleanup,
      runPnpm: pnpmStub().run,
    })
    assert.equal(outcome.ok, true, outcome.error)
    assert.deepEqual(cloud.calls.map((call) => call.hostname), ['dsh.example.com'])
    const text = readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8')
    assert.match(text, /- id: cloudflare-remote/u)
    assert.doesNotMatch(text, /- id: easydsh\n/u)
    assert.match(text, /- old\.example\.com/u)
    assert.match(text, /- keep\.example\.org/u)
    assert.doesNotMatch(text, /- dsh\.example\.com/u)
    assert.deepEqual(outcome.plan.files.patch.keptLegacyRows.map((row) => row.id), ['cloudflare-remote'])
    const workspaceAfter = readFileSync(join(fixture.profileDir, 'pnpm-workspace.yaml'), 'utf8')
    assert.match(workspaceAfter, /dsh-cloudflare-remote@/u, 'co-installed legacy build approvals stay')
    assert.doesNotMatch(workspaceAfter, /easydsh@/u, 'current package build approvals are removed')
    assert.match(workspaceAfter, /other-pkg@/u)
    const modulesAfter = readFileSync(join(fixture.profileDir, 'node_modules', '.modules.yaml'), 'utf8')
    assert.match(modulesAfter, /dsh-cloudflare-remote@/u)
    assert.doesNotMatch(modulesAfter, /"easydsh@/u)
  } finally {
    fixture.cleanup()
  }
})

test('trustedHosts flow lists and expressions are rewritten only when safe', () => {
  const flowPatch = `- id: connection
  name: "@deepseek-ai/dsh-client-connection"
  config:
    trustedHosts: ["dsh.example.com", "keep.example.org"] # trailing note
- id: easydsh
  name: easydsh/main
  config:
    publicHostname: dsh.example.com
`
  const flow = rewriteProfilePatch(flowPatch)
  assert.equal(flow.changed, true)
  assert.deepEqual(flow.trustedHostsRemoved, ['dsh.example.com'])
  assert.match(flow.text, /trustedHosts: \["keep\.example\.org"\] # trailing note/u)

  const allRemoved = rewriteProfilePatch(`- id: connection
  name: "@deepseek-ai/dsh-client-connection"
  config:
    trustedHosts:
      - dsh.example.com
- id: easydsh
  name: easydsh/main
  config:
    publicHostname: dsh.example.com
`)
  assert.match(allRemoved.text, /trustedHosts: \[\]/u)

  const expressionPatch = `- id: connection
  name: "@deepseek-ai/dsh-client-connection"
  config:
    trustedHosts: !!js "['dsh.example.com']"
- id: easydsh
  name: easydsh/main
  config:
    publicHostname: dsh.example.com
`
  const expression = rewriteProfilePatch(expressionPatch)
  assert.equal(expression.changed, true)
  assert.deepEqual(expression.trustedHostsRemoved, [])
  assert.match(expression.text, /trustedHosts: !!js "\['dsh\.example\.com'\]"/u)
  assert.ok(expression.notes.some((note) => /表达式/u.test(note)))

  const weirdPatch = `- id: connection
  name: "@deepseek-ai/dsh-client-connection"
  config:
    trustedHosts:
      - { name: dsh.example.com }
- id: easydsh
  name: easydsh/main
  config:
    publicHostname: dsh.example.com
`
  const weird = rewriteProfilePatch(weirdPatch)
  assert.equal(weird.changed, true)
  assert.deepEqual(weird.trustedHostsRemoved, [])
  assert.match(weird.text, /\{ name: dsh\.example\.com \}/u)
})

test('profile patch handles block-header comments, flow config and same-indent sequences', () => {
  const headerComment = rewriteProfilePatch(`- id: connection
  name: "@deepseek-ai/dsh-client-connection"
  config:
    trustedHosts: # keep in sync
    - dsh.example.com
    - keep.example.org
- id: easydsh
  name: easydsh/main
  config: # inline note
    publicHostname: dsh.example.com
    managedTrustedHosts: # managed list
    - dsh.example.com
`)
  assert.equal(headerComment.changed, true)
  assert.deepEqual(headerComment.hostnames, [{ hostname: 'dsh.example.com', managedAccessAppId: '' }])
  assert.deepEqual(headerComment.trustedHostsRemoved, ['dsh.example.com'])
  assert.match(headerComment.text, /trustedHosts: # keep in sync\n    - keep\.example\.org/u)
  assert.doesNotMatch(headerComment.text, /- dsh\.example\.com/u)

  const flowConfig = rewriteProfilePatch(`- id: easydsh
  name: easydsh/main
  config: { publicHostname: dsh.example.com }
`)
  assert.equal(flowConfig.changed, true)
  assert.deepEqual(flowConfig.hostnames, [])
  assert.ok(flowConfig.notes.some((note) => /config 使用行内写法/u.test(note)))

  const emptyFlowConfig = rewriteProfilePatch(`- id: easydsh
  name: easydsh/main
  config: {}
`)
  assert.equal(emptyFlowConfig.changed, true)
  assert.deepEqual(emptyFlowConfig.hostnames, [])
  assert.equal(emptyFlowConfig.notes.some((note) => /config 使用行内写法/u.test(note)), false)

  const merged = rewriteProfilePatch(`- id: cloudflare-remote
  name: dsh-cloudflare-remote
  config:
    publicHostname: dsh.example.com
    managedAccessAppId: stale-app
- id: easydsh
  name: easydsh/main
  config:
    publicHostname: dsh.example.com
    managedAccessAppId: app-1
`)
  assert.deepEqual(merged.hostnames, [{ hostname: 'dsh.example.com', managedAccessAppId: 'app-1' }])
})

test('profile patch keeps unrelated rows, comments and the top-level list shape', () => {
  const empty = rewriteProfilePatch(`# only owned rows
- id: easydsh
  name: easydsh/main
  config:
    enabled: true
`)
  assert.equal(empty.changed, true)
  assert.match(empty.text, /# only owned rows\n\[\]\n?$/u)

  const insert = rewriteProfilePatch(`- insert:
    - id: easydsh-ext
      name: easydsh/main
`)
  assert.equal(insert.changed, false)
  assert.equal(insert.removedRows.length, 0)

  const invalidHost = rewriteProfilePatch(`- id: easydsh
  name: easydsh/main
  config:
    publicHostname: "not a host"
`)
  assert.equal(invalidHost.changed, true)
  assert.deepEqual(invalidHost.hostnames, [])
  assert.ok(invalidHost.notes.some((note) => /publicHostname 无效/u.test(note)))

  const expressionHost = rewriteProfilePatch(`- id: easydsh
  name: easydsh/main
  config:
    publicHostname: !!js "dsh.example.com"
`)
  assert.equal(expressionHost.changed, true)
  assert.deepEqual(expressionHost.hostnames, [])
  assert.ok(expressionHost.notes.some((note) => /publicHostname 是表达式/u.test(note)))
})

test('dependency keys that escape node_modules are never treated as owned or deleted', async () => {
  const manifest = defaultManifest()
  manifest.dependencies['../escaped-easydsh'] = 'file:../escaped-easydsh'
  const fixture = makeFixture({ manifest })
  try {
    const outside = join(fixture.profileDir, 'escaped-easydsh')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'package.json'), JSON.stringify({ name: 'easydsh' }))
    const plan = planUninstall({ profileDir: fixture.profileDir, env: {} })
    assert.deepEqual(plan.depKeys, ['easydsh'])
    assert.equal(plan.binShims.some((shim) => shim.includes('escaped-easydsh')), false)
    const outcome = await applyUninstall({ profileDir: fixture.profileDir, env: {}, skipCloud: true, runPnpm: pnpmStub().run })
    assert.equal(outcome.ok, true, outcome.error)
    assert.equal(existsSync(join(outside, 'package.json')), true, 'external directory stays untouched')
    const manifestAfter = JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'))
    assert.equal(manifestAfter.dependencies['../escaped-easydsh'], 'file:../escaped-easydsh')
  } finally {
    fixture.cleanup()
  }
})

test('a local step failure still reports the Cloudflare work already done', async () => {
  const fixture = makeFixture()
  try {
    const outcome = await applyUninstall({
      profileDir: fixture.profileDir,
      env: {},
      cleanupCloudflare: cleanupStub().cleanup,
      runPnpm: () => {
        throw new Error('pnpm exploded')
      },
    })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.exitCode, 1)
    assert.match(outcome.error, /本地清理存在未完成的步骤/u)
    assert.match(outcome.error, /本地清理中断：pnpm exploded/u)
    assert.ok(outcome.notes.some((note) => /Access 应用已删除/u.test(note)), 'cloud summary survives a local failure')
  } finally {
    fixture.cleanup()
  }
})

test('--check previews an orphan node_modules copy', async () => {
  const manifest = defaultManifest()
  delete manifest.dependencies.easydsh
  manifest.dsh.profile.bundles = ['@deepseek-ai/dsh-base']
  const fixture = makeFixture({ manifest, patch: null, workspace: null, credentials: null, modulesState: null, workspaceState: null })
  try {
    const stdout = []
    const code = await runUninstallCli(['--profile-dir', fixture.profileDir], { env: {}, stdout: (line) => stdout.push(line), stderr: () => {} })
    assert.equal(code, 0)
    assert.ok(stdout.some((line) => /残留的 node_modules\/easydsh/u.test(line)))
  } finally {
    fixture.cleanup()
  }
})

test('an orphan node_modules copy without a dependency entry is still removed', async () => {
  const manifest = defaultManifest()
  delete manifest.dependencies.easydsh
  manifest.dsh.profile.bundles = ['@deepseek-ai/dsh-base', '@local/dsh-pure']
  const fixture = makeFixture({ manifest, patch: null, workspace: null, credentials: null, modulesState: null, workspaceState: null })
  try {
    const outcome = await applyUninstall({ profileDir: fixture.profileDir, env: {}, skipCloud: true })
    assert.equal(outcome.ok, true, outcome.error)
    assert.equal(existsSync(join(fixture.profileDir, 'node_modules', 'easydsh')), false)
    assert.equal(existsSync(join(fixture.profileDir, 'node_modules', '.bin', 'easydsh-update')), false)
    assert.ok(outcome.notes.some((note) => /残留的 node_modules/u.test(note)))
  } finally {
    fixture.cleanup()
  }
})

test('credentials rewrite handles quotes, CRLF, other refs and unknown layouts', () => {
  const quoted = `version: 1\r\nrecords:\r\n  scope/id:\r\n    kind: api-key\r\n    key: keep\r\nrefs:\r\n  CLOUDFLARE_API_TOKEN: "cf-api-token-for-tests"\r\n  CLOUDFLARE_TUNNEL_TOKEN: 'tunnel-token'\r\n  OTHER_KEY: keep-me\r\n`
  const result = rewriteCredentialRefs(quoted)
  assert.equal(result.changed, true)
  assert.deepEqual(result.removedKeys, ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_TUNNEL_TOKEN'])
  assert.equal(result.text, `version: 1\r\nrecords:\r\n  scope/id:\r\n    kind: api-key\r\n    key: keep\r\nrefs:\r\n  OTHER_KEY: keep-me\r\n`)

  const absent = rewriteCredentialRefs('version: 1\nrefs:\n  OTHER_KEY: keep-me\n')
  assert.equal(absent.changed, false)

  const emptyRefs = rewriteCredentialRefs('version: 1\nrefs: {}\n')
  assert.equal(emptyRefs.changed, false)

  const emptied = rewriteCredentialRefs(`version: 1
refs:
  CLOUDFLARE_TUNNEL_TOKEN: ${TUNNEL_TOKEN}
  CLOUDFLARE_API_TOKEN: ${API_TOKEN}
`)
  assert.equal(emptied.changed, true)
  assert.equal(emptied.text, 'version: 1\nrefs: {}\n')

  const emptiedWithNote = rewriteCredentialRefs('version: 1\nrefs: # note\n  CLOUDFLARE_API_TOKEN: tok\n')
  assert.equal(emptiedWithNote.text, 'version: 1\nrefs: {} # note\n')

  const flat = rewriteCredentialRefs('CLOUDFLARE_API_TOKEN: abc\n')
  assert.equal(flat.changed, false)
  assert.ok(flat.notes.some((note) => /旧版扁平布局/u.test(note)))
})

test('credentials cleanup skips when the DSH lock is held by a live process and takes over a stale lock', async () => {
  const fixture = makeFixture()
  try {
    const lockPath = `${fixture.credentialsPath}.lock`
    writeFileSync(lockPath, `${process.pid}\n`)
    const cloud = cleanupStub()
    const busy = await applyUninstall({
      profileDir: fixture.profileDir,
      env: {},
      cleanupCloudflare: cloud.cleanup,
      runPnpm: pnpmStub().run,
    })
    assert.equal(busy.ok, true, busy.error)
    assert.equal(readFileSync(fixture.credentialsPath, 'utf8'), PROJECT_CREDENTIALS)
    assert.ok(busy.notes.some((note) => /跳过该文件清理/u.test(note)))
    rmSync(lockPath, { force: true })

    const second = makeFixture()
    try {
      const staleLock = `${second.credentialsPath}.lock`
      writeFileSync(staleLock, '2147483646\n')
      const recovered = await applyUninstall({
        profileDir: second.profileDir,
        env: {},
        cleanupCloudflare: cleanupStub().cleanup,
        runPnpm: pnpmStub().run,
      })
      assert.equal(recovered.ok, true, recovered.error)
      assert.equal(readFileSync(second.credentialsPath, 'utf8'), PROJECT_CREDENTIALS_AFTER)
      assert.equal(existsSync(staleLock), false)
    } finally {
      second.cleanup()
    }
  } finally {
    fixture.cleanup()
  }
})

test('pnpm failure falls back to direct manifest and node_modules removal', async () => {
  const fixture = makeFixture()
  try {
    const manifestPath = join(fixture.profileDir, 'package.json')
    const cloud = cleanupStub()
    const failing = pnpmStub({ remove: false })
    const outcome = await applyUninstall({
      profileDir: fixture.profileDir,
      env: {},
      cleanupCloudflare: cloud.cleanup,
      runPnpm: failing.run,
    })
    assert.equal(outcome.ok, true, outcome.error)
    assert.ok(outcome.notes.some((note) => /pnpm remove failed/u.test(note)))
    assert.ok(outcome.notes.some((note) => /pnpm-lock\.yaml 未同步/u.test(note)))
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    assert.deepEqual(manifest.dependencies, { '@local/dsh-pure': 'github:chenpey/DSH-Pure' })
    assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@local/dsh-pure'])
    assert.equal(existsSync(join(fixture.profileDir, 'node_modules', 'easydsh')), false)
    assert.equal(existsSync(join(fixture.profileDir, 'node_modules', '.bin', 'easydsh')), false)
    assert.equal(existsSync(join(fixture.profileDir, 'node_modules', '.bin', 'easydsh-uninstall')), false)
  } finally {
    fixture.cleanup()
  }
})

test('fallback unlinks a store symlink without touching its external target', async () => {
  const fixture = makeFixture()
  try {
    const external = mkdtempSync(join(tmpdir(), 'easydsh-store-'))
    try {
      writeFileSync(join(external, 'package.json'), JSON.stringify({ name: 'easydsh' }))
      rmSync(join(fixture.profileDir, 'node_modules', 'easydsh'), { recursive: true, force: true })
      symlinkSync(external, join(fixture.profileDir, 'node_modules', 'easydsh'))
      const outcome = await applyUninstall({
        profileDir: fixture.profileDir,
        env: {},
        skipCloud: true,
        runPnpm: () => ({ ok: false, skipped: true, reason: 'no pnpm' }),
      })
      assert.equal(outcome.ok, true, outcome.error)
      assert.equal(existsSync(join(fixture.profileDir, 'node_modules', 'easydsh')), false)
      assert.equal(existsSync(join(external, 'package.json')), true)
    } finally {
      rmSync(external, { recursive: true, force: true })
    }
  } finally {
    fixture.cleanup()
  }
})

test('a directory that is not a DSH profile is rejected without changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'easydsh-not-profile-'))
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'easydsh', version: '0.9.1' }))
    writeFileSync(join(dir, 'cordis.patch.yml'), PROJECT_PATCH)
    const plan = planUninstall({ profileDir: dir, env: {} })
    assert.equal(plan.ok, false)
    assert.match(plan.error, /not a DSH profile directory/u)
    const outcome = await applyUninstall({ profileDir: dir, env: {}, skipCloud: true })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.exitCode, 2)
    assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), PROJECT_PATCH)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a symlinked cordis.patch.yml is skipped in both plan and apply', async () => {
  const fixture = makeFixture({ patch: null })
  try {
    const target = join(fixture.root, 'linked-patch.yml')
    writeFileSync(target, PROJECT_PATCH)
    symlinkSync(target, join(fixture.profileDir, 'cordis.patch.yml'))
    const plan = planUninstall({ profileDir: fixture.profileDir, env: {} })
    assert.equal(plan.ok, true)
    assert.deepEqual(plan.cloud.hostnames, [])
    assert.deepEqual(plan.files.patch.removedRows, [])
    assert.ok(plan.files.patch.notes.some((note) => /不是普通文件/u.test(note)))
    const cleaned = []
    const outcome = await applyUninstall({
      profileDir: fixture.profileDir,
      env: {},
      cleanupCloudflare: async (params) => {
        cleaned.push(params)
        return { errors: [] }
      },
      runPnpm: pnpmStub().run,
    })
    assert.equal(outcome.ok, true, outcome.error)
    assert.deepEqual(cleaned, [])
    assert.equal(readFileSync(target, 'utf8'), PROJECT_PATCH)
    assert.equal(lstatSync(join(fixture.profileDir, 'cordis.patch.yml')).isSymbolicLink(), true)
  } finally {
    fixture.cleanup()
  }
})

test('parseUninstallArgs validates flags and modes', () => {
  assert.deepEqual(parseUninstallArgs([]), { ok: true, apply: false, skipCloud: false, options: {} })
  assert.deepEqual(parseUninstallArgs(['--apply']), { ok: true, apply: true, skipCloud: false, options: {} })
  assert.deepEqual(parseUninstallArgs(['--apply', '--skip-cloud']), { ok: true, apply: true, skipCloud: true, options: {} })
  assert.deepEqual(parseUninstallArgs(['--profile-dir', '/tmp/x', '--check']), { ok: true, apply: false, skipCloud: false, options: { profileDir: '/tmp/x' } })
  assert.equal(parseUninstallArgs(['--check', '--apply']).ok, false)
  assert.equal(parseUninstallArgs(['--skip-cloud']).ok, false)
  assert.equal(parseUninstallArgs(['--profile-dir']).ok, false)
  assert.equal(parseUninstallArgs(['--profile-dir', '--apply']).ok, false)
  assert.equal(parseUninstallArgs(['--unknown']).ok, false)
})

test('runUninstallCli reports usage errors and previews without changing files', async () => {
  const fixture = makeFixture()
  try {
    const stderr = []
    assert.equal(await runUninstallCli(['--skip-cloud'], { profileDir: fixture.profileDir, env: {}, stderr: (line) => stderr.push(line) }), 2)
    assert.match(stderr.join('\n'), /--skip-cloud requires --apply/u)

    const stdout = []
    const code = await runUninstallCli(['--profile-dir', fixture.profileDir], {
      env: {},
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    })
    assert.equal(code, 0)
    assert.ok(stdout.some((line) => line.includes('Cloudflare 云端资源')))
    assert.ok(stdout.some((line) => line.includes('connection.trustedHosts')))
    assert.ok(stdout.some((line) => line.includes('仅预览')))
    assert.equal(readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), PROJECT_PATCH)
  } finally {
    fixture.cleanup()
  }
})

test('easydsh-uninstall CLI runs end to end with --skip-cloud and falls back without pnpm', () => {
  const fixture = makeFixture()
  try {
    const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DSH_HOME: fixture.root }
    const check = spawnSync(process.execPath, [cli, '--profile-dir', fixture.profileDir], { encoding: 'utf8', env })
    assert.equal(check.status, 0, check.stderr)
    assert.match(check.stdout, /\[check\]/u)
    assert.equal(readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), PROJECT_PATCH)

    const applied = spawnSync(process.execPath, [cli, '--profile-dir', fixture.profileDir, '--apply', '--skip-cloud'], { encoding: 'utf8', env })
    assert.equal(applied.status, 0, applied.stderr)
    assert.match(applied.stdout, /EasyDSH 已完全卸载/u)
    assert.equal(readFileSync(join(fixture.profileDir, 'cordis.patch.yml'), 'utf8'), PROJECT_PATCH_AFTER)
    assert.equal(readFileSync(fixture.credentialsPath, 'utf8'), PROJECT_CREDENTIALS_AFTER)
    assert.equal(readFileSync(join(fixture.profileDir, 'pnpm-workspace.yaml'), 'utf8'), PROJECT_WORKSPACE_AFTER)
    const manifest = JSON.parse(readFileSync(join(fixture.profileDir, 'package.json'), 'utf8'))
    assert.deepEqual(manifest.dependencies, { '@local/dsh-pure': 'github:chenpey/DSH-Pure' })
    assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@local/dsh-pure'])
    assert.equal(existsSync(join(fixture.profileDir, 'node_modules', 'easydsh')), false)
    assert.equal(existsSync(join(fixture.profileDir, 'node_modules', '.bin', 'easydsh')), false)
    assert.equal(lstatSync(join(fixture.profileDir, 'node_modules', '.bin', 'unrelated')).isSymbolicLink(), true)
  } finally {
    fixture.cleanup()
  }
})

test('easydsh-uninstall fails closed when the directory is not a DSH profile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'easydsh-cli-not-profile-'))
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'other' }))
    const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' }
    const result = spawnSync(process.execPath, [cli, '--profile-dir', dir], { encoding: 'utf8', env })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /not a DSH profile directory/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
