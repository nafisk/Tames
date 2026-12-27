import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import fs, {readFileSync, writeFileSync} from 'node:fs'
import {storageFixture, snapshot} from '../../fixtures/storage.mjs'
import {game, capture, build} from '../../fixtures/records.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {checkpointIndex, classifyIndexes, initializeIndex, publishIndex,
  retryPublication} from '../../../src/data/storage/index.mjs'
import {readGeneration, stageGeneration} from '../../../src/data/storage/generation.mjs'
import {checksum} from '../../../src/contracts/records.mjs'
import {emptyIndex} from '../../../src/data/storage/schema.mjs'

function seed(t) {
  const fixture = storageFixture(t)
  writeFileSync(join(fixture.dir, 'checkpoint'), 'old')
  writeFileSync(join(fixture.dir, 'cartridge.srm'), Buffer.from([0xff, 0, 42]))
  return fixture
}

for (const when of ['before', 'after']) {
  test('writer killed ' + when + ' rename preserves complete files', async t => {
    const f = seed(t)
    const originals = f.snapshot()
    const child = f.writer({when})
    assert.deepEqual(await child.next(), {operation: 'renameSync', when, occurrence: 1,
      HOME: f.root, TAMES_HOME: f.dir, TERMGBA_HOME: f.dir})
    assert.equal((await child.kill()).signal, 'SIGKILL')
    const files = new Map(f.snapshot())
    for (const [name, bytes] of originals) {
      const published = when === 'after' && name === 'checkpoint'
      assert.deepEqual(files.get(name), published ? Buffer.from('new') : bytes)
      files.delete(name)
    }
    if (when === 'before') {
      assert.equal(files.size, 1)
      const [[path, bytes]] = files
      assert.match(path, /^checkpoint\..+\.tmp$/)
      assert.equal(bytes.toString(), 'new')
    } else assert.equal(files.size, 0)

    const retry = f.writer({text: 'retry'})
    await retry.next()
    retry.resume()
    assert.deepEqual(await retry.next(), {saved: true})
    assert.equal((await retry.done).code, 0)
    assert.equal(readFileSync(join(f.dir, 'checkpoint'), 'utf8'), 'retry')
  })
}

test('write and rename failures preserve all original bytes and clean temporary files', async t => {
  const f = seed(t)
  const before = f.snapshot()
  for (const [operation, when, error] of [['writeFileSync', 'before', 'ENOSPC'],
    ['writeFileSync', 'after', 'EIO'], ['renameSync', 'before', 'EIO']]) {
    const writer = f.writer({operation, when, error})
    assert.deepEqual(await writer.next(), {saved: false, code: error})
    assert.equal((await writer.done).code, 0)
    assert.deepEqual(f.snapshot(), before)
  }
})

test('two writers can be released in a chosen order without sleeps', async t => {
  const f = seed(t)
  const a = f.writer({text: 'A'})
  const b = f.writer({text: 'B'})
  await Promise.all([a.next(), b.next()])
  for (const [writer, text] of [[b, 'B'], [a, 'A']]) {
    writer.resume()
    assert.deepEqual(await writer.next(), {saved: true})
    assert.equal((await writer.done).code, 0)
    assert.equal(readFileSync(join(f.dir, 'checkpoint'), 'utf8'), text)
  }
})

function withGame(f, fn) {
  const lock = lockGame(game, f.dir)
  try { return fn(lock) }
  finally { lock.close() }
}

function checkComplete(lock) {
  const dir = join(lock.dir, 'generations')
  if (!fs.existsSync(dir)) return 0
  const published = fs.readdirSync(dir).filter(name => !name.startsWith('.stage-'))
  for (const id of published) {
    const hash = checksum(readFileSync(join(dir, id, 'manifest.json')))
    const {payloads, manifest} = readGeneration(lock, {id, hash})
    assert.deepEqual(payloads, capture().payloads)
    assert.equal(manifest.frameNumber, 1)
  }
  return published.length
}

test('the initial index and generation survive a kill at every write and sync boundary', async t => {
  // Index file, four ancestor syncs, generations entry, four payloads,
  // manifest, staged directory and final rename's parent directory.
  const stages = [['writeFileSync', 6], ['fsyncSync', 13], ['mkdtempSync', 1]]
  for (const [operation, count] of stages) {
    for (let occurrence = 1; occurrence <= count; ++occurrence) {
      for (const when of ['before', 'after']) {
        const f = storageFixture(t)
        const child = f.writer({scenario: 'generation', operation, occurrence, when})
        const stopped = await child.next()
        assert.equal(stopped.occurrence, occurrence, operation + ' ' + when + ' ' + occurrence)
        assert.equal((await child.kill()).signal, 'SIGKILL')
        for (let pass = 0; pass < 2; ++pass) withGame(f, lock => {
          if (!fs.existsSync(join(lock.dir, 'game.json')))
            assert.deepEqual(fs.readdirSync(lock.dir), ['session.lock'])
          assert.deepEqual(initializeIndex(lock), emptyIndex(game))
          const alreadyRenamed = operation === 'fsyncSync' && occurrence === 13
          assert.equal(checkComplete(lock), pass + Number(alreadyRenamed))
          const ref = stageGeneration(lock, capture())
          assert.deepEqual(readGeneration(lock, ref).payloads, capture().payloads)
          assert.deepEqual(initializeIndex(lock), emptyIndex(game))
        })
      }
    }
  }
})

