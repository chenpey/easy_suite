/**
 * Always-on user service management (macOS launchd LaunchAgent and Linux
 * systemd --user) so Easy Remote stays running in the background and restarts
 * automatically across logins or unexpected exits.
 */
import { execFile } from 'node:child_process'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { errorMessage } from '../core/errors.js'

const runExecFile = promisify(execFile)

export const LAUNCHD_LABEL = 'com.easyremote.gateway'
export const SYSTEMD_UNIT_NAME = 'easyremote.service'

function xmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

/** Build the default PATH exposed to a background launchd/systemd service. */
export function buildServicePath(env = process.env, homeDir = homedir()) {
  const parts = []
  const seen = new Set()
  const add = (entry) => {
    if (typeof entry !== 'string') return
    const trimmed = entry.trim()
    if (trimmed === '' || seen.has(trimmed)) return
    seen.add(trimmed)
    parts.push(trimmed)
  }
  for (const entry of String(env?.PATH ?? '').split(':')) add(entry)
  if (homeDir) {
    add(join(homeDir, '.local', 'bin'))
    add(join(homeDir, '.pi', 'agent', 'bin'))
  }
  add('/opt/homebrew/bin')
  add('/usr/local/bin')
  add('/usr/bin')
  add('/bin')
  add('/usr/sbin')
  add('/sbin')
  return parts.join(':')
}

export function launchdPlistPath(homeDir = homedir()) {
  return join(homeDir, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)
}

