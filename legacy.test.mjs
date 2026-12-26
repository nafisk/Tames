import assert from 'node:assert/strict'
import {test} from 'node:test'
import childProcess, {fork} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {storageFixture} from './fixtures/storage.mjs'
import {beginMigration} from './storage/legacy.mjs'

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
