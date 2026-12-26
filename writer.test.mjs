import assert from 'node:assert/strict'
import fs from 'node:fs'
import {test} from 'node:test'
import {storageFixture} from './fixtures/storage.mjs'
import {game, capture, build} from './fixtures/records.mjs'
import {lockGame} from './storage/lock.mjs'
import {readGeneration, stageGeneration} from './storage/generation.mjs'
import {initializeIndex, checkpointIndex, publishIndex, classifyIndexes} from './storage/index.mjs'
import {saveWriter} from './storage/writer.mjs'

function setup(t, schedule) {
  const f = storageFixture(t)
  const lock = lockGame(game, f.dir)
  t.after(() => lock.close({abandon: true}))
  const writer = saveWriter(lock, {schedule})
  const request = (kind, sequence, snapshot = capture(sequence)) =>
    ({...writer.status(), kind, sequence, snapshot})
  const submit = (...args) => writer.submit(request(...args))
  const latest = () => {
    const ref = initializeIndex(lock).histories[0].current
    return readGeneration(lock, ref)
  }
  return {lock, writer, request, submit, latest}
}

test('one active save and only the most recent pending autosave survive a long stall', async t => {
  const gate = Promise.withResolvers()
  const started = []
  const {writer, submit, latest} = setup(t, n => {
    started.push(n)
    if (n === 1) return gate.promise
  })
  const first = submit('autosave', 1)
  const autos = []
  for (let n = 2; n < 40; ++n) autos.push(submit('autosave', n))
  const final = capture(40)
  const last = submit('autosave', 40, final)
  final.payloads.frame.fill(0)
  final.build.abi = 19
  assert.equal(writer.status().active, 'autosave')
  assert.equal(writer.status().pending, 'autosave')
  assert.deepEqual(started, [1])
  for (const p of autos) assert.equal((await p).outcome, 'superseded')
  gate.resolve()
  assert.equal((await first).revision, 1)
  assert.equal((await last).revision, 2)
  assert.deepEqual(started, [1, 40])
  assert.deepEqual(latest().payloads, capture(40).payloads)
  assert.equal(writer.status().pending, null)
})

for (const kind of ['manual', 'detach', 'switch']) {
  test(kind + ' supersedes an older pending save and drains the active write', async t => {
    const gates = [Promise.withResolvers(), Promise.withResolvers()]
    const order = []
    const {writer, submit, latest} = setup(t, n => {
      order.push(n)
      return gates[n === 1 ? 0 : 1].promise
    })
    const first = submit('autosave', 1)
    const stale = submit('autosave', 2)
    const final = submit(kind, 3)
    assert.equal((await stale).outcome, 'superseded')
    assert.throws(() => submit('autosave', 4), /explicit/)
    assert.throws(() => submit('manual', 5), /explicit/)
    gates[1].resolve()
    assert.deepEqual(order, [1])
    gates[0].resolve()
    assert.equal((await first).sequence, 1)
    const result = await final
    assert.deepEqual(order, [1, 3])
    assert.equal(result.revision, 2)
    assert.equal(result.outcome, 'committed')
    assert.deepEqual(latest().payloads, capture(3).payloads)
    if (kind === 'manual') assert.equal((await submit('autosave', 6)).revision, 3)
    else assert.throws(() => submit('autosave', 6), /closed/)
  })
}

test('draining before a new branch rejects late requests even when they have larger numbers', async t => {
  const gate = Promise.withResolvers()
  const {writer, submit, request, lock, latest} = setup(t, () => gate.promise)
  const first = submit('autosave', 1)
  const pending = submit('autosave', 2)
  const barrier = submit('barrier', 3, null)
  assert.equal((await pending).outcome, 'superseded')
  assert.throws(() => writer.resumeBranch({}), /Stale/)
  gate.resolve()
  await first
  const receipt = await barrier
  assert.equal(receipt.outcome, 'drained')
  assert.throws(() => submit('autosave', 4), /paused/)
  const before = initializeIndex(lock)
  const ref = stageGeneration(lock, capture(50))
  publishIndex(lock, before, checkpointIndex(before, build, ref))
  const old = request('autosave', 100)
  const status = writer.resumeBranch(receipt)
  assert.equal(status.branch, 1)
  assert.equal(status.revision, 2)
  assert.throws(() => writer.resumeBranch(receipt), /Stale/)
  assert.throws(() => writer.submit({...old, revision: 2}), /stale/)
  assert.throws(() => writer.submit({...old, branch: 1}), /stale/)
  assert.throws(() => writer.submit({...request('autosave', 4), session: 'expired'}), /stale/)
  assert.throws(() => submit('autosave', 3), /stale/)
  assert.deepEqual(latest().payloads, capture(50).payloads)
  await submit('manual', 5)
  assert.deepEqual(latest().payloads, capture(5).payloads)
})

test('an unexpected revision while delayed cannot overwrite an independent save', async t => {
  const {writer, lock, submit, latest} = setup(t)
  const pending = submit('autosave', 1)
  const base = initializeIndex(lock)
  const ref = stageGeneration(lock, capture(9))
  publishIndex(lock, base, checkpointIndex(base, build, ref))
  await assert.rejects(pending, /revision changed/)
  assert.equal(writer.status().failed, true)
  assert.deepEqual(latest().payloads, capture(9).payloads)
  assert.throws(() => submit('autosave', 2), /paused/)
})

test('a failed detach needs an explicit retry and acknowledges the same frame only once', async t => {
  const {writer, lock, submit, latest} = setup(t)
  const sync = fs.fsyncSync
  let attempts = 0
  const hook = t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory() && classifyIndexes(lock).uncertain) {
      ++attempts
      throw Error('disk unavailable')
    }
    sync(fd)
  })
  const frame = capture(8)
  await assert.rejects(submit('detach', 1, frame), /disk unavailable/)
  frame.payloads.battery.fill(0)
  assert.equal(writer.status().closed, false)
  assert.equal(writer.status().failed, true)
  assert.equal(writer.status().revision, 0)
  assert.throws(() => submit('detach', 2), /paused/)
  assert.equal(attempts, 1)
  hook.mock.restore()
  const result = await writer.retry()
  assert.equal(result.sequence, 1)
  assert.equal(result.revision, 1)
  assert.equal(writer.status().closed, true)
  assert.throws(() => writer.retry(), /No failed save/)
  assert.deepEqual(latest().payloads, capture(8).payloads)
})

test('a failed active write halts the queue and reports a pending explicit command once', async t => {
  let attempts = 0
  const {writer, submit, latest} = setup(t, async () => {
    if (++attempts === 1) throw Error('storage unavailable')
  })
  const active = submit('autosave', 1)
  const explicit = submit('manual', 2)
  await Promise.all([assert.rejects(active, /storage unavailable/), assert.rejects(explicit, /Earlier save/)])
  assert.equal(writer.status().pending, null)
  assert.equal(attempts, 1)
  await writer.retry()
  assert.deepEqual(latest().payloads, capture(1).payloads)
  assert.equal((await submit('manual', 3)).revision, 2)
})
