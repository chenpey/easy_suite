import test from 'node:test'
import assert from 'node:assert/strict'
import {
  LAUNCHD_LABEL,
  buildLaunchdPlist,
  buildServicePath,
  buildStartProgramArguments,
  buildSystemdUnit,
} from '../src/runtime/autostart.js'

test('buildStartProgramArguments omits binPath in standalone binary mode', () => {
  assert.deepEqual(
    buildStartProgramArguments({
      execPath: '/Users/me/.easyremote/bin/easyremote-0.2.0',
      binPath: '/ignored/bin/easyremote.js',
      standalone: true,
      port: 4790,
      harness: 'codex',
    }),
    ['/Users/me/.easyremote/bin/easyremote-0.2.0', 'start', '--port', '4790', '--harness', 'codex'],
  )
  assert.deepEqual(
    buildStartProgramArguments({
      execPath: '/opt/homebrew/bin/node',
      binPath: '/repo/bin/easyremote.js',
      standalone: false,
    }),
    ['/opt/homebrew/bin/node', '/repo/bin/easyremote.js', 'start'],
  )
})

test('buildLaunchdPlist produces valid KeepAlive plist with escaped values', () => {
  const plist = buildLaunchdPlist({
    programArguments: ['/opt/bin/easyremote', 'start', '--port', '4780'],
    home: '/Users/me/.easyremote',
    logFile: '/Users/me/.easyremote/logs/easyremote.log',
    servicePath: '/opt/homebrew/bin:/usr/bin:/bin',
  })
  assert.match(plist, new RegExp(`<string>${LAUNCHD_LABEL}</string>`))
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/)
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/)
  assert.match(plist, /<string>\/opt\/bin\/easyremote<\/string>/)
})

test('buildSystemdUnit quotes paths with spaces and sets Restart=always', () => {
  const unit = buildSystemdUnit({
    programArguments: ['/home/my user/bin/easyremote', 'start'],
    home: '/home/my user/.easyremote',
    logFile: '/home/my user/.easyremote/logs/easyremote.log',
    servicePath: '/usr/local/bin:/usr/bin',
  })
  assert.match(unit, /ExecStart="\/home\/my user\/bin\/easyremote" start/)
  assert.match(unit, /Restart=always/)
})

test('buildServicePath deduplicates entries and includes standard macOS/Linux dirs', () => {
  const pathValue = buildServicePath({ PATH: '/usr/bin:/opt/homebrew/bin:/usr/bin' }, '/Users/demo')
  const parts = pathValue.split(':')
  assert.equal(new Set(parts).size, parts.length)
  assert.ok(parts.includes('/Users/demo/.local/bin'))
  assert.ok(parts.includes('/opt/homebrew/bin'))
})
