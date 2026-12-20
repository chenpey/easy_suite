/**
 * CodeX harness: wires CodexAppServer and Bridge behind Easy Remote's minimal
 * runtime harness contract.
 */
import { errorMessage } from '../../core/errors.js'
import { resolveExecutable } from '../../core/executable.js'
import { Bridge } from './bridge.js'
import { CodexAppServer } from './codex-app-server.js'

export const CODEX_HARNESS_ID = 'codex'
export const CODEX_CAPABILITIES = Object.freeze({
  terminal: true,
  files: true,
  diff: true,
  review: true,
  revert: true,
  queue: true,
})

function extraBinaryDirs(env = process.env) {
  return [
    env.HOME ? `${env.HOME}/.local/bin` : '',
    env.HOME ? `${env.HOME}/.pi/agent/bin` : '',
  ].filter(Boolean)
}

export async function resolveCodexBinary(configuredPath = '', env = process.env) {
  return resolveExecutable('codex', configuredPath, extraBinaryDirs(env))
}

export async function createCodexHarness({
  config = { name: CODEX_HARNESS_ID, binaryPath: '' },
  logger,
  version,
  env = process.env,
  platform = process.platform,
} = {}) {
  let configuredPath = typeof config?.binaryPath === 'string' ? config.binaryPath : ''
  let binary = ''
  let binaryError = ''

  async function resolveBinary() {
    try {
      binary = await resolveCodexBinary(configuredPath, env)
      binaryError = ''
    } catch (error) {
      binary = ''
      binaryError = errorMessage(error)
    }
  }
  await resolveBinary()

  const appServer = new CodexAppServer({
    binary: binary === '' ? 'codex' : binary,
    logger,
    version,
    env,
    platform,
  })
  const bridge = new Bridge({ appServer, logger, env, platform })

  return {
    id: CODEX_HARNESS_ID,
    label: 'Codex CLI',
    capabilities: CODEX_CAPABILITIES,
    appServer,
    bridge,
    start() {
      appServer.start()
    },
    async stop() {
      await appServer.stop()
    },
    async restart() {
      const previous = binary
      await resolveBinary()
      if (binary !== '' && binary !== previous) {
        await appServer.setBinary(binary)
      } else {
        await appServer.restart()
      }
    },
    async updateConfig(nextConfig = {}) {
      configuredPath = typeof nextConfig?.binaryPath === 'string' ? nextConfig.binaryPath : ''
      const previous = binary
      await resolveBinary()
      if (binary !== '' && binary !== previous) {
        await appServer.setBinary(binary)
      }
    },
    status() {
      return bridge.status()
    },
    describe() {
      return {
        id: CODEX_HARNESS_ID,
        label: 'Codex CLI',
        capabilities: CODEX_CAPABILITIES,
        binary: binaryError === '' ? binary : '',
        configuredPath,
        error: binaryError,
        version,
      }
    },
    getWorkspaceRoots() {
      return bridge.getWorkspaceRoots()
    },
    getPendingRequests() {
      return bridge.getPendingRequests()
    },
    rpc(method, params) {
      return bridge.rpc(method, params)
    },
    respondToServerRequest(requestId, payload) {
      return bridge.respondToServerRequest(requestId, payload)
    },
    on(event, listener) {
      bridge.on(event, listener)
    },
    off(event, listener) {
      bridge.off(event, listener)
    },
  }
}
