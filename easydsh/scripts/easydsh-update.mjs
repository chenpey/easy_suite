#!/usr/bin/env node
import { runLifecycle } from './lifecycle-core.mjs'

const args = process.argv.slice(2)
let code
if (args.length === 0) {
  code = runLifecycle(['update'])
} else if (args.length === 1 && args[0] === '--version') {
  code = runLifecycle(['--version'])
} else {
  console.error('usage: easydsh-update [--version]')
  code = 2
}
process.exitCode = code
