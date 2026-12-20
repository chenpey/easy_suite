/**
 * Shared modal sheet helpers (prompt, confirm, select field) used by both
 * shell views and harness views.
 */
import { h } from '../render.js'

export function promptSheet(app, { title, label, value = '', placeholder = '', confirmLabel = '确定', type = 'text', onConfirm }) {
  const input = h('input', { value, placeholder, type, autocomplete: type === 'password' ? 'off' : undefined })
  const submit = () => {
    app.closeSheet()
    void onConfirm(input.value)
  }
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      submit()
    }
  })
  app.openSheet({
    title,
    content: h('div', { class: 'field' }, label ? h('label', { text: label }) : null, input),
    actions: [
      { label: '取消', onClick: () => app.closeSheet() },
      { label: confirmLabel, kind: 'primary', onClick: submit },
    ],
  })
}

export function confirmSheet(app, { title, message, confirmLabel = '确定', kind = 'danger', onConfirm }) {
  app.openSheet({
    title,
    content: h('div', { class: 'banner warn', text: message }),
    actions: [
      { label: '取消', onClick: () => app.closeSheet() },
      {
        label: confirmLabel,
        kind,
        onClick: () => {
          app.closeSheet()
          void onConfirm()
        },
      },
    ],
  })
}

export function selectField(label, options, value, onchange, help) {
  const select = h('select', { onchange: (event) => onchange?.(event.target.value) })
  for (const option of options) {
    const node = h('option', { value: option.value, text: option.label })
    if (option.value === value) node.selected = true
    select.appendChild(node)
  }
  return h('div', { class: 'field' },
    h('label', { text: label }),
    h('div', { class: 'field-row' }, select),
    help ? h('div', { class: 'help', text: help }) : null)
}
