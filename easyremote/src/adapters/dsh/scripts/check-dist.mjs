import { createRequire } from 'node:module'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { build } = require('../node_modules/esbuild')

const root = fileURLToPath(new URL('..', import.meta.url))
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const distDir = join(root, 'dist')
const tempDir = await mkdtemp(join(tmpdir(), 'dsh-easy-remote-dist-'))

try {
  for (const [entry, outfile] of [['src/index.js', 'index.js'], ['src/admin.js', 'admin.js']]) {
    await build({
      absWorkingDir: root,
      entryPoints: [entry],
      outfile: join(tempDir, outfile),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      sourcemap: false,
      legalComments: 'none',
      banner: {
        js: `/* dsh-easy-remote ${packageJson.version} | MIT${entry === 'src/index.js' ? ' | bundles @deepseek-ai/schemastery (MIT)' : ''} */`,
      },
    })
  }
  await copyFile(join(root, 'src/client.js'), join(tempDir, 'client.js'))

  const drifted = []
  for (const name of ['index.js', 'admin.js', 'client.js']) {
    let actual
    try {
      actual = await readFile(join(distDir, name))
    } catch (error) {
      if (error?.code === 'ENOENT') {
        drifted.push(`${name} (missing)`)
        continue
      }
      throw error
    }
    const expected = await readFile(join(tempDir, name))
    if (!actual.equals(expected)) drifted.push(name)
  }

  if (drifted.length > 0) {
    console.error(`dist is out of date with src: ${drifted.join(', ')}. Run npm run build:dsh to rebuild.`)
    process.exitCode = 1
  } else {
    console.log('dist matches src')
  }
} finally {
  await rm(tempDir, { recursive: true, force: true })
}