export function systemdUnitPath(homeDir = homedir()) {
  return join(homeDir, '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME)
}

/** Generate a macOS LaunchAgent plist for Easy Remote. */
export function buildLaunchdPlist({
  programArguments,
  home,
  logFile,
  servicePath,
  label = LAUNCHD_LABEL,
}) {
  if (!Array.isArray(programArguments) || programArguments.length === 0) {
    throw new Error('programArguments 不能为空')
  }
  const argsXml = programArguments.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>EASYREMOTE_HOME</key>
    <string>${xmlEscape(home)}</string>
    <key>EASYREMOTE_LOG_FILE</key>
    <string>${xmlEscape(logFile)}</string>
    <key>PATH</key>
    <string>${xmlEscape(servicePath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logFile)}</string>
</dict>
</plist>
`
}

function systemdQuote(value) {
  const text = String(value)
  if (!/[\s"'\\]/.test(text)) return text
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/** Generate a Linux systemd --user unit file for Easy Remote. */
export function buildSystemdUnit({
  programArguments,
  home,
  logFile,
  servicePath,
}) {
  if (!Array.isArray(programArguments) || programArguments.length === 0) {
    throw new Error('programArguments 不能为空')
  }
  const execStart = programArguments.map(systemdQuote).join(' ')
  return `[Unit]
Description=Easy Remote Gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${execStart}
Restart=always
RestartSec=3
Environment=EASYREMOTE_HOME=${systemdQuote(home)}
Environment=EASYREMOTE_LOG_FILE=${systemdQuote(logFile)}
Environment=PATH=${systemdQuote(servicePath)}

[Install]
WantedBy=default.target
`
}

/** Build the command-line argv used to invoke `easyremote start` from a service manager. */
export function buildStartProgramArguments({
  execPath = process.execPath,
  binPath,
  standalone = globalThis.__EASYREMOTE_STANDALONE__ === true,
  port,
  harness,
}) {
  const args = standalone ? [execPath, 'start'] : [execPath, binPath, 'start']
  if (port !== undefined) args.push('--port', String(port))
  if (harness !== undefined) args.push('--harness', harness)
  return args
}

async function execQuiet(command, args) {
  try {
    const { stdout, stderr } = await runExecFile(command, args, { timeout: 10_000 })
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() }
  } catch (error) {
    return {
      ok: false,
      stdout: typeof error?.stdout === 'string' ? error.stdout.trim() : '',
      stderr: typeof error?.stderr === 'string' ? error.stderr.trim() : errorMessage(error),
    }
  }
}

export async function installAutostartService({
  home,
  logFile,
  programArguments,
  platform = process.platform,
  homeDir = homedir(),
  env = process.env,
}) {
  await mkdir(dirname(logFile), { recursive: true, mode: 0o700 })
  const servicePath = buildServicePath(env, homeDir)

  if (platform === 'darwin') {
    const plistFile = launchdPlistPath(homeDir)
    await mkdir(dirname(plistFile), { recursive: true })
    const content = buildLaunchdPlist({ programArguments, home, logFile, servicePath })
    await writeFile(plistFile, content, { mode: 0o644 })
    await chmod(plistFile, 0o644).catch(() => {})
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0
    const domain = `gui/${uid}`
    await execQuiet('launchctl', ['bootout', `${domain}/${LAUNCHD_LABEL}`])
    const bootstrap = await execQuiet('launchctl', ['bootstrap', domain, plistFile])
    if (!bootstrap.ok) {
      throw new Error(`launchctl bootstrap 失败：${bootstrap.stderr || bootstrap.stdout}`)
    }
    const kickstart = await execQuiet('launchctl', ['kickstart', '-k', `${domain}/${LAUNCHD_LABEL}`])
    if (!kickstart.ok) {
      throw new Error(`launchctl kickstart 失败：${kickstart.stderr || kickstart.stdout}`)
    }
    return { platform, serviceFile: plistFile, label: LAUNCHD_LABEL }
  }

  if (platform === 'linux') {
    const unitFile = systemdUnitPath(homeDir)
    await mkdir(dirname(unitFile), { recursive: true })
    const content = buildSystemdUnit({ programArguments, home, logFile, servicePath })
    await writeFile(unitFile, content, { mode: 0o644 })
    const reload = await execQuiet('systemctl', ['--user', 'daemon-reload'])
    if (!reload.ok) {
      throw new Error(`systemctl daemon-reload 失败：${reload.stderr || reload.stdout}`)
    }
    const enable = await execQuiet('systemctl', ['--user', 'enable', SYSTEMD_UNIT_NAME])
    if (!enable.ok) {
      throw new Error(`systemctl enable 失败：${enable.stderr || enable.stdout}`)
    }
    const restart = await execQuiet('systemctl', ['--user', 'restart', SYSTEMD_UNIT_NAME])
    if (!restart.ok) {
      throw new Error(`systemctl restart 失败：${restart.stderr || restart.stdout}`)
    }
    return { platform, serviceFile: unitFile, label: SYSTEMD_UNIT_NAME }
  }

  throw new Error(`当前平台（${platform}）暂不支持自动注册常驻服务，请使用 easyremote start --daemon`)
}

export async function stopAutostartService({
  platform = process.platform,
} = {}) {
  if (platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0
    const res = await execQuiet('launchctl', ['bootout', `gui/${uid}/${LAUNCHD_LABEL}`])
    return { ok: res.ok, platform, label: LAUNCHD_LABEL, error: res.ok ? '' : (res.stderr || res.stdout) }
  }
  if (platform === 'linux') {
    const res = await execQuiet('systemctl', ['--user', 'stop', SYSTEMD_UNIT_NAME])
    return { ok: res.ok, platform, label: SYSTEMD_UNIT_NAME, error: res.ok ? '' : (res.stderr || res.stdout) }
  }
  return { ok: false, platform, label: '', error: `当前平台（${platform}）不支持常驻服务停止` }
}

export async function uninstallAutostartService({
  platform = process.platform,
  homeDir = homedir(),
} = {}) {
  if (platform === 'darwin') {
    const plistFile = launchdPlistPath(homeDir)
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0
    const bootout = await execQuiet('launchctl', ['bootout', `gui/${uid}/${LAUNCHD_LABEL}`])
    if (!bootout.ok) {
      const stillLoaded = await execQuiet('launchctl', ['print', `gui/${uid}/${LAUNCHD_LABEL}`])
      if (stillLoaded.ok) {
        throw new Error(`launchctl bootout 失败：${bootout.stderr || bootout.stdout}`)
      }
    }
    await rm(plistFile, { force: true })
    return { platform, serviceFile: plistFile, label: LAUNCHD_LABEL }
  }
  if (platform === 'linux') {
    const unitFile = systemdUnitPath(homeDir)
    const disable = await execQuiet('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT_NAME])
    if (!disable.ok) {
      const active = await execQuiet('systemctl', ['--user', 'is-active', SYSTEMD_UNIT_NAME])
      if (['active', 'activating', 'reloading'].includes(active.stdout)) {
        throw new Error(`systemctl disable --now 失败：${disable.stderr || disable.stdout}`)
      }
    }
    await rm(unitFile, { force: true })
    await execQuiet('systemctl', ['--user', 'daemon-reload'])
    return { platform, serviceFile: unitFile, label: SYSTEMD_UNIT_NAME }
  }
  throw new Error(`当前平台（${platform}）暂不支持卸载常驻服务`)
}

export async function getAutostartServiceStatus({
  platform = process.platform,
  homeDir = homedir(),
} = {}) {
  if (platform === 'darwin') {
    const plistFile = launchdPlistPath(homeDir)
    let installed = false
    try {
      await readFile(plistFile, 'utf8')
      installed = true
    } catch {
      installed = false
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0
    const probe = await execQuiet('launchctl', ['print', `gui/${uid}/${LAUNCHD_LABEL}`])
    const state = probe.ok
      ? (/state\s*=\s*running/i.test(probe.stdout) ? 'running' : 'loaded')
      : 'unloaded'
    return {
      platform,
      installed,
      loaded: probe.ok,
      state,
      serviceFile: plistFile,
      label: LAUNCHD_LABEL,
    }
  }
  if (platform === 'linux') {
    const unitFile = systemdUnitPath(homeDir)
    let installed = false
    try {
      await readFile(unitFile, 'utf8')
      installed = true
    } catch {
      installed = false
    }
    const probe = await execQuiet('systemctl', ['--user', 'is-active', SYSTEMD_UNIT_NAME])
    const state = probe.stdout || 'inactive'
    return {
      platform,
      installed,
      loaded: ['active', 'activating', 'reloading'].includes(state),
      state,
      serviceFile: unitFile,
      label: SYSTEMD_UNIT_NAME,
    }
  }
  return { platform, installed: false, loaded: false, state: 'unsupported', serviceFile: '', label: '' }
}
