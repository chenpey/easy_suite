/**
 * DSH Host plugin: Cloudflare Access JWTs become DSH owner Peers, and a local
 * cloudflared process carries the public hostname to this DSH listener.
 */
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import {
  ACCESS_LOGIN_RETRY_CLEAR_COOKIE,
  ACCESS_LOGIN_RETRY_COOKIE,
  ACCESS_LOGIN_RETRY_HEADERS,
  ACCESS_LOGIN_RETRY_HTML,
  hasCookie,
  isAccessLoginNavigation,
} from './access-login-retry.js'
import { JwksCache, isIdentityAllowed, verifyAccessJwt } from '../../../core/access-jwt.js'
import { syncCloudflareIngress, tunnelNameFor } from '../../../core/cloudflare-api.js'
import { CloudflaredSupervisor, buildIngressConfig, resolveCloudflaredExecutable } from './cloudflared.js'
import { CLOUDFLARE_API_TOKEN_REF, isLoopbackHostname, normalizeConfig, TUNNEL_TOKEN_REF } from './config.js'
import { resolveSharedStateDir } from '../../../core/config.js'
import { errorMessage } from '../../../core/errors.js'
import { assertReadableRegularFile } from './files.js'
import { PeerStore } from './peers.js'
import { probeTrustedHost } from './trust-probe.js'

export { assertReadableRegularFile }

export const Config = z.object({
  enabled: z.boolean().default(false)
    .description('是否启用 Cloudflare Access 远程访问；默认关闭，关闭时不注册任何东西也不启动 cloudflared。'),
  publicHostname: z.string().default('')
    .description('公网主机名，如 dsh.example.com；也可粘贴 https://dsh.example.com 这样的完整网址，会自动取主机名。'),
  teamDomain: z.string().default('')
    .description('Cloudflare Zero Trust 团队域，如 your-team.cloudflareaccess.com；也可只填团队名 your-team。'),
  audience: z.string().default('')
    .description('Access 应用的 Application Audience (AUD) Tag。'),
  allowedIdentities: z.array(String).default([])
    .description('可选：允许的身份（完整邮箱、@域名或 sub:<subject>）。留空时接受该 Access 应用允许的全部登录用户。'),
  tunnelMode: z.union(['token', 'local']).default('token')
    .description('token：控制台创建的 Tunnel + Tunnel Token；local：插件生成 ingress 配置并指向 DSH 实际监听地址。'),
  tunnelId: z.string().default('')
    .description('local 模式必填：cloudflared Tunnel 的 UUID 或名称。'),
  credentialsFile: z.string().default('')
    .description('local 模式：cloudflared credentials JSON 路径；留空仅当 tunnelId 是 UUID 时默认 ~/.cloudflared/<UUID>.json。'),
  cloudflaredPath: z.string().default('')
    .description('cloudflared 可执行文件路径；留空则从 PATH 查找。macOS 桌面启动建议填绝对路径。'),
  clockSkewSeconds: z.number().default(30)
    .description('JWT 的 exp / nbf / iat 允许的时钟偏差（0–120 秒）。'),
  credentialRevision: z.string().default('')
    .description('内部字段：设置页保存/清除 Tunnel Token 时更新以触发插件重载；请勿手改。'),
})

/** Stable plugin name. */
export const name = 'easy-remote'

/** Upper bound for keeping the one-click tunnel's ingress pointed at this DSH origin. */
const INGRESS_SYNC_TIMEOUT_MS = 8_000

/** Services that must be ready before this plugin activates. */
export const inject = ['connection', 'connection.authentication', 'webServer', 'subprocess', 'credentials']

function headerValues(headers, name) {
  if (headers === null || headers === undefined) return []
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return typeof value === 'string' ? [value] : []
  }
  let value = headers[name] ?? headers[name.toLowerCase()]
  if (value === undefined) {
    const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase())
    if (key !== undefined) value = headers[key]
  }
  if (typeof value === 'string') return [value]
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
}

