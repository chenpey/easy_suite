/**
 * Codex approval cards and server-request response submission.
 */
import { respondServerRequest } from '../api.js'
import { h, renderDiff, safeExternalUrl } from '../render.js'

const DECISION_LABELS = {
  accept: ['允许', 'primary'],
  acceptForSession: ['本会话允许', ''],
  decline: ['拒绝', 'danger'],
  cancel: ['拒绝并中止', 'danger'],
}

const LEGACY_LABELS = {
  approved: ['允许', 'primary'],
  approved_for_session: ['本会话允许', ''],
  denied: ['拒绝', 'danger'],
  abort: ['拒绝并中止', 'danger'],
}

function findItemInCache(cache, itemId) {
  if (!cache || !Array.isArray(cache.turns)) return undefined
  for (const turn of cache.turns) {
    for (const item of turn.items ?? []) {
      if (item.id === itemId) return { turn, item }
    }
  }
  return undefined
}

export function describeApprovalRequest(request) {
  const params = request?.params ?? {}
  if (typeof params.command === 'string' && params.command !== '') return `命令：${params.command.slice(0, 120)}`
  if (Array.isArray(params.command) && params.command.length > 0) return `命令：${params.command.join(' ').slice(0, 120)}`
  if (typeof params.reason === 'string' && params.reason !== '') return params.reason.slice(0, 120)
  return request?.method ?? '有待处理请求'
}

export async function respondApproval(app, requestId, payload) {
  const key = String(requestId)
  if (app.approvalSubmitting.has(key)) return
  app.approvalSubmitting.add(key)
  app.refreshApprovalChrome()
  try {
    await respondServerRequest(requestId, payload)
    app.pending.delete(key)
  } catch (error) {
    if (error.code === 409 || /不存在|已处理/.test(error.message)) {
      app.pending.delete(key)
    } else {
      app.toast(`提交审批失败：${error.message}`, 'error')
    }
  } finally {
    app.approvalSubmitting.delete(key)
    app.refreshApprovalChrome()
  }
}

