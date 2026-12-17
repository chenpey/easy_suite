import { build } from 'esbuild'
import { chmod, copyFile, mkdir, readFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const distDir = new URL('dist/', new URL('..', import.meta.url))

// Start from a clean dist so removed files never leak into a published tarball.
await rm(distDir, { recursive: true, force: true })
await mkdir(distDir, { recursive: true })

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
      js: `/* dsh-cloudflare-remote ${packageJson.version} | MIT${entry === 'src/index.js' ? ' | bundles @deepseek-ai/schemastery (MIT)' : ''} */`,
    },
  })
}

// The browser script already carries its ModuleLoader wrapper and only requires baseline React.
await copyFile(new URL('src/client.js', `${new URL('..', import.meta.url)}`), new URL('dist/client.js', `${new URL('..', import.meta.url)}`))
// copyFile preserves the source mode (0600 in some checkouts); published files
// must stay readable by non-owner DSH/container users.
for (const name of ['index.js', 'admin.js', 'client.js']) {
  await chmod(new URL(name, distDir), 0o644)
}
console.log('built dist/index.js, dist/admin.js, dist/client.js')
