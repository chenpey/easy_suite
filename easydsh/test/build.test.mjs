import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runBuild } from '../scripts/build-core.mjs'
import { buildDist } from '../scripts/esbuild-loader.mjs'

async function withFixture(distMarker, run) {
  const root = await mkdtemp(join(tmpdir(), 'easydsh-build-'))
  try {
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'client.js'), '/* client source */\n')
    if (distMarker !== null) {
      await mkdir(join(root, 'dist'), { recursive: true })
      await writeFile(join(root, 'dist', 'index.js'), `old index ${distMarker}\n`)
      await writeFile(join(root, 'dist', 'admin.js'), `old admin ${distMarker}\n`)
      await writeFile(join(root, 'dist', 'client.js'), `old client ${distMarker}\n`)
      await writeFile(join(root, 'dist', 'cloudflare.js'), `old cloudflare ${distMarker}\n`)
    }
    return await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function makeBuild(marker = 'new') {
  const calls = []
  return {
    calls,
    build: async (outDir, esbuild, buildRoot) => {
      calls.push({ outDir, esbuild, buildRoot })
      await writeFile(join(outDir, 'index.js'), `new index ${marker}\n`)
      await writeFile(join(outDir, 'admin.js'), `new admin ${marker}\n`)
      await writeFile(join(outDir, 'cloudflare.js'), `new cloudflare ${marker}\n`)
    },
  }
}

async function snapshot(root) {
  return {
    index: await readFile(join(root, 'dist', 'index.js'), 'utf8'),
    admin: await readFile(join(root, 'dist', 'admin.js'), 'utf8'),
    client: await readFile(join(root, 'dist', 'client.js'), 'utf8'),
  }
}

async function rootExtras(root) {
  const entries = await readdir(root)
  return entries.filter((entry) => entry.startsWith('.easydsh-') || entry.startsWith('dist.bak-'))
}

async function assertNoDistLeftovers(root) {
  assert.deepEqual(await rootExtras(root), [], 'unexpected stage/backup/lock entries in package root')
  assert.deepEqual((await readdir(join(root, 'dist'))).sort(), ['admin.js', 'client.js', 'cloudflare.js', 'index.js'])
}

function makeRecorder() {
  const logs = []
  const warnings = []
  return {
    logs,
    warnings,
    log: (...args) => logs.push(args.join(' ')),
    warn: (...args) => warnings.push(args.join(' ')),
  }
}

function assertSignalsReleased(proc) {
  assert.equal(proc.listenerCount('SIGINT'), 0)
  assert.equal(proc.listenerCount('SIGTERM'), 0)
}

test('normal build atomically publishes the new dist and exits 0', async () => {
  await withFixture('old', async (root) => {
    const proc = new EventEmitter()
    const { logs, warnings, log, warn } = makeRecorder()
    const { build, calls } = makeBuild('v2')
    const esbuild = { fake: true }
    let lockText = null
    const code = await runBuild({
      root, esbuild, build, proc, log, warn,
      hooks: { afterBuildStage: async ({ lockPath }) => { lockText = await readFile(lockPath, 'utf8') } },
    })
    assert.equal(code, 0)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].esbuild, esbuild)
    assert.equal(calls[0].buildRoot, root)
    assert.match(lockText ?? '', /^\d+ \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\n$/, 'lock file records pid and timestamp')
    assert.match(calls[0].outDir, /\.easydsh-stage-/)
    assert.deepEqual(await snapshot(root), {
      index: 'new index v2\n',
      admin: 'new admin v2\n',
      client: '/* client source */\n',
    })
    await assertNoDistLeftovers(root)
    assert.deepEqual(warnings, [])
    assert.match(logs.join('\n'), /built dist\/index\.js/)
    assertSignalsReleased(proc)
  })
})

test('first build without an existing dist publishes and exits 0', async () => {
  await withFixture(null, async (root) => {
    const proc = new EventEmitter()
    const { warnings, warn } = makeRecorder()
    const { build } = makeBuild('first')
    const code = await runBuild({ root, esbuild: {}, build, proc, log: () => {}, warn })
    assert.equal(code, 0)
    assert.deepEqual(await snapshot(root), {
      index: 'new index first\n',
      admin: 'new admin first\n',
      client: '/* client source */\n',
    })
    await assertNoDistLeftovers(root)
    assert.deepEqual(warnings, [])
    assertSignalsReleased(proc)
  })
})

