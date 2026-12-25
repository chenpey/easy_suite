import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const requireFromRoot = createRequire(new URL('../package.json', import.meta.url))
const installHint = 'Run "npm ci --ignore-scripts" in the easydsh package root to install the locked build toolchain.'

export function loadEsbuild() {
  let esbuild
  try {
    const entry = requireFromRoot.resolve('esbuild')
    esbuild = requireFromRoot(realpathSync(entry))
  } catch (error) {
    throw new Error(`Cannot load esbuild from this package's dependencies. ${installHint}`, { cause: error })
  }
  try {
    // Trigger the service once so a missing or broken platform binary fails
    // here, before callers touch dist/.
    esbuild.transformSync('', { loader: 'js' })
  } catch (error) {
    throw new Error(`Cannot start esbuild; its platform binary is missing or unusable. ${installHint}`, { cause: error })
  }
  return { build: esbuild.build }
}

export async function buildDist(outDir, esbuild = loadEsbuild(), buildRoot = root) {
  const { build } = esbuild
  for (const [entry, outfile] of [['src/index.js', 'index.js'], ['src/admin.js', 'admin.js'], ['src/cloudflare.js', 'cloudflare.js']]) {
    await build({
      absWorkingDir: buildRoot,
      entryPoints: [entry],
      outfile: join(outDir, outfile),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      sourcemap: false,
      legalComments: 'none',
      banner: {
        js: `/* easydsh | MIT${entry === 'src/index.js' ? ' | bundles @deepseek-ai/schemastery & @deepseek-ai/cosmokit (MIT)' : ''} */`,
      },
    })
  }
}
