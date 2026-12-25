import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildDist } from './esbuild-loader.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const distDir = join(root, 'dist')
const tempDir = await mkdtemp(join(tmpdir(), 'easydsh-dist-'))
const EXPECTED_FILES = ['index.js', 'admin.js', 'client.js', 'cloudflare.js']
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 }

let cleaning = null
const cleanupTemp = () => {
  if (cleaning === null) cleaning = rm(tempDir, { recursive: true, force: true }).catch(() => {})
  return cleaning
}
const signalHandlers = {}
for (const [signal, code] of Object.entries(SIGNAL_EXIT_CODES)) {
  signalHandlers[signal] = () => {
    // Best effort: remove the temp build directory before exiting on Ctrl-C.
    void cleanupTemp().finally(() => { process.exit(code) })
  }
  process.on(signal, signalHandlers[signal])
}

try {
  await buildDist(tempDir)
  await copyFile(join(root, 'src', 'client.js'), join(tempDir, 'client.js'))

  const drifted = []
  for (const name of EXPECTED_FILES) {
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

  try {
    const entries = await readdir(distDir)
    for (const entry of entries) {
      if (!EXPECTED_FILES.includes(entry)) drifted.push(`${entry} (unexpected)`)
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  if (drifted.length > 0) {
    console.error(`dist is out of date with src: ${drifted.join(', ')}. Run npm run build to rebuild.`)
    process.exitCode = 1
  } else {
    console.log('dist matches src')
  }
} finally {
  for (const [signal, handler] of Object.entries(signalHandlers)) process.removeListener(signal, handler)
  await cleanupTemp()
}
