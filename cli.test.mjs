import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {symlinkSync, writeFileSync} from 'node:fs'
import {parseCommand} from './cli.mjs'
import {storageFixture} from './fixtures/storage.mjs'

const flags = {}
for (const name of ['tames', 'termgba']) {
  test(name + ' resolves every entry route before touching a service', () => {
    const parse = (...argv) => parseCommand(argv, '/some/bin/' + name)
    assert.deepEqual(parse(), {kind: 'auto', flags})
    assert.deepEqual(parse('--menu'), {kind: 'home', flags})
    assert.deepEqual(parse('library'), {kind: 'library', flags})
    assert.deepEqual(parse('--help'), {kind: 'help'})
    assert.deepEqual(parse('-h'), parse('--help'))
    assert.deepEqual(parse('config', 'check'), {kind: 'config', operation: 'check'})
    assert.deepEqual(parse('config', 'show'), {kind: 'config', operation: 'show'})
    assert.deepEqual(parse('--test-rom'), {kind: 'demo', demo: 'stripe-v1', flags})
    assert.deepEqual(parse('--preview'), {kind: 'demo', demo: 'preview', flags})
    assert.deepEqual(parse('--resume'), {kind: 'resume', paused: false, flags})
    assert.deepEqual(parse('--resume-paused'), {kind: 'resume', paused: true, flags})
    assert.deepEqual(parse('resume', 'gba:abc1234567'),
      {kind: 'resume', id: 'gba:abc1234567', paused: false, flags})
    assert.deepEqual(parse('--video', 'blocks', '--resume'),
      {kind: 'resume', paused: false, flags: {video: 'blocks'}})
    for (const kind of ['doctor', 'list']) {
      assert.deepEqual(parse(kind), {kind, json: false})
      assert.deepEqual(parse(kind, '--json'), {kind, json: true})
    }
    const path = 'a game with $HOME and $(echo x).GBA'
    for (const quote of ['', '"', "'"])
      assert.deepEqual(parse(quote + path + quote), {kind: 'open', path, flags})
    assert.deepEqual(parse('--', '--resume.gba'), {kind: 'open', path: '--resume.gba', flags})
    assert.equal(parse("someone's game.gba").path, "someone's game.gba")
    assert.equal(parse(' back\\slash.gba').path, ' back\\slash.gba')
  })
}

const invalid = [['--test-rom', '--resume'], ['--resume', '--resume-paused'], ['--menu', 'library'],
  ['one.gba', 'two.gba'], ['--video'], ['--video', 'sunset'], ['--video', 'blocks', '--video', 'fast'],
  ['--help', 'a.gba'], ['--', 'x.gba', 'y.gba'], ['--'], ['--', '--menu'], ['--json'],
  ['-game.gba'], ['--flag'], ['config'], ['config', 'show', '--json'], ['config', 'show', 'file'],
  ['list', '--json', '--json'], ['doctor', '--video', 'blocks'], ['resume'], ['--resume', 'gba:01234567'],
  ['resume', 'gba:123'], ['resume', 'gba:' + 'a'.repeat(65)], ['resume', 'gba:12345678', 'more'],
  ['"unclosed.gba'], [''], ['archive.zip'], ['--preview', 'f.gba']]

test('surplus words, ambiguous modes and unknown options fail with usage guidance', () => {
  for (const args of invalid) assert.throws(() => parseCommand(args), {code: 'EUSAGE'})
})

test('invalid invocations and help work with only the parser installed and no FFI', t => {
  const f = storageFixture(t)
  const before = f.snapshot()
  // Fail the test if an entry point even imports the renderer or game code.
  const guard = join(f.root, 'guard.mjs')
  writeFileSync(guard, `import {registerHooks} from 'node:module'
    registerHooks({resolve(name, context, next) {
      if (name === 'node:ffi' || /opentui|player\\.mjs|mgba\\.mjs|preview\\.mjs/.test(name))
        throw Error('Unexpected service import')
      return next(name, context)
    }})`)
  for (const alias of ['tames', 'termgba']) {
    const entry = join(f.root, alias)
    symlinkSync(join(import.meta.dirname, 'terminal.mjs'), entry)
    for (const args of [invalid[0], invalid[3], ['--test-rom', '--bogus'], ['--help']]) {
      const result = spawnSync(process.execPath, ['--import', guard, entry, ...args], {
        cwd: f.root, env: f.env, encoding: 'utf8', timeout: 5000})
      assert.equal(result.status, args[0] === '--help' ? 0 : 1, result.stderr)
      if (result.status) {
        assert.equal(result.stdout, '')
        assert.match(result.stderr, /tames --help/)
      } else assert.match(result.stdout, /Tames/)
      assert.doesNotMatch(result.stdout + result.stderr, /\x1b|Unexpected service import/)
      assert.deepEqual(f.snapshot(), before)
    }
  }
})
