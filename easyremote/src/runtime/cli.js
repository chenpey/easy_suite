/**
 * Easy Remote CLI: start (foreground or daemon), stop, status, doctor, version.
 */
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { errorMessage } from '../core/errors.js'
import { getHarnessDescriptor, listHarnesses } from '../harnesses/registry.js'
import {
  buildStartProgramArguments,
  getAutostartServiceStatus,
  installAutostartService,
  stopAutostartService,
  uninstallAutostartService,
} from './autostart.js'
import { resolveCloudflaredExecutable } from './cloudflared.js'
import {
  CLOUDFLARE_API_TOKEN_REF,
  DEFAULT_HARNESS,
  DEFAULT_PORT,
  TUNNEL_TOKEN_REF,
  configPath,
  normalizeAppConfig,
  normalizeHarnessName,
  normalizeRemoteConfig,
  resolveHome,
} from './config.js'
import { createCredentialStore } from './credentials.js'
import { createLogger } from './log.js'
import { createService, readVersion } from './service.js'

const runExecFile = promisify(execFile)
const BIN_PATH = globalThis.__EASYREMOTE_STANDALONE__ === true || typeof import.meta?.url !== 'string'
  ? ''
  : fileURLToPath(new URL('../../bin/easyremote.js', import.meta.url))

const HELP = `Easy Remote — 通过手机浏览器远程操作本机 Coding Agent Harness

用法：
  easyremote start [--port <端口>] [--harness <名称>] [--daemon]   启动服务（默认前台）
  easyremote stop                                                 停止后台服务
  easyremote status                                               查看运行状态
  easyremote service <install|uninstall|status>                   管理开机自启常驻服务（launchd / systemd）
  easyremote doctor                                               检查环境与依赖
  easyremote version                                              输出版本

当前支持 Harness：${listHarnesses().join(', ')}

环境变量：
  EASYREMOTE_HOME   状态目录（默认 ~/.easyremote）
`

function pidPath(home) {
  return join(home, 'easyremote.pid')
}

function logPath(home) {
  return join(home, 'logs', 'easyremote.log')
}

async function readRuntime(home) {
  try {
    const text = await readFile(pidPath(home), 'utf8')
    const lines = text.split(/\r?\n/)
    const pid = Number.parseInt(lines[0] ?? '', 10)
    const port = Number.parseInt(lines[1] ?? '', 10)
    if (!Number.isInteger(pid) || pid <= 0) return undefined
    return { pid, port: Number.isInteger(port) && port > 0 ? port : undefined }
  } catch {
    return undefined
  }
}

async function readPid(home) {
  return (await readRuntime(home))?.pid
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function commandLineFor(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return ''
  try {
    if (process.platform === 'win32') {
      const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`
      const { stdout } = await runExecFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 5000 })
      return stdout.trim()
    }
    const { stdout } = await runExecFile('ps', ['-p', String(pid), '-o', 'command='], { timeout: 3000 })
    return stdout.trim()
  } catch {
    return ''
  }
}

async function probeHealth(port, timeoutMs = 1500) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) return undefined
    return await response.json()
  } catch {
    return undefined
  }
}

async function probeState(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/state`, { signal: AbortSignal.timeout(2500) })
    if (!response.ok) return undefined
    return await response.json()
  } catch {
    return undefined
  }
}

async function writePid(home, port) {
  await mkdir(home, { recursive: true, mode: 0o700 })
  const target = pidPath(home)
  const temp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  await writeFile(temp, `${process.pid}\n${port ?? ''}\n`, { mode: 0o600 })
  if (process.platform !== 'win32') await chmod(temp, 0o600)
  await rename(temp, target)
}

async function removeOwnPid(home) {
  const pid = await readPid(home)
  if (pid === process.pid) await rm(pidPath(home), { force: true })
}

function parseStartArgs(args) {
  const options = { port: undefined, harness: undefined, daemon: false }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--daemon') options.daemon = true
    else if (arg === '--port') {
      const next = args[index + 1]
      if (next === undefined) throw new Error('--port 需要参数')
      options.port = Number(next)
      index += 1
    } else if (arg.startsWith('--port=')) {
      options.port = Number(arg.slice('--port='.length))
    } else if (arg === '--harness') {
      const next = args[index + 1]
      if (next === undefined) throw new Error('--harness 需要参数')
      options.harness = normalizeHarnessName(next)
      index += 1
    } else if (arg.startsWith('--harness=')) {
      options.harness = normalizeHarnessName(arg.slice('--harness='.length))
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)) {
    throw new Error('--port 必须是 1–65535 之间的整数')
  }
  return options
}

