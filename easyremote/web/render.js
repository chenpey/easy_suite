/**
 * DOM + text rendering helpers shared by the Easy Remote web views. Everything
 * derived from Codex output goes through escaping before entering HTML.
 */

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** Only http(s) links may be rendered as clickable external links. */
export function safeExternalUrl(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '') return ''
  try {
    const url = new URL(trimmed)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.href
  } catch {
    // Invalid URL: fall through to the empty (blocked) result.
  }
  return ''
}

/** POSIX absolute, Windows drive-qualified, or UNC path. */
export function isAbsolutePath(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed === '') return false
  if (trimmed.startsWith('/')) return true
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true
  return trimmed.startsWith('\\\\')
}

/** Join a directory path and a child name, keeping POSIX/Windows/UNC separators. */
export function joinPath(base, name) {
  const left = typeof base === 'string' ? base : ''
  const right = typeof name === 'string' ? name : ''
  if (left === '') return right
  if (right === '') return left
  if (/[\\/]$/.test(left)) return `${left}${right}`
  if (/^[A-Za-z]:$/.test(left)) return `${left}\\${right}`
  const separator = left.includes('/') || !left.includes('\\') ? '/' : '\\'
  return `${left}${separator}${right}`
}

/** Parent directory of a POSIX, Windows drive, or UNC path, clamped at its root. */
export function parentPath(path) {
  if (typeof path !== 'string' || path === '') return '/'
  if (path.startsWith('\\\\')) {
    const parts = path.slice(2).split(/[\\/]+/).filter(Boolean)
    if (parts.length > 2) parts.pop()
    return `\\\\${parts.join('\\')}`
  }
  const drive = /^([A-Za-z]:)([\\/])(.*)$/.exec(path)
  if (drive !== null) {
    const root = `${drive[1]}${drive[2]}`
    const rest = drive[3].replace(/[\\/]+$/, '')
    if (rest === '') return root
    const index = Math.max(rest.lastIndexOf('/'), rest.lastIndexOf('\\'))
    if (index <= 0) return root
    return `${root}${rest.slice(0, index)}`
  }
  if (path.startsWith('/')) {
    const trimmed = path.replace(/\/+$/, '')
    if (trimmed === '') return '/'
    const index = trimmed.lastIndexOf('/')
    return index <= 0 ? '/' : trimmed.slice(0, index)
  }
  if (/^[A-Za-z]:$/.test(path)) return path
  return '/'
}

const HASH_COMMENT_LANGS = new Set([
  'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'fish', 'rb', 'ruby', 'yaml', 'yml',
  'toml', 'r', 'perl', 'pl', 'dockerfile', 'makefile', 'ini', 'conf', 'ps1', 'powershell',
])
const SLASH_COMMENT_LANGS = new Set([
  'js', 'javascript', 'jsx', 'mjs', 'cjs', 'ts', 'typescript', 'tsx', 'json', 'jsonc',
  'go', 'golang', 'rs', 'rust', 'java', 'kt', 'kotlin', 'swift', 'c', 'h', 'cpp', 'c++',
  'hpp', 'cs', 'csharp', 'css', 'scss', 'less', 'php', 'scala', 'dart', 'proto', 'graphql', 'sql',
])
const KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'elif', 'for', 'while', 'do',
  'import', 'export', 'from', 'class', 'new', 'async', 'await', 'try', 'catch', 'finally',
  'throw', 'switch', 'case', 'break', 'continue', 'default', 'typeof', 'instanceof', 'in',
  'of', 'def', 'lambda', 'pass', 'raise', 'with', 'as', 'yield', 'global', 'nonlocal',
  'True', 'False', 'None', 'true', 'false', 'null', 'undefined', 'nil', 'func', 'package',
  'struct', 'interface', 'go', 'defer', 'type', 'map', 'chan', 'range', 'select', 'fn',
  'pub', 'use', 'mod', 'impl', 'match', 'enum', 'static', 'void', 'int', 'string', 'bool',
  'float', 'double', 'char', 'long', 'short', 'public', 'private', 'protected', 'final',
  'this', 'self', 'super', 'extends', 'implements', 'throws', 'mut', 'ref', 'crate', 'trait',
  'where', 'loop', 'move', 'then', 'except', 'print', 'echo', 'fi', 'done', 'esac',
])
const MAX_HIGHLIGHT_LENGTH = 30_000

