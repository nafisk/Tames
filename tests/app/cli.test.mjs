import {test} from 'node:test'
import {pathToFileURL} from 'node:url'
import {runApplication, runApplicationV2} from '../../src/app/application.mjs'
import {launchPagesV2} from '../../src/app/library.mjs'
import {navigation} from '../../src/app/routes.mjs'
import {withCatalogWriter} from '../../src/app/reconcile.mjs'
import {resolveLaunch, resolveLaunchV2} from '../../src/app/launch.mjs'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {chmodSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync} from 'node:fs'
import {editCatalogV2,gameKey, libraryEntry, peekCatalogV2,updateCatalog, updateCatalogV2} from '../../src/data/library/catalog.mjs'
import {inspectCandidateConfig, inspectCommand} from '../../src/app/inspection.mjs'
import {openRunner} from '../fixtures/legacy-runner.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'
import {commandHelp,parseCommand,parseCandidateCommand} from '../../src/app/cli.mjs'
import {gb as gbProfile, gbc as gbcProfile} from '../../src/systems/gb-profile.mjs'
import {createRegistry,registry,v2Registry} from '../../src/systems/registry.mjs'
import {recover} from '../../src/app/app.mjs'
import {verifyFormat} from '../../src/data/upgrade/replay.mjs'
import {expectedSystems} from '../../scripts/verify-release.mjs'
import {archive} from '../fixtures/archive.mjs'
import {managedRomPath} from '../../src/data/library/managed.mjs'
import {checkRunnerFields,checkWorkerFields} from '../../src/contracts/records.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

import {crc32} from 'node:zlib'
import {candidateBuild} from '../../src/systems/mgba/compat.mjs'
import {readGba} from '../../src/systems/identity.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {libraryEntryV2} from '../../src/data/library/catalog-records.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {prepareGenerationV2} from '../../src/data/storage/generation.mjs'
import {positionReader} from '../../src/data/storage/read.mjs'
import {checkpointIndex, initializeIndexV2, publishIndexV2} from '../../src/data/storage/index.mjs'
import {testRegistry} from '../fixtures/console.mjs'
import {savedMoment} from '../fixtures/records.mjs'

test('the screen printer keeps unrelated diagnostics and user warning listeners', () => {
  const preload = new URL('../../terminal.mjs?screen',import.meta.url).href
  const probe = `
    process.on('warning', warning => console.log(warning.message))
    await import('node:ffi')
    process.emitWarning('other experiment','ExperimentalWarning')
    process.emitWarning('unrelated diagnostic')
    console.error('startup failure')
    process.exitCode = 7
  `
  const {status,stdout,stderr} = spawnSync(process.execPath,
    ['--experimental-ffi','--import',preload,'--input-type=module','-e',probe],
    {encoding:'utf8',env:{PATH:process.env.PATH}})
  assert.equal(status,7)
  assert.match(stdout,/FFI is an experimental feature/)
  assert.doesNotMatch(stderr,/ExperimentalWarning: FFI/)
  assert.match(stderr,/ExperimentalWarning: other experiment/)
  assert.match(stderr,/Warning: unrelated diagnostic/)
  assert.match(stderr,/startup failure/)
})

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
  ['"unclosed.gba'], [''], ['archive.7z'], ['--preview', 'f.gba']]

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
        assert.deepEqual(Object.keys(doc.builds), expectedSystems)
        for (const system of expectedSystems) assert.equal(doc.builds[system].status, 'ready')
      }
    }
  }
  const doctorOut = shell(f, ['doctor']).stdout
  assert.match(doctorOut, /untested/)
  for (const system of expectedSystems)
    assert.match(doctorOut, new RegExp(system.toUpperCase() + ' build\\s+ready'))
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
      assert.deepEqual(stdout.trim().split('\n\n').map(group => group.split('\n')[0]),
        ['[Shared]', ...expectedSystems.map(id => '[' + id.toUpperCase() + ']')])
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

const showConfig = parseCommand(['config', 'show'])
const checkConfig = parseCommand(['config', 'check'])

// Disabled profiles allow config inspection without enabling playback.
const inspectionRegistry = createRegistry([
  v2Registry.resolve('gba'),
  {profile: gbProfile, status: 'disabled'},
  {profile: gbcProfile, status: 'disabled'}
])