async function startForeground({ port, harness }) {
  const home = resolveHome()
  const envLogFile = typeof process.env.EASYREMOTE_LOG_FILE === 'string' ? process.env.EASYREMOTE_LOG_FILE.trim() : ''
  const logger = envLogFile === '' ? createLogger() : createLogger({ file: envLogFile })
  if (envLogFile !== '') {
    console.log = (...args) => logger.info(...args)
    console.warn = (...args) => logger.warn(...args)
    console.error = (...args) => logger.error(...args)
  }
  const existingPid = await readPid(home)
  if (existingPid !== undefined && isAlive(existingPid)) {
    const line = await commandLineFor(existingPid)
    if (line.includes('easyremote')) {
      throw new Error(`已有 Easy Remote 进程在运行（PID ${existingPid}）`)
    }
  }
  let service
  let effectivePort
  let address
  try {
    service = await createService({ home, logger, harnessName: harness })
    effectivePort = port ?? service.config.port
    address = await service.start({ port: effectivePort })
    await writePid(home, effectivePort)
  } catch (error) {
    if (service !== undefined) await service.stop().catch(() => undefined)
    await removeOwnPid(home).catch(() => undefined)
    throw error
  }
  console.log(`Easy Remote v${service.version} (${service.harness.id}) 已启动：${address}`)
  console.log(`状态目录：${home}`)
  if (service.config.remote.enabled) {
    console.log(`远程访问：https://${service.config.remote.publicHostname}`)
  } else {
    console.log('远程访问未启用：在本机打开上面的地址，在「设置 → 远程访问」中配置 Cloudflare。')
  }
  let stopping = false
  const shutdown = async (signal) => {
    if (stopping) return
    stopping = true
    console.log(`\n收到 ${signal}，正在停止…`)
    try {
      await service.stop()
    } catch (error) {
      console.error(`停止时出现错误：${errorMessage(error)}`)
    }
    await removeOwnPid(home).catch(() => undefined)
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  await new Promise(() => {})
}

async function startDaemon({ port, harness }) {
  const home = resolveHome()
  const existingPid = await readPid(home)
  if (existingPid !== undefined && isAlive(existingPid)) {
    const line = await commandLineFor(existingPid)
    if (line.includes('easyremote')) {
      console.log(`Easy Remote 已在运行（PID ${existingPid}）`)
      return
    }
  }
  await mkdir(join(home, 'logs'), { recursive: true, mode: 0o700 })
  const logFile = logPath(home)
  const args = [
    ...(globalThis.__EASYREMOTE_STANDALONE__ === true ? [] : [BIN_PATH]),
    'start',
    ...(port === undefined ? [] : ['--port', String(port)]),
    ...(harness === undefined ? [] : ['--harness', harness]),
  ]
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, EASYREMOTE_LOG_FILE: logFile },
  })
  let exited = false
  let exitCode
  let exitSignal
  child.once('error', () => {
    exited = true
  })
  child.once('exit', (code, signal) => {
    exited = true
    exitCode = code
    exitSignal = signal
  })
  child.unref()
  const effectivePort = port ?? (await servicePort(home))
  let healthy
  let pidMatched = false
  for (let attempt = 0; attempt < 25; attempt += 1) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200))
    if (exited || child.exitCode !== null || child.signalCode !== null) break
    healthy = await probeHealth(effectivePort, 500)
    if (healthy === undefined) continue
    if (await readPid(home) === child.pid) {
      pidMatched = true
      break
    }
  }
  if (exited || child.exitCode !== null || child.signalCode !== null) {
    const code = exitCode ?? child.exitCode
    const signal = exitSignal ?? child.signalCode
    console.error(`后台进程提前退出（code=${code ?? 'null'} signal=${signal ?? 'null'}），请查看日志：${logFile}`)
    process.exitCode = 1
    return
  }
  if (healthy === undefined || !pidMatched) {
    console.error(`后台启动失败，请查看日志：${logFile}`)
    process.exitCode = 1
    return
  }
  console.log(`Easy Remote 已在后台启动（PID ${child.pid}）：http://127.0.0.1:${effectivePort}`)
  console.log(`日志：${logFile}`)
}

