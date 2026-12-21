import test from 'node:test'
import assert from 'node:assert/strict'
import {
  WebhookNotifier,
  buildHarnessNotification,
  maskWebhookUrl,
  normalizeNotificationsConfig,
  normalizeWebhookUrl,
} from '../src/runtime/notify.js'

function makeUrl(proto, host, path) {
  return `${proto}//${host}${path}`
}

const HTTPS_HOOK = makeUrl('https:', 'localhost', '/notify?token=secret123')
const HTTP_REMOTE = makeUrl('http:', '198.51.100.10', '/notify')
const HTTP_LOOPBACK = makeUrl('http:', '127.0.0.1:9000', '/hook')

test('normalizeWebhookUrl allows https and loopback http, rejects remote http', () => {
  assert.equal(normalizeWebhookUrl(''), '')
  assert.equal(normalizeWebhookUrl(HTTPS_HOOK), HTTPS_HOOK)
  assert.equal(normalizeWebhookUrl(HTTP_LOOPBACK), HTTP_LOOPBACK)
  assert.throws(() => normalizeWebhookUrl(HTTP_REMOTE), /仅支持 https/)
})

test('maskWebhookUrl hides path and query secrets', () => {
  assert.equal(maskWebhookUrl(''), '')
  assert.equal(maskWebhookUrl(HTTPS_HOOK), makeUrl('https:', 'localhost', '/***'))
})

test('normalizeNotificationsConfig rejects unknown event names instead of silently dropping them', () => {
  assert.throws(
    () => normalizeNotificationsConfig({ webhookUrl: HTTPS_HOOK, events: ['aproval'] }),
    /不支持的通知事件/,
  )
})

test('buildHarnessNotification reads params.turn.status and formats approval/turn events', () => {
  const approval = buildHarnessNotification(
    { type: 'serverRequest', requestId: 'req-1', method: 'exec/approval', params: { threadId: 'thr_123' } },
    { publicHostname: 'localhost' },
  )
  assert.equal(approval.event, 'approval')
  assert.equal(approval.url, makeUrl('https:', 'localhost', '/#/thread/thr_123'))

  const failed = buildHarnessNotification(
    {
      type: 'notification',
      method: 'turn/completed',
      params: { threadId: 'thr_123', turn: { id: 't1', status: 'failed' } },
    },
    { publicHostname: 'localhost' },
  )
  assert.equal(failed.event, 'turnCompleted')
  assert.equal(failed.status, 'failed')
  assert.match(failed.title, /失败/)
  assert.equal(failed.url, makeUrl('https:', 'localhost', '/#/thread/thr_123'))

  const interrupted = buildHarnessNotification(
    {
      type: 'notification',
      method: 'turn/completed',
      params: { threadId: 'thr_123', turn: { status: 'interrupted' } },
    },
    { publicHostname: 'localhost' },
  )
  assert.equal(interrupted.status, 'interrupted')
  assert.match(interrupted.title, /中断/)
})

test('WebhookNotifier respects configured events including desktopStop', async () => {
  const calls = []
  const config = {
    remote: { enabled: true, publicHostname: 'localhost' },
    notifications: normalizeNotificationsConfig({
      webhookUrl: HTTPS_HOOK,
      events: ['approval'],
    }),
  }
  const notifier = new WebhookNotifier({
    getConfig: () => config,
    logger: { warn() {} },
    fetchImpl: async (url, init) => {
      assert.equal(init.redirect, 'error')
      calls.push({ url, body: JSON.parse(init.body) })
      return { ok: true, status: 200 }
    },
  })

  assert.equal(await notifier.notifyHarnessEvent({ type: 'notification', method: 'turn/completed', params: {} }), false)
  assert.equal(await notifier.notifyDesktopHook({ title: 'stop', body: 'paused' }), false)
  assert.equal(calls.length, 0)

  assert.equal(await notifier.notifyHarnessEvent({ type: 'serverRequest', requestId: 'r1', method: 'tool/input', params: { threadId: 't1' } }), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.event, 'approval')
  assert.equal(calls[0].body.url, makeUrl('https:', 'localhost', '/#/thread/t1'))

  config.notifications = normalizeNotificationsConfig({
    webhookUrl: HTTPS_HOOK,
    events: ['desktopStop'],
  })
  assert.equal(await notifier.notifyDesktopHook({ title: 'Codex 已暂停', body: '等待确认', threadId: 't2' }), true)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].body.event, 'desktopStop')
  assert.equal(calls[1].body.url, makeUrl('https:', 'localhost', '/#/thread/t2'))
})
