#!/usr/bin/env node
import { runUninstallCli } from './uninstall-core.mjs'

try {
  process.exitCode = await runUninstallCli(process.argv.slice(2))
} catch (error) {
  console.error(`easydsh-uninstall: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
