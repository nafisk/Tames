import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {chmodSync, existsSync, symlinkSync, writeFileSync} from 'node:fs'
import {libraryEntry, updateCatalog} from '../../src/data/library/catalog.mjs'
import {inspectCommand} from '../../src/app/inspection.mjs'
import {openRunner} from '../../src/app/controller.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'
import {parseCommand} from '../../src/app/cli.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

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
    symlinkSync(join(import.meta.dirname, '../../terminal.mjs'), entry)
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

function shell(f, args, {mode, env = f.env, status = 0} = {}) {
  const cmd = [process.execPath, join(import.meta.dirname, '../../terminal.mjs'), ...args]
  if (mode) cmd.unshift('python3', join(import.meta.dirname, '../fixtures/inspection-pty.py'), mode)
  const {status: code, stdout, stderr, error} = spawnSync(cmd[0], cmd.slice(1), {
    cwd: f.root, encoding: 'utf8', env, timeout: 10000})
  assert.ifError(error)
  assert.equal(code, status, stderr)
  assert.doesNotMatch(stdout + stderr, /SECRET|tames-io-|\/Users\/|\/var\/|Error:|[\x1b\x9b\u202e]|[a-f0-9]{64}/)
  if (status === 0) assert.equal(stderr, '')
  else assert.ok(stderr.trim())
  return {stdout, stderr}
}

test('list and doctor produce single passive documents on pipes, foreground and background TTYs', async t => {
  const f = storageFixture(t)
  const runner = await openRunner({root: f.dir, rom: keypadRom(), scripted: true, audioSink: 'silent'})
  t.after(() => runner.disconnect())
  const game = i => ({system: 'gba', digest: '12345678' + String(i).repeat(56)})
  await updateCatalog(f.dir, data => {
    for (const [i, title] of [null, 'Luna\x1b\n\u202e', 'Hidden SECRET', '/Users/SECRET/private'].entries()) {
      const row = libraryEntry(game(i), join(f.root, 'SECRET ' + i + '.gba'), 1)
      row.title = title
      if (i === 2) row.hidden = true
      if (i === 1) {
        row.activity = {order: 1, playedAt: 123456789}
        data.nextOrder++
      }
      data.entries.push(row)
    }
  })
  const before = f.snapshot()
  for (const mode of [undefined, 'foreground', 'background']) {
    for (const kind of ['doctor', 'list']) {
      const {stdout} = shell(f, [kind, '--json'], {mode})
      assert.equal(stdout.trim().split('\n').length, 1)
      const doc = JSON.parse(stdout)
      assert.equal(doc.version, 1)
      if (kind === 'list') {
        assert.equal(doc.games.length, 3)
        assert.deepEqual(doc.games[0], {id: 'gba:123456781', title: 'Luna', played: true})
        assert.equal(new Set(doc.games.map(g => g.id)).size, 3)
      } else {
        assert.equal(doc.releases.status, 'untested')
        assert.equal(doc.storage.location, 'TAMES_HOME')
      }
    }
  }
  assert.match(shell(f, ['doctor']).stdout, /untested/)
  assert.match(shell(f, ['list']).stdout, /Luna/)
  assert.match(shell(f, ['--help']).stdout, /doctor/)
  assert.deepEqual(f.snapshot(), before)
  assert.equal((await runner.request('status')).status.frameNumber, 0)
  await runner.close()
})

test('inspection excludes raw probe errors and damaged catalog data', async t => {
  const f = storageFixture(t)
  const probes = {run: async (_, args) => {
    if (args.length) throw Error('SECRET OS message')
    return {status: 'ok', output: 'SECRET device\x1b'}
  }}
  const response = await inspectCommand(parseCommand(['doctor', '--json']), {env: f.env, probes})
  assert.doesNotMatch(response.out, /SECRET/)
  assert.equal(JSON.parse(response.out).audio.status, 'failed')
  const missing = await inspectCommand(parseCommand(['doctor', '--json']),
    {env: f.env, probes: {run:async () => ({status:'missing',output:'SECRET'})}})
  assert.equal(JSON.parse(missing.out).build.status, 'missing')
  writeFileSync(join(f.dir, 'library.json'), 'SECRET', {mode: 0o600})
  const before = f.snapshot()
  assert.deepEqual(JSON.parse(shell(f, ['list', '--json'], {status: 1}).stdout), {version: 1, ok: false})
  assert.deepEqual(f.snapshot(), before)
})

test('config shows typed values and sources, redacts invalid fields and never repairs on read', t => {
  const f = storageFixture(t)
  const path = join(f.dir, 'config.json')
  for (const overrides of [{volume: 37}, {volume: 999}, {'SECRET\x1b': true}]) {
    writeFileSync(path, JSON.stringify({version: 1, overrides}), {mode: 0o600})
    const before = f.snapshot()
    const status = overrides.volume === 37 ? 0 : 1
    const {stdout, stderr} = shell(f, ['config', 'show'], {status})
    if (!status) {
      assert.match(stdout, /volume\s+37 \(user\)/)
      assert.match(stdout, /bindings.a\s+z \(console\)/)
    } else {
      assert.equal(stdout, '')
      assert.match(stderr, /volume|unknown setting/)
    }
    shell(f, ['config', 'check'], {status})
    assert.deepEqual(f.snapshot(), before)
  }
})

test('first run handles macOS aliases while refusing a linked root and an unwritable parent', t => {
  const f = storageFixture(t)
  const path = join(f.dir, 'new', 'storage')
  const env = {...f.env, TAMES_HOME: path}
  assert.match(shell(f, ['config', 'show'], {env}).stdout, /volume\s+60 \(built-in\)/)
  shell(f, ['config', 'check'], {env})
  assert.equal(existsSync(path), false)
  chmodSync(f.dir, 0o500)
  try { shell(f, ['config', 'check'], {env, status: 1}) }
  finally { chmodSync(f.dir, 0o700) }
  const link = join(f.root, 'link')
  symlinkSync(f.dir, link)
  shell(f, ['config', 'check'], {env: {...f.env, TAMES_HOME: link}, status: 1})
  assert.deepEqual(f.snapshot(), [])
})

test('all passive commands honor the same explicit root or caller environment', async t => {
  const a = storageFixture(t), b = storageFixture(t)
  for (const [fixture, marker] of [[a, '1'], [b, '2']]) {
    const game = {system: 'gba', digest: marker.repeat(64)}
    await updateCatalog(fixture.dir, data => {
      data.entries.push(libraryEntry(game, join(fixture.root, 'SECRET.gba'), 1))
    })
    writeFileSync(join(fixture.dir, 'config.json'),
      JSON.stringify({version: 1, overrides: {volume: Number(marker)}}), {mode: 0o600})
  }
  const probes = {run: async () => ({status: 'missing'})}
  for (const [options, expected] of [[{env: a.env}, '1'], [{root: b.dir, env: a.env}, '2']]) {
    const listing = await inspectCommand(parseCommand(['list', '--json']), options)
    assert.equal(JSON.parse(listing.out).games[0].id, 'gba:' + expected.repeat(8))
    const settings = await inspectCommand(parseCommand(['config', 'show']), options)
    assert.equal(settings.out.match(/volume\s+(\d+)/)[1], expected)
  }
  for (const root of [join(b.dir, 'missing'), join('/tmp', 'tames-' + crypto.randomUUID())]) {
    const {out} = await inspectCommand(parseCommand(['doctor', '--json']), {root, env: a.env, probes})
    assert.equal(JSON.parse(out).storage.status, 'new')
    assert.equal(existsSync(root), false)
  }
})
