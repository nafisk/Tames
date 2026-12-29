import {trialService} from '../../../src/data/storage/trial.mjs'
import {runTrial} from '../../../src/app/controller.mjs'
import assert from 'node:assert/strict'
import {test} from 'node:test'
import childProcess, {fork} from 'node:child_process'
import {once} from 'node:events'
import fs, {existsSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {storageFixture} from '../../fixtures/storage.mjs'
import {beginMigration, decodeLegacy, decodeLegacyPointer, readLegacy,
  requireOlderPlayersStopped} from '../../../src/data/upgrade/legacy.mjs'
import {createV1, inputs} from '../../fixtures/v1.mjs'
import {mgba, nativeBuild} from '../../fixtures/mgba.mjs'
import {checksum} from '../../../src/contracts/records.mjs'
import {deflateRawSync, inflateRawSync} from 'node:zlib'
import {stageOffline} from '../../../src/data/upgrade/convert.mjs'
import {openSession} from '../../../src/diagnostics/session.mjs'
import {convertLegacy} from '../../../src/data/upgrade/migrate.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from '../../../src/data/storage/index.mjs'
import {readGeneration, stageGeneration} from '../../../src/data/storage/generation.mjs'
import {generationSnapshot} from '../../../src/systems/mgba/compat.mjs'
import {captureMoment} from '../../../src/runtime/snapshot.mjs'
import {openSettings} from '../../../src/data/settings.mjs'
import {cartridgeRom} from '../../fixtures/cartridges.mjs'

async function legacy(t, fixture, entry, {
  args = ['private game name.gba', 'terminal.mjs'], execArgv = ['--experimental-ffi'], source
} = {}) {
  const script = join(fixture.root, entry)
  fs.mkdirSync(dirname(script), {recursive: true})
  if (source) writeFileSync(script, source)
  else symlinkSync(new URL('../../fixtures/legacy-player.mjs', import.meta.url), script)
  const child = fork(script, args, {env: fixture.env, execArgv})
  const deadline = setTimeout(() => { if (child.connected) child.disconnect() }, 15000).unref()
  child.once('exit', () => clearTimeout(deadline))
  const exited = once(child, 'exit')
  const next = () => Promise.race([
    once(child, 'message').then(([msg]) => msg),
    exited.then(() => { throw Error('Legacy fixture exited early') })
  ])
  async function stop() {
    if (child.connected) child.disconnect()
    await exited
  }
  t.after(stop)
  assert.equal(await next(), 'ready')
  return {
    pid: child.pid, stop,
    async send(command) {
      const reply = next()
      child.send(command)
      return reply
    }
  }
}

function blocked(child, code = 'EBUSY') {
  assert.throws(requireOlderPlayersStopped, error => {
    assert.equal(error.code, code)
    assert.equal(error.owner, child.pid)
    assert.equal(error.publicMessage, error.message)
    assert.ok(error.message.includes('PID ' + child.pid + ')'))
    assert.match(error.message, /Quit at Home.*save and detach.*Ctrl\+D.*D in the original TermGBA/)
    assert.doesNotMatch(error.message, /private|\.mjs|\.gba|\/|kill/i)
    return true
  })
}

function layout(f, marker = 'storage/legacy-owner.c') {
  const dir = join(f.root, 'private checkout')
  fs.mkdirSync(dirname(join(dir, marker)), {recursive: true})
  writeFileSync(join(dir, 'terminal.mjs'), '')
  writeFileSync(join(dir, marker), '')
  return dir
}

test('upgrade refuses a Home controller before, during and after a pending import', async t => {
  const f = storageFixture(t)
  const dir = layout(f)
  const player = await legacy(t, f, 'private checkout/app.mjs', {
    args: [join(dir, 'terminal.mjs'), '--menu'],
    source: `
      import {openSync, closeSync} from 'node:fs'
      import {join} from 'node:path'
      let fd
      process.on('message', command => {
        if (command === 'import') fd = openSync(join(process.env.TAMES_HOME, 'private.gba'), 'wx')
        if (command === 'finish') closeSync(fd)
        process.send(command)
      })
      process.send('ready')
    `
  })
  blocked(player)
  assert.equal(await player.send('import'), 'import')
  const pending = f.snapshot()
  blocked(player)
  assert.deepEqual(f.snapshot(), pending)
  assert.equal(await player.send('finish'), 'finish')
  fs.unlinkSync(join(dir, 'app.mjs'))
  fs.unlinkSync(join(dir, 'storage/legacy-owner.c'))
  layout(f, 'native/macos/legacy-owner.c')
  blocked(player)
  fs.rmSync(dir, {recursive: true})
  blocked(player)
  fs.mkdirSync(dir)
  writeFileSync(join(dir, 'app.mjs'), '')
  blocked(player, 'EUNCERTAIN')
  await player.stop()
  requireOlderPlayersStopped()
})

test('upgrade recognizes each old fork even after the checkout is updated in place', async t => {
  for (const entry of ['host/child.mjs', 'host/recovery.mjs', 'host/reconcile.mjs', 'ui/view.mjs']) {
    const f = storageFixture(t)
    const dir = layout(f)
    const args = entry === 'host/child.mjs' ? ['private session', 'private branch'] : []
    const child = await legacy(t, f, 'private checkout/' + entry, {args})
    blocked(child)
    fs.unlinkSync(join(dir, entry))
    fs.unlinkSync(join(dir, 'storage/legacy-owner.c'))
    layout(f, 'native/macos/legacy-owner.c')
    blocked(child)
    fs.rmSync(dir, {recursive: true})
    blocked(child, 'EUNCERTAIN')
    await child.stop()
    requireOlderPlayersStopped()
  }
})

test('transitional writers stay visible by role after removal without blocking flat migration', async t => {
  for (const args of [['controller', '/private/bin/termgba', '--menu'], ['runner', 'id', 'branch'],
    ['recovery'], ['reconcile']]) {
    const f = storageFixture(t)
    const entry = 'src/app/v1-entry.mjs'
    const child = await legacy(t, f, entry, {args})
    blocked(child)
    fs.unlinkSync(join(f.root, entry))
    blocked(child)
    beginMigration(f.dir).close()
    await child.stop()
    requireOlderPlayersStopped()
  }
})

test('upgrade ignores unrelated scripts, preloads, later arguments and new entry paths', async t => {
  const f = storageFixture(t)
  const dir = layout(f)
  const preload = join(dir, 'terminal.mjs')
  const execArgv = ['--experimental-ffi', '--import', preload, '--trace-warnings', '--']
  for (const entry of ['app.mjs', 'host/child.mjs', 'ui/view.mjs', 'other.mjs',
    'xsrc/app/v1-entry.mjs', 'private checkout/src/app/app.mjs', 'private checkout/src/runtime/child.mjs',
    'private checkout/src/app/recovery.mjs', 'private checkout/src/terminal/view/view.mjs']) {
    const args = entry.includes('/src/') ? [preload, '--menu'] : ['private.gba', preload, 'src/app/v1-entry.mjs']
    const child = await legacy(t, f, entry, {execArgv, args})
    requireOlderPlayersStopped()
    await child.stop()
  }
})

test('upgrade refuses ambiguous installations and missing transitional roles', async t => {
  const f = storageFixture(t)
  writeFileSync(join(f.root, 'terminal.mjs'), '')
  for (const entry of ['host/recovery.mjs', 'src/app/v1-entry.mjs']) {
    const child = await legacy(t, f, entry, {args: []})
    blocked(child, 'EUNCERTAIN')
    await child.stop()
  }
})

test('upgrade requires a fresh, complete response from an upgrade-aware probe', t => {
  const scan = t.mock.method(childProcess, 'spawnSync', () => ({status: 2, stdout: ''}))
  const uncertain = error => error.code === 'EUNCERTAIN' && error.owner === undefined &&
    error.publicMessage === error.message && !error.message.includes('private')
  assert.throws(requireOlderPlayersStopped, uncertain)
  assert.equal(scan.mock.callCount(), 3)
  const clear = {status: 0, stdout: 'clear\n'}
  scan.mock.mockImplementationOnce(() => clear, 4)
  requireOlderPlayersStopped()
  assert.equal(scan.mock.callCount(), 5)
  for (const result of [{...clear, signal: 'SIGTERM'}, {...clear, error: Error('private')},
    {status: 3, stdout: 'clear\n'}, {status: 2, stdout: '800\n'}, {status: null, stdout: 'clear\n'},
    ...['', 'clear', '123\n456\n', '0\n', '1\n', '01\n', '-9\n', '2147483648\n', process.pid + '\n',
      'private', 'clear\nprivate', Buffer.from('clear\n')].map(stdout => ({status: 0, stdout}))]) {
    scan.mock.mockImplementation(() => result)
    assert.throws(requireOlderPlayersStopped, uncertain)
  }
  scan.mock.mockImplementation(() => { throw Error('private') })
  assert.throws(requireOlderPlayersStopped, uncertain)
})

test('migration excludes other owners and releases after close or failed scan', t => {
  const {dir} = storageFixture(t)
  const result = t.mock.method(childProcess, 'spawnSync', () => ({status: 0, stdout: ''}))
  const first = beginMigration(dir)
  try {
    assert.throws(() => beginMigration(dir), {code: 'EBUSY'})
    assert.equal(result.mock.callCount(), 1)
    first.recheck()
  } finally { first.close() }
  assert.throws(first.recheck, /closed/)
  for (const response of [{status: 2}, {status: null, error: Error('private argument')},
    {status: 2, stdout: '78\n'}, {status: 0, stdout: '2\n3\n'}, {status: 0, stdout: '2147483648\n'},
    {status: 0, stdout: 'private argument'}]) {
    result.mock.mockImplementation(() => response)
    assert.throws(() => beginMigration(dir), error =>
      error.code === 'EUNCERTAIN' && !error.message.includes('private'))
  }
  result.mock.mockImplementation(() => ({status: 0, stdout: ''}))
  beginMigration(dir).close()
})

test('transient scans require fresh evidence, permanent uncertainty always blocks', t => {
  const {dir} = storageFixture(t)
  const unknown = {status: 2, stdout: ''}
  const scan = t.mock.method(childProcess, 'spawnSync', () => unknown)
  assert.throws(() => beginMigration(dir), {code: 'EUNCERTAIN'})
  assert.equal(scan.mock.callCount(), 3)
  scan.mock.mockImplementationOnce(() => ({status: 0, stdout: '654\n'}), 4)
  assert.throws(() => beginMigration(dir), {code: 'EBUSY', owner: 654})
  assert.equal(scan.mock.callCount(), 5)
  scan.mock.mockImplementationOnce(() => ({status: 0, stdout: ''}), 6)
  beginMigration(dir).close()
  assert.equal(scan.mock.callCount(), 7)
})

test('a second stale-file unlink cannot hide either running legacy launcher', async t => {
  const f = storageFixture(t)
  const marker = join(f.dir, 'fixture.json.pid')
  writeFileSync(marker, '99999999')
  const a = await legacy(t, f, 'tames')
  blocked(a)
  assert.throws(() => beginMigration(f.dir), {code: 'EBUSY', owner: a.pid})
  const b = await legacy(t, f, 'termgba')
  assert.equal(await a.send('observe'), '99999999')
  assert.equal(await b.send('observe'), '99999999')
  await a.send('unlink')
  await a.send('claim')
  assert.equal(readFileSync(marker, 'utf8'), String(a.pid))
  await b.send('unlink')
  assert.equal(existsSync(marker), false)
  assert.throws(() => beginMigration(f.dir), error => {
    assert.equal(error.code, 'EBUSY')
    assert.ok([a.pid, b.pid].includes(error.owner))
    assert.doesNotMatch(error.message, /private game/)
    return true
  })
  await b.stop()
  assert.throws(() => beginMigration(f.dir), {code: 'EBUSY', owner: a.pid})
  await a.stop()
  beginMigration(f.dir).close()
})

test('the legacy alias alone is detected and an unrelated script argument is ignored', async t => {
  const f = storageFixture(t)
  const b = await legacy(t, f, 'termgba')
  blocked(b)
  assert.throws(() => beginMigration(f.dir), {code: 'EBUSY', owner: b.pid})
  await b.stop()
  const unrelated = await legacy(t, f, 'other.mjs')
  beginMigration(f.dir).close()
  await unrelated.stop()
})

test('a direct Node entry point launched after the first check prevents migration', async t => {
  const f = storageFixture(t)
  const owner = beginMigration(f.dir)
  try {
    const child = await legacy(t, f, 'terminal.mjs')
    blocked(child)
    assert.throws(owner.recheck, {code: 'EBUSY', owner: child.pid})
    await child.stop()
    owner.recheck()
  } finally { owner.close() }
})

const game = {system: 'gba', digest: 'a'.repeat(64)}
const pidFile = game.digest + '.json.pid'

function fence(f) {
  const owner = beginMigration(f.dir)
  try { owner.fence(game) }
  finally { owner.close() }
}

test('an old open wins during staging without losing its marker', async t => {
  const f = storageFixture(t)
  const child = f.writer({scenario: 'barrier', operation: 'fsyncSync', occurrence: 2, when: 'after'})
  await child.next()
  const old = openSession(game.digest, f.dir)
  try {
    child.resume()
    await assert.rejects(child.done, /install the new copy exclusively/)
    assert.equal(readFileSync(join(f.dir, pidFile), 'utf8'), String(process.pid))
    assert.throws(() => fence(f), /old session marker/)
  } finally { old.close() }
  fence(f)
})

test('an old stale unlink resumed after publication cannot remove the barrier', async t => {
  const f = storageFixture(t)
  const path = join(f.dir, pidFile)
  writeFileSync(path, '99999999', {mode: 0o600})
  assert.equal(readFileSync(path, 'utf8'), '99999999')
  // The second v1 opener removes the stale PID while the first is paused.
  fs.unlinkSync(path)
  const child = f.writer({scenario: 'barrier', operation: 'fsyncSync', occurrence: 3})
  await child.next()
  assert.throws(() => fs.rmSync(path, {force: true}), {code: 'ERR_FS_EISDIR'})
  assert.throws(() => fs.unlinkSync(path))
  assert.throws(() => readFileSync(path), {code: 'EISDIR'})
  assert.throws(() => writeFileSync(path, '42', {flag: 'wx'}), {code: 'EEXIST'})
  assert.throws(() => openSession(game.digest, f.dir), {code: 'EISDIR'})
  assert.equal((await child.kill()).signal, 'SIGKILL')
  for (let i = 0; i < 2; i++) fence(f)
  const marker = join(path, 'format.json')
  const bytes = readFileSync(marker)
  writeFileSync(marker, 'unknown')
  assert.throws(() => fence(f), /Unrecognized/)
  assert.equal(readFileSync(marker, 'utf8'), 'unknown')
  writeFileSync(marker, bytes)
  fs.symlinkSync(marker, join(path, 'unexpected'))
  assert.throws(() => fence(f), /Unrecognized/)
})

test('post-publication live scan and failed directory flush each block migration', t => {
  const f = storageFixture(t)
  const path = join(f.dir, pidFile)
  const owner = beginMigration(f.dir)
  try {
    assert.throws(() => owner.fence({system: 'demo', digest: game.digest}), /personal GBA/)
    assert.equal(existsSync(path), false)
    const probe = t.mock.method(childProcess, 'spawnSync', () =>
      ({status: 0, stdout: existsSync(path) ? '321\n' : ''}))
    assert.throws(() => owner.fence(game), {code: 'EBUSY', owner: 321})
    probe.mock.restore()
    const sync = fs.fsyncSync
    let count = 0
    const stub = t.mock.method(fs, 'fsyncSync', fd => {
      if (fs.fstatSync(fd).isDirectory() && ++count === 2) throw Error('parent flush failed')
      sync(fd)
    })
    assert.throws(() => owner.fence(game), /parent flush failed/)
    stub.mock.restore()
    owner.fence(game)
  } finally { owner.close() }
})

function offline(t, pid = '99999999') {
  const f = storageFixture(t)
  const output = join(f.root, 'upgrade')
  for (const [name, bytes] of [[pidFile, pid], [game.digest + '.json', '{"version":1}'],
    [game.digest + '.srm', Buffer.from([0, 255, 37])], ['last.json', '{"path":"local"}']])
    writeFileSync(join(f.dir, name), bytes, {mode: 0o600})
  const before = f.snapshot()
  const compare = () => assert.deepEqual(f.snapshot().filter(([name]) => name !== 'migration.lock'), before)
  return {...f, before, compare, output, run: () => stageOffline(game, f.dir, output)}
}

test('offline staging refuses live, malformed or redirected markers and dirty destinations', t => {
  for (const pid of [String(process.pid), '-1', '099999999', '2147483648', 'garbage']) {
    const f = offline(t, pid)
    assert.throws(() => fence(f), /old session marker/)
    assert.throws(f.run, /owner|PID/)
    assert.equal(existsSync(f.output), false)
    f.compare()
  }
  const f = offline(t)
  const path = join(f.dir, pidFile)
  assert.throws(() => stageOffline(game, f.dir, join(f.dir, 'other')), /separate/)
  fs.mkdirSync(f.output, {mode: 0o700})
  writeFileSync(join(f.output, 'personal'), 'preserve')
  assert.throws(f.run)
  assert.equal(readFileSync(join(f.output, 'personal'), 'utf8'), 'preserve')
  f.compare()
  fs.renameSync(path, path + '.original')
  symlinkSync(path + '.original', path)
  assert.throws(f.run, {code: 'ELOOP'})
  assert.throws(() => fence(f), /old session marker/)
  assert.equal(readFileSync(path, 'utf8'), '99999999')
})

for (const occurrence of [1, 3, 6, 7]) {
  test('offline staging killed during write ' + occurrence + ' retries twice with originals intact', async t => {
    const f = offline(t)
    const child = f.writer({scenario: 'offline', operation: 'writeFileSync', occurrence, when: 'after'})
    await child.next()
    assert.equal((await child.kill()).signal, 'SIGKILL')
    assert.equal(existsSync(f.output), false)
    f.compare()
    for (let n = 0; n < 2; ++n) {
      f.run()
      f.compare()
      for (const [name, bytes] of f.before) {
        const file = name === pidFile ? 'original.pid' : name
        assert.deepEqual(readFileSync(join(f.output, 'rollback', file)), bytes)
        if (name !== pidFile && name !== 'last.json') assert.deepEqual(readFileSync(join(f.output, name)), bytes)
      }
      assert.throws(() => openSession(game.digest, f.output), {code: 'EISDIR'})
    }
    const backup = join(f.output, 'rollback', game.digest + '.json')
    writeFileSync(backup, 'different')
    assert.throws(f.run)
    assert.equal(readFileSync(backup, 'utf8'), 'different')
    f.compare()
  })
}

test('an offline retry never adopts another title or a redirected game directory', t => {
  const f = offline(t)
  f.run()
  const system = join(f.output, 'games', 'gba')
  fs.mkdirSync(system, {recursive: true, mode: 0o700})
  fs.mkdirSync(join(system, 'b'.repeat(64)), {mode: 0o700})
  assert.throws(f.run, /destination/)
  fs.rmdirSync(join(system, 'b'.repeat(64)))
  symlinkSync(f.dir, join(system, game.digest))
  assert.throws(f.run, /Unsafe/)
  f.compare()
})

test('a legacy writer starting and exiting inside the last retry scan invalidates the copy', t => {
  const f = offline(t)
  f.run()
  const scan = t.mock.method(childProcess, 'spawnSync', () => ({status: 0, stdout: ''}))
  f.run()
  const last = scan.mock.callCount()
  let calls = 0
  scan.mock.mockImplementation(() => {
    if (++calls === last) {
      const old = openSession(game.digest, f.dir)
      try { old.save({style: 0, frames: 102, scene: 0}) }
      finally { old.close() }
    }
    return {status: 0, stdout: ''}
  })
  assert.throws(f.run, /reclaimed/)
  assert.equal(JSON.parse(readFileSync(join(f.dir, game.digest + '.json'))).frames, 102)
  assert.equal(readFileSync(join(f.output, game.digest + '.json'), 'utf8'), '{"version":1}')
})

test('a published offline copy must repeat a failed parent sync and verify all originals', t => {
  const f = offline(t)
  const sync = fs.fsyncSync
  const fault = t.mock.method(fs, 'fsyncSync', fd => {
    if (existsSync(f.output)) throw Error('parent flush failed')
    sync(fd)
  })
  assert.throws(f.run, /parent flush failed/)
  fault.mock.restore()
  for (let i = 0; i < 2; i++) f.run()
  f.compare()
  const path = join(f.output, 'migration.lock')
  writeFileSync(path, 'unexpected')
  assert.throws(f.run, /Unrecognized/)
  assert.equal(readFileSync(path, 'utf8'), 'unexpected')
})

function originals(f) {
  const read = name => readFileSync(join(f.dir, name))
  return {checkpoint: read(f.id + '.json'), battery: read(f.id + '.srm'), pointer: read('last.json')}
}

for (const style of [0, 1, 2, 3]) {
  test('guarded original v1 style ' + style + ' maps to the tested build without changing source bytes', async t => {
    const f = await createV1(t, style)
    const original = originals(f)
    const identity = {system: 'gba', digest: f.id}
    const source = beginMigration(f.dir)
    let decoded
    try {
      assert.throws(() => readLegacy(source, identity))
      source.fence(identity)
      decoded = readLegacy(source, identity, nativeBuild())
      assert.deepEqual(decodeLegacyPointer(original.pointer), {game: identity, path: f.path})
      assert.deepEqual(decoded.preferences, {layout: 'integer', smooth: true, statusRow: false,
        muted: true, volume: 70})
      assert.equal(decoded.frameNumber, f.saved.frames)
      assert.deepEqual(decoded.snapshot.build, nativeBuild())
      assert.deepEqual(decoded.source, {digest: f.id, checkpoint: checksum(original.checkpoint),
        battery: checksum(original.battery)})
      assert.ok(decoded.capturedAt > 0)
    } finally { source.close() }
    const game = mgba.open(readFileSync(f.path))
    try {
      const {pixels} = game.restore(decoded.snapshot)
      assert.deepEqual(pixels, f.saved.pixels.map(value => value | 0xff000000))
      for (const [i, pressed] of inputs.entries()) {
        const frame = game.step(pressed ? ['a'] : [])
        assert.deepEqual(frame.pixels, f.trace[i].pixels.map(value => value | 0xff000000))
        assert.deepEqual(game.readMemory(), f.trace[i].ram)
      }
    } finally { game.close() }
    assert.deepEqual(originals(f), original)
  })
}

test('the v1 decoder rejects incompatible, conflicting, overlong and clock-incomplete data offline', async t => {
  const f = await createV1(t, 0)
  const identity = {system: 'gba', digest: f.id}
  const before = originals(f)
  const decode = (mutate, destination) => {
    const record = JSON.parse(before.checkpoint)
    mutate(record)
    return decodeLegacy(identity, Buffer.from(JSON.stringify(record)), before.battery, destination)
  }
  assert.throws(() => decodeLegacy(identity, null, before.battery), {code: 'EORPHAN'})
  assert.throws(() => decodeLegacy(identity, before.checkpoint, Buffer.alloc(before.battery.length)),
    {code: 'ECONFLICT'})
  assert.throws(() => decodeLegacy(game, before.checkpoint, before.battery), {code: 'EIDENTITY'})
  assert.throws(() => decodeLegacy(identity, Buffer.alloc((8 << 20) + 1), null), /size/)
  assert.throws(() => decode(record => { record.style = 4 }), /fields/)
  assert.throws(() => decode(record => { record.frames = Number.MAX_SAFE_INTEGER }), /duration/)
  assert.throws(() => decode(record => { record.game.build = 'unrecognized' }), /different/)
  assert.throws(() => decode(() => {}, {...nativeBuild(), abi: 999}), /different/)
  const previous = {...nativeBuild(), abi: 2,
    patch: '5bed1136cf041ce9fb1b0c05528518634f9cef44c92225e0ca89776977d6027b'}
  const upgraded = decode(record => { record.game.fingerprint = previous })
  assert.equal(upgraded.snapshot.build.abi, 3)
  const firstAudio = {...nativeBuild(), patch: '6553e2b09a96ff818384af56d7ebd5e8feaa1a3ae0436b3f582aa04c7474fae1'}
  assert.deepEqual(decode(record => { record.game.fingerprint = firstAudio }).snapshot.build, nativeBuild())
  assert.throws(() => decode(record => { record.game.fingerprint = {...previous, patch: '0'.repeat(64)} }),
    /different/)
  assert.throws(() => decode(record => { record.game.ram += '!' }), /base64/)
  assert.throws(() => decode(record => { record.game.state = 'x'.repeat(1 << 20) }), /length/)
  assert.throws(() => decode(record => {
    record.game.picture = deflateRawSync(Buffer.alloc(153601)).toString('base64')
  }))
  assert.throws(() => decode(record => {
    const state = inflateRawSync(Buffer.from(record.game.state, 'base64'))
    state[0x2b7] |= 1
    record.game.state = deflateRawSync(state).toString('base64')
  }), /clock/)
  assert.throws(() => decode(record => {
    const changed = Buffer.from(before.battery)
    changed[0] ^= 1
    record.game.ram = deflateRawSync(changed).toString('base64')
  }), /disagree/)
  assert.deepEqual(originals(f), before)
})

test('legacy pointers are bounded and demo paths never become a personal target', () => {
  const pointer = path => Buffer.from(JSON.stringify({path, id: game.digest}))
  for (const path of ['--test-rom', '--preview']) assert.equal(decodeLegacyPointer(pointer(path)), null)
  for (const path of ['relative.gba', '/a\0.gba', '/' + 'x'.repeat(4096)])
    assert.throws(() => decodeLegacyPointer(pointer(path)), /location/)
  assert.throws(() => decodeLegacyPointer(Buffer.alloc(65537)), /size/)
})

function upgrade(f, root = f.dir) {
  const rom = readFileSync(f.path)
  const game = {system: 'gba', digest: f.id}
  function using(fn) {
    const lock = lockGame(game, root)
    try { return fn(lock) }
    finally { lock.close({abandon: true}) }
  }
  async function run() {
    const lock = lockGame(game, root)
    try { return await convertLegacy(lock,rom,undefined,trialService(runTrial)) }
    finally { lock.close({abandon:true}) }
  }
  function play(steps) {
    return using(lock => {
      const base = initializeIndex(lock)
      const parent = base.histories[0].current
      const player = mgba.open(rom)
      try {
        const data = readGeneration(lock, parent)
        player.restore(generationSnapshot(data, parent))
        for (let n = 0; n < steps; n++) player.step(['a'])
        const capture = captureMoment(player, {frameNumber: data.manifest.frameNumber + steps,
          activeMs: data.manifest.activeMs + 17 * steps, capturedAt: Date.now()})
        const ref = stageGeneration(lock, capture, parent.id)
        return publishIndex(lock, base, checkpointIndex(base, capture.build, ref))
      } finally { player.close() }
    })
  }
  return {using, run, play, game}
}

for (const battery of [true, false]) {
  test('conversion waits for a fresh write or changed batteryless picture, battery=' + battery, async t => {
    const f = await createV1(t, 3, battery ? undefined : cartridgeRom('none'))
    const {run, play, using} = upgrade(f)
    const first = await run()
    assert.equal(first.index.migration.phase, 'converted')
    assert.equal(first.index.revision, 2)
    assert.deepEqual(f.reopen(first.rollback), f.saved)
    using(lock => {
      const settings = openSettings({lock})
      const {requested} = settings.describe()
      assert.equal(requested.volume, 70)
      assert.equal(requested.muted, true)
      assert.equal(requested.layout, 'integer')
      assert.equal(requested.smooth, true)
      assert.equal(requested.statusRow, false)
      assert.equal(Object.hasOwn(requested, 'style'), false)
      assert.equal(settings.edit('game', 'volume', 11).temporaryOnly, false)
    })
    const same = play(0)
    assert.deepEqual((await run()).index, same)
    const later = play(8)
    const verified = await run()
    assert.equal(verified.index.migration.phase, 'verified')
    assert.equal(verified.index.migration.revision, later.revision + 1)
    assert.deepEqual(verified.current, later.histories[0].current)
    assert.deepEqual(verified.index.migration.ref, first.current)
    assert.deepEqual(await run(), verified)
    assert.equal(using(lock => openSettings({lock}).describe().requested.volume), 11)
    assert.deepEqual(f.reopen(first.rollback), f.saved)
    const path = join(f.dir, f.id + '.json')
    writeFileSync(path, JSON.stringify({...JSON.parse(readFileSync(path)), frames: 9}))
    for (let i = 0; i < 2; i++) await assert.rejects(run, {code: 'ECONFLICT'})
    assert.deepEqual(using(initializeIndex), verified.index)
  })
}

test('removing a matching legacy sidecar after conversion leaves later play intact', async t => {
  const f = await createV1(t, 2)
  const {run, play, using} = upgrade(f)
  const first = await run()
  const later = play(4)
  fs.unlinkSync(join(f.dir, f.id + '.srm'))
  for (let i = 0; i < 2; i++) await assert.rejects(run, {code: 'ECONFLICT'})
  assert.deepEqual(using(initializeIndex), later)
  assert.deepEqual(f.reopen(first.rollback), f.saved)
})

for (const offline of [false, true]) {
  test('SIGKILL at each conversion boundary and two retries, offline=' + offline, async t => {
    const f = await createV1(t, 0)
    const before = originals(f)
    const game = {system: 'gba', digest: f.id}
    for (const text of ['initial', 'rollback', 'generation', 'staged', 'backup', 'settings', 'previous',
      'converted', 'verified']) {
      const io = storageFixture(t)
      fs.copyFileSync(f.path, join(io.root, 'fixture.gba'))
      for (const name of [f.id + '.json', f.id + '.srm', 'last.json'])
        fs.copyFileSync(join(f.dir, name), join(io.dir, name))
      if (offline) writeFileSync(join(io.dir, f.id + '.json.pid'), '2147483647', {mode: 0o600})
      const stage = () => offline ? stageOffline(game, io.dir, join(io.root, 'upgrade')) : io.dir
      const root = stage()
      const {run, using, play} = upgrade(f, root)
      let newer
      if (text === 'verified') {
        await run()
        newer = play(5).histories[0].current
      }
      const child = io.writer({scenario: 'convert', operation: 'fsyncSync', text, offline})
      assert.equal((await child.next()).operation, 'fsyncSync', text)
      assert.equal((await child.kill()).signal, 'SIGKILL')
      assert.equal(stage(), root)
      const result = await run()
      assert.equal(result.index.revision, newer ? 4 : 2, text)
      assert.equal(result.index.migration.phase, newer ? 'verified' : 'converted')
      if (newer) assert.deepEqual(result.current, newer)
      assert.deepEqual(f.reopen(result.rollback), f.saved)
      assert.equal(stage(), root)
      assert.deepEqual(await run(), result)
      assert.deepEqual(originals({dir: io.dir, id: f.id}), before)
      assert.equal(using(lock => openSettings({lock}).describe().requested.volume), 70)
    }
  })
}
