/**
 * Build a self-contained single-file executable of Easy Remote (with `web/`
 * embedded) so Codex plugin users never need Node.js installed locally.
 *
 * Supports:
 *   --mode auto (default): prefers `bun build --compile`, falls back to Node SEA
 *   --mode bun           : compile with `bun build --compile`
 *   --mode sea           : bundle with esbuild and compile with Node 22+ SEA
 *   --target <os-arch>   : optional output label (default: `${process.platform}-${process.arch}`)
 *   --out <path>         : optional explicit output path
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmod, copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const WEB_DIR = join(ROOT, 'web')
const OUT_DIR = join(ROOT, 'dist', 'bin')

function parseArgs(argv) {
  const opts = { mode: 'auto', target: `${process.platform}-${process.arch}`, out: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--mode' && argv[i + 1]) opts.mode = argv[++i]
    else if (arg === '--target' && argv[i + 1]) opts.target = argv[++i]
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i]
  }
  return opts
}

async function collectWebAssets(dir, prefix = '') {
  const entries = await readdir(dir, { withFileTypes: true })
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const assets = []
  for (const entry of entries) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      assets.push(...await collectWebAssets(full, relative))
    } else if (entry.isFile()) {
      const data = await readFile(full)
      assets.push([relative, data.toString('base64')])
    }
  }
  return assets
}

function commandWorks(cmd, args = ['--version']) {
  const res = spawnSync(cmd, args, { stdio: 'ignore' })
  return res.status === 0
}

function runChecked(cmd, args, cwd = ROOT) {
  const res = spawnSync(cmd, args, { cwd, stdio: 'inherit' })
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited with code ${res.status ?? 'null'}`)
  }
}

async function loadEsbuild() {
  const candidates = [
    join(ROOT, 'node_modules', 'esbuild', 'lib', 'main.js'),
    join(ROOT, 'src', 'adapters', 'dsh', 'node_modules', 'esbuild', 'lib', 'main.js'),
  ]
  for (const candidate of candidates) {
    try {
      return await import(pathToFileURL(candidate).href)
    } catch {
      // Try next location.
    }
  }
  throw new Error('找不到 esbuild，请先在项目根目录运行 npm install')
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  const assets = await collectWebAssets(WEB_DIR)

  await mkdir(OUT_DIR, { recursive: true })
  const stageDir = join(OUT_DIR, '.stage')
  await rm(stageDir, { recursive: true, force: true })
  await mkdir(stageDir, { recursive: true })

  const entryFile = join(stageDir, 'standalone-entry.mjs')
  const entrySource = `
globalThis.__EASYREMOTE_STANDALONE__ = true
globalThis.__EASYREMOTE_VERSION__ = ${JSON.stringify(pkg.version)}
globalThis.__EASYREMOTE_EMBEDDED_WEB__ = new Map(
  ${JSON.stringify(assets)}.map(([path, b64]) => [path, Buffer.from(b64, 'base64')])
)
const { main } = await import(${JSON.stringify(join(ROOT, 'src', 'runtime', 'cli.js'))})
await main(process.argv.slice(2))
`
  await writeFile(entryFile, entrySource, 'utf8')

  const ext = opts.target.startsWith('win32') ? '.exe' : ''
  const outBinary = opts.out ? resolve(opts.out) : join(OUT_DIR, `easyremote-${opts.target}${ext}`)
  await mkdir(dirname(outBinary), { recursive: true })

  let mode = opts.mode
  if (mode === 'auto') {
    mode = commandWorks('bun') ? 'bun' : 'sea'
  }

  if (mode === 'bun') {
    runChecked('bun', ['build', '--compile', '--minify', entryFile, '--outfile', outBinary])
  } else if (mode === 'sea') {
    const esbuild = await loadEsbuild()
    const cjsBundle = join(stageDir, 'easyremote.cjs')
    // Globals must be initialized in the esbuild banner BEFORE any bundled
    // module's top-level code evaluates (e.g. BIN_PATH / WEB_ROOT).
    const cjsEntry = join(stageDir, 'standalone-cjs-entry.mjs')
    await writeFile(cjsEntry, `
import { main } from ${JSON.stringify(join(ROOT, 'src', 'runtime', 'cli.js'))}
main(process.argv.slice(2)).catch((error) => {
  console.error(error?.message || error)
  process.exit(1)
})
`, 'utf8')
    const bannerJs = [
      'globalThis.__EASYREMOTE_STANDALONE__ = true;',
      `globalThis.__EASYREMOTE_VERSION__ = ${JSON.stringify(pkg.version)};`,
      `globalThis.__EASYREMOTE_EMBEDDED_WEB__ = new Map(${JSON.stringify(assets)}.map(([p, b]) => [p, Buffer.from(b, 'base64')]));`,
    ].join('\n')
    await esbuild.build({
      entryPoints: [cjsEntry],
      outfile: cjsBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      minify: true,
      legalComments: 'none',
      banner: { js: bannerJs },
    })
    const seaConfig = join(stageDir, 'sea-config.json')
    const seaBlob = join(stageDir, 'sea-prep.blob')
    await writeFile(seaConfig, JSON.stringify({
      main: cjsBundle,
      output: seaBlob,
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
    }, null, 2))
    runChecked(process.execPath, ['--experimental-sea-config', seaConfig])
    await copyFile(process.execPath, outBinary)
    if (process.platform === 'darwin') {
      runChecked('codesign', ['--remove-signature', outBinary])
    }
    const postjectArgs = [
      outBinary,
      'NODE_SEA_BLOB',
      seaBlob,
      '--sentinel-fuse',
      'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
      ...(process.platform === 'darwin' ? ['--macho-segment-name', 'NODE_SEA'] : []),
    ]
    if (commandWorks('postject', ['--help'])) {
      runChecked('postject', postjectArgs)
    } else {
      runChecked('npx', ['--yes', 'postject@1.0.0-alpha.6', ...postjectArgs])
    }
    if (process.platform === 'darwin') {
      runChecked('codesign', ['--sign', '-', outBinary])
    }
  } else {
    throw new Error(`未知打包模式：${mode}（支持 auto | bun | sea）`)
  }

  if (process.platform !== 'win32') await chmod(outBinary, 0o755)
  const digest = createHash('sha256').update(await readFile(outBinary)).digest('hex')
  const binaryName = outBinary.split(/[\\/]/).pop()
  await writeFile(join(dirname(outBinary), `${binaryName}.sha256`), `${digest}  ${binaryName}\n`, 'utf8')
  await rm(stageDir, { recursive: true, force: true })
  console.log(`built ${outBinary} (mode=${mode}, sha256=${digest.slice(0, 12)}…)`)
}

main().catch((error) => {
  console.error(error?.message || error)
  process.exit(1)
})