export function renderApprovalCard(app, request, cache) {
  const { requestId, method, params } = request
  const submitting = app.approvalSubmitting.has(String(requestId))
  const sheet = h('div', { class: 'approval-sheet' })
  const submit = (result) => void respondApproval(app, requestId, { result })
  const actions = (buttons) => h('div', { class: 'actions' }, buttons.map((button) =>
    h('button', {
      class: `btn small ${button.kind ?? ''}`,
      text: button.label,
      disabled: submitting,
      onclick: button.onClick,
    })))

  if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
    const isLegacy = method === 'execCommandApproval'
    const command = isLegacy ? (Array.isArray(params.command) ? params.command.join(' ') : String(params.command ?? '')) : String(params.command ?? '')
    const kind = params.kind ?? 'command'
    sheet.appendChild(h('div', { class: 'title', text: kind === 'humanCommand' ? '需要人工确认' : '命令执行审批' }))
    sheet.appendChild(h('pre', { class: 'cmd', text: `$ ${command}` }))
    if (params.cwd) sheet.appendChild(h('div', { class: 'why', text: `目录：${params.cwd}` }))
    if (params.reason) sheet.appendChild(h('div', { class: 'why', text: params.reason }))
    if (params.networkApprovalContext) sheet.appendChild(h('div', { class: 'why', text: `网络：${JSON.stringify(params.networkApprovalContext)}` }))
    const decisions = Array.isArray(params.availableDecisions) && params.availableDecisions.length > 0
      ? params.availableDecisions
      : isLegacy
        ? ['approved', 'approved_for_session', 'denied', 'abort']
        : kind === 'humanCommand'
          ? ['accept', 'decline', 'cancel']
          : ['accept', 'acceptForSession', 'decline', 'cancel']
    sheet.appendChild(actions(decisions.map((decision) => {
      if (typeof decision === 'string') {
        const [label, kindClass] = isLegacy ? (LEGACY_LABELS[decision] ?? [decision, '']) : (DECISION_LABELS[decision] ?? [decision, ''])
        return { label, kind: kindClass, onClick: () => submit({ decision }) }
      }
      const label = decision?.acceptWithExecpolicyAmendment !== undefined
        ? '允许并记住规则'
        : decision?.applyNetworkPolicyAmendment !== undefined
          ? '应用网络规则'
          : '允许（附加选项）'
      return { label, kind: 'primary', onClick: () => submit({ decision }) }
    })))
    return sheet
  }

  if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
    sheet.appendChild(h('div', { class: 'title', text: '文件修改审批' }))
    if (params.reason) sheet.appendChild(h('div', { class: 'why', text: params.reason }))
    if (params.grantRoot) sheet.appendChild(h('div', { class: 'why', text: `授权目录：${params.grantRoot}` }))
    if (method === 'applyPatchApproval') {
      const changes = Object.entries(params.fileChanges ?? {})
      for (const [path, change] of changes.slice(0, 4)) {
        sheet.appendChild(h('div', { class: 'file-path', text: path }))
        sheet.appendChild(h('pre', { class: 'diff', html: renderDiff(change?.diff ?? change?.unified_diff ?? '') }))
      }
      sheet.appendChild(actions([
        { label: '允许', kind: 'primary', onClick: () => submit({ decision: 'approved' }) },
        { label: '本会话允许', onClick: () => submit({ decision: 'approved_for_session' }) },
        { label: '拒绝', kind: 'danger', onClick: () => submit({ decision: 'denied' }) },
        { label: '拒绝并中止', kind: 'danger', onClick: () => submit({ decision: 'abort' }) },
      ]))
      return sheet
    }
    const found = findItemInCache(cache, params.itemId)
    const changes = Array.isArray(found?.item?.changes) ? found.item.changes : []
    for (const change of changes.slice(0, 4)) {
      sheet.appendChild(h('div', { class: 'file-path', text: change.path ?? '' }))
      sheet.appendChild(h('pre', { class: 'diff', html: renderDiff(change.diff ?? '') }))
    }
    sheet.appendChild(actions([
      { label: '允许', kind: 'primary', onClick: () => submit({ decision: 'accept' }) },
      { label: '本会话允许', onClick: () => submit({ decision: 'acceptForSession' }) },
      { label: '拒绝', kind: 'danger', onClick: () => submit({ decision: 'decline' }) },
      { label: '拒绝并中止', kind: 'danger', onClick: () => submit({ decision: 'cancel' }) },
    ]))
    return sheet
  }

  if (method === 'item/permissions/requestApproval') {
    sheet.appendChild(h('div', { class: 'title', text: '额外权限申请' }))
    if (params.reason) sheet.appendChild(h('div', { class: 'why', text: params.reason }))
    if (params.cwd) sheet.appendChild(h('div', { class: 'why', text: `目录：${params.cwd}` }))
    sheet.appendChild(h('pre', { text: JSON.stringify(params.permissions ?? {}, null, 2) }))
    sheet.appendChild(actions([
      { label: '本回合允许', kind: 'primary', onClick: () => submit({ permissions: params.permissions ?? {}, scope: 'turn' }) },
      { label: '本会话允许', onClick: () => submit({ permissions: params.permissions ?? {}, scope: 'session' }) },
      { label: '拒绝', kind: 'danger', onClick: () => submit({ permissions: { fileSystem: null, network: null } }) },
    ]))
    return sheet
  }

  if (method === 'item/tool/requestUserInput') {
    sheet.appendChild(h('div', { class: 'title', text: '需要你的输入' }))
    const questions = Array.isArray(params.questions) ? params.questions : []
    const inputs = new Map()
    for (const question of questions) {
      const select = h('select')
      select.appendChild(h('option', { value: '', text: '请选择…' }))
      for (const option of question.options ?? []) {
        select.appendChild(h('option', { value: option.label ?? option.value ?? '', text: option.label ?? option.value ?? '' }))
      }
      const free = h('input', { type: question.isSecret ? 'password' : 'text', placeholder: '输入答案' })
      const field = h('div', { class: 'field' },
        h('label', { text: `${question.header ?? ''}：${question.question ?? ''}` }),
        question.options && question.options.length > 0 ? h('div', { class: 'field-row' }, select) : null,
        question.isOther || !question.options || question.options.length === 0 ? free : null)
      inputs.set(question.id, { select, free, question })
      sheet.appendChild(field)
    }
    const collect = () => {
      const answers = {}
      for (const [id, entry] of inputs) {
        const value = entry.free?.value?.trim() ?? ''
        const selected = entry.select?.value ?? ''
        const answer = value !== '' ? value : selected
        if (answer !== '') answers[id] = { answers: [answer] }
      }
      return answers
    }
    sheet.appendChild(actions([
      { label: '提交', kind: 'primary', onClick: () => submit({ answers: collect() }) },
      { label: '跳过', kind: 'danger', onClick: () => submit({ answers: {} }) },
    ]))
    return sheet
  }

  if (method === 'mcpServer/elicitation/request') {
    sheet.appendChild(h('div', { class: 'title', text: `MCP 请求：${params.serverName ?? ''}` }))
    if (params.message) sheet.appendChild(h('div', { class: 'why', text: params.message }))
    if (params.description) sheet.appendChild(h('div', { class: 'why', text: params.description }))
    if (params.mode === 'url' && typeof params.url === 'string') {
      const safeUrl = safeExternalUrl(params.url)
      sheet.appendChild(safeUrl !== ''
        ? h('a', { href: safeUrl, target: '_blank', rel: 'noopener noreferrer', text: '打开授权链接' })
        : h('div', { class: 'note', text: '授权链接无效（仅支持 http/https），已阻止打开。' }))
      sheet.appendChild(actions([
        { label: '已完成授权', kind: 'primary', onClick: () => submit({ action: 'accept' }) },
        { label: '拒绝', kind: 'danger', onClick: () => submit({ action: 'decline' }) },
        { label: '取消', onClick: () => submit({ action: 'cancel' }) },
      ]))
      return sheet
    }
    if (params.mode === 'form' && params.requestedSchema?.properties) {
      const fields = new Map()
      const required = new Set(params.requestedSchema.required ?? [])
      for (const [key, schema] of Object.entries(params.requestedSchema.properties)) {
        let control
        if (schema.type === 'boolean') {
          control = h('input', { type: 'checkbox', checked: Boolean(schema.default) })
        } else if (schema.type === 'enum' || Array.isArray(schema.enum)) {
          control = h('select')
          for (const value of schema.enum ?? []) control.appendChild(h('option', { value, text: value }))
        } else if (schema.type === 'number' || schema.type === 'integer') {
          control = h('input', { type: 'number', value: schema.default ?? '' })
        } else {
          control = h('input', { type: 'text', value: schema.default ?? '' })
        }
        fields.set(key, { control, schema })
        sheet.appendChild(h('div', { class: 'field' },
          h('label', { text: `${schema.title ?? key}${required.has(key) ? ' *' : ''}` }),
          control,
          schema.description ? h('div', { class: 'help', text: schema.description }) : null))
      }
      const collect = () => {
        const content = {}
        for (const [key, { control, schema }] of fields) {
          if (schema.type === 'boolean') content[key] = control.checked
          else if (schema.type === 'number' || schema.type === 'integer') {
            if (control.value !== '') content[key] = Number(control.value)
          } else if (control.value !== '') content[key] = control.value
        }
        return content
      }
      sheet.appendChild(actions([
        { label: '提交', kind: 'primary', onClick: () => submit({ action: 'accept', content: collect() }) },
        { label: '拒绝', kind: 'danger', onClick: () => submit({ action: 'decline' }) },
        { label: '取消', onClick: () => submit({ action: 'cancel' }) },
      ]))
      return sheet
    }
    sheet.appendChild(h('pre', { text: JSON.stringify(params, null, 2) }))
    sheet.appendChild(actions([
      { label: '接受', kind: 'primary', onClick: () => submit({ action: 'accept' }) },
      { label: '拒绝', kind: 'danger', onClick: () => submit({ action: 'decline' }) },
      { label: '取消', onClick: () => submit({ action: 'cancel' }) },
    ]))
    return sheet
  }

  sheet.appendChild(h('div', { class: 'title', text: `待处理请求：${method}` }))
  sheet.appendChild(h('pre', { text: JSON.stringify(params ?? {}, null, 2) }))
  sheet.appendChild(actions([
    {
      label: '拒绝',
      kind: 'danger',
      onClick: () => void respondApproval(app, requestId, { error: { code: -32000, message: '用户拒绝' } }),
    },
  ]))
  return sheet
}
