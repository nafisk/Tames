import assert from 'node:assert/strict'
import {test} from 'node:test'
import childProcess, {fork} from 'node:child_process'
import {once} from 'node:events'
import fs, {existsSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {storageFixture} from './fixtures/storage.mjs'
import {beginMigration} from './storage/legacy.mjs'
import {stageOffline} from './storage/offline.mjs'
import {openSession} from './session.mjs'

async function legacy(t, fixture, entry) {
  const script = join(fixture.root, entry)
  symlinkSync(new URL('./fixtures/legacy-player.mjs', import.meta.url), script)
  const child = fork(script, ['private game name.gba', 'terminal.mjs'], {
    env: fixture.env, execArgv: ['--experimental-ffi']
  })
  const deadline = setTimeout(() => child.kill('SIGKILL'), 15000).unref()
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
