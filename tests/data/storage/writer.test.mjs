import assert from 'node:assert/strict'
import fs from 'node:fs'
import {test} from 'node:test'
import {storageFixture} from '../../fixtures/storage.mjs'
import {game, capture, build, manifest} from '../../fixtures/records.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {readGeneration, stageGeneration} from '../../../src/data/storage/generation.mjs'
import {initializeIndex, checkpointIndex, publishIndex, classifyIndexes} from '../../../src/data/storage/index.mjs'
import {saveWriter} from '../../../src/data/storage/writer.mjs'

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

import {Worker} from 'node:worker_threads'
import {join} from 'node:path'
import {checkpointService} from '../../../src/runtime/checkpoints.mjs'
import {measurements} from '../../../src/runtime/metrics.mjs'
import {gameRunner} from '../../../src/runtime/runner.mjs'
import {testConsole, simulated} from '../../fixtures/console.mjs'
import {keypadRom} from '../../fixtures/keypad.mjs'
import {mgba} from '../../fixtures/mgba.mjs'
import {checksum} from '../../../src/contracts/records.mjs'
import {exportSave, readBackup} from '../../../src/data/storage/portable.mjs'

async function slowStorage(t, fail = false) {
  const f = storageFixture(t)
  const rom = keypadRom()
  const identity = {system: 'gba', digest: checksum(rom)}
  const player = mgba.open(rom)
  t.after(() => player.close())
  const gate = new Int32Array(new SharedArrayBuffer(8)), errors = []
  const metrics = measurements()
  const service = await checkpointService(player, {session: 'scripted', root: f.dir, game: identity, metrics,
    onFailure: error => errors.push(error),
    launch: data => new Worker(new URL('../../fixtures/slow-checkpoint.mjs', import.meta.url),
      {workerData: {...data, gate: gate.buffer, fail}})})
  function release(n) {
    Atomics.store(gate, 1, n)
    Atomics.notify(gate, 1)
  }
  async function waiting(n) {
    const current = Atomics.load(gate, 0)
    if (current < n) await Atomics.waitAsync(gate, 0, current, 5000).value
    assert.equal(Atomics.load(gate, 0), n)
  }
  t.after(async () => { release(2); await service.close({abandon: true}) })
  const runner = gameRunner(player, {now: () => 0})
  runner.setSpeed(4)
  return {f, identity, service, player, waiting, release, runner, errors, metrics}
}

test('compression and flush stalls never block 4×, explicit saves supersede the pending autosave', async t => {
  const {f, identity, service, player, waiting, release, runner, metrics} = await slowStorage(t)
  let last
  async function play(from, through) {
    for (let n = from; n <= through; ++n) {
      const progress = await runner.advance(n * 1000)
      assert.equal(progress.activeMs, n * 1000)
      assert.equal(progress.frameNumber, Math.floor(n * 4 * player.describe().fps))
      const op = service.automatic(progress)
      assert.equal(!!op, n % 5 === 0)
      if (op) last = op
    }
  }
  await play(1, 5)
  const first = last
  await waiting(1)
  assert.throws(() => lockGame(identity, f.dir), {code: 'EBUSY'})
  await play(6, 10)
  const second = last
  release(1)
  await waiting(2)
  await play(11, 15)
  assert.equal((await second).outcome, 'superseded')
  assert.equal(service.status().active, 'autosave')
  assert.equal(service.status().pending, 'autosave')
  await play(16, 16)
  const exact = player.capture()
  const final = service.save('detach', runner.status())
  assert.equal((await last).outcome, 'superseded')
  assert.equal(service.status().pending, 'detach')
  await assert.rejects(service.save('autosave', runner.status()), {code: 'EORDER'})
  release(2)
  assert.equal((await first).revision, 1)
  assert.equal((await final).revision, 2)
  assert.equal(metrics.report().saves.peakPending, 1)
  assert.equal(metrics.report().saves.replaced, 2)
  assert.equal(metrics.report().saves.committed.count, 2)
  assert.equal(await service.close(), 0)
  const lock = lockGame(identity, f.dir)
  t.after(() => lock.close())
  const history = initializeIndex(lock).histories[0]
  assert.equal(readGeneration(lock, history.previous).manifest.activeMs, 5000)
  const {manifest, payloads} = readGeneration(lock, history.current)
  assert.equal(manifest.activeMs, 16000)
  assert.equal(manifest.payloads.state.encoding, 'deflate')
  assert.equal(manifest.payloads.battery.encoding, 'raw')
  assert.deepEqual(payloads, exact.payloads)
  const copy = exportSave(lock, history.current, join(f.root, 'export'), 'checkpoint')
  assert.deepEqual(readBackup(copy.destination).payloads, exact.payloads)
  const path = join(lock.dir, 'generations', history.current.id, 'state.bin')
  const packed = fs.readFileSync(path)
  packed[packed.length - 1] ^= 128
  fs.writeFileSync(path, packed)
  assert.throws(() => readGeneration(lock, history.current), /payload/)
})

