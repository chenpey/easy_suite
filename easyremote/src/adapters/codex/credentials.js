/**
 * Credential storage for Cloudflare tokens. macOS uses the login Keychain via
 * the `security` CLI; other platforms (and tests) use a 0600 JSON file.
 * Values are never logged or returned in state payloads.
 */
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { errorMessage } from '../../core/errors.js'

const runFile = promisify(execFile)
const KEYCHAIN_SERVICE = 'easyremote'

export function quoteKeychainArg(value) {
  if (typeof value !== 'string') throw new Error('钥匙串参数必须是字符串')
  if (value.includes('\0')) throw new Error('钥匙串参数不能包含 NUL 字符')
  if (/[\r\n]/.test(value)) throw new Error('钥匙串参数不能包含换行')
  if (/[\u0001-\u001f\u007f]/.test(value)) throw new Error('钥匙串参数不能包含控制字符')
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** Build the interactive `security -i` command line that adds/updates one item. */
export function buildKeychainAddCommand(ref, value) {
  if (typeof ref !== 'string' || ref === '') throw new Error('凭据名称不能为空')
  if (typeof value !== 'string' || value === '') throw new Error('凭据值不能为空')
  const service = quoteKeychainArg(KEYCHAIN_SERVICE)
  const account = quoteKeychainArg(ref)
  const secret = quoteKeychainArg(value)
  return `add-generic-password -U -s ${service} -a ${account} -w ${secret}\n`
}

class FileCredentialStore {
  #path
  #queue = Promise.resolve()

  constructor(path) {
    this.#path = path
  }

  async #readAll() {
    let text
    try {
      text = await fs.readFile(this.#path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return {}
      throw error
    }
    try {
      const parsed = JSON.parse(text)
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      throw new Error('凭据文件不是有效 JSON')
    }
  }

  async #writeAll(values) {
    await fs.mkdir(dirname(this.#path), { recursive: true, mode: 0o700 })
    const temp = `${this.#path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    let tempExists = true
    try {
      await fs.writeFile(temp, `${JSON.stringify(values, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
      if (process.platform !== 'win32') await fs.chmod(temp, 0o600)
      await fs.rename(temp, this.#path)
      tempExists = false
    } catch (error) {
      if (tempExists) {
        try {
          await fs.unlink(temp)
        } catch {
          // Temp file may not exist when mkdir/write failed before creation.
        }
      }
      throw error
    }
  }

  #serial(task) {
    const next = this.#queue.then(task, task)
    this.#queue = next.then(() => undefined, () => undefined)
    return next
  }

  async get(ref) {
    const values = await this.#readAll()
    const value = values[ref]
    return typeof value === 'string' && value !== '' ? value : undefined
  }

  async set(ref, value) {
    if (typeof value !== 'string' || value === '') throw new Error('凭据值不能为空')
    return this.#serial(async () => {
      const values = await this.#readAll()
      values[ref] = value
      await this.#writeAll(values)
    })
  }

  async delete(ref) {
    return this.#serial(async () => {
      const values = await this.#readAll()
      if (!(ref in values)) return
      delete values[ref]
      await this.#writeAll(values)
    })
  }

  async has(ref) {
    return (await this.get(ref)) !== undefined
  }
}

class KeychainCredentialStore {
  async #run(args) {
    try {
      const { stdout } = await runFile('security', args, { timeout: 10_000, maxBuffer: 64 * 1024 })
      return stdout
    } catch (error) {
      const stderr = typeof error?.stderr === 'string' ? error.stderr : ''
      if (String(error?.code) === '44' || /could not be found/i.test(stderr)) return undefined
      throw new Error(`访问 macOS 钥匙串失败（${errorMessage(error).slice(0, 120)}）`)
    }
  }

  async get(ref) {
    const stdout = await this.#run(['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', ref, '-w'])
    if (typeof stdout !== 'string') return undefined
    const value = stdout.replace(/\r?\n$/, '')
    return value === '' ? undefined : value
  }

  async set(ref, value) {
    if (typeof value !== 'string' || value === '') throw new Error('凭据值不能为空')
    const stdout = await this.#runInteractive(buildKeychainAddCommand(ref, value))
    if (stdout === undefined) throw new Error('写入 macOS 钥匙串失败')
  }

  async delete(ref) {
    await this.#run(['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', ref])
  }

  async has(ref) {
    return (await this.get(ref)) !== undefined
  }

  #runInteractive(input) {
    return new Promise((resolve, reject) => {
      let child
      try {
        child = spawn('security', ['-i'], { stdio: ['pipe', 'pipe', 'pipe'] })
      } catch (error) {
        reject(new Error(`访问 macOS 钥匙串失败（${errorMessage(error).slice(0, 120)}）`))
        return
      }
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error !== undefined) reject(error)
        else resolve(value)
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
        finish(new Error('访问 macOS 钥匙串超时'))
      }, 10_000)
      timer.unref?.()
      child.stdout?.on('data', (chunk) => {
        if (stdout.length < 64 * 1024) stdout += chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk) => {
        if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8')
      })
      child.stdout?.on('error', () => {})
      child.stderr?.on('error', () => {})
      child.stdin?.on('error', () => {})
      child.once('error', (error) => {
        finish(new Error(`访问 macOS 钥匙串失败（${errorMessage(error).slice(0, 120)}）`))
      })
      child.once('close', (code) => {
        if (code === 0 && !/could not be found/i.test(stderr)) {
          finish(undefined, stdout)
          return
        }
        if (code === 44 || /could not be found/i.test(stderr)) {
          finish(undefined, undefined)
          return
        }
        finish(new Error(`访问 macOS 钥匙串失败（security 退出码 ${code ?? 'null'}）`))
      })
      child.stdin?.end(input)
    })
  }
}

export function createCredentialStore({ home, platform = process.platform }) {
  if (platform === 'darwin') return new KeychainCredentialStore()
  return new FileCredentialStore(join(home, 'credentials.json'))
}
