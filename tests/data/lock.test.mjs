import assert from 'node:assert/strict'
import {fork} from 'node:child_process'
import {chmodSync, linkSync, readFileSync, renameSync, statSync, symlinkSync,
  unlinkSync, writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {storageFixture} from '../fixtures/storage.mjs'
import {storageRoot} from '../../src/data/session.mjs'
import {lockGame} from '../../src/data/lock.mjs'

const game = {system: 'gba', digest: 'a'.repeat(64)}
const other = {...game, digest: 'b'.repeat(64)}

function contender(t, env) {
  const child = fork(new URL('../fixtures/lock-holder.mjs', import.meta.url), [], {
    env, timeout: 10000, killSignal: 'SIGKILL'
  })
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({code, signal})))
  const receive = () => Promise.race([
    new Promise(resolve => child.once('message', resolve)),
    exit.then(result => { throw Error('Unexpected child exit ' + JSON.stringify(result)) })
  ])
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    return exit
  }
  t.after(stop)
  return {
    pid: child.pid, ready: receive(), stop,
    run(identity) {
      const reply = receive()
      child.send(identity)
      return reply
    }
  }
}

test('choose the first nonempty home and retain the legacy default', () => {
  assert.equal(storageRoot({TAMES_HOME: '/one', TERMGBA_HOME: '/two'}), '/one')
  assert.equal(storageRoot({TAMES_HOME: '', TERMGBA_HOME: '/two'}), '/two')
  assert.equal(storageRoot({}), join(homedir(), 'Library', 'Application Support', 'termgba'))
  assert.equal(storageRoot({HOME: '/local'}), '/local/Library/Application Support/termgba')
})

test('two processes race for one game, a third opens another, and death permits reopen', async t => {
  const {env, dir} = storageFixture(t)
  const kids = [contender(t, env), contender(t, env), contender(t, env)]
  await Promise.all(kids.map(child => child.ready))
  const results = await Promise.all(kids.map((child, i) => child.run(i === 2 ? other : game)))
  const first = results.slice(0, 2)
  assert.equal(first.filter(result => result.busy).length, 1)
  const winner = first.findIndex(result => result.dir)
  const path = join(first[winner].dir, 'session.lock')
  const inode = statSync(path, {bigint: true}).ino
  assert.ok(results[2].dir)
  assert.notEqual(results[2].dir, first[winner].dir)
  assert.throws(() => lockGame(game, dir), {code: 'EBUSY', owner: kids[winner].pid})
  assert.equal((await kids[winner].stop()).signal, 'SIGKILL')
  const replacement = lockGame(game, dir)
  try {
    replacement.assertHeld()
    assert.equal(statSync(path, {bigint: true}).ino, inode)
    assert.throws(() => lockGame(game, dir), {code: 'EBUSY', owner: process.pid})
    assert.throws(() => lockGame(other, dir), {code: 'EBUSY', owner: kids[2].pid})
  } finally { replacement.close() }
  await kids[2].stop()
})

test('private directories and stable lock survive failed contenders and stale owner metadata', t => {
  const {root} = storageFixture(t)
  const dir = join(root, 'new')
  const first = lockGame(game, dir)
  const path = join(first.dir, 'session.lock')
  for (const name of [dir, join(dir, 'games'), join(dir, 'games', 'gba'), first.dir])
    assert.equal(statSync(name).mode & 0o777, 0o700)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  try {
    writeFileSync(path, 'invalid')
    assert.throws(() => lockGame(game, dir), {code: 'EBUSY'})
    assert.equal(readFileSync(path, 'utf8'), 'invalid')
    first.assertHeld()
  } finally { first.close() }
  assert.throws(() => first.assertHeld(), /closed/)
  writeFileSync(path, process.pid + '\n')
  const next = lockGame(game, dir)
  try {
    first.close()
    assert.throws(() => lockGame(game, dir), {code: 'EBUSY'})
  } finally { next.close() }
})

test('reject unsafe identities, links, loose permissions and replaced lock files', t => {
  const {dir, root} = storageFixture(t)
  for (const key of [{...game, system: '..'}, {...game, digest: '../save'}, {...game, system: undefined}])
    assert.throws(() => lockGame(key, dir), /identity/)
  const target = join(root, 'untouched')
  writeFileSync(target, 'original', {mode: 0o600})
  const lock = lockGame(game, dir)
  const path = join(lock.dir, 'session.lock')
  renameSync(path, path + '.old')
  try {
    symlinkSync(target, path)
    assert.throws(() => lock.assertHeld(), /replaced/)
  } finally { lock.close() }
  assert.throws(() => lockGame(game, dir))
  unlinkSync(path)
  linkSync(target, path)
  assert.throws(() => lockGame(game, dir), /Unsafe/)
  assert.equal(readFileSync(target, 'utf8'), 'original')
  unlinkSync(path)
  writeFileSync(path, 'unsafe')
  chmodSync(path, 0o644)
  assert.throws(() => lockGame(game, dir), /Unsafe/)
  assert.equal(readFileSync(path, 'utf8'), 'unsafe')
  chmodSync(lock.dir, 0o755)
  assert.throws(() => lockGame(game, dir), /Unsafe/)
  symlinkSync(dir, join(root, 'redirect'))
  assert.throws(() => lockGame(other, join(root, 'redirect')), /Unsafe/)
})
