/**
 * Local file browser, fuzzy search, image preview, and text file editor.
 */
import { base64ToBytes, bytesToBase64, getJson, rpc } from '../api.js'
import { basename, h, isAbsolutePath, joinPath, parentPath } from '../render.js'
import { confirmSheet } from './dialogs.js'

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.heic', '.heif'])
const FILE_PREVIEW_LIMIT = 2_000_000
const FILE_EDIT_LIMIT = 1_000_000

export function createFilesState() {
  return {
    path: '',
    entries: [],
    loading: false,
    open: null,
    editing: false,
    editText: '',
    savedText: '',
    query: '',
    results: [],
    requestToken: 0,
  }
}

export function hasUnsavedFileEdit(app) {
  return app.files.editing === true
    && app.files.open?.kind === 'text'
    && app.files.editText !== app.files.savedText
}

function fileExtension(path) {
  const name = basename(path).toLowerCase()
  const index = name.lastIndexOf('.')
  return index === -1 ? '' : name.slice(index)
}

function formatFileSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} 字节`
}

async function loadDirectory(app, path) {
  const token = ++app.files.requestToken
  app.files.loading = true
  app.render()
  try {
    const result = await rpc('fs/readDirectory', { path })
    if (token !== app.files.requestToken) return
    const entries = Array.isArray(result?.entries) ? result.entries : []
    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      return String(a.fileName).localeCompare(String(b.fileName))
    })
    app.files.path = path
    app.files.entries = entries
    app.files.open = null
    app.files.editing = false
    app.files.editText = ''
    app.files.savedText = ''
    app.files.results = []
    app.files.query = ''
  } catch (error) {
    if (token !== app.files.requestToken) return
    app.toast(`读取目录失败：${error.message}`, 'error')
  } finally {
    if (token === app.files.requestToken) app.files.loading = false
  }
  if (token === app.files.requestToken) app.render()
}

async function openFile(app, path) {
  const token = ++app.files.requestToken
  app.files.loading = false
  if (IMAGE_EXTENSIONS.has(fileExtension(path))) {
    app.files.open = { path, kind: 'image' }
    app.files.editing = false
    app.files.editText = ''
    app.files.savedText = ''
    app.render()
    return
  }
  try {
    const stat = await getJson(`/api/stat?path=${encodeURIComponent(path)}`)
    if (token !== app.files.requestToken) return
    const size = typeof stat?.size === 'number' ? stat.size : 0
    if (stat?.isFile !== true || size > FILE_PREVIEW_LIMIT) {
      app.files.open = {
        path,
        kind: 'large',
        size,
        reason: stat?.isFile !== true ? 'not-file' : 'too-large',
      }
      app.files.editing = false
      app.files.editText = ''
      app.files.savedText = ''
      app.render()
      return
    }
    const result = await rpc('fs/readFile', { path })
    if (token !== app.files.requestToken) return
    const bytes = base64ToBytes(result?.dataBase64 ?? '')
    let file
    if (bytes.includes(0)) {
      file = { path, kind: 'binary', size: bytes.length }
    } else {
      let text
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        file = { path, kind: 'binary', size: bytes.length }
      }
      if (file === undefined) {
        file = { path, kind: 'text', text, editable: size <= FILE_EDIT_LIMIT }
      }
    }
    app.files.open = file
    app.files.editing = false
    if (file.kind === 'text') {
      app.files.editText = file.text ?? ''
      app.files.savedText = file.text ?? ''
    } else {
      app.files.editText = ''
      app.files.savedText = ''
    }
  } catch (error) {
    if (token !== app.files.requestToken) return
    app.toast(`打开文件失败：${error.message}`, 'error')
  }
  if (token === app.files.requestToken) app.render()
}

async function saveFile(app) {
  const open = app.files.open
  if (open === null || open.kind !== 'text') return
  try {
    const bytes = new TextEncoder().encode(app.files.editText)
    await rpc('fs/writeFile', { path: open.path, dataBase64: bytesToBase64(bytes) })
    open.text = app.files.editText
    app.files.savedText = app.files.editText
    app.files.editing = false
    app.toast('已保存')
  } catch (error) {
    app.toast(`保存失败：${error.message}`, 'error')
  }
  app.render()
}

async function searchFiles(app) {
  const query = app.files.query.trim()
  if (query === '') return
  try {
    const result = await rpc('fuzzyFileSearch', { query, roots: [app.files.path] })
    app.files.results = Array.isArray(result?.files) ? result.files : []
  } catch (error) {
    app.toast(`搜索失败：${error.message}`, 'error')
  }
  app.render()
}

function closeOpenFile(app) {
  app.files.open = null
  app.files.editing = false
  app.files.editText = ''
  app.files.savedText = ''
  app.render()
}

function discardFileEdit(app, action) {
  if (!hasUnsavedFileEdit(app)) {
    action()
    return
  }
  confirmSheet(app, {
    title: '放弃未保存的修改？',
    message: '当前文件有未保存的修改，继续后这些修改将丢失。',
    confirmLabel: '放弃修改',
    onConfirm: action,
  })
}

export function renderFilesView(app) {
  if (app.files.path === '') {
    const home = app.state?.userHome ?? '/'
    app.files.path = home
    setTimeout(() => void loadDirectory(app, home), 0)
  }
  const files = app.files
  const view = h('section', { class: 'view' })
  const pathInput = h('input', { value: files.path, placeholder: '/absolute/path', 'aria-label': '目录路径' })
  const searchInput = h('input', {
    type: 'search',
    value: files.query,
    placeholder: '快速搜索文件…',
    oninput: (event) => {
      files.query = event.target.value
    },
  })
  const top = h('div', { class: 'view-pad' },
    h('div', { class: 'field-row' },
      h('button', {
        class: 'btn small',
        text: '上一级',
        onclick: () => discardFileEdit(app, () => void loadDirectory(app, parentPath(files.path))),
      }),
      pathInput,
      h('button', {
        class: 'btn small primary',
        text: '打开',
        onclick: () => {
          const path = pathInput.value.trim()
          if (isAbsolutePath(path)) discardFileEdit(app, () => void loadDirectory(app, path))
          else app.toast('请输入绝对路径', 'error')
        },
      })),
    h('div', { class: 'field-row' },
      searchInput,
      h('button', {
        class: 'btn small',
        text: '搜索',
        onclick: () => {
          files.query = searchInput.value
          void searchFiles(app)
        },
      })),
    files.loading ? h('div', { class: 'banner', text: '加载中…' }) : null)
  view.appendChild(top)

  const body = h('div', { class: 'view-pad', style: { paddingTop: '0' } })
  if (files.results.length > 0) {
    body.appendChild(h('div', { class: 'section-title', text: `搜索结果（${files.results.length}）` }))
    body.appendChild(h('div', { class: 'list-card' }, files.results.slice(0, 50).map((result) =>
      h('button', {
        class: 'list-row',
        onclick: () => discardFileEdit(app, () => void openFile(app, joinPath(result.root ?? files.path, result.path ?? ''))),
      },
      h('div', { class: 'grow' },
        h('div', { class: 'name', text: basename(result.path ?? '') || result.path }),
        h('div', { class: 'desc', text: result.path ?? '' }))))))
  }

  if (files.open !== null) {
    const open = files.open
    const card = h('div', { class: 'card' })
    card.appendChild(h('div', { class: 'card-head' },
      h('span', { class: 'label file-path', text: open.path }),
      h('button', {
        class: 'btn small',
        text: '关闭',
        onclick: () => discardFileEdit(app, () => closeOpenFile(app)),
      })))
    if (open.kind === 'image') {
      card.appendChild(h('img', { src: app.fileUrl(open.path), alt: basename(open.path), style: { maxWidth: '100%', borderRadius: '8px' } }))
    } else if (open.kind === 'binary') {
      card.appendChild(h('div', { class: 'note', text: `二进制文件（${open.size} 字节），请在终端中处理。` }))
    } else if (open.kind === 'large') {
      const sizeText = formatFileSize(open.size) || `${open.size} 字节`
      const message = open.reason === 'not-file'
        ? `不是普通文件（${sizeText}），无法预览。`
        : `文件过大（${sizeText}，超过 2MB 预览上限），已停止读取；请在终端中处理。`
      card.appendChild(h('div', { class: 'banner warn', text: message }))
    } else if (files.editing) {
      const textarea = h('textarea', {
        value: files.editText,
        rows: 16,
        style: { width: '100%', fontFamily: 'ui-monospace, Menlo, monospace' },
        oninput: (event) => { files.editText = event.target.value },
      })
      card.appendChild(textarea)
      card.appendChild(h('div', { class: 'field-row' },
        h('button', {
          class: 'btn small',
          text: '取消',
          onclick: () => discardFileEdit(app, () => {
            files.editing = false
            files.editText = open.text ?? ''
            files.savedText = open.text ?? ''
            app.render()
          }),
        }),
        h('button', { class: 'btn small primary', text: '保存', onclick: () => void saveFile(app) })))
    } else {
      card.appendChild(h('pre', { class: 'file-viewer', text: open.text }))
      if (open.editable) {
        card.appendChild(h('div', { class: 'field-row' },
          h('button', {
            class: 'btn small',
            text: '编辑',
            onclick: () => {
              files.editText = open.text
              files.savedText = open.text
              files.editing = true
              app.render()
            },
          })))
      }
    }
    body.appendChild(card)
  }

  body.appendChild(h('div', { class: 'section-title', text: files.path }))
  const entries = files.entries
  if (entries.length === 0 && !files.loading) {
    body.appendChild(h('div', { class: 'empty', text: '空目录' }))
  } else {
    body.appendChild(h('div', { class: 'list-card' }, entries.map((entry) =>
      h('button', {
        class: 'list-row',
        onclick: () => {
          const path = joinPath(files.path, entry.fileName)
          if (entry.isDirectory) discardFileEdit(app, () => void loadDirectory(app, path))
          else discardFileEdit(app, () => void openFile(app, path))
        },
      },
      h('div', { class: 'grow' },
        h('div', { class: 'name', text: `${entry.isDirectory ? '📁' : '📄'} ${entry.fileName}` }))))))
  }
  view.appendChild(body)
  return view
}
