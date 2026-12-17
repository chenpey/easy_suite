/**
 * DSH Host plugin: Cloudflare Access JWTs become DSH owner Peers, and a local
 * cloudflared process carries the public hostname to this DSH listener.
 */
import { constants as fsConstants, promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JwksCache, isIdentityAllowed, verifyAccessJwt } from './access-jwt.js'
import { CloudflaredSupervisor, buildIngressConfig } from './cloudflared.js'
import { Config, normalizeConfig, TUNNEL_TOKEN_REF } from './config.js'
import { PeerStore } from './peers.js'
import { probeTrustedHost } from './trust-probe.js'

export { Config }

/** Stable plugin name. */
export const name = 'cloudflare-remote'

/** Services that must be ready before this plugin activates. */
export const inject = ['connection', 'connection.authentication', 'webServer', 'subprocess', 'credentials']

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Check that a configured path exists, is a regular file and is readable.
 * @param filePath - absolute configured credentials path.
 */
export async function assertReadableRegularFile(filePath) {
  const stat = await fs.stat(filePath)
  if (!stat.isFile()) throw new Error('不是普通文件')
  await fs.access(filePath, fsConstants.R_OK)
}

function headerValue(headers, name) {
  if (headers === null || headers === undefined) return undefined
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined
  const value = headers[name] ?? headers[name.toLowerCase()]
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : undefined
  return undefined
}

/**
 * Access token candidates on one request: the edge-injected assertion header
 * first, then every `CF_Authorization` cookie (the same application token).
 * @param headers - ConnectionTrustRequest headers.
 */
export function candidateTokens(headers) {
  const tokens = []
  const assertion = headerValue(headers, 'cf-access-jwt-assertion')
  if (typeof assertion === 'string' && assertion.trim() !== '') tokens.push(assertion.trim())

  const cookie = headerValue(headers, 'cookie')
  if (typeof cookie === 'string') {
    for (const part of cookie.split(';')) {
      const eq = part.indexOf('=')
      if (eq === -1 || part.slice(0, eq).trim() !== 'CF_Authorization') continue
      const raw = part.slice(eq + 1).trim()
      if (raw === '') continue
      let value = raw
      try {
        value = decodeURIComponent(raw)
      } catch {
        value = raw
      }
      if (value !== '') tokens.push(value)
    }
  }
  return tokens
}

function authenticateRequest(request, { config, jwks, peers, logger }) {
  try {
    for (const token of candidateTokens(request.headers)) {
      const result = verifyAccessJwt(token, {
        issuer: config.issuer,
        audience: config.audience,
        clockSkewSeconds: config.clockSkewSeconds,
        keys: jwks.keys,
      })
      if (!result.ok) {
        if (result.unknownKid === true) jwks.maybeRefresh()
        continue
      }
      if (!isIdentityAllowed(result.claims, config.allowedIdentities)) continue
      const claims = result.claims
      const key = [config.issuer, config.audience, claims.sub, claims.iat ?? 0, claims.exp].join('|')
      const peer = peers.acquire(claims, key)
      if (peer !== undefined) return peer
    }
  } catch (error) {
    // The token is deliberately not part of this diagnostic.
    logger?.warn?.('cloudflare-remote: 鉴权 Provider 异常', error)
  }
  return undefined
}

/**
 * @param ctx - plugin Context.
 * @param rawConfig - Config-schema-validated config; see config.js for defaults.
 */