/** Escape code for HTML and wrap lightweight tokens in spans. */
export function highlightCode(code, language) {
  const source = typeof code === 'string' ? code : ''
  if (source === '') return ''
  if (source.length > MAX_HIGHLIGHT_LENGTH) return escapeHtml(source)
  const lang = typeof language === 'string' ? language.trim().toLowerCase() : ''
  const knownHash = HASH_COMMENT_LANGS.has(lang)
  const knownSlash = SLASH_COMMENT_LANGS.has(lang)
  const allowHash = knownHash || !knownSlash
  const allowSlash = knownSlash || !knownHash
  const backtick = String.fromCharCode(96)
  const stringPattern = '"(?:\\\\.|[^"\\\\\\n])*"|'
    + '\'(?:\\\\.|[^\'\\\\\\n])*\'|'
    + `${backtick}(?:\\\\.|[^${backtick}\\\\])*${backtick}`
  const pattern = new RegExp(
    (allowSlash ? '(?<block>/\\*[\\s\\S]*?\\*/)|(?<line>//[^\\n]*)|' : '')
      + (allowHash ? '(?<hash>#[^\\n]*)|' : '')
      + `(?<str>${stringPattern})`
      + '|(?<num>\\b\\d+(?:\\.\\d+)?\\b)|(?<ident>[A-Za-z_$][A-Za-z0-9_$]*)',
    'g',
  )
  let output = ''
  let lastIndex = 0
  let match
  while ((match = pattern.exec(source)) !== null) {
    if (match[0] === '') {
      pattern.lastIndex += 1
      continue
    }
    output += escapeHtml(source.slice(lastIndex, match.index))
    const groups = match.groups ?? {}
    if (groups.block !== undefined || groups.line !== undefined || groups.hash !== undefined) {
      output += `<span class="tok-com">${escapeHtml(match[0])}</span>`
    } else if (groups.str !== undefined) {
      output += `<span class="tok-str">${escapeHtml(match[0])}</span>`
    } else if (groups.num !== undefined) {
      output += `<span class="tok-num">${escapeHtml(match[0])}</span>`
    } else if (groups.ident !== undefined && KEYWORDS.has(match[0])) {
      output += `<span class="tok-kw">${escapeHtml(match[0])}</span>`
    } else {
      output += escapeHtml(match[0])
    }
    lastIndex = match.index + match[0].length
  }
  output += escapeHtml(source.slice(lastIndex))
  return output
}

export function h(tag, props, ...children) {
  const element = document.createElement(tag)
  if (props !== null && props !== undefined) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue
      if (key === 'class') element.className = value
      else if (key === 'html') element.innerHTML = value
      else if (key === 'text') element.textContent = value
      else if (key === 'dataset') Object.assign(element.dataset, value)
      else if (key.startsWith('on') && typeof value === 'function') {
        element.addEventListener(key.slice(2).toLowerCase(), value)
      } else if (key === 'style' && typeof value === 'object') Object.assign(element.style, value)
      else if (key in element && key !== 'list' && (key === 'value' || typeof value !== 'string')) element[key] = value
      else element.setAttribute(key, value === true ? '' : String(value))
    }
  }
  appendChildren(element, children)
  return element
}

export function appendChildren(element, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    if (Array.isArray(child)) appendChildren(element, child)
    else if (child instanceof Node) element.appendChild(child)
    else element.appendChild(document.createTextNode(String(child)))
  }
}