async function servicePort(home) {
  try {
    const text = await readFile(configPath(home), 'utf8')
    const config = JSON.parse(text)
    return typeof config.port === 'number' ? config.port : DEFAULT_PORT
  } catch {
    return DEFAULT_PORT
  }
}

async function stopDaemon({ quiet = false, stopManagedService = true } = {}) {
  const home = resolveHome()
  if (stopManagedService) {
    let svc
    try {
      svc = await getAutostartServiceStatus()
    } catch (error) {
      if (!quiet) console.error(`检查常驻服务状态失败：${errorMessage(error)}`)
      process.exitCode = 1
      return false
    }
    if (svc.loaded) {
      const res = await stopAutostartService()
      if (!res.ok) {
        if (!quiet) console.error(`停止常驻服务失败（${svc.label}）：${res.error || '未知错误'}`)
        process.exitCode = 1
        return false
      }
      let stillAlive = false
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const pid = await readPid(home)
        if (pid === undefined || !isAlive(pid)) {
          stillAlive = false
          break
        }
        stillAlive = true
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 200))
      }
      if (stillAlive) {
        const pid = await readPid(home)
        if (!quiet) console.error(`常驻服务已请求停止，但进程 PID ${pid} 未在 6 秒内退出，请手动检查`)
        process.exitCode = 1
        return false
      }
      if (!quiet) console.log(`Easy Remote 常驻服务已停止（${svc.label}）`)
      return true
    }
  }
  const pid = await readPid(home)
  if (pid === undefined || !isAlive(pid)) {
    if (!quiet) console.log('Easy Remote 未在运行')
    await rm(pidPath(home), { force: true })
    return true
  }
  const line = await commandLineFor(pid)
  if (!line.includes('easyremote')) {
    if (!quiet) console.error(`PID ${pid} 不是 Easy Remote 进程，已拒绝终止`)
    process.exitCode = 1
    return false
  }
  process.kill(pid, 'SIGTERM')
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200))
    if (!isAlive(pid)) {
      if (!quiet) console.log('Easy Remote 已停止')
      return true
    }
  }
  if (!quiet) console.error(`PID ${pid} 未在 6 秒内退出，请手动检查`)
  process.exitCode = 1
  return false
}

