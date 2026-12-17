import { build } from 'esbuild'
import { copyFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

await mkdir(new URL('dist', `${new URL('..', import.meta.url)}`), { recursive: true })

for (const [entry, outfile] of [['src/index.js', 'dist/index.js'], ['src/admin.js', 'dist/admin.js']]) {
  await build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: false,
    legalComments: 'none',
    banner: {
      js: '/* dsh-cloudflare-remote 0.2.0 | MIT | bundles @deepseek-ai/schemastery (MIT) */',
    },
  })
}

// The browser script already carries its ModuleLoader wrapper and only requires baseline React.
await copyFile(new URL('src/client.js', `${new URL('..', import.meta.url)}`), new URL('dist/client.js', `${new URL('..', import.meta.url)}`))
console.log('built dist/index.js, dist/admin.js, dist/client.js')
