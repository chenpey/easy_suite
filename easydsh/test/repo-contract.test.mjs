import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { cp, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/+$/, '')
const read = (relativePath) => readFile(join(root, relativePath), 'utf8')
const pkg = JSON.parse(await read('package.json'))
const lock = JSON.parse(await read('package-lock.json'))

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function expandExportTarget(pattern) {
  const segments = pattern.replace(/^\.\//, '').split('/')
  const starIndex = segments.findIndex((segment) => segment.includes('*'))
  if (starIndex === -1) return [join(root, ...segments)]
  const base = join(root, ...segments.slice(0, starIndex))
  let entries
  try {
    entries = readdirSync(base, { withFileTypes: true })
  } catch {
    return []
  }
  const matcher = new RegExp(`^${segments[starIndex].split('*').map(escapeRegExp).join('.*')}$`)
  const rest = segments.slice(starIndex + 1)
  const matches = []
  for (const entry of entries) {
    if (!matcher.test(entry.name)) continue
    if (rest.length === 0) {
      matches.push(join(root, ...segments.slice(0, starIndex), entry.name))
    } else if (entry.isDirectory()) {
      matches.push(...expandExportTarget(`./${[...segments.slice(0, starIndex), entry.name, ...rest].join('/')}`))
    }
  }
  return matches
}

test('package manifest is the standalone easydsh bundle with no install-time hooks', () => {
  assert.equal(pkg.name, 'easydsh')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.equal(lock.name, pkg.name)
  assert.equal(lock.version, pkg.version)
  assert.equal(lock.packages[''].name, pkg.name)
  assert.equal(lock.packages[''].version, pkg.version)
  assert.equal(pkg.private, undefined)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.dependencies, undefined)
  assert.deepEqual(Object.keys(pkg.devDependencies).sort(), ['@deepseek-ai/schemastery', 'esbuild'])
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.deepEqual(pkg.bin, {
    'easydsh-update': './scripts/easydsh-update.mjs',
    'easydsh-uninstall': './scripts/easydsh-uninstall.mjs',
  })
  assert.equal(pkg.scripts.build, 'node scripts/build.mjs')
  assert.equal(pkg.scripts['check:dist'], 'node scripts/check-dist.mjs')
  assert.equal(pkg.scripts.test, 'node --test')
  for (const script of ['prepare', 'prepack', 'postinstall', 'install']) {
    assert.equal(pkg.scripts[script], undefined, `unexpected install-time script: ${script}`)
  }
  assert.match(pkg.engines.dsh, /\^0\.3\.0-rc\.4/)
  assert.match(pkg.engines.node, />=22\.19\.0/)
  assert.match(pkg.repository.url, /chenpey\/easy_suite\.git/)
  assert.equal(pkg.repository.directory, 'easydsh')
})

