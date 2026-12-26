import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {storageFixture} from '../fixtures/storage.mjs'
import {libraryEntry, readCatalog, updateCatalog} from '../../src/data/library/catalog.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {hideGame} from '../../src/data/library/activity.mjs'
import {reserveLaunch, finishLaunch, reservePath, repairLibrary, rebuildRecents} from '../../src/data/launch.mjs'
import {capture} from '../fixtures/records.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from '../../src/data/storage/index.mjs'
import {stageGeneration} from '../../src/data/storage/generation.mjs'
import {libraryStatus} from '../../src/data/library/repair.mjs'
import {loadPreview} from '../../src/data/preview.mjs'
import {readGba} from '../../src/systems/identity.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {mgba, nativeBuild} from '../../src/systems/mgba/mgba.mjs'
import {captureMoment} from '../../src/runtime/snapshot.mjs'

const game = letter => ({system: 'gba', digest: letter.repeat(64)})
const entry = letter => libraryEntry(game(letter), '/fixtures/' + letter + '.gba', 1)

test('library and storage have no import path to each other, including repair and workers', () => {
  const data = new URL('../../src/data/', import.meta.url)
  function reachable(roots) {
    const seen = new Set()
    function visit(url) {
      if (seen.has(url.href)) return
      seen.add(url.href)
      const source = fs.readFileSync(url, 'utf8')
      const edge = /\b(?:from\s*|import\s*(?:\(\s*)?|new\s+URL\s*\(\s*)['"](\.[^'"]+\.mjs)['"]/g
      for (const [, path] of source.matchAll(edge)) visit(new URL(path, url))
    }
    for (const root of roots) visit(new URL(root, data))
    return seen
  }
  for (const [store, forbidden] of [['library', 'storage'], ['storage', 'library']]) {
    const files = fs.readdirSync(new URL(store, data), {recursive:true})
      .filter(name => name.endsWith('.mjs')).map(name => store + '/' + name)
    const seen = reachable(files)
    assert.ok(seen.has(new URL(store === 'library' ? 'library/repair.mjs' : 'storage/worker.mjs', data).href))
    assert.deepEqual([...seen].filter(url => url.startsWith(new URL(forbidden + '/', data).href)), [])
  }
  const worker = reachable(['../runtime/checkpoints.mjs'])
  for (const path of ['worker-entry.mjs', 'storage/worker.mjs', 'launch.mjs', 'library/activity.mjs'])
    assert.ok(worker.has(new URL(path, data).href), path)
})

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

function launch(letter, time = 100) {
  return {presented: true, path: '/new/' + letter + '.gba', playedAt: time,
    initial: {...capture(), game: game(letter)}}
}

test('delayed 10 cannot reclaim a cleared target after 11 is hidden, even with 12 outstanding', async t => {
  const {dir} = await catalogFixture(t)
  await updateCatalog(dir, data => { data.nextOrder = 10 })
  const a = lockGame(game('a'), dir), b = lockGame(game('b'), dir)
  try {
    const slow = await reserveLaunch(a)
    const fast = await reserveLaunch(b)
    assert.deepEqual([slow.order, fast.order], [10, 11])
    assert.equal((await readCatalog(dir)).target, null)
    assert.equal((await finishLaunch(b, fast, launch('b'))).status, 'target')
    assert.equal((await readCatalog(dir)).target.order, 11)
    const inFlight = await reserveLaunch(b)
    const hidden = await hideGame(dir, game('b'))
    assert.equal(hidden.cleared, 12)
    assert.equal(hidden.target, null)
    assert.equal((await finishLaunch(a, slow, launch('a'))).status, 'recorded')
    assert.equal((await finishLaunch(b, inFlight, launch('b'))).status, 'stale')
    const catalog = await readCatalog(dir)
    assert.equal(catalog.target, null)
    assert.ok(catalog.entries[1].hidden)
    assert.deepEqual((await rebuildRecents(dir)).items, [{key: slow.key, order: 10}])
    assert.equal((await readCatalog(dir)).target, null)
    assert.equal(initializeIndex(a).activity.order, 10)
    assert.equal(initializeIndex(b).activity.order, 12)
    await assert.rejects(reserveLaunch(b), {code: 'EHIDDEN'})
    const next = await reserveLaunch(a)
    assert.equal(next.order, 13)
    assert.equal((await finishLaunch(a, next, launch('a', 5))).status, 'target')
    assert.deepEqual((await readCatalog(dir)).target, {key: next.key, order: 13})
    await assert.rejects(finishLaunch(a, next, launch('a')), /consumed/)
  } finally { a.close(); b.close() }
})

test('failed presentations and demos never publish paths or progress', async t => {
  const f = storageFixture(t)
  const before = f.snapshot()
  const demo = await reserveLaunch(null, {demo: true})
  assert.equal((await finishLaunch(null, demo, launch('a'))).status, 'demo')
  assert.deepEqual(f.snapshot(), before)
  const lock = lockGame(game('a'), f.dir)
  try {
    const ticket = await reserveLaunch(lock, {direct: true})
    const result = await finishLaunch(lock, ticket, {...launch('a'), presented: false})
    assert.equal(result.status, 'cancelled')
    assert.deepEqual(fs.readdirSync(lock.dir), ['session.lock'])
    const catalog = await readCatalog(f.dir)
    assert.deepEqual(catalog.entries, [])
    assert.equal(catalog.target, null)
    const direct = await reserveLaunch(lock, {direct: true})
    await finishLaunch(lock, direct, launch('a'))
    const row = (await readCatalog(f.dir)).entries[0]
    assert.equal(row.path, '/new/a.gba')
    assert.equal(row.activity.order, direct.order)
    assert.equal(initializeIndex(lock).histories.length, 1)
  } finally { lock.close() }
})

test('only explicit opens may unhide, and neither old reservations nor saves reorder play', async t => {
  const {dir} = await catalogFixture(t)
  const a = lockGame(game('a'), dir), b = lockGame(game('b'), dir)
  try {
    const first = await reserveLaunch(a)
    const second = await reserveLaunch(b)
    await finishLaunch(b, second, launch('b', 10))
    await finishLaunch(a, first, launch('a', 2000))
    const base = initializeIndex(a)
    const later = stageGeneration(a, capture(2), base.histories[0].current.id)
    publishIndex(a, base, checkpointIndex(base, capture().build, later))
    assert.equal((await readCatalog(dir)).target.order, second.order)
    const beforeHide = await reserveLaunch(a, {direct: true})
    await hideGame(dir, game('a'))
    assert.equal((await finishLaunch(a, beforeHide, launch('a'))).status, 'stale')
    assert.ok((await readCatalog(dir)).entries[0].hidden)
    const visible = await reserveLaunch(a, {direct: true})
    assert.equal((await finishLaunch(a, visible, launch('a'))).status, 'target')
    const catalog = await readCatalog(dir)
    assert.equal(catalog.entries[0].hidden, false)
    assert.equal(catalog.target.order, visible.order)
    assert.equal(initializeIndex(a).histories[0].current.id, later.id)
  } finally { a.close(); b.close() }
})

test('a library failure after a real open preserves the committed game and original mirror', async t => {
  const {dir} = await catalogFixture(t)
  const a = lockGame(game('a'), dir)
  try {
    const ticket = await reserveLaunch(a)
    const mirror = join(dir, 'library.backup.json')
    const before = fs.readFileSync(mirror)
    fs.writeFileSync(join(dir, 'library.json'), 'bad')
    const result = await finishLaunch(a, ticket, launch('a'))
    assert.equal(result.status, 'library-failed')
    assert.equal(result.durable, true)
    await assert.rejects(finishLaunch(a, ticket, launch('a')), /consumed/)
    assert.deepEqual(fs.readFileSync(mirror), before)
    const index = initializeIndex(a)
    assert.equal(index.activity.order, ticket.order)
    assert.equal(index.revision, 1)
    assert.equal(index.histories.length, 1)
  } finally { a.close() }
})

function pathFixture(t) {
  const f = storageFixture(t)
  const path = join(f.root, 'B game.gba')
  fs.writeFileSync(path, testRom())
  const file = readGba(path)
  // Install the same private marker as a completed migration. Ownership
  // scanning is exercised separately in the isolated legacy suite.
  const {digest} = file.identity
  const barrier = join(f.dir, digest + '.json.pid')
  fs.mkdirSync(barrier, {mode: 0o700})
  fs.writeFileSync(join(barrier, 'format.json'), JSON.stringify({format: 'tames', version: 1, digest}),
    {mode: 0o600})
  return {...f, file}
}

test('the isolated preview verifies a saved frame without reserving a launch or changing files', async t => {
  const {dir, file, snapshot} = pathFixture(t)
  const lock = lockGame(file.identity, dir)
  try {
    const ticket = await reserveLaunch(lock, {direct:true})
    const initial = {...capture(), game:file.identity}
    await finishLaunch(lock, ticket, {path:file.location, playedAt:10, initial, presented:true})
    const row = (await readCatalog(dir)).entries[0]
    const request = {root:dir, row, available:true, build:initial.build}
    const before = snapshot()
    const {action, frame} = await loadPreview(request, AbortSignal.timeout(5000))
    assert.equal(action, 'Resume')
    assert.deepEqual(Buffer.from(frame.pixels.buffer, frame.pixels.byteOffset, frame.pixels.byteLength),
      initial.payloads.frame)
    assert.deepEqual(snapshot(), before)
  } finally { lock.close() }
})

for (const fault of ['corrupt', 'read-only']) {
  test('direct path during ' + fault + ' catalog keeps hidden A private and B playable', async t => {
    const {dir, file} = pathFixture(t)
    await updateCatalog(dir, data => { data.entries.push(entry('a'), libraryEntry(file.identity, file.location, 1)) })
    const hidden = await hideGame(dir, game('a'))
    const lock = lockGame(file.identity, dir)
    const primary = join(dir, 'library.json')
    try {
      if (fault === 'corrupt') fs.writeFileSync(primary, 'damaged library')
      else fs.chmodSync(dir, 0o500)
      const status = await libraryStatus(dir)
      assert.equal(status.status, 'repair')
      assert.deepEqual(status.entries, [])
      assert.equal(status.target, null)
      const ticket = await reservePath(lock, file, nativeBuild())
      assert.ok(ticket.unlisted)
      assert.equal(ticket.order, undefined)
      const player = mgba.open(file.rom)
      try {
        for (let i = 0; i < 12; i++) player.step()
        const first = captureMoment(player, {frameNumber: 12, activeMs: 200, capturedAt: 1000})
        const outcome = await finishLaunch(lock, ticket, {path: file.location, presented: true, initial: first})
        assert.equal(outcome.status, 'unlisted')
        const base = initializeIndex(lock)
        const ref = stageGeneration(lock, first)
        publishIndex(lock, base, checkpointIndex(base, first.build, ref))
        assert.equal(initializeIndex(lock).activity, null)
      } finally { player.close() }
      assert.equal((await libraryStatus(dir)).target, null)
      if (fault === 'read-only') fs.chmodSync(dir, 0o700)
      const after = await repairLibrary(dir)
      assert.equal(after.status, 'ready')
      assert.deepEqual(after.entries.map(row => row.game), [file.identity])
      assert.equal(after.target, null)
      assert.deepEqual(await readCatalog(dir), hidden)
      if (fault === 'corrupt') {
        const backup = fs.readdirSync(dir).find(path => path.startsWith('library.json.damaged-'))
        assert.equal(fs.readFileSync(join(dir, backup), 'utf8'), 'damaged library')
      }
      paired(dir)
    } finally { fs.chmodSync(dir, 0o700); lock.close() }
  })
}

test('neither a raw game folder nor stale recents can revive unknown visibility', async t => {
  const f = await catalogFixture(t)
  await hideGame(f.dir, game('a'))
  fs.writeFileSync(join(f.dir, 'recents.json'), JSON.stringify([entry('a')]))
  fs.mkdirSync(join(f.dir, 'games'))
  for (const name of ['library.json', 'library.backup.json']) fs.unlinkSync(join(f.dir, name))
  const before = f.snapshot()
  const readdir = fs.readdirSync
  const scan = t.mock.method(fs, 'readdirSync', () => { throw Error('Unexpected folder scan') })
  try {
    await assert.rejects(repairLibrary(f.dir), {code: 'ECATALOG'})
    await assert.rejects(rebuildRecents(f.dir), {code: 'ECATALOG'})
    const state = await libraryStatus(f.dir)
    assert.deepEqual(state.entries, [])
    assert.equal(state.target, null)
    assert.equal(scan.mock.callCount(), 0)
  } finally { scan.mock.restore() }
  assert.equal(fs.readdirSync, readdir)
  assert.deepEqual(f.snapshot(), before)
})

test('a verified pending hide takes precedence over a mirror showing the old game', async t => {
  const f = await catalogFixture(t)
  const writer = f.writer({scenario: 'catalog', text: 'a-hide', operation: 'renameSync'})
  await writer.next()
  await writer.kill()
  fs.writeFileSync(join(f.dir, 'library.json'), 'broken')
  const result = await repairLibrary(f.dir)
  assert.deepEqual(result.entries.map(row => row.game), [game('b')])
  assert.equal((await readCatalog(f.dir)).revision, 2)
  paired(f.dir)
})

test('direct recovery still requires the correct bytes, game lock and completed migration', async t => {
  const {dir, file} = pathFixture(t)
  const lock = lockGame(file.identity, dir)
  try {
    const wrong = Buffer.from(file.rom)
    wrong[1000] ^= 1
    await assert.rejects(reservePath(lock, {...file, rom: wrong}, nativeBuild()), {code: 'EIDENTITY'})
    fs.writeFileSync(join(dir, file.identity.digest + '.srm'), 'only copy')
    await assert.rejects(reservePath(lock, file, nativeBuild()), {code: 'ERECOVERY'})
    lock.close()
    await assert.rejects(reservePath(lock, file, nativeBuild()), /closed/)
  } finally { lock.close() }
})

test('rebuilding history skips damaged activity, keeps the target and advances beyond known orders', async t => {
  const {dir} = await catalogFixture(t)
  const a = lockGame(game('a'), dir), b = lockGame(game('b'), dir)
  try {
    await finishLaunch(b, await reserveLaunch(b), launch('b'))
    const launched = await reserveLaunch(a)
    await finishLaunch(a, launched, launch('a'))
    await hideGame(dir, game('b'))
    const base = initializeIndex(b)
    publishIndex(b, base, {...base, revision: base.revision + 1, activity: {...base.activity, order: 99}})
    assert.deepEqual((await rebuildRecents(dir)).items, [{key: launched.key, order: launched.order}])
    assert.equal((await readCatalog(dir)).nextOrder, 100)
    fs.writeFileSync(join(a.dir, 'game.json'), 'invalid')
    assert.deepEqual((await rebuildRecents(dir)).items, [])
    assert.deepEqual((await readCatalog(dir)).target, {key: launched.key, order: launched.order})
    fs.unlinkSync(join(dir, 'recents.json'))
    fs.symlinkSync(join(dir, 'library.json'), join(dir, 'recents.json'))
    await assert.rejects(rebuildRecents(dir), {code: 'ECATALOG'})
    assert.equal((await libraryStatus(dir)).entries.length, 1)
  } finally { a.close(); b.close() }
})

test('a pending edit preserves every original when the other copy cannot be reconciled', async t => {
  for (const fault of ['damaged', 'missing', 'diverged', 'first']) {
    const f = fault === 'first' ? storageFixture(t) : await catalogFixture(t)
    const writer = f.writer({scenario: 'catalog', text: fault === 'first' ? 'create' : 'a-hide',
      operation: 'fsyncSync', occurrence: 2})
    assert.equal((await writer.next()).occurrence, 2)
    await writer.kill()
    const backup = join(f.dir, 'library.backup.json')
    if (fault === 'missing') fs.unlinkSync(backup)
    else if (fault === 'diverged') {
      const other = storageFixture(t)
      await updateCatalog(other.dir, data => { data.entries.push(entry('c')) })
      fs.copyFileSync(join(other.dir, 'library.json'), backup)
    } else fs.writeFileSync(backup, 'broken', {mode: 0o600})
    const before = f.snapshot()
    await assert.rejects(readCatalog(f.dir), {code: 'ECATALOG'})
    assert.deepEqual(f.snapshot(), before)
    await assert.rejects(updateCatalog(f.dir, () => {}), {code: 'ECATALOG'})
    assert.deepEqual(f.snapshot(), before)
  }
})