export async function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  if (config === undefined) return

  const logger = ctx.logger
  if (ctx.webServer.protocol !== 'http:') {
    throw new Error('cloudflare-remote: 仅支持 DSH webServer 的明文回环 HTTP 监听；请移除 DSH 的 --tls-cert/--tls-key，由 Cloudflare 边缘终止 TLS')
  }
  const origin = ctx.webServer.getOrigin()

  // One lifecycle effect is registered before the first await. A failed apply
  // or an unload during activation therefore stops JWKS timers and removes any
  // partially prepared state; later code checks `disposed` after each await.
  let disposed = false
  let jwks
  let peers
  let tempDir
  let supervisor
  ctx.effect(() => () => {
    disposed = true
    jwks?.stop()
    peers?.dispose()
    if (supervisor !== undefined) return supervisor.stop()
    if (tempDir !== undefined) {
      return fs.rm(tempDir, { recursive: true, force: true }).catch((error) => {
        logger?.warn?.('cloudflare-remote: 清理临时目录失败', error)
      })
    }
    return undefined
  }, 'cloudflare-remote: lifecycle')

  const probe = await probeTrustedHost(origin, config.publicHostname)
  if (disposed) return
  if (probe.verdict === 'untrusted') {
    throw new Error(
      `cloudflare-remote: DSH 尚未接受公网主机名 ${config.publicHostname}（Host 校验返回 403）。`
      + `请用 --trusted-host ${config.publicHostname} 启动 dsh（web profile），或在该 profile 的 cordis.patch.yml 给 connection 行设置 trustedHosts 后重启。未启动 Provider 与隧道。`,
    )
  }
  if (probe.verdict === 'unknown') {
    logger?.warn?.(
      `cloudflare-remote: 未能确认 DSH 是否接受主机名 ${config.publicHostname}（探测状态 ${probe.status}）；继续启用，远程返回 403 时请检查 trustedHosts。`,
    )
  }

  jwks = new JwksCache({ issuer: config.issuer, logger })
  await jwks.refresh()
  if (disposed) return

  let token
  if (config.tunnelMode === 'token') {
    let credentialToken = ''
    try {
      const hit = await ctx.credentials.resolve(TUNNEL_TOKEN_REF)
      credentialToken = typeof hit?.value === 'string' ? hit.value.trim() : ''
    } catch (error) {
      throw new Error('cloudflare-remote: 读取 Tunnel Token 失败（DSH Credentials）', { cause: error })
    }
    if (disposed) return
    if (credentialToken !== '') {
      token = credentialToken
    } else if (config.tunnelTokenFile !== '') {
      try {
        token = (await fs.readFile(config.tunnelTokenFile, 'utf8')).trim()
      } catch (error) {
        throw new Error(`cloudflare-remote: 无法读取 tunnelTokenFile（${config.tunnelTokenFile}）`, { cause: error })
      }
      if (disposed) return
      if (token === '') throw new Error('cloudflare-remote: tunnelTokenFile 内容为空')
    } else {
      throw new Error('cloudflare-remote: 未配置 Tunnel Token。请在插件设置页填写并保存 Tunnel Token（DSH Credentials），或设置 tunnelTokenFile。')
    }
  } else {
    try {
      await assertReadableRegularFile(config.credentialsFile)
    } catch (error) {
      throw new Error(`cloudflare-remote: 无法读取 credentialsFile（${config.credentialsFile}）`, { cause: error })
    }
    if (disposed) return
  }

  try {
    await ctx.subprocess.resolveExecutable(config.cloudflaredPath || 'cloudflared')
  } catch (error) {
    throw new Error(
      'cloudflare-remote: 找不到 cloudflared 可执行文件。请安装 cloudflared（如 brew install cloudflared），'
      + '或设置 cloudflaredPath（常见位置：/opt/homebrew/bin/cloudflared、/usr/local/bin/cloudflared）。',
      { cause: error },
    )
  }
  if (disposed) return

  peers = new PeerStore({
    createPeer: () => ctx.connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' }),
    clockSkewMs: config.clockSkewSeconds * 1000,
    logger,
  })
  ctx.connection.authentication.register({
    authenticate: (request) => authenticateRequest(request, { config, jwks, peers, logger }),
  })
  ctx.on('webserver/upgrade', (request, socket, head, peer, next) => {
    if (peer !== undefined && peers.isOwned(peer.id)) peers.attachSocket(peer.id, socket)
    return next()
  })

  let configPath
  try {
    tempDir = await fs.mkdtemp(join(tmpdir(), 'dsh-cloudflare-remote-'))
    if (disposed) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch((error) => {
        logger?.warn?.('cloudflare-remote: 清理临时目录失败', error)
      })
      return
    }
    await fs.chmod(tempDir, 0o700)
    if (disposed) return
    if (config.tunnelMode === 'local') {
      configPath = join(tempDir, 'config.yml')
      await fs.writeFile(
        configPath,
        buildIngressConfig({
          tunnelId: config.tunnelId,
          credentialsFile: config.credentialsFile,
          publicHostname: config.publicHostname,
          origin,
        }),
        { mode: 0o600 },
      )
      await fs.chmod(configPath, 0o600)
      if (disposed) return
    }
    supervisor = new CloudflaredSupervisor({
      subprocess: ctx.subprocess,
      logger,
      config,
      token,
      tempDir,
      configPath,
    })
    supervisor.start()
  } catch (error) {
    if (disposed) return
    await fs.rm(tempDir, { recursive: true, force: true }).catch((cleanupError) => {
      logger?.warn?.('cloudflare-remote: 清理临时目录失败', cleanupError)
    })
    throw new Error(`cloudflare-remote: 无法准备 cloudflared 临时配置（${errorMessage(error)}）`)
  }

  logger?.info?.(`cloudflare-remote: 已启用（主机名 ${config.publicHostname}，隧道模式 ${config.tunnelMode}）`)
}
