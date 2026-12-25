#!/usr/bin/env node
import { runUpdate } from './lifecycle-core.mjs'

process.exitCode = runUpdate(process.argv.slice(2))
