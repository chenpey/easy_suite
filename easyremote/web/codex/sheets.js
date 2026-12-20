/**
 * Codex thread modal sheets: new thread, thread menu, thread settings, diff,
 * code review, and turn revert.
 */
import { h, isAbsolutePath, renderDiff } from '../render.js'
import { confirmSheet, promptSheet, selectField } from '../shell/dialogs.js'

const APPROVAL_POLICIES = [
  { value: 'untrusted', label: 'untrusted（谨慎：每次执行前确认）' },
  { value: 'on-request', label: 'on-request（按需确认）' },
  { value: 'never', label: 'never（不询问）' },
]

const SANDBOX_MODES = [
  { value: 'read-only', label: 'read-only（只读）' },
  { value: 'workspace-write', label: 'workspace-write（工作区可写）' },
  { value: 'danger-full-access', label: 'danger-full-access（完全访问，谨慎）' },
]

export function threadStatusLabel(status) {
  if (status === null || status === undefined) return ''
  if (status.type === 'notLoaded') return ''
  if (status.type === 'idle') return '空闲'
  if (status.type === 'systemError') return '系统错误'
  if (status.type === 'active') {
    const flags = Array.isArray(status.activeFlags) ? status.activeFlags : []
    if (flags.includes('waitingOnApproval')) return '等待审批'
    if (flags.includes('waitingOnUserInput')) return '等待输入'
    return '运行中'
  }
  return ''
}

function sandboxPolicyForMode(mode) {
  if (mode === 'read-only') return { type: 'readOnly' }
  if (mode === 'workspace-write') return { type: 'workspaceWrite' }
  if (mode === 'danger-full-access') return { type: 'dangerFullAccess' }
  return undefined
}

function sandboxModeForPolicy(policy) {
  if (typeof policy === 'string') return policy
  if (policy?.type === 'readOnly') return 'read-only'
  if (policy?.type === 'workspaceWrite') return 'workspace-write'
  if (policy?.type === 'dangerFullAccess') return 'danger-full-access'
  return ''
}

function defaultCwd(app) {
  const cache = app.currentThreadId === null ? undefined : app.threadCache.get(app.currentThreadId)
  return cache?.settings?.cwd ?? cache?.thread?.cwd ?? app.state?.userHome ?? ''
}

export function openNewThreadSheet(app) {
  const form = {
    cwd: app.lastNewThreadCwd ?? defaultCwd(app),
    model: '',
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
  }
  const cwdInput = h('input', {
    value: form.cwd,
    placeholder: '/Users/you/project',
    oninput: (event) => {
      form.cwd = event.target.value
    },
  })
  const modelSelect = h('select', { onchange: (event) => { form.model = event.target.value } })
  modelSelect.appendChild(h('option', { value: '', text: '默认模型' }))
  const effortHelp = h('div', { class: 'help', text: '会话内可随时调整模型、推理强度、审批策略与沙箱模式。' })
  const content = h('div', { class: 'view-pad', style: { padding: '0' } },
    h('div', { class: 'field' }, h('label', { text: '工作目录（绝对路径）' }), cwdInput),
    h('div', { class: 'field' }, h('label', { text: '模型' }), h('div', { class: 'field-row' }, modelSelect), effortHelp),
    selectField('审批策略', APPROVAL_POLICIES, form.approvalPolicy, (value) => { form.approvalPolicy = value }),
    selectField('沙箱模式', SANDBOX_MODES, form.sandbox, (value) => { form.sandbox = value }))
  app.openSheet({
    title: '新建会话',
    content,
    actions: [
      { label: '取消', onClick: () => app.closeSheet() },
      {
        label: '创建',
        kind: 'primary',
        onClick: async () => {
          const cwd = form.cwd.trim()
          if (!isAbsolutePath(cwd)) {
            app.toast('请填写绝对路径的工作目录', 'error')
            return
          }
          app.lastNewThreadCwd = cwd
          try {
            await app.createThread({
              cwd,
              model: form.model,
              approvalPolicy: form.approvalPolicy,
              sandbox: form.sandbox,
            })
          } catch {
            // createThread already surfaced the error.
          }
        },
      },
    ],
  })
  void app.loadModels().then((models) => {
    for (const model of models) {
      if (model.hidden) continue
      modelSelect.appendChild(h('option', { value: model.model ?? model.id, text: model.displayName ?? model.model ?? model.id }))
    }
  }).catch(() => undefined)
}