function inlineMarkdown(raw) {
  let text = escapeHtml(raw)
  let codeMarker = '\u0000c'
  while (text.includes(codeMarker)) codeMarker += 'c'
  let linkMarker = '\u0000l'
  while (text.includes(linkMarker)) linkMarker += 'l'

  const codeSpans = []
  text = text.replace(/`([^`\n]+)`/g, (_match, code) => {
    const index = codeSpans.push(code) - 1
    return `${codeMarker}${index}\u0000`
  })

  const links = []
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (match, label, url) => {
    if (url.includes(codeMarker) || safeExternalUrl(url) === '') return match
    const emphasized = label.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    const index = links.push(`<a href="${url}" target="_blank" rel="noopener noreferrer">${emphasized}</a>`) - 1
    return `${linkMarker}${index}\u0000`
  })

  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  text = text.replace(new RegExp(`${linkMarker}(\\d+)\u0000`, 'g'), (_match, index) => links[Number(index)])
  text = text.replace(new RegExp(`${codeMarker}(\\d+)\u0000`, 'g'), (_match, index) => `<code>${codeSpans[Number(index)]}</code>`)
  return text
}

/** Lightweight, escaped Markdown rendering for agent messages. */
export function renderMarkdown(source) {
  const input = typeof source === 'string' ? source.replace(/\r\n/g, '\n') : ''
  if (input === '') return ''
  const lines = input.split('\n')
  const blocks = []
  let index = 0

  const flushParagraph = (paragraph) => {
    if (paragraph.length === 0) return
    blocks.push(`<p>${paragraph.map((line) => inlineMarkdown(line)).join('<br>')}</p>`)
  }

  while (index < lines.length) {
    const line = lines[index]
    const trimmed = line.trim()

    if (trimmed === '') {
      index += 1
      continue
    }
    if (trimmed.startsWith('```')) {
      const language = trimmed.slice(3).trim()
      const code = []
      index += 1
      while (index < lines.length && !lines[index].trim().startsWith('```')) {
        code.push(lines[index])
        index += 1
      }
      if (index < lines.length) index += 1
      const codeText = code.join('\n')
      const label = language === '' ? 'text' : language
      const highlighted = language === '' ? escapeHtml(codeText) : highlightCode(codeText, language)
      blocks.push(`<div class="code-block"><div class="code-head"><span class="code-lang">${escapeHtml(label)}</span><button type="button" class="code-copy" data-copy="true" aria-label="复制代码">复制</button></div><pre><code${language === '' ? '' : ` class="lang-${escapeHtml(language)}"`}>${highlighted}</code></pre></div>`)
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed)
    if (heading !== null) {
      const level = Math.min(heading[1].length + 1, 6)
      blocks.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`)
      index += 1
      continue
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = []
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index])) {
        items.push(`<li>${inlineMarkdown(lines[index].replace(/^\s*[-*+]\s+/, ''))}</li>`)
        index += 1
      }
      blocks.push(`<ul>${items.join('')}</ul>`)
      continue
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items = []
      while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index])) {
        items.push(`<li>${inlineMarkdown(lines[index].replace(/^\s*\d+[.)]\s+/, ''))}</li>`)
        index += 1
      }
      blocks.push(`<ol>${items.join('')}</ol>`)
      continue
    }
    if (trimmed.startsWith('>')) {
      const quote = []
      while (index < lines.length && lines[index].trim().startsWith('>')) {
        quote.push(lines[index].trim().replace(/^>\s?/, ''))
        index += 1
      }
      blocks.push(`<blockquote>${quote.map((item) => inlineMarkdown(item)).join('<br>')}</blockquote>`)
      continue
    }
    if (trimmed.includes('|') && index + 1 < lines.length
      && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[index + 1])) {
      const splitRow = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
      const headers = splitRow(line)
      index += 2
      const rows = []
      while (index < lines.length && lines[index].trim().includes('|') && lines[index].trim() !== '') {
        rows.push(splitRow(lines[index]))
        index += 1
      }
      const headHtml = headers.map((cell) => `<th>${inlineMarkdown(cell)}</th>`).join('')
      const bodyHtml = rows.map((row) => `<tr>${row.map((cell) => `<td>${inlineMarkdown(cell)}</td>`).join('')}</tr>`).join('')
      blocks.push(`<table><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table>`)
      continue
    }

    const paragraph = []
    while (index < lines.length) {
      const current = lines[index]
      const currentTrimmed = current.trim()
      if (currentTrimmed === '' || currentTrimmed.startsWith('```') || /^(#{1,6})\s+/.test(currentTrimmed)
        || /^\s*[-*+]\s+/.test(current) || /^\s*\d+[.)]\s+/.test(current) || currentTrimmed.startsWith('>')) break
      paragraph.push(current)
      index += 1
    }
    flushParagraph(paragraph)
  }
  return blocks.join('')
}

export function renderDiff(diff) {
  const text = typeof diff === 'string' ? diff : ''
  if (text.trim() === '') return ''
  return text.split('\n').map((line) => {
    let cls = ''
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) cls = 'meta'
    else if (line.startsWith('@@')) cls = 'hunk'
    else if (line.startsWith('+')) cls = 'add'
    else if (line.startsWith('-')) cls = 'del'
    return `<span class="line ${cls}">${escapeHtml(line) || ' '}</span>`
  }).join('')
}

export function basename(path) {
  if (typeof path !== 'string' || path === '') return ''
  const trimmed = path.replace(/[\\/]+$/, '')
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return index === -1 ? trimmed : trimmed.slice(index + 1)
}

export function toMilliseconds(timestamp) {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return 0
  return timestamp < 1e12 ? timestamp * 1000 : timestamp
}

export function formatRelative(timestamp, now = Date.now()) {
  const ms = toMilliseconds(timestamp)
  if (ms === 0) return ''
  const diff = Math.max(0, now - ms)
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  const date = new Date(ms)
  const sameYear = date.getFullYear() === new Date(now).getFullYear()
  return sameYear
    ? `${date.getMonth() + 1}月${date.getDate()}日`
    : `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}

export function formatClock(timestamp) {
  const ms = typeof timestamp === 'number' ? timestamp : 0
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes}m${seconds}s`
}

export function formatTokens(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return ''
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  return String(value)
}

export function stripAnsi(text) {
  return String(text ?? '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
}

export const ICONS = {
  threads: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 5h16v11H9l-5 4V5z"/></svg>',
  terminal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12 16h5"/></svg>',
  files: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 6h6l2 2h10v10H3z"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1"/></svg>',
}

export function icon(name) {
  return ICONS[name] ?? ''
}