test('candidate config groups resolved values, sources and fallback reasons by console', t => {
  const f = storageFixture(t)
  const overrides = {volume: 37, menuAudio: false, reducedMotion: true, video: 'fast', smooth: true, bindings: {detach: 'Q'},
    systems: {gba: {volume: 72, bindings: {a: 'm', mute: 'z'}}, gb: {bindings: {mute: 'a'}}}}
  writeFileSync(join(f.dir, 'config.json'), JSON.stringify({version: 2, overrides}), {mode: 0o600})
  const before = f.snapshot()
  const options = {root: f.dir, registry: inspectionRegistry, systems: ['gba', 'gb', 'gbc']}
  assert.deepEqual(inspectCandidateConfig(checkConfig, options), {out: 'Configuration OK.'})
  const {out} = inspectCandidateConfig(showConfig, options)
  const groups = out.split('\n\n')
  assert.deepEqual(groups.map(group => group.split('\n')[0]), ['[Shared]', '[GBA]', '[GB]', '[GBC]'])
  const [shared, gba, gb, gbc] = groups
  for (const group of groups) {
    assert.match(group, /menuAudio\s+false \(user\)/)
    assert.match(group, /reducedMotion\s+true \(user\)/)
    assert.match(group, /bindings\.detach\s+q \(user\)/)
    assert.match(group, /smooth\s+false \(user\) · requested true · Smoothing requires Sharp\./)
  }
  for (const group of [shared, gb, gbc]) {
    assert.match(group, /volume\s+37 \(user\)/)
    assert.doesNotMatch(group, /bindings\.[lr]\s/)
  }
  assert.doesNotMatch(shared, /bindings\.a\s/)
  assert.match(gba, /volume\s+37 \(user\.systems\.gba\) · requested 72 · Limited by All games\./)
  assert.match(gba, /bindings\.a\s+m \(user\.systems\.gba\)/)
  assert.match(gba, /bindings\.mute\s+z \(user\.systems\.gba\)/)
  assert.match(gba, /bindings\.l\s+a \(console\)/)
  assert.match(gb, /bindings\.a\s+z \(console\)/)
  assert.match(gb, /bindings\.mute\s+a \(user\.systems\.gb\)/)
  assert.match(gbc, /bindings\.mute\s+m \(built-in\)/)
  const bySystem = {gba, gb, gbc}
  assert.equal(inspectCandidateConfig(showConfig, {root: f.dir}).out,
    [shared, ...expectedSystems.map(id => bySystem[id])].join('\n\n'))
  assert.deepEqual(f.snapshot(), before)
})

test('candidate config rejects invalid shared, enabled and inactive data without disclosing it', t => {
  const f = storageFixture(t)
  const path = join(f.dir, 'config.json')
  for (const [overrides, expected] of [
    [{menuAudio: 'SECRET'}, /menuAudio/],
    [{reducedMotion: 'SECRET'}, /reducedMotion/],
    [{systems: {gba: {bindings: {a: 'x'}}}}, /GBA · bindings\.a/],
    [{systems: {gb: {bindings: {l: 'v'}}}}, /GB · bindings\.l/],
    [{systems: {gbc: {bindings: {'SECRET\x1b': 'v'}}}}, /GBC · unknown setting/],
    [{systems: {'/Users/SECRET': {}}}, /unknown system/]
  ]) {
    writeFileSync(path, JSON.stringify({version: 2, overrides}), {mode: 0o600})
    const before = f.snapshot()
    for (const request of [checkConfig, showConfig]) {
      const {out, error} = inspectCandidateConfig(request, {root: f.dir})
      assert.equal(out, undefined)
      assert.match(error, expected)
      assert.doesNotMatch(error, /SECRET|\x1b|\/Users\/|[a-f0-9]{64}/)
    }
    assert.deepEqual(f.snapshot(), before)
  }
})

