/**
 * DSH Host plugin: Cloudflare Access JWTs become DSH owner Peers, and a local
 * cloudflared process carries the public hostname to this DSH listener.
 */
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { JwksCache, isIdentityAllowed, verifyAccessJwt } from './access-jwt.js'
import { CloudflaredSupervisor, buildIngressConfig } from './cloudflared.js'
import { isLoopbackHostname, normalizeConfig, TUNNEL_TOKEN_REF } from './config.js'
import { errorMessage } from './errors.js'
import { assertReadableRegularFile, readTunnelTokenFile } from './files.js'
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
  tunnelTokenFile: z.string().default('')
    .description('可选（旧方式）：保存 Tunnel token 的文件路径（绝对路径，普通文件 ≤64 KiB，权限 0600）；一般请改用设置页保存的 Tunnel Token。'),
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
export const name = 'cloudflare-remote'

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
      const key = JSON.stringify([config.issuer, config.audience, claims.sub, claims.iat ?? 0, claims.exp])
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
  let originHostname
  try {
    originHostname = new URL(origin).hostname.toLowerCase()
  } catch {
    throw new Error('cloudflare-remote: webServer.getOrigin() 返回了无效地址')
  }
  if (!isLoopbackHostname(originHostname)) {
    logger?.warn?.(`cloudflare-remote: DSH 明文 HTTP 监听地址不是回环地址（${origin}）；建议仅绑定 127.0.0.1 或 ::1。`)
  }

  // One lifecycle effect is registered before the first await. A failed apply
  // or an unload during activation therefore stops JWKS timers and removes any
  // partially prepared state; later code checks `disposed` after each await.
  let disposed = false
  const probeAbort = new AbortController()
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
        logger?.warn?.('cloudflare-remote: 清理临时目录失败', error)
      }
    })
    return tempCleanup
  }
  ctx.effect(() => () => {
    disposed = true
    probeAbort.abort()
    jwks?.stop()
    peers?.dispose()
    if (typeof unregisterProvider === 'function') {
      try {
        unregisterProvider()
      } catch (error) {
        logger?.warn?.('cloudflare-remote: 注销鉴权 Provider 失败', error)
      }
    }
    if (supervisor !== undefined) return supervisor.stop()
    return removeTempDir()
  }, 'cloudflare-remote: lifecycle')

  const probe = await probeTrustedHost(origin, config.publicHostname, { signal: probeAbort.signal })
  if (disposed) return
  if (probe.verdict === 'untrusted') {
    throw new Error(
      `cloudflare-remote: DSH 尚未接受公网主机名 ${config.publicHostname}（Host 校验返回 403）。`
      + `请用 --trusted-host ${config.publicHostname} 启动 dsh（web profile），或在该 profile 的 cordis.patch.yml 给 connection 行设置 trustedHosts 后重启。未启动 Provider 与隧道。`,
    )
  }
  if (probe.verdict === 'unknown') {
    if (probe.status >= 200 && probe.status < 400) {
      throw new Error(
        `cloudflare-remote: 探测可信主机名 ${config.publicHostname} 时 DSH 返回了意外的 HTTP ${probe.status}（应返回未认证的 401 或拒绝的 403）。`
        + '为避免 Host 校验未生效时暴露隧道，已拒绝启用。',
      )
    }
    logger?.warn?.(
      `cloudflare-remote: 未能确认 DSH 是否接受主机名 ${config.publicHostname}（探测状态 ${probe.status}）；继续启用，远程返回 403 时请检查 trustedHosts。`,
    )
  }

  jwks = new JwksCache({ issuer: config.issuer, logger })
  const refreshed = await jwks.refresh()
  if (disposed) return
  if (!refreshed) {
    logger?.warn?.('cloudflare-remote: 首次拉取 JWKS 失败；所有远程请求将被拒绝，直到重试成功')
  }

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
        token = (await readTunnelTokenFile(config.tunnelTokenFile, {
          onInsecurePermissions: (mode) => logger?.warn?.(
            `cloudflare-remote: tunnelTokenFile 权限过宽（${(mode & 0o777).toString(8).padStart(3, '0')}），建议 chmod 600`,
          ),
        })).trim()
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

  let configPath
  try {
    tempDir = await fs.mkdtemp(join(tmpdir(), 'dsh-cloudflare-remote-'))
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
    ctx.on('webserver/upgrade', (request, socket, head, peer, next) => {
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
    })
    supervisor.start()
  } catch (error) {
    await removeTempDir()
    if (disposed) return
    throw new Error(`cloudflare-remote: 无法准备 cloudflared 临时配置（${errorMessage(error)}）`, { cause: error })
  }

  logger?.info?.(`cloudflare-remote: 已启用（主机名 ${config.publicHostname}，隧道模式 ${config.tunnelMode}）`)
}