async function showStatus() {
  const home = resolveHome()
  const runtime = await readRuntime(home)
  const pid = runtime?.pid
  const running = pid !== undefined && isAlive(pid)
  const port = runtime?.port ?? await servicePort(home)
  const health = running ? await probeHealth(port) : undefined
  if (!running || health === undefined) {
    console.log('状态：未运行')
    return
  }
  console.log(`状态：运行中（PID ${pid}，${health.version ?? '?'}）`)
  console.log(`本机地址：http://127.0.0.1:${port}`)
  const state = await probeState(port)
  if (state?.ok) {
    const remote = state.config?.remote ?? {}
    console.log(`Harness：${state.harness?.id ?? '?'}（${formatHarness(state.harnessStatus)}）`)
    console.log(`远程访问：${remote.enabled ? `已启用 https://${remote.publicHostname}` : '未启用'}`)
    console.log(`Tunnel：${formatTunnel(state.tunnel)}`)
  }
}

function formatTunnel(tunnel = {}) {
  const parts = [`phase=${tunnel.phase ?? '?'}`, `connected=${tunnel.connected === true ? 'true' : 'false'}`]
  if (typeof tunnel.lastError === 'string' && tunnel.lastError !== '') parts.push(`lastError=${tunnel.lastError}`)
  return parts.join('，')
}

function formatHarness(status = {}) {
  const parts = [`state=${status.state ?? '?'}`, `ready=${status.ready === true ? 'true' : 'false'}`]
  if (typeof status.lastError === 'string' && status.lastError !== '') parts.push(`lastError=${status.lastError}`)
  return parts.join('，')
}

async function showVersion() {
  console.log(await readVersion())
}

async function commandExists(name) {
  try {
    const { stdout, stderr } = await runExecFile(name, ['--version'], { timeout: 8000 })
    return (stdout || stderr).trim().split('\n')[0]
  } catch (error) {
    const stdout = typeof error?.stdout === 'string' ? error.stdout.trim() : ''
    const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : ''
    const text = `${stdout}\n${stderr}`.trim()
    if (text !== '') return text.split('\n')[0]
    throw error
  }
}

async function doctor() {
  const home = resolveHome()
  let failures = 0
  const report = (ok, label, detail) => {
    console.log(`${ok ? '✓' : '✗'} ${label}${detail ? `：${detail}` : ''}`)
    if (!ok) failures += 1
  }
  const major = Number(process.versions.node.split('.')[0])
  const minor = Number(process.versions.node.split('.')[1])
  report(major > 22 || (major === 22 && minor >= 19), 'Node.js', `${process.versions.node}（需要 ≥ 22.19）`)

  let config
  try {
    config = await createServiceConfigSummary(home)
    report(true, '配置文件', config.summary)
  } catch (error) {
    report(false, '配置文件', errorMessage(error))
  }

  try {
    const descriptor = getHarnessDescriptor(config?.harness?.name ?? DEFAULT_HARNESS)
    const binary = await descriptor.resolveBinary(config?.harness?.binaryPath ?? '', process.env)
    let version = ''
    try {
      version = await commandExists(binary)
    } catch (error) {
      version = `版本检查失败（${errorMessage(error).slice(0, 80)}）`
    }
    report(true, descriptor.label, `${binary}（${version}）`)
  } catch (error) {
    report(false, 'Harness', errorMessage(error))
  }

  try {
    const binary = await resolveCloudflaredExecutable(config?.cloudflaredPath ?? '')
    report(true, 'cloudflared', binary)
  } catch (error) {
    report(false, 'cloudflared', `${errorMessage(error)}（启用远程访问前需要安装）`)
  }

  try {
    const credentials = createCredentialStore({ home })
    const [api, tunnel] = await Promise.all([
      credentials.has(CLOUDFLARE_API_TOKEN_REF),
      credentials.has(TUNNEL_TOKEN_REF),
    ])
    console.log(`· 凭据：Cloudflare API Token ${api ? '已保存' : '未保存'}，Tunnel Token ${tunnel ? '已保存' : '未保存'}`)
  } catch (error) {
    report(false, '凭据存储', errorMessage(error))
  }

  const pid = await readPid(home)
  if (pid !== undefined && isAlive(pid)) {
    const runtime = await readRuntime(home)
    const port = runtime?.port ?? config?.port ?? DEFAULT_PORT
    const health = await probeHealth(port)
    report(health !== undefined, '本地服务', health === undefined ? `PID ${pid} 存活但端口 ${port} 无响应` : `http://127.0.0.1:${port}`)
    if (health !== undefined) {
      const state = await probeState(port)
      if (state?.ok) {
        console.log(`· Tunnel：${formatTunnel(state.tunnel)}`)
        console.log(`· Harness：${formatHarness(state.harnessStatus)}`)
      } else {
        console.log('· Tunnel / Harness：无法读取 /api/state')
      }
    }
  } else {
    console.log('· 本地服务：未运行（easyremote start --daemon 可后台启动）')
  }
  if (failures > 0) process.exitCode = 1
}

export async function createServiceConfigSummary(home) {
  let raw = {}
  let exists = true
  try {
    const text = await readFile(configPath(home), 'utf8')
    raw = JSON.parse(text)
  } catch (error) {
    if (error?.code === 'ENOENT') exists = false
    else throw new Error(`无法读取 ${configPath(home)}：${errorMessage(error)}`)
  }
  const normalized = normalizeAppConfig(raw)
  let summary = exists ? configPath(home) : `${configPath(home)}（尚未创建，使用默认配置）`
  if (normalized.remote.enabled) {
    try {
      const remote = normalizeRemoteConfig(normalized.remote)
      summary += `；远程访问已启用 https://${remote.publicHostname}`
    } catch (error) {
      throw new Error(`远程访问配置无效：${errorMessage(error)}`)
    }
  } else {
    summary += '；远程访问未启用'
  }
  return { ...normalized, summary }
}

async function handleServiceCommand(args) {
  const [action = 'status', ...rest] = args
  const home = resolveHome()
  if (action === 'install') {
    const options = parseStartArgs(rest)
    // Stop any manually started daemon first so the service manager does not hit a PID conflict.
    const stopped = await stopDaemon({ quiet: true, stopManagedService: false })
    if (!stopped) {
      throw new Error('无法停止当前运行中的旧 Easy Remote 后台进程，请先手动执行 easyremote stop 后再安装常驻服务')
    }
    const programArguments = buildStartProgramArguments({
      execPath: process.execPath,
      binPath: BIN_PATH,
      port: options.port,
      harness: options.harness,
    })
    const result = await installAutostartService({
      home,
      logFile: logPath(home),
      programArguments,
    })
    console.log(`已安装并启动常驻服务（${result.label}）：${result.serviceFile}`)
    return
  }
  if (action === 'uninstall') {
    const result = await uninstallAutostartService()
    console.log(`已卸载常驻服务（${result.label}）：${result.serviceFile}`)
    return
  }
  if (action === 'status') {
    const info = await getAutostartServiceStatus()
    const stateLabel = info.state === 'active' || info.state === 'running'
      ? '运行中'
      : info.state === 'activating' || info.state === 'reloading'
        ? `启动/重启中（${info.state}）`
        : info.state === 'loaded'
          ? '已加载（等待拉起或重启中）'
          : '未运行'
    console.log(`常驻服务：${info.installed ? '已安装' : '未安装'}，${stateLabel}${info.serviceFile ? `（${info.serviceFile}）` : ''}`)
    return
  }
  throw new Error(`未知 service 子命令：${action}（支持 install | uninstall | status）`)
}

export async function main(argv) {
  const [command = 'help', ...rest] = argv
  try {
    if (command === 'start') {
      const options = parseStartArgs(rest)
      if (options.daemon) await startDaemon(options)
      else await startForeground(options)
    } else if (command === 'stop') {
      await stopDaemon()
    } else if (command === 'status') {
      await showStatus()
    } else if (command === 'service') {
      await handleServiceCommand(rest)
    } else if (command === 'doctor') {
      await doctor()
    } else if (command === 'version' || command === '--version' || command === '-v') {
      await showVersion()
    } else if (command === 'help' || command === '--help' || command === '-h') {
      console.log(HELP)
    } else {
      console.error(`未知命令：${command}\n`)
      console.error(HELP)
      process.exitCode = 1
    }
  } catch (error) {
    console.error(`错误：${errorMessage(error)}`)
    process.exitCode = 1
  }
}