test('candidate config reads legacy swaps and checks only the selected game', t => {
  const f = storageFixture(t)
  const options = {root: f.dir, registry: inspectionRegistry, systems: ['gba', 'gb']}
  const game = {system: 'gba', digest: 'a'.repeat(64)}
  const dir = join(f.dir, 'games', game.system, game.digest)
  mkdirSync(dir, {recursive: true, mode: 0o700})
  const file = join(dir, 'settings.json')
  writeFileSync(join(f.dir, 'config.json'), JSON.stringify({version: 1,
    overrides: {bindings: {a: 'm', mute: 'z', detach: 'D'}}}), {mode: 0o600})
  writeFileSync(file, 'SECRET', {mode: 0o600})
  const before = f.snapshot()
  assert.deepEqual(inspectCandidateConfig(checkConfig, options), {out: 'Configuration OK.'})
  const {out} = inspectCandidateConfig(showConfig, options)
  assert.match(out, /bindings\.a\s+m \(user\.systems\.gba\)/)
  assert.match(out, /bindings\.detach\s+d \(user\)/)
  const {error} = inspectCandidateConfig(checkConfig, {...options, game})
  assert.match(error, /Game configuration · GBA/)
  assert.doesNotMatch(error, /SECRET|[a-f0-9]{64}/)
  assert.deepEqual(f.snapshot(), before)
  writeFileSync(file, JSON.stringify({version: 2, overrides: {bindings: {a: 'v'}}}))
  const selected = f.snapshot()
  const [, gba, gb] = inspectCandidateConfig(showConfig, {...options, game}).out.split('\n\n')
  assert.match(gba, /bindings\.a\s+v \(game\)/)
  assert.match(gb, /bindings\.a\s+z \(console\)/)
  assert.doesNotMatch(gb, /\(game\)/)
  assert.deepEqual(f.snapshot(), selected)
  writeFileSync(join(f.dir, 'config.last-good.json'), 'SECRET', {mode: 0o600})
  const damaged = f.snapshot()
  assert.match(inspectCandidateConfig(checkConfig, options).error, /last-good · invalid/)
  assert.deepEqual(f.snapshot(), damaged)
})

