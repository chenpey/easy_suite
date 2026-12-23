import { fileURLToPath } from 'node:url'
import { loadEsbuild } from './esbuild-loader.mjs'
import { runBuild } from './build-core.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

// Resolve and validate the toolchain before taking the lock or building.
const esbuild = loadEsbuild()

const exitCode = await runBuild({ root, esbuild })
if (exitCode !== 0) process.exitCode = exitCode