function appendSetCookie(response, cookie) {
  if (response.headersSent || response.writableEnded) return
  const existing = typeof response.getHeader === 'function' ? response.getHeader('set-cookie') : undefined
  const next = existing === undefined
    ? cookie
    : [...(Array.isArray(existing) ? existing : [existing]).map((item) => String(item)), cookie]
  if (typeof response.setHeader === 'function') response.setHeader('set-cookie', next)
}

const MAX_COOKIE_TOKENS = 3

/**
 * Access token candidates on one request. When the edge-injected assertion
 * header is present it is authoritative and no cookie fallback is attempted;
 * only a request without the header falls back to bounded `CF_Authorization`
 * cookies (the same application token).
 * @param headers - ConnectionTrustRequest headers.
 */
export function candidateTokens(headers) {
  const assertion = headerValues(headers, 'cf-access-jwt-assertion')[0]
  if (typeof assertion === 'string' && assertion.trim() !== '') return [assertion.trim()]

  const tokens = []
  for (const cookie of headerValues(headers, 'cookie')) {
    for (const part of cookie.split(';')) {
      if (tokens.length >= MAX_COOKIE_TOKENS) return tokens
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
      if (value !== '' && !tokens.includes(value)) tokens.push(value)
    }
  }
  return tokens
}

function verifyRequestAccess(request, { config, jwks, logger }, accept = (claims) => claims) {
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
      // A candidate whose Peer cannot be acquired (expiry race, disposed store,
      // rejected createPeer) must not hide a later valid candidate token.
      const accepted = accept(result.claims)
      if (accepted !== undefined) return accepted
    }
  } catch (error) {
    // The token is deliberately not part of this diagnostic.
    logger?.warn?.('easy-remote: 鉴权 Provider 异常', error)
  }
  return undefined
}

