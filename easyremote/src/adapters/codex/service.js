/**
 * Wires the CodeX adapter together: config, credential store, app-server bridge,
 * HTTP gateway, Cloudflare Access JWKS and the cloudflared supervisor.
 */
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { JwksCache } from '../../core/access-jwt.js'
import { Bridge } from './bridge.js'
import { syncCloudflareIngress, tunnelNameFor } from '../../core/cloudflare-api.js'
import { CodexAppServer } from './codex-app-server.js'
import { CloudflaredSupervisor, resolveExecutable, sanitizeChildEnv } from '../../core/cloudflared.js'
import {
  CLOUDFLARE_API_TOKEN_REF,
  TUNNEL_TOKEN_REF,
  loadConfig,
  normalizeAppConfig,
  normalizeRemoteConfig,
  resolveHome,
} from './config.js'
import { createCredentialStore } from './credentials.js'
import { errorMessage } from '../../core/errors.js'
import { Gateway } from './gateway.js'
import { createLogger } from '../../core/log.js'
import { loadSessionSecret, rotateSessionSecret } from '../../core/session.js'
import {
  clearCredential,
  describeSetup,
  provisionSetup,
  saveSetup,
} from './setup.js'

const INGRESS_SYNC_TIMEOUT_MS = 8_000