test('pre-publish interrupts exit 130/143, preserve the old dist and leave no leftovers', async () => {
  for (const [signal, expectedCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    await withFixture('keep', async (root) => {
      const proc = new EventEmitter()
      const { warnings, warn } = makeRecorder()
      const { build } = makeBuild('discard')
      const observations = []
      const code = await runBuild({
        root,
        esbuild: {},
        build,
        proc,
        log: () => {},
        warn,
        hooks: {
          afterBuildStage: async ({ stageDir, distDir, lockPath, state }) => {
            observations.push({
              stageExists: existsSync(stageDir),
              lockExists: existsSync(lockPath),
              oldIndex: await readFile(join(distDir, 'index.js'), 'utf8'),
            })
            proc.emit(signal)
            // A second, different signal must not replace the first one.
            proc.emit(signal === 'SIGINT' ? 'SIGTERM' : 'SIGINT')
            observations.push({
              firstSignal: state.signal,
              // The signal handler itself only records state: no file IO, rename or exit.
              stageStillExists: existsSync(stageDir),
              distStillExists: existsSync(distDir),
              lockStillExists: existsSync(lockPath),
            })
          },
        },
      })
      assert.equal(code, expectedCode, signal)
      assert.equal(observations[0].stageExists, true)
      assert.equal(observations[0].lockExists, true)
      assert.equal(observations[0].oldIndex, 'old index keep\n')
      assert.equal(observations[1].firstSignal, signal)
      assert.equal(observations[1].stageStillExists, true)
      assert.equal(observations[1].distStillExists, true)
      assert.equal(observations[1].lockStillExists, true)
      assert.deepEqual(await snapshot(root), {
        index: 'old index keep\n',
        admin: 'old admin keep\n',
        client: 'old client keep\n',
      })
      await assertNoDistLeftovers(root)
      assert.deepEqual(warnings, [])
      assertSignalsReleased(proc)
    })
  }
})

test('SIGTERM inside the two-rename publish window publishes complete new dist with 143', async () => {
  await withFixture('old', async (root) => {
    const proc = new EventEmitter()
    const { warnings, warn } = makeRecorder()
    const { build } = makeBuild('window')
    let observedBetweenRenames = null
    const code = await runBuild({
      root,
      esbuild: {},
      build,
      proc,
      log: () => {},
      warn,
      hooks: {
        afterBackupRename: async ({ backupDir, stageDir, distDir, state }) => {
          const before = {
            backupExists: existsSync(backupDir),
            stageExists: existsSync(stageDir),
            distExists: existsSync(distDir),
          }
          proc.emit('SIGTERM')
          observedBetweenRenames = {
            ...before,
            signal: state.signal,
            // Still mid-window: the signal handler did not delete/rename anything.
            backupStillExists: existsSync(backupDir),
            stageStillExists: existsSync(stageDir),
            distStillExists: existsSync(distDir),
          }
        },
      },
    })
    assert.equal(code, 143)
    assert.equal(observedBetweenRenames.backupExists, true)
    assert.equal(observedBetweenRenames.stageExists, true)
    assert.equal(observedBetweenRenames.distExists, false)
    assert.equal(observedBetweenRenames.signal, 'SIGTERM')
    assert.equal(observedBetweenRenames.backupStillExists, true)
    assert.equal(observedBetweenRenames.stageStillExists, true)
    assert.equal(observedBetweenRenames.distStillExists, false)
    assert.deepEqual(await snapshot(root), {
      index: 'new index window\n',
      admin: 'new admin window\n',
      client: '/* client source */\n',
    })
    await assertNoDistLeftovers(root)
    assert.deepEqual(warnings, [])
    assertSignalsReleased(proc)
  })
})

test('signal before the first publish rename still publishes the complete new dist with 130', async () => {
  await withFixture(null, async (root) => {
    const proc = new EventEmitter()
    const { warnings, warn } = makeRecorder()
    const { build } = makeBuild('first-window')
    let signalSeen = null
    const code = await runBuild({
      root,
      esbuild: {},
      build,
      proc,
      log: () => {},
      warn,
      hooks: {
        beforePublishRename: ({ state }) => {
          proc.emit('SIGINT')
          signalSeen = state.signal
        },
      },
    })
    assert.equal(signalSeen, 'SIGINT')
    assert.equal(code, 130)
    assert.deepEqual(await snapshot(root), {
      index: 'new index first-window\n',
      admin: 'new admin first-window\n',
      client: '/* client source */\n',
    })
    await assertNoDistLeftovers(root)
    assert.deepEqual(warnings, [])
    assertSignalsReleased(proc)
  })
})

test('build failure cleans stage/lock and exits 1 while preserving the old dist', async () => {
  await withFixture('keep', async (root) => {
    const proc = new EventEmitter()
    const { warnings, warn } = makeRecorder()
    const code = await runBuild({
      root,
      esbuild: {},
      build: async (outDir) => {
        await writeFile(join(outDir, 'index.js'), 'partial output\n')
        throw new Error('build boom')
      },
      proc,
      log: () => {},
      warn,
    })
    assert.equal(code, 1)
    assert.match(warnings.join('\n'), /build boom/)
    assert.deepEqual(await snapshot(root), {
      index: 'old index keep\n',
      admin: 'old admin keep\n',
      client: 'old client keep\n',
    })
    await assertNoDistLeftovers(root)
    assertSignalsReleased(proc)
  })
})

test('publish failure restores the backup and exits 1 without leftovers', async () => {
  await withFixture('keep', async (root) => {
    const proc = new EventEmitter()
    const { warnings, warn } = makeRecorder()
    const { build } = makeBuild('never')
    const code = await runBuild({
      root,
      esbuild: {},
      build,
      proc,
      log: () => {},
      warn,
      hooks: {
        // Make the stage -> dist rename fail after the old dist was moved aside.
        beforePublishRename: async ({ stageDir }) => {
          await rm(stageDir, { recursive: true, force: true })
        },
      },
    })
    assert.equal(code, 1)
    assert.ok(warnings.length > 0)
    assert.deepEqual(await snapshot(root), {
      index: 'old index keep\n',
      admin: 'old admin keep\n',
      client: 'old client keep\n',
    })
    await assertNoDistLeftovers(root)
    assertSignalsReleased(proc)
  })
})

test('lock contention is refused without touching the existing lock or running the build', async () => {
  await withFixture('keep', async (root) => {
    const lockPath = join(root, '.easydsh-build.lock')
    await writeFile(lockPath, 'held-by-other\n')
    const proc = new EventEmitter()
    const { warnings, warn } = makeRecorder()
    let buildCalls = 0
    const code = await runBuild({
      root,
      esbuild: {},
      build: async () => { buildCalls += 1 },
      proc,
      log: () => {},
      warn,
    })
    assert.equal(code, 1)
    assert.equal(buildCalls, 0)
    assert.match(warnings.join('\n'), /Another build is already running/)
    assert.equal(await readFile(lockPath, 'utf8'), 'held-by-other\n')
    assert.deepEqual(await rootExtras(root), ['.easydsh-build.lock'])
    assert.deepEqual(await snapshot(root), {
      index: 'old index keep\n',
      admin: 'old admin keep\n',
      client: 'old client keep\n',
    })
    assertSignalsReleased(proc)
  })
})

test('buildDist resolves entries and working directory from the provided root with a version-free banner', async () => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'easydsh-build-root-'))
  const outDir = await mkdtemp(join(tmpdir(), 'easydsh-build-out-'))
  try {
    await mkdir(join(fixtureRoot, 'src'), { recursive: true })
    await writeFile(join(fixtureRoot, 'package.json'), JSON.stringify({ version: '9.9.9' }))
    const options = []
    const fakeEsbuild = {
      async build(input) {
        options.push(input)
        await writeFile(input.outfile, '// bundled\n')
      },
    }
    await buildDist(outDir, fakeEsbuild, fixtureRoot)
    assert.equal(options.length, 3)
    assert.deepEqual(options.map((entry) => entry.absWorkingDir), [fixtureRoot, fixtureRoot, fixtureRoot])
    assert.deepEqual(options.map((entry) => entry.entryPoints), [['src/index.js'], ['src/admin.js'], ['src/cloudflare.js']])
    assert.equal(options[0].outfile, join(outDir, 'index.js'))
    assert.equal(options[1].outfile, join(outDir, 'admin.js'))
    assert.equal(options[2].outfile, join(outDir, 'cloudflare.js'))
    assert.match(options[0].banner.js, /^\/\* easydsh \| MIT \| bundles @deepseek-ai\/schemastery & @deepseek-ai\/cosmokit \(MIT\) \*\/$/)
    assert.match(options[1].banner.js, /^\/\* easydsh \| MIT \*\/$/)
    assert.match(options[2].banner.js, /^\/\* easydsh \| MIT \*\/$/)
    assert.doesNotMatch(options[0].banner.js, /9\.9\.9/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
    await rm(outDir, { recursive: true, force: true })
  }
})