test('candidate config needs no bridge, subprocess, file creation or prepared home', t => {
  const f = storageFixture(t)
  const root = join(f.dir, 'missing')
  assert.match(inspectCandidateConfig(showConfig, {root}).out, /bindings\.a\s+z \(console\)/)
  assert.deepEqual(inspectCandidateConfig(checkConfig, {root}), {out: 'Configuration OK.'})
  const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import {parseCommand} from './src/app/cli.mjs'
    import {inspectCandidateConfig} from './src/app/inspection.mjs'
    for (const operation of ['show', 'check']) {
      const request = parseCommand(['config', operation])
      const result = inspectCandidateConfig(request, {root: process.env.TAMES_HOME})
      assert.ok(result.out, result.error)
    }
  `], {cwd: join(import.meta.dirname, '../..'), env: f.env, encoding: 'utf8', timeout: 5000})
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(f.snapshot(), [])
})

test('piped commands never load the menu, sound stream, view or player', t => {
  const f = storageFixture(t)
  const guard = join(f.root,'observe.mjs')
  const trace = join(f.root,'unexpected')
  writeFileSync(guard, `
    import {appendFileSync} from 'node:fs'
    import {registerHooks} from 'node:module'
    const blocked = ['/app/application.mjs','/app/menu-audio.mjs','/systems/audio.mjs',
      '/runtime/audio.mjs','/runtime/child.mjs','/terminal/session.mjs','/terminal/view/view.mjs']
    registerHooks({resolve(specifier,context,next) {
      const result = next(specifier,context)
      for (const name of blocked) {
        if (name==='/systems/audio.mjs' && process.argv[1]?.endsWith(name)) continue
        if (result.url.endsWith(name)) appendFileSync(new URL('unexpected',import.meta.url),name)
      }
      return result
    }})
  `)
  const env = {...f.env,NODE_OPTIONS:'--import=' + pathToFileURL(guard).href}
  const before = f.snapshot()
  for (const kind of ['list','doctor']) {
    assert.equal(JSON.parse(shell(f,[kind,'--json'],{env}).stdout).version,1)
    assert.ok(shell(f,[kind],{env}).stdout.trim())
  }
  for (const arg of ['--resume','SECRET.zip']) {
    const {stderr} = shell(f,[arg],{env,status:1})
    assert.match(stderr,/interactive terminal/)
    assert.doesNotMatch(stderr,/\.gba/i)
  }
  assert.equal(existsSync(trace),false)
  assert.deepEqual(f.snapshot(),before)
})

test('explicit launch failures exit before terminal, audio or player startup', async t => {
  const f = storageFixture(t)
  const path = join(f.root,'SECRET.gba')
  writeFileSync(path,keypadRom())
  const before = f.snapshot()
  const unexpected = () => assert.fail('unexpected startup')
  for (const status of ['missing','incompatible']) {
    const inspect = async () => ({status})
    const resolve = (request,options) => resolveLaunch(request,{...options,inspect})
    for (const args of [['--resume'],[path],['--test-rom']]) {
      await assert.rejects(runApplication(parseCommand(args), {
        root:f.dir, resolve, openSession:unexpected, openFeedback:unexpected, openRunner:unexpected
      }), error => {
        assert.match(error.publicMessage,/npm run core/)
        assert.doesNotMatch(error.publicMessage,/SECRET|tames-io-/)
        return true
      })
    }
  }
  assert.deepEqual(f.snapshot(),before)
})

function candidateLaunch(t) {
  const f = storageFixture(t)
  const path = join(f.root, 'game $HOME.GBA')
  writeFileSync(path, keypadRom())
  const {identity:game, rom} = readGba(path)
  const probes = []
  function resolve(request, options) {
    return resolveLaunchV2(request, {root:f.dir, inspect:input => {
      probes.push(input)
      return {status:'ready'}
    }, ...options})
  }
  return {...f, path, game, rom, probes, resolve, id:'gba:' + game.digest,
    edit:change => updateCatalogV2(f.dir, change)}
}

test('candidate menus select a playable console without probing, repair or history writes', async t => {
  const f = candidateLaunch(t)
  for (const name of ['tames','termgba']) {
    for (const args of [[],['--menu']]) assert.equal((await f.resolve(parseCommand(args,name))).screen,'home')
    const empty = await f.resolve(parseCommand(['library'],name))
    assert.equal(empty.system,'gba')
    assert.equal(empty.search,false)
    assert.deepEqual(empty.catalog.entries,[])
    const absent = await f.resolve(parseCommand(['--resume'],name))
    assert.equal(absent.error,true)
    assert.equal(absent.report.reason,'no-history')
  }
  assert.deepEqual(f.snapshot(),[])
  await f.edit(data => { data.lastPlayableSystem = 'simulated' })
  const before = f.snapshot()
  const search = await f.resolve({kind:'search'},{systems:testRegistry})
  assert.equal(search.system,'simulated')
  assert.equal(search.search,true)
  assert.equal((await f.resolve({kind:'search'})).system,'gba')
  assert.equal((await f.resolve({kind:'search',system:'simulated'})).screen,'console')
  assert.deepEqual(f.snapshot(),before)
  writeFileSync(join(f.dir,'library.json'),'SECRET')
  const damaged = f.snapshot()
  assert.equal((await f.resolve(parseCommand(['--menu']))).damaged,true)
  assert.equal((await f.resolve(parseCommand([]))).screen,'repair')
  assert.equal((await f.resolve(parseCommand(['library']))).screen,'repair')
  assert.deepEqual(f.probes,[])
  assert.deepEqual(f.snapshot(),damaged)
})

test('candidate Home search uses the launch resolver and repair stays passive until confirmation',async t => {
  const f = candidateLaunch(t)
  const root = realpathSync(f.dir)
  const pages = launchPagesV2({settingsMenu:() => assert.fail(),inspectCore:async () => ({status:'ready'})})
  const nav = navigation({pages,root,context:() => ({}),changed() {},open:() => assert.fail()})
  t.after(() => nav.dispose())
  const press = (page,name) => page.handle({type:'ui',key:{name}})
  const before = f.snapshot()
  const home = await pages.openMenu(parseCommand(['--menu']),{root})
  assert.deepEqual(home.model.items.map(item => item.id),['console','settings','quit'])
  const field = await nav.route(await press(home,'/'),home)
  assert.equal(field.system,'gba')
  assert.equal(field.owner,'field')
  assert.equal((await field.handle({type:'cancel'})).kind,'paint')
  assert.equal(field.model.items[0].label,'+ Add game')
  const picker = await nav.route(await press(field,'return'),field)
  await picker.ready
  if (picker.model.places) {
    assert.equal(picker.handle({type:'cancel'}).kind, 'paint')
    assert.equal(picker.owner, 'field')
  }
  const back = await nav.route(picker.handle({type:'cancel'}),picker)
  assert.equal(back.screen,'library')
  back.close()
  assert.equal((await nav.route({kind:'search',system:'nes'},home)).screen,'console')
  const gbcSearch = await nav.route({kind:'search',system:'gbc'},home)
  assert.equal(gbcSearch.screen, expectedSystems.includes('gbc') ? 'library' : 'console')
  if (expectedSystems.includes('gbc')) {
    assert.equal(gbcSearch.system,'gbc')
    assert.equal(gbcSearch.owner,'field')
    gbcSearch.close()
  }
  assert.deepEqual(f.snapshot(),before)
  field.close()

  await withCatalogWriter(root,lease => editCatalogV2(lease,catalog => {
    catalog.entries.push(libraryEntryV2(f.game,f.path,1,{ordinal:1}))
  }))
  const visible = await nav.route({kind:'library',system:'gba'})
  await visible.ready
  assert.equal(visible.model.items[0].action,'Play')
  assert.equal(peekCatalogV2(root).lastPlayableSystem,'gba')
  visible.close()
  writeFileSync(join(root,'library.json'),'damaged')
  const damaged = f.snapshot()
  const damagedHome = await pages.openMenu({kind:'home'},{root})
  assert.equal(damagedHome.model.items[1].id,'repair')
  const repair = await nav.route({kind:'repair'},damagedHome)
  assert.equal(repair.model.items[repair.model.selected].label,'Cancel')
  assert.deepEqual(f.snapshot(),damaged)
  await press(repair,'down')
  const fixed = await nav.route(await press(repair,'return'),repair)
  assert.equal(fixed.screen,'home')
  assert.deepEqual(peekCatalogV2(root).entries[0].game,f.game)
})

test('candidate resume honors visible IDs and launch order without replacing a broken target', async t => {
  const f = candidateLaunch(t)
  const other = {...f.game,digest:f.game.digest.slice(0,8) + (f.game.digest[8] === '0' ? '1' : '0').repeat(56)}
  const hidden = {...f.game,digest:'f'.repeat(64)}
  const missing = join(f.root,'missing.gba')
  await f.edit(data => {
    data.entries = [
      libraryEntryV2(f.game,f.path,1,{ordinal:1,activity:{order:2,playedAt:1}}),
      libraryEntryV2(other,missing,1,{ordinal:2,activity:{order:1,playedAt:70}}),
      libraryEntryV2(hidden,f.path,1,{ordinal:3,hidden:true,activity:{order:3,playedAt:100}})
    ]
    data.target = {key:gameKey(other),order:1}
    data.nextOrder = 4
  })
  const before = f.snapshot()
  for (const args of [[],['--resume'],['--resume-paused']]) {
    const failure = await f.resolve(parseCommand(args))
    assert.equal(failure.screen,'locate')
    assert.equal(failure.report.reason,'missing-game')
    assert.deepEqual(failure.entry.game,other)
  }
  const ambiguous = await f.resolve(parseCommand(['resume',f.id.slice(0,12)]))
  assert.equal(ambiguous.error,true)
  assert.match(ambiguous.message,/ambiguous/i)
  assert.equal((await f.resolve(parseCommand(['resume','gba:' + hidden.digest]))).error,true)
  assert.deepEqual(f.probes,[])
  const chosen = await f.resolve(parseCommand(['resume',f.id.slice(0,13)]))
  assert.equal(chosen.screen,'ready')
  assert.equal(chosen.identity.digest,f.game.digest)
  assert.equal(chosen.route.resume,true)
  writeFileSync(missing,f.rom)
  assert.equal((await f.resolve(parseCommand([]))).report.reason,'wrong-game')
  assert.deepEqual(f.snapshot(),before)
  await f.edit(data => { data.target = null; data.cleared = 3 })
  assert.equal((await f.resolve(parseCommand([]))).screen,'home')
  for (const name of ['tames','termgba']) {
    const resumed = await f.resolve(parseCommand(['--video','blocks','--resume-paused'],name),{choice:'defaults'})
    assert.equal(resumed.resumePaused,true)
    assert.equal(resumed.identity.digest,f.game.digest)
    assert.deepEqual(resumed.route,{path:f.path,direct:false,demo:false,resume:true,flags:{video:'blocks'},choice:'defaults'})
  }
  assert.deepEqual(f.probes,[{system:'gba'},{system:'gba'},{system:'gba'}])
})

test('candidate unavailable systems and build failures leave the selected game untouched', async t => {
  const f = candidateLaunch(t)
  const other = {...f.game,system:'unknown'}
  await f.edit(data => {
    data.entries = [libraryEntryV2(f.game,f.path,1,{ordinal:1,activity:{order:1,playedAt:1}}),
      libraryEntryV2(other,f.path,1,{ordinal:2,activity:{order:2,playedAt:2}})]
    data.target = {key:gameKey(f.game),order:1}
    data.nextOrder = 3
  })
  const before = f.snapshot()
  assert.equal((await f.resolve({kind:'resume',id:'unknown:'+other.digest})).screen,'setup')
  assert.deepEqual(f.probes,[])
  for (const name of ['tames','termgba']) {
    const target = await f.resolve(parseCommand([],name))
    assert.equal(target.identity.digest,f.game.digest)
    assert.equal(target.resumePaused,false)
    assert.equal(target.route.resume,true)
    assert.equal((await f.resolve(parseCommand(['--menu'],name))).screen,'home')
  }
  for (const args of [[],['--resume'],['--test-rom'],[f.path]]) {
    const result = await f.resolve(parseCommand(args),{inspect:() => ({status:'missing'})})
    assert.equal(result.screen,'setup')
    assert.equal(result.error,args.length > 0)
    assert.match(result.message,/npm run core/)
  }
  assert.deepEqual(f.snapshot(),before)
  await f.edit(data => { data.target = {key:gameKey(other),order:2} })
  for (const args of [[],['--resume']]) {
    const result = await f.resolve(parseCommand(args))
    assert.equal(result.screen,'setup')
    assert.equal(result.error,args.length > 0)
  }
})

test('candidate direct opens and diagnostics keep identical bytes and hidden history separate', async t => {
  const f = candidateLaunch(t)
  writeFileSync(f.path,testRom())
  const {identity:game} = readGba(f.path)
  const command = parseCommand(['--video','fast','--',f.path])
  const direct = await f.resolve(command)
  assert.equal(direct.route.direct,true)
  assert.equal(direct.route.path,f.path)
  assert.deepEqual(direct.route.flags,{video:'fast'})
  assert.equal(direct.root,f.dir)
  await f.edit(data => { data.entries.push(libraryEntryV2(game,f.path,1,{ordinal:1,hidden:true})) })
  const before = f.snapshot()
  assert.equal((await f.resolve(command)).error,true)
  assert.equal((await f.resolve(parseCommand(['--preview']))).screen,'preview')
  assert.deepEqual(f.snapshot(),before)
  const demo = await f.resolve(parseCommand(['--test-rom']))
  assert.deepEqual(demo.identity,direct.identity)
  assert.equal(demo.route.demo,true)
  assert.equal(demo.route.direct,false)
  assert.equal(demo.route.path,undefined)
  assert.equal(demo.root,join(realpathSync(f.dir),'demos','stripe-v2'))
  assert.deepEqual(f.snapshot().filter(([path]) => !path.startsWith('demos/')),before)
  writeFileSync(f.path,'SECRET')
  const invalid = await f.resolve(command)
  assert.equal(invalid.screen,'open')
  assert.equal(invalid.error,true)
  assert.doesNotMatch(invalid.message,/SECRET|HOME/)
})

test('candidate Library rechecks Play and the exact verified automatic reference and revision', async t => {
  const f = candidateLaunch(t)
  await f.edit(data => { data.entries.push(libraryEntryV2(f.game,f.path,1,{ordinal:1})) })
  const request = {kind:'play',id:f.id,ref:undefined,revision:undefined}
  assert.equal((await f.resolve(request)).route.resume,false)
  const lock = lockGame(f.game,f.dir)
  let ref
  try {
    const base = initializeIndexV2(lock)
    const moment = savedMoment(candidateBuild,1)
    moment.payloads.state.writeUInt32LE(crc32(f.rom),8)
    moment.payloads.frame.fill(255)
    ref = prepareGenerationV2(moment,false,f.game,positionReader(candidateBuild))(lock)
    publishIndexV2(lock,base,checkpointIndex(base,candidateBuild,ref))
  } finally { lock.close() }
  const before = f.snapshot()
  const verified = {...request,ref,revision:1}
  assert.equal((await f.resolve(verified)).route.resume,true)
  assert.deepEqual((await f.resolve(verified)).route.expectedPosition,{revision:1,ref})
  assert.equal((await f.resolve(parseCommand(['resume',f.id]))).route.resume,true)
  for (const stale of [request,{...verified,revision:2},{...verified,ref:undefined},
    {...verified,ref:{...ref,hash:'0'.repeat(64)}},{...verified,revision:undefined}]) {
    const result = await f.resolve(stale)
    assert.equal(result.screen,'library')
    assert.equal(result.error,true)
  }
  assert.deepEqual(f.snapshot(),before)
  const changed = await f.resolve(verified,{inspect:async () => {
    await f.edit(data => { data.entries[0].hidden = true })
    return {status:'ready'}
  }})
  assert.equal(changed.error,true)
  assert.equal((await f.resolve(verified)).error,true)
})

test('Windows CLI accepts local Explorer paths and rejects unsafe inputs for both aliases', () => {
  for (const launcher of ['tames','termgba']) {
    const windows = (...args) => parseCommand(args, 'C:\\bin\\' + launcher, 'win32')
    const path = 'C:\\Games\\Forest Quest\\森.gba'
    const url = 'file:///C:/Games/Forest%20Quest/%E6%A3%AE.gba'
    for (const input of [path, '"' + path + '"', url])
      assert.deepEqual(windows(input), {kind:'open', path, flags:{}})
    assert.equal(windows('--', 'D:\\Games\\森.ZIP').path, 'D:\\Games\\森.ZIP')
    assert.deepEqual(windows('recover', url, 'file:///D:/My%20saves'),
      {kind:'recover', path, destination:'D:\\My saves'})
    for (const input of ['\\\\server\\share\\a.gba', 'file:///C:/a%3Astream.gba', 'C:NUL.gba']) {
      for (const args of [[input], ['--', input], ['recover', input, 'D:\\copy'], ['recover', path, input]])
        assert.throws(() => windows(...args), {code:'EUSAGE', message:/local drive path/})
    }
  }
})

test('both aliases accept only enabled game suffixes and ZIP', () => {
  for (const launcher of ['tames','termgba']) {
    const parse = (...args) => parseCandidateCommand(args, launcher, registry)
    assert.deepEqual(parse('--video','blocks','--','-A Game.ZIP'),
      {kind:'open',path:'-A Game.ZIP',flags:{video:'blocks'}})
    assert.equal(parse('"My game.GBA"').path,'My game.GBA')
    assert.equal(parseCandidateCommand(['a.sim'],launcher,testRegistry).path,'a.sim')
    for (const ext of ['.nes','.7z','.gb','.gbc','.sim','.gba.txt',''])
      assert.throws(() => parse('game' + ext), {code:'EUSAGE'})
    assert.deepEqual(parseCommand(['file.zip'],launcher),parse('file.zip'))
    for (const id of expectedSystems)
      assert.equal(parseCommand(['"My game.' + id.toUpperCase() + '"'], launcher).path,
        'My game.' + id.toUpperCase())
    for (const ext of ['.nes','.7z','.sim','.gba.txt','',
      ...['gb','gbc'].filter(id => !expectedSystems.includes(id)).map(id => '.' + id)])
      assert.throws(() => parseCommand(['game' + ext], launcher), {code:'EUSAGE'})
    assert.deepEqual(parseCommand(['recover','A game.gba','Separate home'],launcher),
      {kind:'recover',path:'A game.gba',destination:'Separate home'})
    for (const args of [['recover','a.gba'],['recover','a.zip','dest'],['recover','a.gba','dest','extra']])
      assert.throws(()=>parseCommand(args,launcher),{code:'EUSAGE'})
    assert.deepEqual(parse('library'),parseCommand(['library'],launcher))
  }
})

test('both aliases omit disabled diagnostics and recovery before touching a fresh home', async t => {
  const f = candidateLaunch(t)
  const root = join(f.dir,'new')
  const systems = createRegistry([{profile:registry.profile('gba'),status:'disabled'},testRegistry.resolve('simulated')])
  assert.match(commandHelp(systems),/game\.sim/)
  assert.doesNotMatch(commandHelp(systems),/\.gba|--test-rom|recover/)
  let probes = 0
  const unexpected = () => { ++probes; throw Error('Unexpected startup.') }
  const destination = join(f.dir,'copy')
  for (const launcher of ['tames','termgba']) {
    for (const args of [['--test-rom'],[f.path],['recover',f.path,destination]]) {
      assert.throws(() => parseCandidateCommand(args,launcher,systems),{code:'EUSAGE'})
    }
  }
  await assert.rejects(recover({path:f.path,destination},{root,registry:systems,inspect:unexpected}),{code:'EUNSUPPORTED'})
  const demo = parseCommand(['--test-rom'])
  const run = (systems,inspect) => runApplicationV2(demo,{root,
    pages:launchPagesV2({systems,inspectCore:inspect,settingsMenu:unexpected}),openRunner:unexpected,openSession:unexpected})
  await assert.rejects(run(systems,unexpected),/Launch failed/)
  for (const report of [{status:'missing'},{status:'incompatible'},
    {status:'ready',system:'other'},{status:'ready',buildId:'0'.repeat(64)}])
    await assert.rejects(run(v2Registry,() => report),/Launch failed/)
  assert.equal(probes,0)
  assert.equal(existsSync(root),false)
  assert.equal(existsSync(destination),false)
  const result = await resolveLaunchV2(demo,{root,inspect:() => ({status:'ready'})})
  assert.equal(result.root,join(realpathSync(root),'demos','stripe-v2'))
  assert.ok(verifyFormat(realpathSync(root),3))
})

test('direct ZIP selection never guesses and binds the game path to the managed destination', async t => {
  const f = candidateLaunch(t)
  const path = join(f.root,'Two games.zip')
  const before = f.snapshot()
  const request = parseCandidateCommand([path],'tames',registry)
  const resolve = interactive => f.resolve(request, {interactive})
  const enter = page => page.handle({type:'ui',key:{name:'return'}})
  const one = {name:'a.gba', data:testRom()}
  const two = {name:'sub/b.gba', data:keypadRom(), method:8, descriptor:'signed'}
  const write = entries => writeFileSync(path,archive(entries).bytes)
  const disabledEntries = [{name:'z.nes'},
    ...['gb','gbc'].filter(id => !expectedSystems.includes(id)).map(id => ({name:'a.' + id}))]
  const formats = expectedSystems.map(id => '.' + id).join(' or ')
  for (const interactive of [false,true]) {
    write(disabledEntries)
    const empty = await resolve(interactive)
    assert.equal(empty.error,true)
    assert.equal(empty.message,'No supported game found. Choose a ' + formats + ' file or a .zip containing one.')
    write([{name:'readme.txt'}, one])
    const single = await resolve(interactive)
    assert.equal(single.screen,'ready')
    assert.deepEqual(single.rom,one.data)
    assert.equal(single.route.archive.index,1)
    assert.equal(single.route.archive.path,path)
    assert.equal(single.route.path,managedRomPath(f.dir,registry.profile('gba').identify(one.data)))
    for (const validate of [checkRunnerFields,checkWorkerFields]) {
      const {route} = single
      assert.throws(() => validate({route}))
      validate({route},true)
      for (const change of [{index:-1},{index:256},{stamp:'invalid'},{path:'../a.zip'},
        {digest:'bad'},{system:'../gba'},{offset:42},{bridge:'other.dylib'}])
        assert.throws(() => validate({route:{...route,archive:{...route.archive,...change}}},true))
      assert.throws(() => validate({route:{...route,direct:false}},true))
    }
  }
  write([one,{name:'ignore'},two])
  const redirected = await resolve(false)
  assert.equal(redirected.error,true)
  assert.match(redirected.message,/choose|interactiv/i)
  const prompt = await resolve(true)
  assert.deepEqual(prompt.model.items.map(item => item.label),['a.gba','sub/b.gba'])
  prompt.handle({type:'ui', key:{name:'down'}})
  const picked = await enter(prompt)
  assert.equal(picked.kind,'archive')
  assert.equal(picked.archive.index,2)
  const selected = await f.resolve({...request,archive:picked.archive})
  assert.equal(selected.screen,'ready')
  assert.deepEqual(selected.rom,two.data)
  assert.equal(selected.route.path,managedRomPath(f.dir,f.game))
  const stale = await resolve(true)
  write([two,one])
  const conflict = await enter(stale)
  assert.equal(conflict.model.items[1].action,'Skipped')
  assert.equal(conflict.error,true)
  const replaced = await f.resolve({...request,archive:picked.archive})
  assert.equal(replaced.error,true)
  assert.match(replaced.message,/changed/)
  let play
  const pages = launchPagesV2({settingsMenu:() => assert.fail(),inspectCore:async () => ({status:'ready'})})
  const nav = navigation({pages,root:f.dir,context:() => ({play}),changed() {},open:next => f.resolve(next)})
  t.after(() => nav.dispose())
  const fallback = await nav.route(picked)
  t.after(() => fallback.close?.())
  assert.equal(fallback.screen,'library')
  assert.equal(fallback.system,'gba')
  assert.equal(fallback.model.notice,replaced.message)
  assert.equal(fallback.model.items[0].label,'+ Add game')
  assert.equal((await fallback.handle({type:'cancel'})).kind,'console')
  play = {}
  const guarded = await nav.route({kind:'position'})
  t.after(() => guarded.close?.())
  assert.equal(guarded.screen,'library')
  assert.equal(guarded.system,'gba')
  assert.equal(guarded.model.notice,'Return home before changing positions.')
  assert.equal(guarded.model.items[0].label,'+ Add game')
  assert.equal((await guarded.handle({type:'cancel'})).kind,'pause')
  assert.deepEqual(f.probes,[{system:'gba'},{system:'gba'},{system:'gba'}])
  assert.deepEqual(f.snapshot(),before)
})

test('a direct parent traversal resolves through directory links before worker handoff', async t => {
  const f = candidateLaunch(t)
  const folder = join(f.root,'real')
  mkdirSync(join(folder,'child'),{recursive:true})
  symlinkSync(join(folder,'child'),join(f.root,'link'))
  const expected = join(folder,'game.gba')
  writeFileSync(expected,testRom())
  writeFileSync(join(f.root,'game.gba'),keypadRom())
  const result = await f.resolve({kind:'open',path:f.root + '/link/../game.gba'})
  assert.equal(result.route.path,realpathSync(expected))
  assert.deepEqual(result.rom,testRom())
})
