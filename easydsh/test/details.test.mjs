import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const ROOT = new URL('../', import.meta.url)

function assertWellFormedXml(source) {
  const stripped = source.replace(/<!--[\s\S]*?-->/g, '').replace(/<\?[\s\S]*?\?>/g, '')
  const stack = []
  let cursor = 0
  for (const match of stripped.matchAll(/<(\/?)([A-Za-z][\w:-]*)([^>]*?)(\/?)>/g)) {
    assert.equal(stripped.slice(cursor, match.index).includes('<'), false, 'unexpected bare "<" in SVG content')
    cursor = match.index + match[0].length
    if (match[1] === '/') assert.equal(stack.pop(), match[2], `mismatched closing tag </${match[2]}>`)
    else if (match[4] !== '/') stack.push(match[2])
  }
  assert.equal(stripped.slice(cursor).includes('<'), false, 'unterminated tag in SVG')
  assert.deepEqual(stack, [], 'unclosed SVG elements remain')
}

test('localized plugin detail documents use their 640x300 self-contained SVG previews', async () => {
  const packageJson = JSON.parse(await readFile(new URL('package.json', ROOT), 'utf8'))
  assert.ok(packageJson.files.includes('docs'))

  const previews = [
    ['zh', 'docs/DETAIL.zh.md', ['preview.svg', 'preview-config.svg']],
    ['en', 'docs/DETAIL.en.md', ['preview.en.svg', 'preview-config.en.svg']],
  ]
  for (const [locale, detail, previewFiles] of previews) {
    const meta = JSON.parse(await readFile(new URL(`locale/${locale}.json`, ROOT), 'utf8')).meta
    assert.equal(meta.detail, detail)
    assert.match(meta.description, /重装|reinstall/i)
    assert.match(meta.description, /添加插件|Add plugin/i)
    assert.match(meta.description, /安装脚本|install scripts/i)

    const document = await readFile(new URL(detail, ROOT), 'utf8')
    const lines = document.trimEnd().split('\n').filter((line) => line.trim() !== '')
    assert.equal(lines.length, previewFiles.length, `${detail} must contain one line per feature image`)
    for (const [index, preview] of previewFiles.entries()) {
      assert.ok(lines[index].endsWith(`](${preview})`), `${detail} must reference ${preview}`)
      assert.match(lines[index], /^!\[[^\]]+\]\(/)
    }
  }

  const readme = await readFile(new URL('README.md', ROOT), 'utf8')
  assert.ok(readme.includes('](docs/preview-config.svg)'), 'README must link the configuration entry illustration')

  const svgFiles = previews.flatMap(([, , previewFiles]) => previewFiles)
  for (const file of svgFiles) {
    const svg = await readFile(new URL(`docs/${file}`, ROOT), 'utf8')
    const opening = svg.match(/<svg\b[^>]*>/)?.[0] ?? ''
    assert.match(opening, /\bwidth="640"/)
    assert.match(opening, /\bheight="300"/)
    assert.match(opening, /\bviewBox="0 0 640 300"/)
    assert.equal(/<(?:text|style|script|foreignObject|image)\b/i.test(svg), false)
    assert.equal(/\s+on[a-z][\w:-]*\s*=/i.test(svg), false, 'inline event handlers are not allowed')
    assert.equal(/javascript:/i.test(svg), false)
    assertWellFormedXml(svg)
    assert.ok(Buffer.byteLength(svg) <= 1024 * 1024)
    assert.equal((svg.match(/<title id="title">/g) ?? []).length, 1)
  }
})
