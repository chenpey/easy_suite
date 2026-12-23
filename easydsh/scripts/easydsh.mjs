#!/usr/bin/env node
import { runLifecycle } from './lifecycle-core.mjs'

process.exitCode = runLifecycle(process.argv.slice(2))