test('capture owns all four buffers and metadata before the first file is written', t => {
  const f = storageFixture(t)
  const src = capture()
  const expected = capture()
  const write = fs.writeFileSync
  withGame(f, lock => {
    const hook = t.mock.method(fs, 'writeFileSync', (...args) => {
      for (const bytes of Object.values(src.payloads)) bytes.fill(0)
      src.build.abi = 900
      src.frameNumber = 9
      return write(...args)
    })
    const ref = stageGeneration(lock, src)
    hook.mock.restore()
    const {manifest, payloads} = readGeneration(lock, ref)
    assert.deepEqual(payloads, expected.payloads)
    assert.deepEqual(manifest.build, expected.build)
    assert.equal(manifest.frameNumber, expected.frameNumber)
    assert.equal(src.frameNumber, 9)
    payloads.frame.fill(0)
    assert.deepEqual(readGeneration(lock, ref).payloads, expected.payloads)
    const next = stageGeneration(lock, capture(2), ref.id)
    assert.equal(readGeneration(lock, next).manifest.parent, ref.id)
    assert.deepEqual(readGeneration(lock, ref).payloads, expected.payloads)
    assert.throws(() => readGeneration(lock, {...ref, hash: next.hash}), /manifest/)
    writeFileSync(join(lock.dir, 'generations', ref.id, 'state.bin'), capture(3).payloads.state)
    assert.throws(() => readGeneration(lock, ref), /payload/)
    assert.deepEqual(readGeneration(lock, next).payloads, capture(2).payloads)
  })
})

test('lost or corrupt indexes and unknown files never trigger initialization over surviving data', t => {
  for (const name of ['absent', 'game.json', 'game.previous.json', 'transition.json', 'other']) {
    const f = storageFixture(t)
    const dir = withGame(f, lock => {
      if (name === 'absent') {
        stageGeneration(lock, capture())
        fs.unlinkSync(join(lock.dir, 'game.json'))
      } else writeFileSync(join(lock.dir, name), 'old', {mode: 0o600})
      return lock.dir
    })
    const before = snapshot(dir)
    for (let i = 0; i < 2; ++i) withGame(f, lock => {
      assert.throws(() => initializeIndex(lock))
      assert.throws(() => stageGeneration(lock, capture()))
      assert.deepEqual(snapshot(dir), before)
    })
  }
})

test('a closed or fabricated owner cannot stage or read and failed flushes cannot acknowledge', async t => {
  const f = storageFixture(t)
  const closed = withGame(f, lock => lock)
  for (const lock of [closed, {...closed, assertHeld() {}}]) {
    assert.throws(() => stageGeneration(lock, capture()))
    assert.throws(() => readGeneration(lock, {}))
  }
  for (const occurrence of [1, 2, 5, 12, 13]) {
    const target = storageFixture(t)
    const writer = target.writer({scenario: 'generation', operation: 'fsyncSync', occurrence, error: 'EIO'})
    assert.deepEqual(await writer.next(), {saved: false, code: 'EIO'})
    await writer.done
    withGame(target, lock => {
      assert.deepEqual(initializeIndex(lock), emptyIndex(game))
      assert.equal(checkComplete(lock), Number(occurrence === 13))
    })
  }
})

function prepare(lock, seed) {
  const base = initializeIndex(lock)
  const ref = stageGeneration(lock, capture(seed), base.histories[0]?.current.id)
  return {base, ref, next: checkpointIndex(base, build, ref)}
}

function save(lock, seed) {
  const {base, next} = prepare(lock, seed)
  return publishIndex(lock, base, next)
}

test('first publication needs no prior save and later ones preserve a verified predecessor', t => {
  const f = storageFixture(t)
  withGame(f, lock => {
    assert.equal(classifyIndexes(lock).empty, true)
    const first = save(lock, 1)
    assert.equal(first.revision, 1)
    assert.equal(classifyIndexes(lock).previous.status, 'missing')
    const second = save(lock, 2)
    assert.deepEqual(classifyIndexes(lock).previous.index, first)
    const third = save(lock, 3)
    const state = classifyIndexes(lock)
    assert.equal(state.cleanable, true)
    assert.deepEqual(state.previous.index, second)
    assert.deepEqual(state.current.index, third)
    assert.deepEqual(third.histories[0].previous, second.histories[0].current)
    assert.throws(() => publishIndex(lock, first, second), /stale/)
    assert.throws(() => publishIndex(lock, third, {...third, revision: 7}), /stale/)
    assert.throws(() => retryPublication(lock), /No pending/)
  })
})