test('bin targets exist, carry a node shebang, are executable and match the lockfile', async () => {
  assert.deepEqual(lock.packages[''].bin, {
    'easydsh-update': 'scripts/easydsh-update.mjs',
    'easydsh-uninstall': 'scripts/easydsh-uninstall.mjs',
  })
  for (const [name, target] of Object.entries(pkg.bin)) {
    assert.equal(lock.packages[''].bin[name], target.slice(2), `lockfile bin drift for ${name}`)
    const file = join(root, target)
    assert.equal(existsSync(file), true, `bin ${name} target missing: ${target}`)
    assert.match(await readFile(file, 'utf8'), /^#!\/usr\/bin\/env node\n/, `bin ${name} needs a node shebang`)
    if (process.platform !== 'win32') assert.notEqual((await stat(file)).mode & 0o111, 0, `bin ${name} target must be executable`)
  }
})

test('published scripts only import files covered by package files', async () => {
  const published = new Set(pkg.files.map((entry) => entry.replace(/^\.\//u, '')))
  for (const script of pkg.files.filter((entry) => entry.startsWith('scripts/'))) {
    const source = await read(script)
    for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/gu)) {
      const spec = match[1] ?? match[2]
      if (!spec.startsWith('.')) continue
      const target = relative(root, resolve(dirname(join(root, script)), spec))
      const covered = [...published].some((entry) => target === entry || target.startsWith(`${entry}/`))
      assert.equal(covered, true, `${script} imports ${spec}, which package files do not publish`)
    }
  }
})

test('exports cover the carrier, main plugin, admin API, client, locales, icons and metadata', () => {
  assert.deepEqual(pkg.exports, {
    '.': './index.js',
    './main': './dist/index.js',
    './admin': './dist/admin.js',
    './client': './dist/client.js',
    './locale/*.json': './locale/*.json',
    './main/locale/*.json': './main/locale/*.json',
    './admin/locale/*.json': './admin/locale/*.json',
    './icon': './icon.svg',
    './main/icon': './icon.svg',
    './admin/icon': './icon.svg',
    './package.json': './package.json',
  })
  for (const required of ['index.js', 'dist', 'cordis.patch.yml', 'locale', 'main/locale', 'admin/locale', 'icon.svg', 'docs', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'scripts/easydsh-update.mjs', 'scripts/easydsh-uninstall.mjs', 'scripts/lifecycle-core.mjs', 'scripts/uninstall-core.mjs']) {
    assert.equal(pkg.files.includes(required), true, `files is missing ${required}`)
  }
  assert.deepEqual(pkg.files.filter((entry) => entry.startsWith('scripts/')).sort(), ['scripts/easydsh-uninstall.mjs', 'scripts/easydsh-update.mjs', 'scripts/lifecycle-core.mjs', 'scripts/uninstall-core.mjs'])
  for (const forbidden of ['src', 'test', 'tests', 'remote', 'node_modules', '.easydsh-build.lock', 'scripts/build.mjs', 'scripts/build-core.mjs', 'scripts/check-dist.mjs', 'scripts/esbuild-loader.mjs']) {
    assert.equal(pkg.files.some((entry) => entry === forbidden || entry.startsWith(`${forbidden}/`)), false, `files must not publish ${forbidden}`)
  }
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    assert.equal(typeof target, 'string', `export ${subpath} must map to a string target`)
    assert.ok(target.startsWith('./'), `export ${subpath} target must be relative: ${target}`)
    const matches = target.includes('*') ? expandExportTarget(target) : [join(root, target.slice(2))]
    if (target.includes('*')) assert.ok(matches.length > 0, `export ${subpath} target ${target} matched no files`)
    for (const match of matches) {
      assert.ok(existsSync(match), `export ${subpath} target missing: ${match}`)
      const relative = match.slice(root.length + 1)
      if (subpath === './package.json') continue
      assert.ok(pkg.files.some((entry) => relative === entry || relative.startsWith(`${entry}/`)), `export target is not covered by files: ${relative}`)
    }
  }
})

test('root entry is an inert bare-package carrier and the patch keeps main/admin recoverable', async () => {
  const carrier = await import('../index.js')
  assert.equal(carrier.name, 'easydsh-client')
  assert.equal(typeof carrier.apply, 'function')
  assert.equal(carrier.apply(), undefined)
  const patch = await read('cordis.patch.yml')
  assert.match(patch, /- id: easydsh-client\n\s+name: easydsh\n/)
  assert.match(patch, /- id: easydsh\n\s+name: easydsh\/main\n/)
  assert.match(patch, /- id: easydsh-admin\n\s+name: easydsh\/admin\n/)
  assert.equal((patch.match(/^    - id: /gm) ?? []).length, 3)
  for (const old of ['dsh-pi-client', 'dsh-remote', 'dsh-remote-admin', '@local/dsh-pi']) {
    assert.equal(patch.includes(old), false, `patch still references ${old}`)
  }
})

test('browser module id, page slot key, locale namespace and API routes use easydsh identities', async () => {
  const client = await read('src/client.js')
  assert.match(client, /__ModuleLoader__\.load\(\{\s*id: 'easydsh'/)
  assert.match(client, new RegExp(`PAGE_KEY = '${escapeRegExp(`${pkg.name}#easydsh`)}'`))
  assert.match(client, /const NS = 'easydsh'/)
  assert.match(client, /const API = 'easydsh\/api\/config'/)
  assert.match(client, /const PROVISION_API = 'easydsh\/api\/provision'/)
  assert.match(client, /const CLEANUP_API = 'easydsh\/api\/cleanup'/)
  assert.match(client, /PREP_URL = 'https:\/\/github\.com\/chenpey\/easy_suite\/blob\/main\/easydsh\/README\.md'/)
  assert.doesNotMatch(client, /DSH-Remote|dsh-remote|dshRemote|DSH-Pi|@local\/dsh-pi/)
  assert.doesNotMatch(client, /@local\//)
})

test('root, main and admin display metadata, configuration preview and icon are present and valid', async () => {
  for (const language of ['en', 'zh']) {
    const bundle = JSON.parse(await read(`locale/${language}.json`)).meta
    assert.equal(bundle.title, 'EasyDSH')
    assert.ok(bundle.description.trim().length > 0)
    assert.equal(bundle.detail, language === 'zh' ? 'docs/DETAIL.zh.md' : 'docs/DETAIL.en.md')
    assert.match(await read(bundle.detail), /preview-config/)
    assert.equal(/DSH-Pi|DSH-Remote|dsh-remote|非官方|未实测|未验证|fail-closed|legacy|迁移|安全提示/.test(bundle.description), false)
    assert.match(bundle.description, /easydsh-update/)
    assert.match(bundle.description, /easydsh-uninstall/)
    const mainTitle = language === 'zh' ? 'EasyDSH 远程访问' : 'EasyDSH remote access'
    const main = JSON.parse(await read(`main/locale/${language}.json`)).meta
    assert.equal(main.title, mainTitle)
    assert.notEqual(bundle.title, main.title)
    const admin = JSON.parse(await read(`admin/locale/${language}.json`)).meta
    assert.equal(admin.title, language === 'zh' ? 'EasyDSH 管理接口' : 'EasyDSH admin')
    for (const meta of [main, admin]) {
      assert.ok(meta.description.trim().length > 0)
      assert.equal(/DSH-Pi|DSH-Remote|dsh-remote|非官方|未实测|未验证|fail-closed|legacy|迁移|安全提示/.test(meta.description), false)
    }
  }
  const iconPath = join(root, 'icon.svg')
  const icon = await readFile(iconPath)
  const iconStat = await stat(iconPath)
  assert.ok(iconStat.size > 0 && iconStat.size <= 256 * 1024)
  assert.match(icon.toString('utf8'), /^<svg[^>]+viewBox="0 0 64 64"/)
  for (const preview of ['docs/preview-config.svg', 'docs/preview-config.en.svg']) {
    assert.match(await read(preview), /<svg[^>]+width="\d+"/)
    assert.ok((await stat(join(root, preview))).size > 0)
  }
  for (const name of ['docs/DETAIL.en.md', 'docs/DETAIL.zh.md']) {
    const detail = await read(name)
    assert.doesNotMatch(detail, /preview\.svg|preview\.en\.svg/, 'detail pages show the configuration entry, not a competing install flow')
    for (const match of detail.matchAll(/\]\(([^)]+\.svg)\)/g)) {
      assert.ok(existsSync(join(root, name, '..', match[1])), `missing detail image ${match[1]} referenced by ${name}`)
    }
  }
  for (const removed of ['docs/preview.svg', 'docs/preview.en.svg']) assert.equal(existsSync(join(root, removed)), false)
})

test('dist artifacts match src, carry the EasyDSH banner and never contain stale branding', async () => {
  const result = spawnSync(process.execPath, ['scripts/check-dist.mjs'], { cwd: root, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /dist matches src/)
  const bundle = await read('dist/index.js')
  assert.match(bundle, /^\/\* easydsh \| MIT \| bundles @deepseek-ai\/schemastery & @deepseek-ai\/cosmokit \(MIT\) \*\//)
  assert.equal(bundle.includes('easydsh: lifecycle'), true)
  assert.equal(bundle.includes('DSH-Pi'), false)
  assert.equal(bundle.includes('dsh-pi'), false)
  const admin = await read('dist/admin.js')
  assert.match(admin, /^\/\* easydsh \| MIT \*\//)
  assert.equal(admin.includes('EasyDSH'), true)
  assert.equal(admin.includes('easydsh-admin'), true)
  assert.equal(admin.includes('DSH-Pi'), false)
  assert.equal(admin.includes('dsh-pi'), false)
  assert.equal(admin.includes('legacy-remote-enabled'), false)
  const client = await read('dist/client.js')
  assert.match(client, /__ModuleLoader__\.load\(\{\s*id: 'easydsh'/)
  assert.equal(client, await read('src/client.js'))
  const cloudflare = await read('dist/cloudflare.js')
  assert.match(cloudflare, /^\/\* easydsh \| MIT \*\//)
  assert.equal(cloudflare.includes('cleanupCloudflare'), true)
  assert.equal(cloudflare.includes('normalizePublicHostname'), true)
})

test('runtime sources remove old branding except controlled migration constants', async () => {
  for (const file of ['index.js', 'admin.js', 'client.js', 'cloudflare.js', 'cloudflared-env.js', 'cloudflared.js', 'config.js', 'errors.js', 'jwt.js', 'peers.js', 'trust-probe.js', 'access-login-retry.js']) {
    const source = await read(`src/${file}`)
    assert.equal(source.includes('@local/dsh-pi'), false, `${file} still references @local/dsh-pi`)
    assert.equal(source.includes('DSH-Pi'), false, `${file} still references DSH-Pi`)
    assert.equal(source.includes('dsh-pi'), false, `${file} still references dsh-pi`)
    if (file !== 'cloudflare.js') {
      assert.equal(source.includes('DSH-Remote') || source.includes('dsh-remote'), false, `${file} still contains legacy branding`)
    }
  }
  const cloudflare = await read('src/cloudflare.js')
  assert.equal((cloudflare.match(/DSH-Remote/g) ?? []).length, 1, 'only the legacy display-name constant may name DSH-Remote')
  assert.equal((cloudflare.match(/dsh-remote/g) ?? []).length, 2, 'only the legacy tunnel constant and its documentation may name dsh-remote')
  assert.match(cloudflare, /LEGACY_DISPLAY_NAMES = Object\.freeze\(\['DSH-Remote'\]\)/)
  assert.match(cloudflare, /LEGACY_SHARED_TUNNEL_NAMES = Object\.freeze\(\['dsh-remote'\]\)/)
  const retry = await read('src/access-login-retry.js')
  assert.match(retry, /<title>EasyDSH<\/title>/)
  assert.match(retry, /Continue to EasyDSH/)
  assert.match(retry, /__Host-easydsh_access_retry/)
})

test('check-dist fails closed when esbuild is unavailable, dist is stale, or extra files exist', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'easydsh-check-'))
  try {
    for (const entry of ['src', 'scripts', 'dist', 'package.json']) {
      await cp(join(root, entry), join(fixture, entry), { recursive: true })
    }
    const missingDeps = spawnSync(process.execPath, ['scripts/check-dist.mjs'], { cwd: fixture, encoding: 'utf8' })
    assert.notEqual(missingDeps.status, 0)
    assert.match(missingDeps.stderr, /npm ci --ignore-scripts/)

    await symlink(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir')
    await writeFile(join(fixture, 'dist/index.js'), '// stale\n')
    const stale = spawnSync(process.execPath, ['scripts/check-dist.mjs'], { cwd: fixture, encoding: 'utf8' })
    assert.notEqual(stale.status, 0)
    assert.match(stale.stderr, /dist is out of date with src: index\.js/)

    await cp(join(root, 'dist/index.js'), join(fixture, 'dist/index.js'))
    await writeFile(join(fixture, 'dist/extra.js'), '// leftover\n')
    const extra = spawnSync(process.execPath, ['scripts/check-dist.mjs'], { cwd: fixture, encoding: 'utf8' })
    assert.notEqual(extra.status, 0)
    assert.match(extra.stderr, /extra\.js \(unexpected\)/)
  } finally {
    await rm(fixture, { recursive: true, force: true })
  }
})

test('README exposes only three lifecycle commands while keeping positive configuration guidance', async () => {
  const readme = await read('README.md')
  assert.match(readme, new RegExp(`当前版本：\x60${escapeRegExp(pkg.version)}\x60`))
  const commands = readme.split('\n').filter((line) => line.startsWith('dsh plugin '))
  assert.deepEqual(commands, [
    'dsh plugin --profile desktop add "github:chenpey/easy_suite#main&path:/easydsh"',
    'dsh plugin --profile desktop exec easydsh-update',
    'dsh plugin --profile desktop exec easydsh-uninstall --apply',
  ])
  assert.doesNotMatch(readme, /dlx|easydsh install|easydsh update|easydsh uninstall|--version|easydsh help|--help|exec easydsh |DSH-Pi|DSH-Remote|dsh-remote|非官方|未实测|未验证|fail-closed|legacy|迁移/)
  assert.match(readme, /核心特性/)
  assert.match(readme, /启用与一键配置/)
  assert.match(readme, /日常管理/)
  assert.match(readme, /docs\/preparation-guide\.md/)
  assert.match(readme, /docs\/remote-access\.md/)
  assert.match(readme, /docs\/preview-config\.svg/)
  assert.match(readme, /npm ci --ignore-scripts/)
  assert.match(readme, /npm run build/)
  assert.match(readme, /npm run check:dist/)
  assert.match(readme, /npm test/)
  const guide = await read('docs/preparation-guide.md')
  assert.match(guide, /EasyDSH/)
  assert.match(guide, /cloudflared/)
  assert.match(guide, /cfut_/)
  assert.match(guide, /Cloudflare Tunnel/)
  const features = await read('docs/remote-access.md')
  assert.match(features, /功能概览/)
  assert.match(features, /一键配置/)
  assert.match(features, /日常管理/)
  assert.match(features, /内部配置字段/)
  assert.match(features, /owner/)
  assert.match(features, /cloudflared/)
  assert.match(features, /DSH Credentials/)
  const positiveText = [readme, guide, features, await read('locale/en.json'), await read('locale/zh.json'), await read('main/locale/en.json'), await read('main/locale/zh.json'), await read('admin/locale/en.json'), await read('admin/locale/zh.json')].join('\n')
  assert.doesNotMatch(positiveText, /DSH-Pi|DSH-Remote|dsh-remote|非官方|未实测|未验证|fail-closed|legacy|迁移|安全提示|未找到|不支持|拒绝/, 'EasyDSH user-facing descriptions stay positive and focused')
})

test('version configuration synchronizes EasyDSH npm files and README from package.json', async () => {
  const config = JSON.parse(await read('version.config.json'))
  assert.equal(config.title, 'EasyDSH')
  assert.equal(config.order, 6)
  assert.deepEqual(config.source, { type: 'json', path: 'package.json', field: 'version' })
  assert.deepEqual(config.targets, [
    { type: 'npm', path: 'package.json', lock: 'package-lock.json' },
    { type: 'readme', path: 'README.md' },
  ])
  assert.match(await read('LICENSE'), /^MIT License/)
  assert.match(await read('THIRD_PARTY_NOTICES.md'), /@deepseek-ai\/schemastery/)
  assert.match(await read('THIRD_PARTY_NOTICES.md'), /@deepseek-ai\/cosmokit/)
})
