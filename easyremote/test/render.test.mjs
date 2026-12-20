import test from 'node:test'
import assert from 'node:assert/strict'
import {
  highlightCode,
  isAbsolutePath,
  joinPath,
  parentPath,
  renderMarkdown,
  safeExternalUrl,
} from '../web/render.js'

test('isAbsolutePath accepts POSIX, Windows drive and UNC paths', () => {
  for (const value of ['/', '/Users/me', 'C:\\Users\\me', 'c:/work', '\\\\server\\share']) {
    assert.equal(isAbsolutePath(value), true, value)
  }
  for (const value of ['', 'relative', 'C:', 'C:relative', './x', null, undefined]) {
    assert.equal(isAbsolutePath(value), false, String(value))
  }
})

test('safeExternalUrl only allows http and https links', () => {
  assert.equal(safeExternalUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1')
  assert.equal(safeExternalUrl('http://example.com'), 'http://example.com/')
  assert.equal(safeExternalUrl('javascript:alert(1)'), '')
  assert.equal(safeExternalUrl('data:text/html,hi'), '')
  assert.equal(safeExternalUrl('not a url'), '')
})

test('highlightCode escapes markup and highlights keywords', () => {
  const output = highlightCode('const x = "<img>"', 'js')
  assert.ok(output.includes('<span class="tok-kw">const</span>'))
  assert.ok(output.includes('&lt;img&gt;'))
  assert.equal(output.includes('<img>'), false)
})

test('joinPath and parentPath handle POSIX, drive-letter and UNC roots', () => {
  assert.equal(joinPath('/Users/me', 'project'), '/Users/me/project')
  assert.equal(joinPath('/Users/me/', 'project'), '/Users/me/project')
  assert.equal(joinPath('/', 'project'), '/project')
  assert.equal(joinPath('C:\\Users\\me', 'project'), 'C:\\Users\\me\\project')
  assert.equal(joinPath('C:\\', 'project'), 'C:\\project')
  assert.equal(joinPath('C:/Users/me', 'project'), 'C:/Users/me/project')
  assert.equal(joinPath('C:/', 'project'), 'C:/project')
  assert.equal(joinPath('\\\\server\\share', 'dir'), '\\\\server\\share\\dir')
  assert.equal(joinPath('\\\\server\\share\\', 'dir'), '\\\\server\\share\\dir')

  assert.equal(parentPath('/Users/me/project'), '/Users/me')
  assert.equal(parentPath('/Users'), '/')
  assert.equal(parentPath('/'), '/')
  assert.equal(parentPath(''), '/')
  assert.equal(parentPath('C:\\Users\\me\\project'), 'C:\\Users\\me')
  assert.equal(parentPath('C:\\Users'), 'C:\\')
  assert.equal(parentPath('C:\\'), 'C:\\')
  assert.equal(parentPath('C:/Users/me/project'), 'C:/Users/me')
  assert.equal(parentPath('C:/'), 'C:/')
  assert.equal(parentPath('\\\\server\\share\\dir\\file.js'), '\\\\server\\share\\dir')
  assert.equal(parentPath('\\\\server\\share\\dir'), '\\\\server\\share')
  assert.equal(parentPath('\\\\server\\share'), '\\\\server\\share')
  assert.equal(parentPath('\\\\server\\share\\'), '\\\\server\\share')
})

test('renderMarkdown protects inline code before links and emphasis', () => {
  const plain = renderMarkdown('a**b**c')
  assert.ok(plain.includes('a<strong>b</strong>c'))

  const code = renderMarkdown('`a**b**c [x](https://example.com)`')
  assert.ok(code.includes('<code>a**b**c [x](https://example.com)</code>'))
  assert.equal(code.includes('<strong>'), false)
  assert.equal(code.includes('<a '), false)

  const starUrl = renderMarkdown('[doc](https://example.com/a**b**c)')
  assert.ok(starUrl.includes('href="https://example.com/a**b**c"'))
  assert.equal(starUrl.includes('<strong>'), false)

  const codeInBold = renderMarkdown('**`x*y*z`**')
  assert.ok(codeInBold.includes('<strong><code>x*y*z</code></strong>'))

  const codeInLink = renderMarkdown('[`code`](https://example.com)')
  assert.ok(codeInLink.includes('<a href="https://example.com" target="_blank" rel="noopener noreferrer"><code>code</code></a>'))

  const escaped = renderMarkdown('**<img src=x onerror=alert(1)>**')
  assert.ok(escaped.includes('&lt;img src=x onerror=alert(1)&gt;'))
  assert.equal(escaped.includes('<img'), false)
})