export function openThreadMenuSheet(app, threadId) {
  const cache = app.threadCache.get(threadId)
  const thread = cache?.thread ?? app.threads.list.find((item) => item.id === threadId)
  if (!thread) {
    app.toast('找不到该会话', 'error')
    return
  }
  const archivedView = app.threads.archived
  const caps = app.capabilities ?? {}
  const options = [
    {
      label: '重命名',
      onClick: () => {
        app.closeSheet()
        promptSheet(app, {
          title: '重命名会话',
          label: '会话名称',
          value: thread.name ?? '',
          onConfirm: (value) => app.renameThread(threadId, value),
        })
      },
    },
    {
      label: '会话设置（模型 / 推理强度 / 审批 / 沙箱）',
      onClick: () => {
        app.closeSheet()
        void openThreadSettingsSheet(app, threadId)
      },
    },
  ]
  if (caps.diff !== false) {
    options.push({
      label: '查看本会话 Diff',
      onClick: () => {
        app.closeSheet()
        void openDiffSheet(app, threadId)
      },
    })
  }
  options.push(
    {
      label: '分叉会话',
      onClick: () => {
        app.closeSheet()
        void app.forkThread(threadId)
      },
    },
    {
      label: '压缩上下文',
      onClick: () => {
        app.closeSheet()
        void app.compactThread(threadId)
      },
    },
  )
  if (caps.review !== false) {
    options.push({
      label: '发起代码审查',
      onClick: () => {
        app.closeSheet()
        openReviewSheet(app, threadId)
      },
    })
  }
  if (caps.revert !== false) {
    options.push({
      label: '回滚到某一轮之前',
      onClick: () => {
        app.closeSheet()
        void openRevertSheet(app, threadId)
      },
    })
  }
  options.push(
    {
      label: archivedView ? '取消归档' : '归档会话',
      onClick: () => {
        app.closeSheet()
        void app.archiveThread(threadId, !archivedView)
      },
    },
    {
      label: '删除会话',
      kind: 'danger',
      onClick: () => {
        app.closeSheet()
        confirmSheet(app, {
          title: '删除会话',
          message: '删除后无法恢复，确定删除这个会话及其历史记录吗？',
          confirmLabel: '删除',
          onConfirm: () => app.deleteThread(threadId),
        })
      },
    },
  )
  const list = h('div', { class: 'option-list' },
    options.map((option) => h('button', {
      class: option.kind === 'danger' ? 'btn danger' : '',
      text: option.label,
      onclick: option.onClick,
    })))
  app.openSheet({ title: app.threadTitle(thread), content: list })
}

export async function openThreadSettingsSheet(app, threadId) {
  const cache = app.ensureCache(threadId)
  if (!cache.loaded) await app.syncThread(threadId, { silent: true })
  const settings = cache.settings ?? {}
  const draft = {
    model: settings.model ?? '',
    effort: settings.reasoningEffort ?? '',
    approvalPolicy: typeof settings.approvalPolicy === 'string' ? settings.approvalPolicy : 'on-request',
    sandbox: sandboxModeForPolicy(settings.sandbox),
  }
  const modelSelect = h('select', { onchange: (event) => { draft.model = event.target.value; refreshEfforts() } })
  const effortSelect = h('select', { onchange: (event) => { draft.effort = event.target.value } })
  const cwdNote = h('div', { class: 'file-path', text: settings.cwd ?? cache.thread?.cwd ?? '' })
  let models = app.models ?? []

  function refreshEfforts() {
    const model = models.find((item) => (item.model ?? item.id) === draft.model)
    const efforts = model?.supportedReasoningEfforts ?? []
    effortSelect.replaceChildren()
    effortSelect.appendChild(h('option', { value: '', text: '默认' }))
    for (const effort of efforts) {
      const value = effort.reasoningEffort ?? effort
      const option = h('option', { value, text: `${value}${effort.description ? ` · ${effort.description}` : ''}` })
      if (value === draft.effort) option.selected = true
      effortSelect.appendChild(option)
    }
  }

  function populate() {
    modelSelect.replaceChildren()
    modelSelect.appendChild(h('option', { value: '', text: '默认模型' }))
    for (const model of models) {
      if (model.hidden) continue
      const value = model.model ?? model.id
      const option = h('option', { value, text: model.displayName ?? value })
      if (value === draft.model) option.selected = true
      modelSelect.appendChild(option)
    }
    refreshEfforts()
  }

  const content = h('div', { class: 'view-pad', style: { padding: '0' } },
    h('div', { class: 'field' }, h('label', { text: '工作目录' }), cwdNote),
    h('div', { class: 'field' }, h('label', { text: '模型' }), h('div', { class: 'field-row' }, modelSelect)),
    h('div', { class: 'field' }, h('label', { text: '推理强度' }), h('div', { class: 'field-row' }, effortSelect)),
    selectField('审批策略', APPROVAL_POLICIES, draft.approvalPolicy, (value) => { draft.approvalPolicy = value }),
    selectField('沙箱模式', [{ value: '', label: '保持当前' }, ...SANDBOX_MODES], draft.sandbox, (value) => { draft.sandbox = value }))

  app.openSheet({
    title: '会话设置',
    content,
    actions: [
      { label: '取消', onClick: () => app.closeSheet() },
      {
        label: '保存',
        kind: 'primary',
        onClick: async () => {
          app.closeSheet()
          const patch = {}
          patch.model = draft.model === '' ? null : draft.model
          patch.effort = draft.effort === '' ? null : draft.effort
          patch.approvalPolicy = draft.approvalPolicy
          const policy = sandboxPolicyForMode(draft.sandbox)
          if (policy !== undefined) patch.sandboxPolicy = policy
          await app.updateThreadSettings(threadId, patch)
        },
      },
    ],
  })
  void app.loadModels().then((loaded) => {
    models = loaded
    populate()
  }).catch(() => populate())
}

