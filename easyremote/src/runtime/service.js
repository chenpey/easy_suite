/**
 * Wires Easy Remote's standalone runtime together: config, credential store,
 * active harness, HTTP gateway, Cloudflare Access JWKS and cloudflared supervisor.
 */
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { JwksCache } from '../core/access-jwt.js'
import { syncCloudflareIngress, tunnelNameFor } from '../core/cloudflare-api.js'
import { errorMessage } from '../core/errors.js'
import { createHarness } from '../harnesses/registry.js'
import { CloudflaredSupervisor, sanitizeChildEnv } from './cloudflared.js'
import {
  CLOUDFLARE_API_TOKEN_REF,
  TUNNEL_TOKEN_REF,
  loadConfig,
  normalizeAppConfig,
  normalizeRemoteConfig,
  resolveHome,
} from './config.js'
import { createCredentialStore } from './credentials.js'
import { Gateway } from './gateway.js'
import { createLogger } from './log.js'
import { WebhookNotifier } from './notify.js'
import { loadSessionSecret, rotateSessionSecret } from './session.js'
import {
  clearCredential,
  describeSetup,
  provisionSetup,
  saveSetup,
} from './setup.js'

const INGRESS_SYNC_TIMEOUT_MS = 8_000

export async function readVersion() {
  if (typeof globalThis.__EASYREMOTE_VERSION__ === 'string' && globalThis.__EASYREMOTE_VERSION__ !== '') {
    return globalThis.__EASYREMOTE_VERSION__
  }
  try {
    const text = await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8')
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
  harnessName,
  harness: injectedHarness,
} = {}) {
  const version = await readVersion()
  let config = await loadConfig(home)
  const credentials = createCredentialStore({ home, platform })
  let sessionSecret = await loadSessionSecret(home)
  const childEnv = sanitizeChildEnv(env)

  const activeHarnessName = harnessName ?? config.harness.name
  const harness = injectedHarness ?? await createHarness(activeHarnessName, {
    config: config.harness,
    logger,
    version,
    env: childEnv,
    platform,
  })

  const supervisor = new CloudflaredSupervisor({ logger, home })
  const notifier = new WebhookNotifier({ getConfig: () => config, logger, fetchImpl })
  const onHarnessEvent = (event) => {
    void notifier.notifyHarnessEvent(event)
  }
  let remoteState = { remote: undefined, jwks: undefined, error: undefined }
  let tunnelGeneration = 0
  let stopping = false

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
        harness: harness.describe(),
      })
      return {
        ...setup,
        userHome: homedir(),
        tunnel: supervisor.status(),
        harnessStatus: harness.status(),
      }
    },
    async saveSetup(body) {
      const previousPort = config.port
      const previousHarnessName = config.harness.name
      const result = await saveSetup({ home, current: config, credentials, body })
      config = normalizeAppConfig(result.config)
      applyRemote(config)
      const restartRequired = config.port !== previousPort || config.harness.name !== previousHarnessName
      if (config.harness.name === previousHarnessName && typeof harness.updateConfig === 'function') {
        await harness.updateConfig(config.harness)
      }
      return {
        ...result,
        restartRequired,
        ...(restartRequired ? { message: '端口或 Harness 修改已保存，需要重启 Easy Remote 服务后生效' } : {}),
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
    async restartHarness() {
      await harness.restart()
      return {}
    },
    async revokeSessions() {
      const next = await rotateSessionSecret(home)
      sessionSecret = next
      gateway.setSessionSecret(next)
      return {}
    },
    async notifyDesktopHook(body) {
      const sent = await notifier.notifyDesktopHook(body)
      return { sent }
    },
  }

  gateway = new Gateway({
    home,
    version,
    logger,
    harness,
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
    harness,
    supervisor,
    async start({ port = config.port } = {}) {
      stopping = false
      harness.on('event', onHarnessEvent)
      await gateway.start(port)
      harness.start()
      applyRemote(config)
      return gateway.address()
    },
    async stop() {
      stopping = true
      tunnelGeneration += 1
      harness.off('event', onHarnessEvent)
      if (remoteState.jwks !== undefined) remoteState.jwks.stop()
      await gateway.stop()
      await supervisor.stop()
      await harness.stop()
    },
  }
}