export async function readVersion() {
  try {
    const text = await fs.readFile(new URL('../../../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(text)
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

export async function createService({
  home = resolveHome(),
  logger = createLogger(),
  fetchImpl = globalThis.fetch,
  platform = process.platform,
  env = process.env,
} = {}) {
  const version = await readVersion()
  let config = await loadConfig(home)
  const credentials = createCredentialStore({ home, platform })
  let sessionSecret = await loadSessionSecret(home)
  const childEnv = sanitizeChildEnv(env)

  let codexBinary = ''
  let codexError = ''
  async function resolveCodex() {
    try {
      codexBinary = await resolveExecutable('codex', config.codexPath, [
        env.HOME ? `${env.HOME}/.local/bin` : '',
        env.HOME ? `${env.HOME}/.pi/agent/bin` : '',
      ].filter(Boolean))
      codexError = ''
    } catch (error) {
      codexBinary = ''
      codexError = errorMessage(error)
    }
  }
  await resolveCodex()

  const appServer = new CodexAppServer({
    binary: codexBinary === '' ? 'codex' : codexBinary,
    logger,
    version,
    env: childEnv,
    platform,
  })
  const bridge = new Bridge({ appServer, logger, env: childEnv, platform })
  const supervisor = new CloudflaredSupervisor({ logger, home })
  let remoteState = { remote: undefined, jwks: undefined, error: undefined }
  let tunnelGeneration = 0
  let stopping = false

  function codexInfo() {
    return {
      binary: codexError === '' ? codexBinary : '',
      configuredPath: config.codexPath,
      error: codexError,
      version,
    }
  }

  async function startTunnel(remote, generation) {
    let token
    try {
      token = await credentials.get(TUNNEL_TOKEN_REF)
    } catch (error) {
      logger.warn(`读取 Tunnel Token 失败（${errorMessage(error)}）`)
    }
    if (generation !== tunnelGeneration || stopping) return
    if (token === undefined || token === '') {
      logger.warn('远程访问已启用，但缺少 Tunnel Token；请重新点击「自动配置并启用」')
      supervisor.apply({ enabled: false })
      return
    }
    try {
      const apiToken = await credentials.get(CLOUDFLARE_API_TOKEN_REF)
      if (apiToken !== undefined && apiToken !== '') {
        const result = await syncCloudflareIngress({
          token: apiToken,
          hostname: remote.publicHostname,
          service: `http://127.0.0.1:${gatewayPort()}`,
          fetchImpl,
          lockDir: home,
          signal: AbortSignal.timeout(INGRESS_SYNC_TIMEOUT_MS),
        })
        if (generation !== tunnelGeneration || stopping) return
        if (result === 'missing') logger.warn(`未找到 Tunnel ${tunnelNameFor()}，无法同步 ingress`)
      }
    } catch (error) {
      if (generation !== tunnelGeneration || stopping) return
      logger.warn(`同步 Cloudflare ingress 失败，将继续启动 cloudflared（${errorMessage(error)}）`)
    }
    if (generation !== tunnelGeneration || stopping) return
    supervisor.apply({ enabled: true, token, configuredPath: config.cloudflaredPath })
  }

  function gatewayPort() {
    if (gateway !== undefined) {
      const address = gateway.address()
      const match = /:(\d+)$/.exec(address)
      if (match !== null) return Number(match[1])
    }
    return config.port
  }

  function applyRemote(nextConfig) {
    tunnelGeneration += 1
    const generation = tunnelGeneration
    if (remoteState.jwks !== undefined) remoteState.jwks.stop()
    remoteState = { remote: undefined, jwks: undefined, error: undefined }
    try {
      const remote = normalizeRemoteConfig(nextConfig.remote)
      if (remote === undefined) {
        supervisor.apply({ enabled: false })
        return
      }
      const jwks = new JwksCache({ issuer: remote.issuer, logger, fetchImpl })
      void jwks.refresh()
      remoteState = { remote, jwks, error: undefined }
      void startTunnel(remote, generation)
    } catch (error) {
      remoteState = { remote: undefined, jwks: undefined, error: errorMessage(error) }
      supervisor.apply({ enabled: false })
      logger.warn(`远程访问配置无效，已保持关闭：${errorMessage(error)}`)
    }
  }

  async function refreshCodexBinary({ forceRestart = false } = {}) {
    const previous = codexBinary
    await resolveCodex()
    if (codexBinary !== '' && codexBinary !== previous) {
      await appServer.setBinary(codexBinary)
    } else if (forceRestart) {
      await appServer.restart()
    }
  }

  let gateway
  const service = {
    getConfig() {
      return config
    },
    getRemote() {
      return remoteState
    },
    async describe() {
      const setup = await describeSetup({
        home,
        config,
        credentials,
        version,
        codex: codexInfo(),
      })
      return {
        ...setup,
        userHome: homedir(),
        tunnel: supervisor.status(),
        bridge: bridge.status(),
      }
    },
    async saveSetup(body) {
      const previousPort = config.port
      const result = await saveSetup({ home, current: config, credentials, body })
      config = normalizeAppConfig(result.config)
      applyRemote(config)
      await refreshCodexBinary()
      const restartRequired = config.port !== previousPort
      return {
        ...result,
        restartRequired,
        ...(restartRequired ? { message: '端口修改已保存，需要重启 Easy Remote 服务后生效' } : {}),
      }
    },
    async provision(body) {
      const result = await provisionSetup({
        home,
        current: config,
        credentials,
        body,
        service: `http://127.0.0.1:${gatewayPort()}`,
        fetchImpl,
      })
      config = normalizeAppConfig(result.config)
      applyRemote(config)
      return result
    },
    async clearCredential(body) {
      return clearCredential({ current: config, credentials, body })
    },
    async restartCodex() {
      await refreshCodexBinary({ forceRestart: true })
      return {}
    },
    async revokeSessions() {
      const next = await rotateSessionSecret(home)
      sessionSecret = next
      gateway.setSessionSecret(next)
      return {}
    },
  }

  gateway = new Gateway({
    home,
    version,
    logger,
    bridge,
    service,
    sessionSecret,
  })

  return {
    home,
    version,
    saveSetup: service.saveSetup,
    getConfig: service.getConfig,
    get config() {
      return config
    },
    gateway,
    appServer,
    bridge,
    supervisor,
    async start({ port = config.port } = {}) {
      stopping = false
      await gateway.start(port)
      appServer.start()
      applyRemote(config)
      return gateway.address()
    },
    async stop() {
      stopping = true
      tunnelGeneration += 1
      if (remoteState.jwks !== undefined) remoteState.jwks.stop()
      await gateway.stop()
      await supervisor.stop()
      await appServer.stop()
    },
  }
}
