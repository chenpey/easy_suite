/**
 * Browser notifications, Web Audio beep, document title flashing, and the
 * Notifications settings panel.
 */
import { h } from '../render.js'

const NOTIFY_STORAGE_KEY = 'easyremote.notifications.enabled'
const NOTIFY_SOUND_KEY = 'easyremote.notifications.sound'
const ORIGINAL_TITLE = document.title

let titleFlashTimer
let audioContext = null

function readFlag(key, fallback = false) {
  try {
    const value = window.localStorage.getItem(key)
    return value === null ? fallback : value === '1'
  } catch {
    return fallback
  }
}

function writeFlag(key, value) {
  try {
    window.localStorage.setItem(key, value === true ? '1' : '0')
  } catch {
    // Private mode or disabled storage: keep the in-memory preference only.
  }
}

function ensureAudioContext() {
  const AudioCtor = window.AudioContext || window.webkitAudioContext
  if (AudioCtor === undefined) return null
  if (audioContext === null) {
    try {
      audioContext = new AudioCtor()
    } catch {
      return null
    }
  }
  if (audioContext.state === 'suspended') void audioContext.resume().catch(() => undefined)
  return audioContext
}

function beep() {
  const context = ensureAudioContext()
  if (context === null) return
  try {
    const oscillator = context.createOscillator()
    const gain = context.createGain()
    oscillator.type = 'sine'
    oscillator.frequency.value = 880
    gain.gain.setValueAtTime(0.0001, context.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.08, context.currentTime + 0.01)
    gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.26)
    oscillator.connect(gain)
    gain.connect(context.destination)
    oscillator.start()
    oscillator.stop(context.currentTime + 0.27)
  } catch {
    // Audio is best-effort and may be blocked by autoplay policies.
  }
}

function flashDocumentTitle(message) {
  if (!document.hidden || titleFlashTimer !== undefined) return
  let alertVisible = true
  document.title = `● ${message}`
  titleFlashTimer = window.setInterval(() => {
    alertVisible = !alertVisible
    document.title = alertVisible ? `● ${message} · ${ORIGINAL_TITLE}` : ORIGINAL_TITLE
  }, 1200)
}

function restoreDocumentTitle() {
  if (titleFlashTimer !== undefined) {
    window.clearInterval(titleFlashTimer)
    titleFlashTimer = undefined
  }
  document.title = ORIGINAL_TITLE
}

export function createNotifications() {
  const notifications = {
    supported: () => typeof window.Notification !== 'undefined',
    permission: () => (typeof window.Notification !== 'undefined' ? window.Notification.permission : 'unsupported'),
    enabled: () => readFlag(NOTIFY_STORAGE_KEY, false),
    setEnabled: (value) => writeFlag(NOTIFY_STORAGE_KEY, value),
    sound: () => readFlag(NOTIFY_SOUND_KEY, true),
    setSound: (value) => writeFlag(NOTIFY_SOUND_KEY, value),
    request: () => new Promise((resolve) => {
      if (typeof window.Notification === 'undefined') {
        resolve('unsupported')
        return
      }
      let settled = false
      const finish = (permission) => {
        if (settled) return
        settled = true
        if (permission === 'granted') writeFlag(NOTIFY_STORAGE_KEY, true)
        resolve(permission)
      }
      try {
        const result = window.Notification.requestPermission((permission) => finish(permission))
        if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
          result.then(finish, () => finish(window.Notification.permission))
        }
      } catch {
        finish(window.Notification.permission)
      }
    }),
    show(title, options = {}) {
      if (!notifications.enabled()) return
      if (notifications.permission() === 'granted') {
        try {
          const notification = new window.Notification(title, { icon: '/icon.svg', ...options })
          notification.onclick = () => {
            window.focus()
            notification.close()
          }
        } catch {
          // Some browsers reject constructing notifications (e.g. Android Chrome).
        }
      }
      if (notifications.sound()) beep()
      if (document.hidden) flashDocumentTitle(title)
    },
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) restoreDocumentTitle()
  })

  document.addEventListener('pointerdown', () => {
    if (notifications.sound()) ensureAudioContext()
  }, { once: true })

  return notifications
}

export function notificationSummary(app) {
  const notify = app.notifications
  if (notify === undefined) return ''
  if (!notify.supported()) return '当前浏览器不支持系统通知'
  const permission = notify.permission()
  if (permission === 'denied') return '系统通知权限已被拒绝'
  if (permission !== 'granted') return '未开启'
  return notify.enabled() ? '已开启' : '已关闭'
}

export function renderNotificationsPanel(app) {
  const notify = app.notifications
  const body = h('div', { class: 'view-pad', style: { paddingBottom: '32px' } })
  body.appendChild(h('div', {
    class: 'banner',
    text: '页面在后台或非当前会话收到审批请求、任务完成时，可通过系统通知、提示音和标题闪烁提醒你。',
  }))
  if (notify === undefined) return body
  const supported = notify.supported()
  const permission = notify.permission()
  const enabled = notify.enabled()
  const sound = notify.sound()
  const statusText = !supported
    ? '当前浏览器不支持系统通知'
    : permission === 'granted'
      ? (enabled ? '已开启' : '已关闭（系统权限已授予）')
      : permission === 'denied'
        ? '系统通知权限已被浏览器拒绝'
        : '系统通知权限尚未授予'
  body.appendChild(h('div', { class: 'section-title', text: '状态' }))
  body.appendChild(h('div', { class: 'list-card' },
    h('div', { class: 'list-row' },
      h('div', { class: 'grow' },
        h('div', { class: 'name', text: '系统通知权限' }),
        h('div', { class: 'desc', text: statusText })))))
  if (supported && permission === 'default') {
    body.appendChild(h('div', { class: 'card' },
      h('button', {
        class: 'btn primary block',
        text: '开启系统通知',
        onclick: async () => {
          const result = await notify.request()
          if (result === 'granted') app.toast('已开启系统通知')
          else if (result === 'denied') app.toast('浏览器已拒绝通知权限，可在浏览器站点设置中重新允许', 'error')
          app.render()
        },
      })))
  }
  if (supported && permission === 'denied') {
    body.appendChild(h('div', {
      class: 'banner warn',
      text: '系统通知被浏览器拒绝。请在浏览器的站点设置中允许通知，或仅使用提示音与标题闪烁。',
    }))
  }
  body.appendChild(h('div', { class: 'section-title', text: '偏好' }))
  body.appendChild(h('div', { class: 'list-card', style: { padding: '12px' } },
    h('div', { class: 'switch-row' },
      h('label', { text: '启用提醒（审批请求与任务完成）' }),
      h('input', {
        type: 'checkbox',
        checked: enabled,
        disabled: !supported || permission !== 'granted',
        'aria-label': '启用提醒',
        onchange: (event) => {
          notify.setEnabled(event.target.checked)
          app.toast(event.target.checked ? '已开启提醒' : '已关闭提醒')
          app.render()
        },
      })),
    h('div', { class: 'switch-row' },
      h('label', { text: '提示音' }),
      h('input', {
        type: 'checkbox',
        checked: sound,
        'aria-label': '提示音',
        onchange: (event) => {
          notify.setSound(event.target.checked)
          app.toast(event.target.checked ? '已开启提示音' : '已关闭提示音')
        },
      })),
    h('div', {
      class: 'help',
      text: supported && permission === 'granted'
        ? '关闭“启用提醒”后将不再显示系统通知或播放提示音。'
        : '提示音在部分浏览器中需要先与页面交互后才能播放。',
    })))
  return body
}