for (const [initial, failure] of [[0, 1], [1, 1], [1, 2], [2, 2]]) {
  test('revision ' + initial + ' blocks acknowledgment until directory sync ' + failure + ' is retried', t => {
    const f = storageFixture(t)
    withGame(f, lock => {
      for (let i = 1; i <= initial; i++) save(lock, i)
      const {base, ref, next} = prepare(lock, initial + 1)
      const expected = structuredClone(next)
      const sync = fs.fsyncSync
      let count = 0
      const hook = t.mock.method(fs, 'fsyncSync', fd => {
        if (fs.fstatSync(fd).isDirectory() && ++count >= failure) throw Error('flush denied')
        sync(fd)
      })
      assert.throws(() => publishIndex(lock, base, next), /flush denied/)
      const state = classifyIndexes(lock)
      const visible = initial === 0 || failure === 2
      assert.deepEqual(state.current.index, visible ? next : base)
      assert.equal(state.uncertain, true)
      assert.equal(state.cleanable, false)
      assert.throws(() => lock.close(), /pending/)
      assert.throws(() => lockGame(game, f.dir), {code: 'EBUSY'})
      assert.throws(() => stageGeneration(lock, capture(9)), /pending/)
      assert.throws(() => publishIndex(lock, base, next), /Pending/)
      assert.throws(() => retryPublication(lock), /flush denied/)
      assert.deepEqual(readGeneration(lock, ref).payloads, capture(initial + 1).payloads)
      hook.mock.restore()
      next.histories.length = 0
      const retried = t.mock.method(fs, 'fsyncSync')
      assert.deepEqual(retryPublication(lock), expected)
      assert.ok(retried.mock.callCount() > 0)
      retried.mock.restore()
      const confirmed = classifyIndexes(lock)
      assert.equal(confirmed.uncertain, false)
      assert.equal(confirmed.cleanable, true)
      assert.deepEqual(confirmed.current.index, expected)
      if (initial) assert.deepEqual(confirmed.previous.index, base)
    })
  })
}

test('a changed payload after visible rename prevents retry confirmation', t => {
  const f = storageFixture(t)
  const lock = lockGame(game, f.dir)
  try {
    const {base, ref, next} = prepare(lock, 1)
    const sync = fs.fsyncSync
    const stub = t.mock.method(fs, 'fsyncSync', fd => {
      if (fs.fstatSync(fd).isDirectory()) throw Error('sync failed')
      sync(fd)
    })
    assert.throws(() => publishIndex(lock, base, next), /sync failed/)
    stub.mock.restore()
    writeFileSync(join(lock.dir, 'generations', ref.id, 'state.bin'), capture(7).payloads.state)
    assert.throws(() => retryPublication(lock), /payload/)
    assert.equal(classifyIndexes(lock).cleanable, false)
    assert.throws(() => lock.close(), /pending/)
  } finally { lock.close({abandon: true}) }
})

test('classify both indexes independently before journal recovery with no writes on loss', t => {
  const f = storageFixture(t)
  withGame(f, lock => {
    const first = save(lock, 1)
    save(lock, 2)
    const current = join(lock.dir, 'game.json')
    const prior = join(lock.dir, 'game.previous.json')
    fs.unlinkSync(current)
    let state = classifyIndexes(lock)
    assert.equal(state.current.status, 'missing')
    assert.deepEqual(state.previous.index, first)
    assert.equal(state.usable, true)
    assert.equal(state.cleanable, false)
    writeFileSync(current, 'bad', {mode: 0o600})
    writeFileSync(prior, 'bad')
    writeFileSync(join(lock.dir, 'transition.json'), 'bad')
    const before = snapshot(lock.dir)
    state = classifyIndexes(lock)
    assert.equal(state.journal, true)
    assert.equal(state.current.status, 'invalid')
    assert.equal(state.previous.status, 'invalid')
    assert.equal(state.readOnly, true)
    assert.equal(state.cleanable, false)
    assert.throws(() => initializeIndex(lock))
    assert.deepEqual(snapshot(lock.dir), before)
  })
})

test('a failed file flush leaves existing indexes untouched until retry', t => {
  const f = storageFixture(t)
  withGame(f, lock => {
    save(lock, 1)
    const {base, next} = prepare(lock, 2)
    const before = snapshot(lock.dir)
    const hook = t.mock.method(fs, 'fsyncSync', () => { throw Error('disk full') })
    assert.throws(() => publishIndex(lock, base, next), /disk full/)
    hook.mock.restore()
    assert.deepEqual(snapshot(lock.dir), before)
    assert.deepEqual(retryPublication(lock), next)
  })
})
