/**
 * Lightweight outbound webhook notifications for approvals, user-input prompts,
 * turn completion and optional Codex Desktop hook alerts.
 *
 * Best-effort and non-blocking: failures are logged and never disrupt the
 * gateway or harness event loop.
 */
import { isLoopbackHostname } from '../core/config.js'
import { errorMessage } from '../core/errors.js'

const WEBHOOK_TIMEOUT_MS = 5_000
const DEFAULT_EVENTS = Object.freeze(['approval', 'turnCompleted', 'desktopStop'])
const ALLOWED_EVENTS = new Set(['approval', 'turnCompleted', 'desktopStop'])

/** Validate and normalize a webhook URL (https:// or loopback http://; empty disables). */
export function normalizeWebhookUrl(raw) {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') throw new Error('notifications.webhookUrl 必须是字符串')
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  let url
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('notifications.webhookUrl 不是有效的 URL')
  }
  if (url.protocol === 'https:') return url.toString()
  if (url.protocol === 'http:' && isLoopbackHostname(url.hostname.toLowerCase())) return url.toString()
  throw new Error('notifications.webhookUrl 仅支持 https://（或本机回环 http://）')
}

/** Mask path, query and credentials so webhook secrets are never exposed to clients. */
export function maskWebhookUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  try {
    const url = new URL(raw.trim())
    return `${url.protocol}//${url.host}/***`
  } catch {
    return '***'
  }
}

export function normalizeNotificationEvents(raw) {
  if (raw === undefined || raw === null) return [...DEFAULT_EVENTS]
  if (!Array.isArray(raw)) throw new Error('notifications.events 必须是数组')
  const seen = new Set()
  const list = []
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new Error('notifications.events 中的每一项必须是字符串')
    }
    const key = item.trim()
    if (!ALLOWED_EVENTS.has(key)) {
      throw new Error(`不支持的通知事件：${key}（支持：${[...ALLOWED_EVENTS].join(', ')}）`)
    }
    if (seen.has(key)) continue
    seen.add(key)
    list.push(key)
  }
  return list
}

export function normalizeNotificationsConfig(raw) {
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    webhookUrl: normalizeWebhookUrl(input.webhookUrl),
    events: normalizeNotificationEvents(input.events),
  }
}

function extractThreadId(params) {
  if (!params || typeof params !== 'object') return ''
  if (typeof params.threadId === 'string' && params.threadId !== '') return params.threadId
  if (typeof params.thread_id === 'string' && params.thread_id !== '') return params.thread_id
  if (typeof params.thread?.id === 'string' && params.thread.id !== '') return params.thread.id
  return ''
}

function buildPublicThreadUrl(publicHostname, threadId) {
  if (typeof publicHostname !== 'string' || publicHostname === '') return ''
  const base = `https://${publicHostname}`
  return threadId ? `${base}/#/thread/${encodeURIComponent(threadId)}` : base
}

/** Build a compact notification payload from a harness event, or undefined if not notifiable. */
export function buildHarnessNotification(event, { publicHostname = '' } = {}) {
  if (!event || typeof event !== 'object') return undefined
  if (event.type === 'serverRequest') {
    const method = typeof event.method === 'string' ? event.method : 'approval'
    const threadId = extractThreadId(event.params)
    return {
      event: 'approval',
      title: 'Easy Remote：需要你的确认',
      body: `Codex 任务正在等待审批或输入（${method}）`,
      method,
      requestId: event.requestId,
      threadId,
      url: buildPublicThreadUrl(publicHostname, threadId),
      timestamp: Date.now(),
    }
  }
  if (event.type === 'notification' && event.method === 'turn/completed') {
    const threadId = extractThreadId(event.params)
    const rawStatus = event.params?.turn?.status ?? event.params?.status
    const status = typeof rawStatus === 'string' && rawStatus.trim() !== '' ? rawStatus.trim() : 'completed'
    const title = status === 'failed'
      ? 'Easy Remote：任务执行失败'
      : status === 'interrupted'
        ? 'Easy Remote：任务已中断'
        : 'Easy Remote：任务已完成'
    return {
      event: 'turnCompleted',
      title,
      body: `Codex 本轮任务已结束（${status}）`,
      status,
      method: event.method,
      threadId,
      url: buildPublicThreadUrl(publicHostname, threadId),
      timestamp: Date.now(),
    }
  }
  return undefined
}

export class WebhookNotifier {
  #getConfig
  #logger
  #fetchImpl

  constructor({ getConfig, logger, fetchImpl = globalThis.fetch }) {
    this.#getConfig = getConfig
    this.#logger = logger
    this.#fetchImpl = fetchImpl
  }

  async notifyHarnessEvent(event) {
    const config = this.#getConfig?.()
    const notifications = config?.notifications
    if (!notifications?.webhookUrl) return false
    const payload = buildHarnessNotification(event, {
      publicHostname: config?.remote?.enabled ? config.remote.publicHostname : '',
    })
    if (payload === undefined) return false
    if (!notifications.events.includes(payload.event)) return false
    return this.send(payload)
  }

  async notifyDesktopHook({ title, body, threadId = '' } = {}) {
    const config = this.#getConfig?.()
    const notifications = config?.notifications
    if (!notifications?.webhookUrl) return false
    if (!notifications.events.includes('desktopStop')) return false
    const publicHostname = config?.remote?.enabled ? config.remote.publicHostname : ''
    return this.send({
      event: 'desktopStop',
      title: typeof title === 'string' && title.trim() !== '' ? title.trim() : 'Codex 桌面任务已暂停/完成',
      body: typeof body === 'string' && body.trim() !== '' ? body.trim() : '请查看任务结果或确认下一步操作',
      threadId: typeof threadId === 'string' ? threadId.trim() : '',
      url: buildPublicThreadUrl(publicHostname, threadId),
      timestamp: Date.now(),
    })
  }

  async send(payload) {
    const webhookUrl = this.#getConfig?.()?.notifications?.webhookUrl
    if (!webhookUrl || typeof this.#fetchImpl !== 'function') return false
    try {
      const response = await this.#fetchImpl(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      })
      if (!response.ok) {
        this.#logger?.warn?.(`easyremote: Webhook 通知返回 HTTP ${response.status}`)
        return false
      }
      return true
    } catch (error) {
      this.#logger?.warn?.(`easyremote: 发送 Webhook 通知失败（${errorMessage(error)}）`)
      return false
    }
  }
}