test('a worker error freezes admission until explicit retry, with a fresh branch after a barrier', async t => {
  const {service, runner, errors, release, waiting} = await slowStorage(t, true)
  const timing = await runner.advance(100)
  const operation = service.automatic(timing, true)
  await waiting(1)
  release(2)
  await assert.rejects(operation, {code: 'ENOSPC'})
  for (let i = 1; i < 10; ++i) assert.equal(service.automatic({activeMs: i * 5000}), undefined)
  assert.equal(errors.length, 1)
  assert.equal(service.status().sequence, 1)
  assert.equal((await service.retry()).outcome, 'committed')
  const barrier = await service.save('barrier')
  assert.equal(barrier.outcome, 'drained')
  await assert.rejects(service.save('autosave', timing), {code: 'EORDER'})
  assert.throws(() => service.resumeBranch({...barrier, branch: 10}, timing), {code: 'EORDER'})
  assert.equal((await service.resumeBranch(barrier, timing)).branch, 1)
  assert.throws(() => service.resumeBranch(barrier, timing), {code: 'EORDER'})
  assert.equal((await service.save('detach', timing)).branch, 1)
  await service.close()
})

test('the test console plays beyond five seconds and exits without a worker or serialization', async () => {
  const {adapter, stats} = testConsole()
  const player = adapter.open(simulated.probe('fixture.sim').rom)
  try {
    const service = await checkpointService(player, {launch: () => assert.fail('unexpected worker')})
    assert.equal(service, null)
    const runner = gameRunner(player, {now: () => 0})
    for (let i = 1; i <= 6; ++i) {
      const status = await runner.advance(i * 1000)
      service?.automatic(status)
    }
    service?.automatic(runner.pause(6000), true)
    await service?.save('detach', runner.status())
    assert.equal(stats.steps, 360)
    assert.equal(stats.serializationAttempts, 0)
  } finally { player.close() }
})

test('compression rejects trailing bytes, truncated data, wrong decoded hashes and expansion over the declared length', async () => {
  const {deflateRawSync} = await import('node:zlib')
  const {decodePart} = await import('../../../src/data/storage/read.mjs')
  const raw = capture(7).payloads.state
  const encoded = deflateRawSync(raw)
  const record = manifest()
  const decode = (stored, fields) => {
    record.payloads.state = {hash: checksum(raw), encoding: 'deflate',
      stored: stored.length, storedHash: checksum(stored), decoded: raw.length, ...fields}
    return decodePart(stored, record, 'state')
  }
  assert.deepEqual(decode(encoded), raw)
  assert.throws(() => decode(Buffer.concat([encoded, Buffer.from([0])])))
  assert.throws(() => decode(encoded.subarray(0, -1)))
  assert.throws(() => decode(encoded, {hash: '0'.repeat(64)}))
  assert.throws(() => decode(encoded, {decoded: raw.length - 1}))
  assert.throws(() => decode(deflateRawSync(Buffer.alloc(raw.length + 1))), {code: 'ERR_BUFFER_TOO_LARGE'})
})

test('resuming an older or newer timeline resets the five-second deadline only after admission', async t => {
  const {service, runner, release} = await slowStorage(t)
  release(2)
  const timing = await runner.advance(100)
  for (const activeMs of [60000, 10000, 99000]) {
    const barrier = await service.save('barrier')
    const previous = service.status().nextSave
    const resume = service.resumeBranch(barrier, {activeMs})
    assert.equal(service.status().nextSave, previous)
    await resume
    assert.equal(service.status().nextSave, activeMs + 5000)
    assert.equal(service.automatic({...timing, activeMs: activeMs + 4999}), undefined)
    assert.equal((await service.automatic({...timing, activeMs: activeMs + 5000})).outcome, 'committed')
  }
  await service.close()
})

test('retry commits the frozen frame even when the failed autosave was older', async t => {
  const {f, identity, service, player, waiting, release, runner} = await slowStorage(t, true)
  const earlier = service.automatic(await runner.advance(100), true)
  await waiting(1)
  await runner.advance(600)
  runner.pause()
  const frozen = runner.status(), expected = player.capture()
  release(2)
  await assert.rejects(earlier, {code:'ENOSPC'})
  assert.equal((await service.recover('retry', frozen)).outcome, 'committed')
  assert.equal(service.status().nextSave, frozen.activeMs + 5000)
  await service.close()
  const lock = lockGame(identity, f.dir)
  try {
    const saved = readGeneration(lock, initializeIndex(lock).histories[0].current)
    assert.equal(saved.manifest.frameNumber, frozen.frameNumber)
    assert.equal(saved.manifest.activeMs, frozen.activeMs)
    assert.deepEqual(saved.payloads, expected.payloads)
  } finally { lock.close() }
})
