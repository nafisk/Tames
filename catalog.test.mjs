import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {storageFixture} from './fixtures/storage.mjs'
import {libraryEntry, readCatalog, updateCatalog} from './library/catalog.mjs'
import {lockGame} from './storage/lock.mjs'

const game = letter => ({system: 'gba', digest: letter.repeat(64)})
const entry = letter => libraryEntry(game(letter), '/fixtures/' + letter + '.gba', 1)

async function catalogFixture(t) {
  const f = storageFixture(t)
  await updateCatalog(f.dir, catalog => { catalog.entries.push(entry('a'), entry('b')) })
  return f
}

function paired(dir) {
  assert.deepEqual(fs.readFileSync(join(dir, 'library.json')), fs.readFileSync(join(dir, 'library.backup.json')))
  assert.ok(!fs.existsSync(join(dir, 'catalog.pending.json')))
}

test('a killed catalog change finishes completely or keeps the prior revision on two restarts', async t => {
  // Stage, primary, mirror. Eight barriers include the stable marker and
  // final directory sync. Both replacements and journal removal can tear.
  for (const [operation, count] of [['writeFileSync', 3], ['fsyncSync', 8], ['renameSync', 2], ['unlinkSync', 1]]) {
    for (let occurrence = 1; occurrence <= count; occurrence++) {
      for (const when of ['before', 'after']) {
        const f = await catalogFixture(t)
        const worker = f.writer({scenario: 'catalog', text: 'a-hide', operation, occurrence, when})
        assert.equal((await worker.next()).occurrence, occurrence)
        assert.equal((await worker.kill()).signal, 'SIGKILL')
        const staged = !(['writeFileSync', 'fsyncSync'].includes(operation) && occurrence === 1)
        for (let restart = 0; restart < 2; restart++) {
          const catalog = await readCatalog(f.dir)
          assert.equal(catalog.revision, staged ? 2 : 1)
          assert.equal(catalog.entries[0].hidden, staged)
          assert.equal(catalog.entries[1].hidden, false)
          paired(f.dir)
        }
      }
    }
  }
})

test('first creation also survives loss of the writer before and after the catalog marker', async t => {
  for (let occurrence = 1; occurrence <= 9; ++occurrence) {
    const f = storageFixture(t)
    const writer = f.writer({scenario: 'catalog', text: 'create', operation: 'fsyncSync', occurrence})
    assert.equal((await writer.next()).occurrence, occurrence)
    await writer.kill()
    for (let pass = 0; pass < 2; pass++) {
      const result = await readCatalog(f.dir)
      assert.equal(result.revision, occurrence === 1 ? 0 : 1)
      assert.deepEqual(result.entries, occurrence === 1 ? [] : [entry('a')])
      if (occurrence !== 1) paired(f.dir)
    }
  }
})

test('complete a pending hide before checking the revision of a competing edit', async t => {
  const f = await catalogFixture(t)
  const worker = f.writer({scenario: 'catalog', text: 'a-hide', operation: 'renameSync', when: 'after'})
  await worker.next()
  await worker.kill()
  assert.notDeepEqual(fs.readFileSync(join(f.dir, 'library.json')),
    fs.readFileSync(join(f.dir, 'library.backup.json')))
  let called = false
  await assert.rejects(updateCatalog(f.dir, () => { called = true }, {expectedRevision: 1}), {code: 'ESTALE'})
  assert.equal(called, false)
  paired(f.dir)
  const next = await updateCatalog(f.dir, data => { data.entries[1].favorite = true })
  assert.equal(next.revision, 3)
  assert.equal(next.entries[0].hidden, true)
  assert.equal(next.entries[1].favorite, true)
})

test('distinct processes merge changes while a game is held elsewhere', async t => {
  const f = await catalogFixture(t)
  const gameLock = lockGame(game('a'), f.dir)
  try {
    const a = f.writer({scenario: 'catalog', text: 'a', operation: 'renameSync'})
    assert.equal((await a.next()).operation, 'renameSync')
    const b = f.writer({scenario: 'catalog', text: 'b', operation: 'renameSync'})
    a.resume()
    assert.deepEqual(await a.next(), {saved: true})
    assert.equal((await b.next()).operation, 'renameSync')
    b.resume()
    assert.deepEqual(await b.next(), {saved: true})
    await Promise.all([a.done, b.done])
    const current = await readCatalog(f.dir)
    assert.equal(current.revision, 3)
    assert.deepEqual(current.entries.map(item => item.favorite), [true, true])
    paired(f.dir)
  } finally { gameLock.close() }
})

test('no success after a failed durability barrier, including after removal', async t => {
  for (const occurrence of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const f = await catalogFixture(t)
    const worker = f.writer({scenario: 'catalog', text: 'a-hide', operation: 'fsyncSync',
      occurrence, error: 'EIO'})
    assert.deepEqual(await worker.next(), {saved: false, code: 'EIO'})
    await worker.done
    assert.equal((await readCatalog(f.dir)).entries[0].hidden, occurrence > 1)
    paired(f.dir)
  }
})

test('never overwrite a corrupt, redirected or missing catalog with a new empty one', async t => {
  for (const fault of ['corrupt', 'redirect', 'lost', 'pending', 'lost-lock']) {
    const f = await catalogFixture(t)
    const path = name => join(f.dir, name)
    if (fault === 'corrupt') fs.writeFileSync(path('library.json'), '{}')
    if (fault === 'lost-lock') fs.unlinkSync(path('catalog.lock'))
    if (fault === 'pending') fs.writeFileSync(path('catalog.pending.json'), '{}', {mode: 0o600})
    if (fault === 'redirect' || fault === 'lost') {
      fs.unlinkSync(path('library.json'))
      if (fault === 'lost') fs.unlinkSync(path('library.backup.json'))
      else fs.symlinkSync(path('library.backup.json'), path('library.json'))
    }
    const before = f.snapshot()
    await assert.rejects(readCatalog(f.dir), {code: 'ECATALOG'})
    await assert.rejects(updateCatalog(f.dir, () => {}), {code: 'ECATALOG'})
    assert.deepEqual(f.snapshot(), before)
  }
})

test('malformed changes and stale revisions cannot advance either copy', async t => {
  const f = await catalogFixture(t)
  const before = f.snapshot()
  for (const edit of [data => { data.entries.push(entry('a')) },
    data => { data.entries[0].path = '../relative' }, data => { data.entries[0].favorite = 1 },
    data => { data.nextOrder = 0 }, data => { data.entries[0].game.digest = 'x' },
    data => { data.entries[1].activity = {order: 5, playedAt: 1} }, async () => {}]) {
    await assert.rejects(updateCatalog(f.dir, edit))
  }
  assert.deepEqual(f.snapshot(), before)
})
