/**
 * Registry of standalone coding-agent harnesses supported by Easy Remote.
 */
import { createCodexHarness, resolveCodexBinary } from './codex/index.js'

const HARNESSES = new Map([
  ['codex', {
    id: 'codex',
    label: 'Codex CLI',
    create: createCodexHarness,
    resolveBinary: resolveCodexBinary,
  }],
])

export function listHarnesses() {
  return [...HARNESSES.keys()]
}

export function getHarnessDescriptor(name = 'codex') {
  const key = typeof name === 'string' ? name.trim().toLowerCase() : ''
  const entry = HARNESSES.get(key)
  if (entry === undefined) {
    throw new Error(`不支持的 harness：${String(name)}（当前支持：${listHarnesses().join(', ')}）`)
  }
  return entry
}

export async function createHarness(name, options) {
  return getHarnessDescriptor(name).create(options)
}
