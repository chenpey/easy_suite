#!/usr/bin/env node
import { main } from '../src/runtime/cli.js'

await main(process.argv.slice(2))