async function openDiffSheet(app, threadId) {
  const cache = app.ensureCache(threadId)
  if (!cache.loaded) await app.syncThread(threadId, { silent: true })
  let diff = cache.diff
  if (!diff) {
    const parts = []
    for (const turn of cache.turns) {
      for (const item of turn.items ?? []) {
        if (item.type === 'fileChange' && Array.isArray(item.changes)) {
          for (const change of item.changes) {
            if (typeof change.diff === 'string' && change.diff.trim() !== '') {
              parts.push(`diff --git a/${change.path} b/${change.path}\n${change.diff}`)
            }
          }
        }
      }
    }
    diff = parts.join('\n')
  }
  const content = diff.trim() === ''
    ? h('div', { class: 'empty', text: '当前会话还没有文件修改 Diff。' })
    : h('div', { class: 'copy-wrap', dataset: { copyText: diff } },
      h('div', { class: 'code-head' },
        h('span', { class: 'code-lang', text: 'diff' }),
        h('button', {
          type: 'button',
          class: 'code-copy',
          dataset: { copy: 'true' },
          'aria-label': '复制 Diff',
          text: '复制',
        })),
      h('pre', { class: 'diff', html: renderDiff(diff) }))
  app.openSheet({
    title: '会话 Diff',
    content,
    actions: [{ label: '关闭', onClick: () => app.closeSheet() }],
  })
}

function openReviewSheet(app, threadId) {
  const options = [
    { label: '审查未提交改动', run: () => app.startReview(threadId, { type: 'uncommittedChanges' }) },
    {
      label: '与某个分支比较',
      run: () => promptSheet(app, {
        title: '相对分支审查',
        label: '分支名',
        placeholder: 'main',
        onConfirm: (branch) => branch.trim() === '' ? undefined : app.startReview(threadId, { type: 'baseBranch', branch: branch.trim() }),
      }),
    },
    {
      label: '审查指定提交',
      run: () => promptSheet(app, {
        title: '审查指定提交',
        label: '提交 SHA',
        onConfirm: (sha) => sha.trim() === '' ? undefined : app.startReview(threadId, { type: 'commit', sha: sha.trim() }),
      }),
    },
    {
      label: '按自定义指令审查',
      run: () => promptSheet(app, {
        title: '自定义审查',
        label: '审查要求',
        onConfirm: (instructions) => instructions.trim() === '' ? undefined : app.startReview(threadId, { type: 'custom', instructions: instructions.trim() }),
      }),
    },
  ]
  app.openSheet({
    title: '发起代码审查',
    content: h('div', { class: 'option-list' }, options.map((option) => h('button', {
      text: option.label,
      onclick: () => {
        app.closeSheet()
        void option.run()
      },
    }))),
  })
}

async function openRevertSheet(app, threadId) {
  const cache = app.ensureCache(threadId)
  if (!cache.loaded) await app.syncThread(threadId, { silent: true })
  if (cache.turns.length === 0) {
    app.toast('当前会话没有可回滚的轮次')
    return
  }
  const list = h('div', { class: 'option-list' })
  cache.turns.forEach((turn, index) => {
    const firstUser = (turn.items ?? []).find((item) => item.type === 'userMessage')
    const summary = firstUser?.content?.find((part) => part.type === 'text')?.text ?? `第 ${index + 1} 轮`
    list.appendChild(h('button', {
      text: `${index + 1}. ${summary.slice(0, 48)}`,
      onclick: () => {
        app.closeSheet()
        confirmSheet(app, {
          title: '回滚会话',
          message: `将移除该轮次及之后的全部历史：${summary.slice(0, 60)}`,
          confirmLabel: '回滚',
          onConfirm: () => app.revertThread(threadId, turn.id),
        })
      },
    }))
  })
  app.openSheet({ title: '回滚到某一轮之前', content: list })
}
