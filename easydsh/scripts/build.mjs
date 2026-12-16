import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

await build({
  absWorkingDir: root,
  entryPoints: ['src/index.js'],
  outfile: 'dist/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  legalComments: 'none',
  banner: {
    js: '/* dsh-cloudflare-remote 0.1.0 | MIT | bundles @deepseek-ai/schemastery (MIT) */',
  },
})
console.log('built dist/index.js')