export function authenticateRequest(request, { config, jwks, peers, logger }) {
  return verifyRequestAccess(request, { config, jwks, logger }, (claims) => {
    const key = JSON.stringify([config.issuer, config.audience, claims.sub, claims.iat ?? 0, claims.exp])
    return peers.acquire(claims, key)
  })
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
    throw new Error('easy-remote: 仅支持 DSH webServer 的明文回环 HTTP 监听；请移除 DSH 的 --tls-cert/--tls-key，由 Cloudflare 边缘终止 TLS')
  }
  const origin = ctx.webServer.getOrigin()
  let originHostname
  try {
    originHostname = new URL(origin).hostname.toLowerCase()
  } catch {
    throw new Error('easy-remote: webServer.getOrigin() 返回了无效地址')
  }
  if (!isLoopbackHostname(originHostname)) {
    logger?.warn?.(`easy-remote: DSH 明文 HTTP 监听地址不是回环地址（${origin}）；建议仅绑定 127.0.0.1 或 ::1。`)
  }

  // One lifecycle effect is registered before the first await. A failed apply
  // or an unload during activation therefore stops JWKS timers and removes any
  // partially prepared state; later code checks `disposed` after each await.
  let disposed = false
  const lifecycleAbort = new AbortController()
  let jwks
  let peers
  let tempDir
  let supervisor
  let unregisterProvider
  let tempCleanup = Promise.resolve()
  const removeTempDir = () => {
    const dir = tempDir
    if (dir === undefined) return tempCleanup
    // Chain removals so a write racing with an in-progress rm is cleaned by
    // the next pass; keep the path until removal succeeds.
    tempCleanup = tempCleanup.catch(() => undefined).then(async () => {
      try {
        await fs.rm(dir, { recursive: true, force: true })
        if (tempDir === dir) tempDir = undefined
      } catch (error) {
        logger?.warn?.('easy-remote: 清理临时目录失败', error)
      }
    })
    return tempCleanup
  }
  ctx.effect(() => () => {
    disposed = true
    lifecycleAbort.abort()
    jwks?.stop()
    peers?.dispose()
    if (typeof unregisterProvider === 'function') {
      try {
        unregisterProvider()
      } catch (error) {
        logger?.warn?.('easy-remote: 注销鉴权 Provider 失败', error)
      }
    }
    if (supervisor !== undefined) return supervisor.stop()
    return removeTempDir()
  }, 'easy-remote: lifecycle')

  const probe = await probeTrustedHost(origin, config.publicHostname, { signal: lifecycleAbort.signal })
  if (disposed) return
  if (probe.verdict === 'untrusted') {
    throw new Error(
      `easy-remote: DSH 尚未接受公网主机名 ${config.publicHostname}（Host 校验返回 403）。`
      + `请在插件设置页重新保存并启用（会自动写入 trustedHosts），或使用 --trusted-host ${config.publicHostname} 启动 dsh。未启动 Provider 与隧道。`,
    )
  }
  if (probe.verdict === 'unknown') {
    if (probe.status >= 200 && probe.status < 400) {
      throw new Error(
        `easy-remote: 探测可信主机名 ${config.publicHostname} 时 DSH 返回了意外的 HTTP ${probe.status}（应返回未认证的 401 或拒绝的 403）。`
        + '为避免 Host 校验未生效时暴露隧道，已拒绝启用。',
      )
    }
    logger?.warn?.(
      `easy-remote: 未能确认 DSH 是否接受主机名 ${config.publicHostname}（探测状态 ${probe.status}）；继续启用，远程返回 403 时请检查 trustedHosts。`,
    )
  }

  jwks = new JwksCache({ issuer: config.issuer, logger })
  const refreshed = await jwks.refresh()
  if (disposed) return
  if (!refreshed) {
    logger?.warn?.('easy-remote: 首次拉取 JWKS 失败；所有远程请求将被拒绝，直到重试成功')
  }

  let token
  if (config.tunnelMode === 'token') {
    let credentialToken = ''
    try {
      const hit = await ctx.credentials.resolve(TUNNEL_TOKEN_REF)
      credentialToken = typeof hit?.value === 'string' ? hit.value.trim() : ''
    } catch (error) {
      throw new Error('easy-remote: 读取 Tunnel Token 失败（DSH Credentials）', { cause: error })
    }
    if (disposed) return
    if (credentialToken === '') {
      throw new Error('easy-remote: 未配置 Tunnel Token（DSH Credentials）。请在插件设置页点击「自动配置并启用」重新生成。')
    }
    token = credentialToken

    // DSH Desktop binds a new loopback port on every start. Point the one-click
    // tunnel's ingress at this origin before cloudflared launches; a missing API
    // token, missing tunnel or API failure must not block the tunnel.
    try {
      const hit = await ctx.credentials.resolve(CLOUDFLARE_API_TOKEN_REF)
      if (disposed) return
      const apiToken = typeof hit?.value === 'string' ? hit.value.trim() : ''
      if (apiToken === '') {
        logger?.warn?.(
          'easy-remote: 未配置 Cloudflare API Token（DSH Credentials），跳过 Tunnel ingress 自动同步；DSH 重启后公网可能不可达，请在插件设置页重新点击「自动配置并启用」。',
        )
      } else {
        const status = await syncCloudflareIngress({
          token: apiToken,
          hostname: config.publicHostname,
          service: origin,
          signal: AbortSignal.any([lifecycleAbort.signal, AbortSignal.timeout(INGRESS_SYNC_TIMEOUT_MS)]),
          lockDir: resolveSharedStateDir(),
        })
        if (status === 'missing') {
          logger?.warn?.(
            `easy-remote: 未找到一键配置创建的 Tunnel ${tunnelNameFor()}，跳过 Tunnel ingress 自动同步；请重新点击「自动配置并启用」。`,
          )
        } else if (status === 'updated') {
          logger?.info?.(`easy-remote: 已将 Tunnel ingress 的 ${config.publicHostname} 指向当前 DSH 地址 ${origin}。`)
        }
      }
    } catch (error) {
      if (disposed) return
      logger?.warn?.(
        `easy-remote: 自动同步 Tunnel ingress 失败（${errorMessage(error)}）；将继续启动 cloudflared，公网不可达时请重新点击「自动配置并启用」。`,
      )
    }
    if (disposed) return
  } else {
    try {
      await assertReadableRegularFile(config.credentialsFile)
    } catch (error) {
      throw new Error(`easy-remote: 无法读取 credentialsFile（${config.credentialsFile}）`, { cause: error })
    }
    if (disposed) return
  }

  try {
    await resolveCloudflaredExecutable(ctx.subprocess, config.cloudflaredPath)
  } catch (error) {
    throw new Error(
      'easy-remote: 找不到 cloudflared 可执行文件。请安装 cloudflared（如 brew install cloudflared），'
      + '并确认其在 PATH 或常见安装位置（/opt/homebrew/bin/cloudflared、/usr/local/bin/cloudflared）。',
      { cause: error },
    )
  }
  if (disposed) return

  let configPath
  try {
    tempDir = await fs.mkdtemp(join(tmpdir(), 'dsh-easy-remote-'))
    if (disposed) {
      await removeTempDir()
      return
    }
    await fs.chmod(tempDir, 0o700)
    if (disposed) {
      await removeTempDir()
      return
    }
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
      if (disposed) {
        await removeTempDir()
        return
      }
    }

    // Publish the Provider only after the temporary state is ready so a failed
    // activation never leaves a half-registered provider behind.
    peers = new PeerStore({
      createPeer: () => ctx.connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' }),
      clockSkewMs: config.clockSkewSeconds * 1000,
      logger,
    })
    unregisterProvider = ctx.connection.authentication.register({
      authenticate: (request) => authenticateRequest(request, { config, jwks, peers, logger }),
    })
    // Access signs in on its own team domain, so the browser labels the
    // top-level navigation back to the public hostname `cross-site` (Fetch
    // Metadata §4.1). DSH's source fence refuses it before the Access JWT is
    // checked. Answer that one navigation with a same-origin reload page; the
    // reload then goes through DSH's unchanged fence, provider and Peer flow.
    // Only the index paths DSH serves as authenticated documents qualify.
    ctx.on('webserver/request', async (request, response, next) => {
      if (request.socket?.destroyed || response.destroyed) return
      const retryCookie = hasCookie(request.headers, ACCESS_LOGIN_RETRY_COOKIE)
      if (!isAccessLoginNavigation(request, config.publicHostname)) {
        if (retryCookie) appendSetCookie(response, ACCESS_LOGIN_RETRY_CLEAR_COOKIE)
        await next()
        return
      }
      if (retryCookie || verifyRequestAccess(request, { config, jwks, logger }) === undefined) {
        await next()
        return
      }
      response.writeHead(200, ACCESS_LOGIN_RETRY_HEADERS)
      response.end(ACCESS_LOGIN_RETRY_HTML)
    })
    ctx.on('webserver/upgrade', (request, socket, head, peer, next) => {
      if (peer?.signal?.aborted === true) {
        socket.destroy()
        return
      }
      if (peer !== undefined && peers.isOwned(peer.id)) peers.attachSocket(peer.id, socket)
      return next()
    })

    supervisor = new CloudflaredSupervisor({
      subprocess: ctx.subprocess,
      logger,
      config,
      token,
      tempDir,
      configPath,
      sharedStateDir: resolveSharedStateDir(),
    })
    supervisor.start()
  } catch (error) {
    await removeTempDir()
    if (disposed) return
    throw new Error(`easy-remote: 无法准备 cloudflared 临时配置（${errorMessage(error)}）`, { cause: error })
  }

  logger?.info?.(`easy-remote: 已启用（主机名 ${config.publicHostname}，隧道模式 ${config.tunnelMode}）`)
}
