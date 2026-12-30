import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {crc32} from 'node:zlib'
import {snapshot, storageFixture} from '../fixtures/storage.mjs'
import {handheld} from '../fixtures/handhelds.mjs'
import {randomUUID} from 'node:crypto'
import {consoleSorts, convertCatalogV1ToV2, decodeCatalogV1, decodeCatalogV2, emptyCatalogV2,
  encodeCatalogV1, encodeCatalogV2, libraryEntryV2, nextOrdinal, validateCatalogV2} from '../../src/data/library/catalog-records.mjs'
import {editCatalogV2, gameKey, guardedCatalogV2, libraryEntry, peekCatalog, peekCatalogV2, readCatalog,
  readCatalogV2, repairCatalog, repairCatalogV2, retiredContent, updateCatalog, updateCatalogV2} from '../../src/data/library/catalog.mjs'
import {browse, consoleQuery, rememberConsoleView, rememberLastPlayableSystem, resolveId,
  resolveLastPlayableSystem, saveConsoleView} from '../../src/data/library/query.mjs'
import {captureManagedProof, copyManagedRom, verifyManagedOwnership} from '../../src/data/library/managed.mjs'
import {checksum, fingerprintId} from '../../src/contracts/records.mjs'
import {systemProfile} from '../../src/systems/profile.mjs'
import {createRegistry, gbaDescriptor, systemDescriptor} from '../../src/systems/registry.mjs'
import {gb, gbc} from '../../src/systems/gb-profile.mjs'
import {candidateBuild, expectedBuild, gbBuild} from '../../src/systems/mgba/compat.mjs'
import {validatePosition} from '../../src/systems/mgba/state.mjs'
import {expectedSystems} from '../../scripts/verify-release.mjs'
import {lockGame, lockGuard} from '../../src/data/lock.mjs'
import {hashPrivateFile} from '../../src/data/files.mjs'
import {openWriter} from '../../src/data/upgrade/replay.mjs'
import {finishTargetV2, hideGame, recordActivityV2, removeGameV2, reserveOrderV2} from '../../src/data/library/activity.mjs'
import {reserveLaunch, finishLaunch, reservePath, repairActivityV2, repairLibrary, rebuildRecents} from '../../src/data/launch.mjs'
import {capture, fixturePosition, savedMoment} from '../fixtures/records.mjs'
import {preferenceFiles, storePreferencesV2} from '../../src/data/preferences.mjs'
import {recordOpenV2} from '../../src/data/storage/activity.mjs'
import {positionReader} from '../../src/data/storage/read.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from '../../src/data/storage/index.mjs'
import {stageGeneration} from '../../src/data/storage/generation.mjs'
import {libraryStatus} from '../../src/data/library/repair.mjs'
import {loadPreview, previewServiceV2} from '../../src/data/preview.mjs'
import {readGba} from '../../src/systems/identity.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {mgba, nativeBuild} from '../fixtures/mgba.mjs'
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

function multiConsoleRegistry() {
  const gbc = systemProfile({
    id: 'gbc',
    model: 'gbc',
    name: 'Game Boy Color',
    extension: '.gbc',
    minBytes: 192,
    maxBytes: 8 * 1024 * 1024,
    firmware: 'none',
    probe(filePath) {
      const rom = fs.readFileSync(filePath)
      return {location: filePath, rom, identity: {system: 'gbc', digest: checksum(rom)}}
    },
    validate(rom) {
      if (rom.length < 192) throw RangeError('Short GBC ROM')
    },
    fps: 8388608 / 140448,
    width: 160,
    height: 144,
    aspect: 10 / 9,
    sampleRate: 131072,
    channels: 2,
    clock: 'optional',
    memory: ['none', 'mbc1', 'mbc3', 'mbc5'],
    bindings: {
      up: 'up', down: 'down', left: 'left', right: 'right',
      a: 'z', b: 'x', start: 'return', select: 'backspace'
    }
  })
  const gbcDescriptor = systemDescriptor({
    profile: gbc,
    model: 'gbc',
    factory: 'mgba-gbc',
    bridge: 'gb-bridge.dylib',
    builds: [expectedBuild],
    clockFormat: 'cartridge-v1',
    memorySizes: {none: [0], mbc1: [8192, 32768], mbc3: [32768], mbc5: [8192, 32768, 131072]}
  })
  return createRegistry([gbaDescriptor, gbcDescriptor])
}

function gbaRom(variant = 0) {
  const rom = testRom()
  rom[30000] = variant
  return rom
}

function gbaIdentity(rom) {
  return {system: 'gba', digest: checksum(rom)}
}

async function targetFixture(t, nextOrder = 10) {
  const root = fs.realpathSync(storageFixture(t).dir)
  fs.chmodSync(root, 0o700)
  const lease = await openWriter(root)
  t.after(() => lease.close())
  const games = ['a', 'b', 'c'].map(game)
  const {sessions} = lease.claim({games})
  const path = identity => '/fixtures/' + identity.digest + '.gba'
  await editCatalogV2(lease, catalog => {
    catalog.nextOrder = nextOrder
    catalog.entries = games.map((identity, i) =>
      libraryEntryV2(identity, path(identity), catalog.revision + 1, {ordinal: i + 1}))
  })
  return {
    lease, catalog: () => peekCatalogV2(root),
    reserve(letter) {
      const identity = game(letter)
      return reserveOrderV2(lease, sessions.get(gameKey(identity)), {path: path(identity), direct: false})
    },
    publish: ticket => recordActivityV2(lease, sessions.get(ticket.key), ticket, 100),
    finish: (ticket, destination) => finishTargetV2(lease, sessions.get(ticket.key), ticket, destination)
  }
}

test('Home on A10 suppresses late order 9 but admits the already reserved B11', async t => {
  const f = await targetFixture(t, 9)
  const slow = await f.reserve('c')
  const a = await f.reserve('a')
  await f.publish(a)
  const b = await f.reserve('b')
  assert.deepEqual(f.catalog().target, {key: a.key, order: 10})
  await f.finish(a, 'home')
  assert.equal(f.catalog().cleared, 10)
  assert.equal(f.catalog().target, null)
  await f.finish(a, 'detach')
  assert.equal(f.catalog().target, null)
  await f.publish(slow)
  assert.equal(f.catalog().entries.find(row => gameKey(row.game) === slow.key).activity.order, 9)
  assert.equal(f.catalog().target, null)
  await f.publish(b)
  assert.deepEqual(f.catalog().target, {key: b.key, order: 11})
})

for (const newer of ['a', 'b']) {
  test('late Home and detach from A10 preserve ' + newer.toUpperCase() + '11', async t => {
    const f = await targetFixture(t)
    const a = await f.reserve('a')
    await f.publish(a)
    const next = await f.reserve(newer)
    await f.publish(next)
    for (const destination of ['home', 'detach']) {
      await f.finish(a, destination)
      const {target, cleared, nextOrder} = f.catalog()
      assert.deepEqual(target, {key: next.key, order: 11})
      assert.equal(cleared, 0)
      assert.equal(nextOrder, 12)
    }
  })
}

test('detach keeps or restores the original target without recording another play', async t => {
  const f = await targetFixture(t)
  const a = await f.reserve('a')
  await f.publish(a)
  const before = f.catalog()
  for (const missing of [false, true]) {
    if (missing) await editCatalogV2(f.lease, catalog => { catalog.target = null })
    await f.finish(a, 'detach')
    const after = f.catalog()
    assert.deepEqual(after.target, {key: a.key, order: 10})
    assert.equal(after.nextOrder, 11)
    assert.deepEqual(after.entries, before.entries)
  }
})

test('detach waiting for the catalog guard rechecks visibility after hide and re-add', async t => {
  const f = await targetFixture(t)
  const a = await f.reserve('a')
  await f.publish(a)
  await editCatalogV2(f.lease, catalog => { catalog.target = null })
  const guard = lockGuard(f.lease, 'catalog')
  const pending = f.finish(a, 'detach')
  try {
    assert.equal(await Promise.race([pending.then(() => 'finished'), nextTurn('waiting')]), 'waiting')
    for (const hidden of [true, false]) guardedCatalogV2(guard, catalog => {
      catalog.entries[0].hidden = hidden
      catalog.entries[0].visibility = catalog.revision + 1
    })
  } finally { guard.close() }
  await pending
  assert.equal(f.catalog().target, null)
  assert.equal(f.catalog().nextOrder, 11)
})

test('v2 catalog envelope round-trips all fields across revisions and keeps v1 format unchanged', async t => {
  const f = storageFixture(t)
  const registry = multiConsoleRegistry()
  assert.deepEqual(peekCatalogV2(f.dir, {registry}), emptyCatalogV2())
  assert.deepEqual(fs.readdirSync(f.dir), [])
  assert.deepEqual(await readCatalogV2(f.dir, {registry}), emptyCatalogV2())

  const romA = gbaRom(1)
  const gameA = gbaIdentity(romA)
  const managedPath = copyManagedRom(f.dir, gameA, romA)
  const proofA = captureManagedProof(f.dir, gameA, managedPath, {registry})
  const gameB = {system: 'gbc', digest: 'b'.repeat(64)}
  const keyA = gameKey(gameA)
  const keyB = gameKey(gameB)
  const importOpA = randomUUID()
  const importOpB = '0123456789abcdef0123456789abcdef'

  const rev1 = await updateCatalogV2(f.dir, data => {
    data.nextOrder = 5
    data.cleared = 1
    data.lastPlayableSystem = 'gbc'
    data.entries.push(
      libraryEntryV2(gameA, managedPath, data.revision + 1, {
        ordinal: nextOrdinal(data),
        title: 'Moss Harbor',
        favorite: true,
        addedAt: 1700000001000,
        importId: importOpA,
        managedCopy: proofA,
        activity: {order: 2, playedAt: 1700000002000}
      })
    )
    data.entries.push(
      libraryEntryV2(gameB, '/external/Night.gbc', data.revision + 1, {
        ordinal: nextOrdinal(data),
        title: 'Night Freight',
        addedAt: null,
        importId: importOpB,
        managedCopy: null,
        activity: {order: 4, playedAt: 1700000004000}
      })
    )
    data.target = {key: keyA, order: 2}
    data.views = {
      gba: {sort: 'recently-added', selectedKey: keyA, scroll: 3},
      gbc: {sort: 'alphabetical', selectedKey: keyB, scroll: 0}
    }
  }, {registry})

  assert.equal(rev1.version, 2)
  assert.equal(rev1.revision, 1)
  assert.equal(rev1.parent, null)
  assert.equal(rev1.nextOrder, 5)
  assert.equal(rev1.cleared, 1)
  assert.deepEqual(rev1.target, {key: keyA, order: 2})
  assert.equal(rev1.lastPlayableSystem, 'gbc')
  assert.equal(rev1.entries[0].importId, importOpA)
  assert.equal(rev1.entries[0].ordinal, 1)
  assert.equal(rev1.entries[0].addedAt, 1700000001000)
  assert.deepEqual(rev1.entries[0].managedCopy, proofA)
  assert.equal(rev1.entries[1].importId, importOpB)
  assert.equal(rev1.entries[1].ordinal, 2)
  assert.equal(rev1.entries[1].addedAt, null)
  assert.deepEqual(rev1.views, {
    gba: {sort: 'recently-added', selectedKey: keyA, scroll: 3},
    gbc: {sort: 'alphabetical', selectedKey: keyB, scroll: 0}
  })
  paired(f.dir)
  const rev1Bytes = fs.readFileSync(join(f.dir, 'library.json'))
  assert.deepEqual(decodeCatalogV2(rev1Bytes, {registry}), rev1)
  assert.deepEqual(peekCatalogV2(f.dir, {registry}), rev1)
  assert.deepEqual(await readCatalogV2(f.dir, {registry}), rev1)

  // No-op update leaves revision unchanged.
  assert.deepEqual(await updateCatalogV2(f.dir, () => false, {registry}), rev1)

  // Retire the import operation ID in revision 2 while retaining persistent ownership proof.
  const gameC = {system: 'gba', digest: 'c'.repeat(64)}
  const rev2 = await updateCatalogV2(f.dir, data => {
    data.entries[0].importId = null
    data.entries[1].importId = null
    data.cleared = 2
    data.target = {key: keyB, order: 4}
    data.entries.push(libraryEntryV2(gameC, '/external/Third.gba', data.revision + 1, {
      ordinal: nextOrdinal(data),
      title: 'Third Light',
      addedAt: 1700000005000
    }))
  }, {expectedRevision: 1, registry})

  assert.equal(rev2.revision, 2)
  assert.equal(rev2.parent, checksum(rev1Bytes))
  assert.equal(rev2.entries[0].importId, null)
  assert.deepEqual(rev2.entries[0].managedCopy, proofA)
  assert.equal(rev2.entries[2].visibility, 2)
  assert.equal(rev2.entries[2].ordinal, 3)
  assert.deepEqual(peekCatalogV2(f.dir, {registry}), rev2)
  assert.deepEqual(await readCatalogV2(f.dir, {registry}), rev2)
  paired(f.dir)

  await assert.rejects(
    updateCatalogV2(f.dir, () => {}, {expectedRevision: 1, registry}),
    {code: 'ESTALE'}
  )

  // Installed v1 readers/writers must reject v2 envelopes without touching the copy.
  const v2Snapshot = f.snapshot()
  assert.throws(() => peekCatalog(f.dir), {code: 'ECATALOG'})
  await assert.rejects(readCatalog(f.dir), {code: 'ECATALOG'})
  await assert.rejects(updateCatalog(f.dir, () => {}), {code: 'ECATALOG'})
  await assert.rejects(repairCatalog(f.dir), {code: 'ECATALOG'})
  assert.deepEqual(f.snapshot(), v2Snapshot)

  // Installed v1 format remains version 1 and v2 readers reject v1 copies unchanged.
  const v1Dir = await catalogFixture(t)
  const v1Record = peekCatalog(v1Dir.dir)
  assert.equal(v1Record.version, 1)
  const v1Snapshot = v1Dir.snapshot()
  assert.throws(() => peekCatalogV2(v1Dir.dir), {code: 'ECATALOG'})
  await assert.rejects(readCatalogV2(v1Dir.dir), {code: 'ECATALOG'})
  await assert.rejects(updateCatalogV2(v1Dir.dir, () => {}), {code: 'ECATALOG'})
  await assert.rejects(repairCatalogV2(v1Dir.dir), {code: 'ECATALOG'})
  assert.deepEqual(v1Dir.snapshot(), v1Snapshot)
})

test('v1 to v2 conversion preserves metadata, compatible views and never fabricates ownership proof', async t => {
  const f = storageFixture(t)
  const romA = gbaRom(2)
  const gameA = gbaIdentity(romA)
  const managedPath = copyManagedRom(f.dir, gameA, romA)
  const gameB = game('b')
  const gameC = game('c')
  const keyA = gameKey(gameA)
  const keyB = gameKey(gameB)

  await updateCatalog(f.dir, data => {
    const a = libraryEntry(gameA, managedPath, data.revision + 1)
    a.title = 'Moss Harbor'
    a.favorite = true
    a.activity = {order: 8, playedAt: 1700000000000}
    a.legacy = {checkpoint: '3'.repeat(64), battery: '4'.repeat(64), status: 'registered', revision: 5}
    const b = libraryEntry(gameB, '/external/Hidden.gba', data.revision + 1)
    b.title = 'Hidden Tide'
    b.activity = {order: 4, playedAt: 1699999000000}
    data.entries.push(a, b)
    data.nextOrder = 9
    data.cleared = 2
    data.target = {key: keyA, order: 8}
    data.legacyPointer = {hash: '1'.repeat(64), disposition: 'demo', demoDigest: '2'.repeat(64)}
    data.views = {
      library: {selected: keyA, scroll: 7},
      favorites: {selected: keyA, scroll: 1},
      alphabetical: {selected: keyB, scroll: 2}
    }
  })
  const v1 = await updateCatalog(f.dir, data => {
    data.entries[1].hidden = true
    data.entries[1].visibility = data.revision + 1
    const c = libraryEntry(gameC, null, data.revision + 1)
    c.legacy = {checkpoint: null, battery: '5'.repeat(64), status: 'locate', revision: 0}
    data.entries.push(c)
  })

  const v1Bytes = encodeCatalogV1(v1)
  assert.deepEqual(decodeCatalogV1(v1Bytes), v1)
  const v2 = convertCatalogV1ToV2(v1)

  assert.equal(v2.version, 2)
  assert.equal(v2.revision, v1.revision + 1)
  assert.equal(v2.parent, checksum(v1Bytes))
  assert.equal(v2.nextOrder, 9)
  assert.equal(v2.cleared, 2)
  assert.deepEqual(v2.target, {key: keyA, order: 8})
  assert.equal(v2.lastPlayableSystem, 'gba')
  assert.deepEqual(v2.legacyPointer, v1.legacyPointer)
  assert.deepEqual(v2.views, {gba: {sort: 'last-played', selectedKey: keyA, scroll: 7}})

  assert.equal(v2.entries.length, 3)
  assert.deepEqual(v2.entries.map(row => row.ordinal), [1, 2, 3])
  assert.deepEqual(v2.entries.map(row => row.addedAt), [null, null, null])
  assert.deepEqual(v2.entries.map(row => row.importId), [null, null, null])
  assert.deepEqual(v2.entries.map(row => row.managedCopy), [null, null, null])
  assert.equal(v2.entries[0].favorite, true)
  assert.deepEqual(v2.entries[0].legacy, v1.entries[0].legacy)
  assert.equal(v2.entries[0].visibility, 1)
  assert.equal(v2.entries[1].hidden, true)
  assert.equal(v2.entries[1].visibility, 2)
  assert.equal(v2.entries[2].path, null)
  assert.deepEqual(v2.entries[2].legacy, v1.entries[2].legacy)

  assert.deepEqual(decodeCatalogV2(encodeCatalogV2(v2)), v2)

  // Legacy materialized copy in roms/gba lacks persistent ownership proof.
  assert.deepEqual(verifyManagedOwnership(f.dir, v2.entries[0]), {
    kind: 'legacy',
    verified: false,
    reason: 'unproven'
  })

  // Compatible alphabetical-only v1 view preserves alphabetical sort.
  const alphaV1 = structuredClone(v1)
  alphaV1.views = {alphabetical: {selected: keyA, scroll: 4}}
  const alphaV2 = convertCatalogV1ToV2(alphaV1)
  assert.deepEqual(alphaV2.views, {gba: {sort: 'alphabetical', selectedKey: keyA, scroll: 4}})

  // Empty v1 record converts cleanly to empty v2 record.
  assert.deepEqual(convertCatalogV1ToV2(peekCatalog(join(f.root, 'missing-empty'))), emptyCatalogV2())
})

test('v2 catalog rejects unknown formats, corrupt envelopes and conflicting mirrors', async t => {
  const f = storageFixture(t)
  const gameA = game('a')
  const gameB = game('b')
  const rev1 = await updateCatalogV2(f.dir, data => {
    data.entries.push(libraryEntryV2(gameA, '/external/a.gba', data.revision + 1, {ordinal: 1}))
  })
  const rev1Bytes = fs.readFileSync(join(f.dir, 'library.json'))
  const rev2 = await updateCatalogV2(f.dir, data => {
    data.entries.push(libraryEntryV2(gameB, '/external/b.gba', data.revision + 1, {ordinal: 2}))
  })
  const rev2Bytes = fs.readFileSync(join(f.dir, 'library.json'))
  assert.equal(rev1.revision, 1)
  assert.equal(rev2.revision, 2)

  // Unknown versions and malformed envelopes are rejected by decodeCatalogV2.
  for (const badVersion of [0, 1, 3, 99, '2', null]) {
    const mutated = {...rev1, version: badVersion}
    const raw = Buffer.from(JSON.stringify({record: mutated, checksum: checksum(JSON.stringify(mutated))}))
    assert.throws(() => decodeCatalogV2(raw), {code: 'ECATALOG'})
  }
  assert.throws(() => decodeCatalogV2('not-a-buffer'), {code: 'ECATALOG'})
  assert.throws(() => decodeCatalogV2(Buffer.alloc((16 << 20) + 1)), {code: 'ECATALOG'})
  assert.throws(() => decodeCatalogV2(Buffer.from(JSON.stringify({record: rev1, checksum: checksum(JSON.stringify(rev1)), extra: 1}))), {code: 'ECATALOG'})
  assert.throws(() => decodeCatalogV2(Buffer.from(JSON.stringify({record: rev1, checksum: checksum(JSON.stringify(rev1))}, null, 2))), {code: 'ECATALOG'})
  const dupKeyRaw = rev1Bytes.toString('utf8').replace('"version":2', '"version":2,"version":2')
  assert.throws(() => decodeCatalogV2(Buffer.from(dupKeyRaw)), {code: 'ECATALOG'})
  const flipped = Buffer.from(rev1Bytes)
  flipped[flipped.length - 5] ^= 1
  assert.throws(() => decodeCatalogV2(flipped), {code: 'ECATALOG'})

  // Build diverged rev2, v1 and unknown v3 payloads for mirror-conflict tests.
  const otherDir = storageFixture(t)
  await updateCatalogV2(otherDir.dir, data => {
    data.entries.push(libraryEntryV2(game('c'), '/external/c.gba', data.revision + 1, {ordinal: 1}))
  })
  await updateCatalogV2(otherDir.dir, data => {
    data.entries.push(libraryEntryV2(game('d'), '/external/d.gba', data.revision + 1, {ordinal: 2}))
  })
  const divergedRev2Bytes = fs.readFileSync(join(otherDir.dir, 'library.json'))

  const v1Source = await catalogFixture(t)
  const v1Bytes = fs.readFileSync(join(v1Source.dir, 'library.json'))
  const unknownV3 = {...rev2, version: 3}
  const v3Bytes = Buffer.from(JSON.stringify({record: unknownV3, checksum: checksum(JSON.stringify(unknownV3))}))

  const conflicts = [
    ['rev2-vs-rev1', rev2Bytes, rev1Bytes],
    ['diverged-same-rev', rev2Bytes, divergedRev2Bytes],
    ['v1-primary-v2-mirror', v1Bytes, rev2Bytes],
    ['v2-primary-v1-mirror', rev2Bytes, v1Bytes],
    ['v3-primary-v2-mirror', v3Bytes, rev2Bytes],
    ['foreign-header', JSON.stringify({version:3, games:[]}), rev2Bytes],
    ['lone-primary-corrupt-mirror', rev2Bytes, 'corrupt-mirror']
  ]

  for (const [label, primary, mirror] of conflicts) {
    fs.writeFileSync(join(f.dir, 'library.json'), primary)
    fs.writeFileSync(join(f.dir, 'library.backup.json'), mirror)
    const before = f.snapshot()
    await assert.rejects(repairCatalog(f.dir), {code:'ECATALOG'}, label + ' v1 repair')
    assert.throws(() => peekCatalogV2(f.dir), {code: 'ECATALOG'}, label + ' peek')
    await assert.rejects(readCatalogV2(f.dir), {code: 'ECATALOG'}, label + ' read')
    await assert.rejects(updateCatalogV2(f.dir, () => {}), {code: 'ECATALOG'}, label + ' update')
    await assert.rejects(repairCatalogV2(f.dir), {code: 'ECATALOG'}, label + ' repair')
    assert.deepEqual(f.snapshot(), before, label + ' preserved')
  }

  for (const foreign of [v1Bytes,v3Bytes]) {
    fs.writeFileSync(join(f.dir,'library.json'),rev1Bytes)
    fs.writeFileSync(join(f.dir,'library.backup.json'),rev1Bytes)
    fs.writeFileSync(join(f.dir,'catalog.pending.json'),foreign,{mode:0o600})
    const before = f.snapshot()
    await assert.rejects(readCatalogV2(f.dir),{code:'ECATALOG'})
    await assert.rejects(repairCatalogV2(f.dir),{code:'ECATALOG'})
    assert.deepEqual(f.snapshot(),before)
  }

  // Valid pending with diverged mirror must be rejected without mutating files.
  fs.writeFileSync(join(f.dir, 'library.json'), rev1Bytes, {mode: 0o600})
  fs.writeFileSync(join(f.dir, 'library.backup.json'), divergedRev2Bytes, {mode: 0o600})
  fs.writeFileSync(join(f.dir, 'catalog.pending.json'), rev2Bytes, {mode: 0o600})
  const pendingConflict = f.snapshot()
  assert.throws(() => peekCatalogV2(f.dir), {code: 'ECATALOG'})
  await assert.rejects(readCatalogV2(f.dir), {code: 'ECATALOG'})
  assert.deepEqual(f.snapshot(), pendingConflict)

  // Valid pending over matching parent mirrors replays on readCatalogV2, never on peekCatalogV2.
  fs.writeFileSync(join(f.dir, 'library.backup.json'), rev1Bytes, {mode: 0o600})
  assert.throws(() => peekCatalogV2(f.dir), {code: 'ECATALOG'})
  assert.ok(fs.existsSync(join(f.dir, 'catalog.pending.json')))
  const replayed = await readCatalogV2(f.dir)
  assert.deepEqual(replayed, rev2)
  paired(f.dir)

  // Bit-rot in primary with intact v2 mirror is rejected by read/peek and fixed by repairCatalogV2.
  fs.writeFileSync(join(f.dir, 'library.json'), 'broken-primary', {mode: 0o600})
  assert.throws(() => peekCatalogV2(f.dir), {code: 'ECATALOG'})
  await assert.rejects(readCatalogV2(f.dir), {code: 'ECATALOG'})
  const repaired = await repairCatalogV2(f.dir)
  assert.deepEqual(repaired, rev2)
  paired(f.dir)
  const savedDamage = fs.readdirSync(f.dir).find(name => name.startsWith('library.json.damaged-'))
  assert.equal(fs.readFileSync(join(f.dir, savedDamage), 'utf8'), 'broken-primary')

  // Changing just one byte of the version leaves the original v2 checksum.
  const flippedVersion = Buffer.from(rev2Bytes.toString().replace('"version":2','"version":3'))
  fs.writeFileSync(join(f.dir,'library.json'),flippedVersion)
  await assert.rejects(readCatalogV2(f.dir),{code:'ECATALOG'})
  assert.deepEqual(await repairCatalogV2(f.dir),rev2)
  const damaged = fs.readdirSync(f.dir).filter(name => name.startsWith('library.json.damaged-'))
  assert.ok(damaged.some(name => fs.readFileSync(join(f.dir,name)).equals(flippedVersion)))

  // Read-only 0400 catalog.lock stays peekable; 0644, missing lock and lost copies fail closed.
  const lockPath = join(f.dir, 'catalog.lock')
  const marker = fs.readFileSync(lockPath)
  fs.truncateSync(lockPath)
  const incomplete = f.snapshot()
  assert.throws(() => peekCatalogV2(f.dir), {code:'ECATALOG'})
  await assert.rejects(readCatalogV2(f.dir), {code:'ECATALOG'})
  await assert.rejects(updateCatalogV2(f.dir,() => {}), {code:'ECATALOG'})
  await assert.rejects(repairCatalogV2(f.dir), {code:'ECATALOG'})
  assert.deepEqual(f.snapshot(),incomplete)
  fs.writeFileSync(join(f.dir,'library.json'),rev1Bytes)
  fs.writeFileSync(join(f.dir,'library.backup.json'),rev1Bytes)
  fs.writeFileSync(join(f.dir,'catalog.pending.json'),rev2Bytes,{mode:0o600})
  const late = f.snapshot()
  await assert.rejects(readCatalogV2(f.dir),{code:'ECATALOG'})
  await assert.rejects(repairCatalogV2(f.dir),{code:'ECATALOG'})
  assert.deepEqual(f.snapshot(),late)
  fs.writeFileSync(lockPath,marker)
  assert.deepEqual(await readCatalogV2(f.dir),rev2)
  fs.chmodSync(lockPath, 0o400)
  assert.deepEqual(peekCatalogV2(f.dir), rev2)
  fs.chmodSync(lockPath, 0o644)
  assert.throws(() => peekCatalogV2(f.dir), {code: 'ECATALOG'})
  fs.chmodSync(lockPath, 0o600)
  const savedLock = join(f.root, 'saved-catalog.lock')
  fs.renameSync(lockPath, savedLock)
  assert.throws(() => peekCatalogV2(f.dir), {code: 'ECATALOG'})
  await assert.rejects(readCatalogV2(f.dir), {code: 'ECATALOG'})
  fs.renameSync(savedLock, lockPath)
  fs.unlinkSync(join(f.dir, 'library.json'))
  fs.unlinkSync(join(f.dir, 'library.backup.json'))
  assert.throws(() => peekCatalogV2(f.dir), {code: 'ECATALOG'})
  await assert.rejects(readCatalogV2(f.dir), {code: 'ECATALOG'})
})

test('v2 catalog rejects malformed values across every envelope, entry, proof and view field', async t => {
  const f = storageFixture(t)
  const registry = multiConsoleRegistry()
  const romA = gbaRom(3)
  const gameA = gbaIdentity(romA)
  const managedPath = copyManagedRom(f.dir, gameA, romA)
  const proofA = captureManagedProof(f.dir, gameA, managedPath, {registry})
  const gameB = {system: 'gbc', digest: 'b'.repeat(64)}
  const keyA = gameKey(gameA)
  const keyB = gameKey(gameB)

  const base = await updateCatalogV2(f.dir, data => {
    data.nextOrder = 4
    data.cleared = 1
    data.lastPlayableSystem = 'gba'
    data.entries.push(
      libraryEntryV2(gameA, managedPath, data.revision + 1, {
        ordinal: 1,
        title: 'Valid One',
        addedAt: 1700000000000,
        importId: randomUUID(),
        managedCopy: proofA,
        activity: {order: 2, playedAt: 1700000001000}
      }),
      libraryEntryV2(gameB, '/external/b.gbc', data.revision + 1, {
        ordinal: 2,
        title: 'Valid Two',
        activity: {order: 3, playedAt: 1700000002000}
      })
    )
    data.target = {key: keyA, order: 2}
    data.views = {gba: {sort: 'last-played', selectedKey: keyA, scroll: 0}}
  }, {registry})

  const before = f.snapshot()
  const options = {registry, expectedRevision: base.revision}
  assert.deepEqual(validateCatalogV2(structuredClone(base), options), base)
  assert.deepEqual(await updateCatalogV2(f.dir, () => false, options), base)
  const missing = 'gba/' + 'f'.repeat(64)
  const gbcManaged = join(fs.realpathSync(f.dir), 'roms', 'gbc', gameB.digest + '.gbc')
  const badEdits = {
    'old version': data => data.version = 1,
    'future version': data => data.version = 3,
    'extra field': data => data.extra = true,
    'zero next order': data => data.nextOrder = 0,
    'cleared at next order': data => data.cleared = 4,
    'negative cleared order': data => data.cleared = -1,
    'empty system': data => data.lastPlayableSystem = '',
    'uppercase system': data => data.lastPlayableSystem = 'GBA',
    'system path traversal': data => data.lastPlayableSystem = '../gba',
    'reserved system': data => data.lastPlayableSystem = 'library',
    'missing target': data => data.target.key = missing,
    'hidden target': data => data.entries[0].hidden = true,
    'cleared target': data => data.cleared = 2,
    'target activity mismatch': data => data.target.order = 3,
    'duplicate game': data => data.entries.push(libraryEntryV2(gameB, '/other.gbc', 1, {ordinal: 3})),
    'bad digest': data => data.entries[1].game.digest = 'bad',
    'null path': data => data.entries[1].path = null,
    'relative path': data => data.entries[1].path = '../relative.gbc',
    'empty title': data => data.entries[0].title = '',
    'NUL in title': data => data.entries[0].title = 'bad\0title',
    'numeric favorite': data => data.entries[0].favorite = 1,
    'string hidden': data => data.entries[1].hidden = 'no',
    'zero visibility': data => data.entries[0].visibility = 0,
    'future visibility': data => data.entries[0].visibility = 99,
    'zero ordinal': data => data.entries[0].ordinal = 0,
    'fractional ordinal': data => data.entries[0].ordinal = 1.5,
    'duplicate ordinal': data => data.entries[1].ordinal = 1,
    'negative timestamp': data => data.entries[0].addedAt = -1,
    'timestamp overflow': data => data.entries[0].addedAt = 8640000000000001,
    'string timestamp': data => data.entries[0].addedAt = '2026-01-01',
    'duplicate import ID': data => data.entries[1].importId = data.entries[0].importId,
    'empty import ID': data => data.entries[0].importId = '',
    'malformed import ID': data => data.entries[0].importId = 'not-a-valid-op-id',
    'uppercase import ID': data => data.entries[0].importId = '0123456789ABCDEF0123456789ABCDEF',
    'duplicate activity order': data => data.entries[1].activity.order = 2,
    'unreserved activity order': data => data.entries[1].activity.order = 4,
    'extra proof field': data => data.entries[0].managedCopy.extra = 1,
    'mismatched proof path': data => data.entries[0].managedCopy.path = '/other' + managedPath,
    'mismatched entry path': data => data.entries[0].path = '/external/a.gba',
    'external managed file': ({entries: [a]}) => a.path = a.managedCopy.path = '/external/a.gba',
    'unnormalized managed path': ({entries: [a]}) =>
      a.path = a.managedCopy.path = '/private/var/root/roms/gba/../gba/' + gameA.digest + '.gba',
    'wrong managed extension': ({entries: [a]}) => a.path = a.managedCopy.path = managedPath.slice(0, -4) + '.gbc',
    'negative owner': data => data.entries[0].managedCopy.owner = -1,
    'string owner': data => data.entries[0].managedCopy.owner = '501',
    'owner overflow': data => data.entries[0].managedCopy.owner = 0x100000000,
    'numeric device': data => data.entries[0].managedCopy.device = 16777233,
    'padded device': data => data.entries[0].managedCopy.device = '01',
    'device overflow': data => data.entries[0].managedCopy.device = '18446744073709551616',
    'zero inode': data => data.entries[0].managedCopy.inode = '0',
    'numeric inode': data => data.entries[0].managedCopy.inode = 12345,
    'padded inode': data => data.entries[0].managedCopy.inode = '0123',
    'mismatched proof digest': data => data.entries[0].managedCopy.digest = 'f'.repeat(64),
    'duplicate managed file identity': data => {
      data.entries[1].path = gbcManaged
      data.entries[1].managedCopy = {...proofA, path: gbcManaged, digest: gameB.digest}
    },
    'reserved view': data => data.views = {library: {...data.views.gba, selectedKey: null}},
    'legacy view fields': data => data.views.gba = {selected: keyA, scroll: 0},
    'unknown sort': data => data.views.gba.sort = 'recent',
    'selection from another system': data => data.views.gba.selectedKey = keyB,
    'missing selection': data => data.views.gba.selectedKey = missing,
    'negative scroll': data => data.views.gba.scroll = -1,
    'scroll overflow': data => data.views.gba.scroll = 50001,
    'legacy entry on GBC': data =>
      data.entries[1].legacy = {checkpoint: '1'.repeat(64), battery: null, status: 'registered', revision: 1},
    'demo digest on resumed pointer': data =>
      data.legacyPointer = {hash: '1'.repeat(64), disposition: 'resumed', demoDigest: '2'.repeat(64)}
  }

  for (const [name, edit] of Object.entries(badEdits)) {
    const invalid = structuredClone(base)
    edit(invalid)
    assert.throws(() => validateCatalogV2(invalid, options), {code: 'ECATALOG'}, name)
    await assert.rejects(updateCatalogV2(f.dir, data => { Object.assign(data, invalid) }, options),
      {code: 'ECATALOG'}, name)
  }
  await assert.rejects(updateCatalogV2(f.dir, async () => {}, options), TypeError)
  assert.deepEqual(f.snapshot(), before)
  paired(f.dir)
  assert.deepEqual(peekCatalogV2(f.dir, options), base)

  // The writer supplies revision and parent, so exercise these directly.
  for (const [name, change] of Object.entries({
    'zero revision': {revision: 0},
    'parent on first revision': {parent: 'a'.repeat(64)},
    'missing parent': {revision: 2, parent: null},
    'uppercase parent': {revision: 2, parent: 'A'.repeat(64)}
  })) {
    const invalid = {...base, ...change}
    assert.throws(() => validateCatalogV2(invalid, options), {code: 'ECATALOG'}, name)
  }
})

test('persistent managed copy ownership proof distinguishes path, owner, device, inode, digest, legacy and external files', async t => {
  const f = storageFixture(t)
  const rom = gbaRom(7)
  const romGame = gbaIdentity(rom)
  const managedPath = copyManagedRom(f.dir, romGame, rom)
  const proof = captureManagedProof(f.dir, romGame, managedPath)

  // Commit with importId, then retire importId in a second revision.
  await updateCatalogV2(f.dir, data => {
    data.entries.push(libraryEntryV2(romGame, managedPath, data.revision + 1, {
      ordinal: 1,
      title: 'Owned Copy',
      addedAt: 1700000000000,
      importId: randomUUID(),
      managedCopy: proof
    }))
  })
  const retired = await updateCatalogV2(f.dir, data => {
    data.entries[0].importId = null
  })
  const committed = retired.entries[0]
  assert.equal(committed.importId, null)
  assert.deepEqual(committed.managedCopy, proof)

  // Neither a directory alias nor a second path to the same inode proves ownership.
  const alias = join(f.root,'alias')
  fs.symlinkSync(f.dir,alias)
  assert.throws(() => captureManagedProof(alias,romGame,managedPath),{code:'EIDENTITY'})
  assert.equal(verifyManagedOwnership(alias,committed).verified,false)
  const oldEntry = {...committed, path:join(alias,'roms','gba',romGame.digest+'.gba'), managedCopy:null}
  assert.deepEqual(verifyManagedOwnership(f.dir,oldEntry),{kind:'legacy',verified:false,reason:'unproven'})

  // 1. Verified managed copy survives journal retirement.
  assert.deepEqual(verifyManagedOwnership(f.dir, committed), {
    kind: 'managed',
    verified: true,
    reason: 'verified',
    proof
  })

  // 2. Path mismatch (same relative ROM copied under a different root).
  const other = storageFixture(t)
  copyManagedRom(other.dir, romGame, rom)
  assert.deepEqual(verifyManagedOwnership(other.dir, committed), {
    kind: 'managed-mismatch',
    verified: false,
    reason: 'path'
  })

  // 3. Owner mismatch (recorded UID differs from current owner).
  const wrongOwner = {...committed, managedCopy: {...proof, owner: process.getuid() + 1}}
  assert.deepEqual(verifyManagedOwnership(f.dir, wrongOwner), {
    kind: 'managed-mismatch',
    verified: false,
    reason: 'owner'
  })

  // 4. Device mismatch (recorded device ID differs from filesystem device).
  const wrongDevice = {...committed, managedCopy: {...proof, device: (BigInt(proof.device) + 1n).toString()}}
  assert.deepEqual(verifyManagedOwnership(f.dir, wrongDevice), {
    kind: 'managed-mismatch',
    verified: false,
    reason: 'device'
  })

  // 5. Inode mismatch (byte-identical replacement on a new inode).
  const beforeStat = fs.lstatSync(managedPath, {bigint: true})
  const replacementTemp = join(fs.realpathSync(f.dir), 'roms', 'gba', '.replace-' + randomUUID() + '.gba')
  fs.writeFileSync(replacementTemp, rom, {mode: 0o600})
  fs.renameSync(replacementTemp, managedPath)
  const replacedStat = fs.lstatSync(managedPath, {bigint: true})
  assert.notEqual(replacedStat.ino, beforeStat.ino)
  assert.deepEqual(verifyManagedOwnership(f.dir, committed), {
    kind: 'managed-mismatch',
    verified: false,
    reason: 'inode'
  })

  // 6. Digest mismatch on the exact same inode (in-place byte change and in-place truncation).
  const freshProof = captureManagedProof(f.dir, romGame, managedPath)
  const freshEntry = {...committed, managedCopy: freshProof}
  assert.equal(verifyManagedOwnership(f.dir, freshEntry).verified, true)
  const modifiedRom = Buffer.from(rom)
  modifiedRom[30000] ^= 1
  const fd = fs.openSync(managedPath, 'r+')
  try {
    fs.writeSync(fd, modifiedRom, 0, modifiedRom.length, 0)
    fs.ftruncateSync(fd, modifiedRom.length)
  } finally { fs.closeSync(fd) }
  const afterModifyStat = fs.lstatSync(managedPath, {bigint: true})
  assert.equal(afterModifyStat.dev, replacedStat.dev)
  assert.equal(afterModifyStat.ino, replacedStat.ino)
  assert.deepEqual(verifyManagedOwnership(f.dir, freshEntry), {
    kind: 'managed-mismatch',
    verified: false,
    reason: 'digest'
  })
  assert.equal(verifyManagedOwnership(f.dir,freshEntry,{verifyDigest:false}).verified,false)
  assert.equal(verifyManagedOwnership(f.dir,{...freshEntry,managedCopy:false}).verified,false)
  const truncFd = fs.openSync(managedPath, 'r+')
  try { fs.ftruncateSync(truncFd, 16) }
  finally { fs.closeSync(truncFd) }
  assert.deepEqual(verifyManagedOwnership(f.dir, freshEntry), {
    kind: 'managed-mismatch',
    verified: false,
    reason: 'digest'
  })

  // Restore original bytes in place so freshProof matches again, then check unsafe and missing states.
  const restoreFd = fs.openSync(managedPath, 'r+')
  try {
    fs.writeSync(restoreFd, rom, 0, rom.length, 0)
    fs.ftruncateSync(restoreFd, rom.length)
  } finally { fs.closeSync(restoreFd) }
  assert.equal(verifyManagedOwnership(f.dir, freshEntry).verified, true)

  fs.chmodSync(managedPath, 0o644)
  assert.deepEqual(verifyManagedOwnership(f.dir, freshEntry), {
    kind: 'managed-mismatch',
    verified: false,
    reason: 'unsafe'
  })
  fs.chmodSync(managedPath, 0o600)

  const hardlink = join(f.root, 'linked.gba')
  fs.linkSync(managedPath, hardlink)
  assert.deepEqual(verifyManagedOwnership(f.dir,{...freshEntry,path:hardlink,managedCopy:null}),
    {kind:'legacy',verified:false,reason:'unproven'})
  assert.deepEqual(verifyManagedOwnership(f.dir, freshEntry), {
    kind: 'managed-mismatch',
    verified: false,
    reason: 'unsafe'
  })
  fs.unlinkSync(hardlink)

  // 7. Legacy unproven copy at the managed path (identical bytes, private perms, no committed proof).
  const legacyNoProof = {...committed, managedCopy: null}
  assert.deepEqual(verifyManagedOwnership(f.dir, legacyNoProof), {
    kind: 'legacy',
    verified: false,
    reason: 'unproven'
  })

  // 8. External file (identical bytes outside roms/, no committed proof).
  const externalPath = join(f.root, 'External.gba')
  fs.writeFileSync(externalPath, rom, {mode: 0o600})
  const externalEntry = {...committed, path: externalPath, managedCopy: null}
  assert.deepEqual(verifyManagedOwnership(f.dir, externalEntry), {
    kind: 'external',
    verified: false,
    reason: 'external'
  })
  assert.throws(() => captureManagedProof(f.dir, romGame, externalPath), {code: 'EIDENTITY'})

  // 9. Missing file, symlink replacement and locate-only entry (path === null).
  fs.unlinkSync(managedPath)
  assert.deepEqual(verifyManagedOwnership(f.dir, freshEntry), {
    kind: 'managed-mismatch',
    verified: false,
    reason: 'missing'
  })
  fs.symlinkSync(externalPath, managedPath)
  assert.deepEqual(verifyManagedOwnership(f.dir, freshEntry), {
    kind: 'managed-mismatch',
    verified: false,
    reason: 'unsafe'
  })
  const missingPathEntry = libraryEntryV2(romGame, null, 1, {
    ordinal: 2,
    legacy: {checkpoint: null, battery: '9'.repeat(64), status: 'locate', revision: 0}
  })
  assert.deepEqual(verifyManagedOwnership(f.dir, missingPathEntry), {
    kind: 'missing',
    verified: false,
    reason: 'missing-path'
  })
})

const retiredRegistry = createRegistry([gbaDescriptor, ...[gb, gbc].map(profile =>
  ({profile, status:'retired', builds:[gbBuild]}))])

test('retired content is discovered without visible rows or a current settings file', t => {
  const root = fs.realpathSync(storageFixture(t).dir)
  const catalog = emptyCatalogV2()
  const discover = () => retiredContent(catalog, {root, registry:retiredRegistry}).systems
  const digest = 'a'.repeat(64)
  assert.deepEqual(discover(), [])
  catalog.entries.push(libraryEntryV2({system:'gb',digest}, '/old/hidden.gb', 1, {ordinal:1,hidden:true}))
  assert.deepEqual(discover(), ['gb'])
  catalog.entries = []
  catalog.views.gbc = {sort:'alphabetical',selectedKey:null,scroll:0}
  assert.deepEqual(discover(), ['gbc'])
  catalog.views = {}
  storePreferencesV2(preferenceFiles(root,'config'), {systems:{gbc:{volume:45}}})
  assert.deepEqual(discover(), ['gbc'])
  fs.writeFileSync(join(root,'config.json'), 'broken')
  assert.deepEqual(discover(), ['gbc'])
  storePreferencesV2(preferenceFiles(root,'config'), {systems:{gba:{volume:25}}})
  assert.deepEqual(discover(), [])
  fs.mkdirSync(join(root,'games','gb',digest,'generations'), {recursive:true,mode:0o700})
  assert.deepEqual(discover(), ['gb'])
  fs.mkdirSync(join(root,'roms','gbc'), {recursive:true,mode:0o700})
  fs.writeFileSync(join(root,'roms','gbc',digest+'.gbc'), handheld({model:'dual'}), {mode:0o600})
  assert.deepEqual(discover(), ['gb','gbc'])
})

test('GBA progress preserves both retired identities, selections, proofs and saves on reopen', async t => {
  const root = fs.realpathSync(storageFixture(t).dir)
  fs.chmodSync(root, 0o700)
  const options = {registry:retiredRegistry}
  const rom = handheld({model:'dual',sound:'silent'})
  const games = [gb.identify(rom), gbc.identify(rom)]
  const gbaBytes = gbaRom(1)
  const active = gbaIdentity(gbaBytes)
  const path = join(root,'roms','gba',active.digest+'.gba')
  const first = await openWriter(root, {version:3})
  try {
    const {sessions} = first.claim({games})
    fs.writeFileSync(path, gbaBytes, {mode:0o600})
    const entries = [libraryEntryV2(active,path,1,{ordinal:1})]
    const views = {}
    for (const [i, game] of games.entries()) {
      const {system, digest} = game
      const key = gameKey(game)
      const dir = join(root,'roms',system)
      fs.mkdirSync(dir, {mode:0o700})
      const file = join(dir,digest+'.'+system)
      fs.writeFileSync(file, rom, {mode:0o600})
      const managedCopy = hashPrivateFile(file,rom.length)
      const activity = {order:i+1,playedAt:100+i}
      entries.push(libraryEntryV2(game,file,1,{ordinal:i+2,managedCopy,activity,importId:randomUUID(),
        title:'Dual cartridge',favorite:true}))
      views[system] = {sort:consoleSorts[i],selectedKey:key,scroll:i}
      const state = Buffer.alloc(0x11800)
      state.writeUInt32LE(0x00400003)
      state.writeUInt32LE(crc32(rom),4)
      state[8] = system === 'gb' ? 0 : 0x80
      const initial = {...capture(i+1),game,build:gbBuild,width:160,height:144,clock:'none',cartridge:'none',
        payloads:{state,frame:Buffer.alloc(160*144*4,255)}}
      const lock = sessions.get(key)
      recordOpenV2(lock,{key,order:activity.order,visibility:1},{path:file,playedAt:activity.playedAt,initial},
        {destination:fingerprintId(gbBuild),check:(_, {manifest,payloads}) => validatePosition(manifest,payloads)})
      assert.equal(fixturePosition(lock).manifest.frameNumber,i+1)
    }
    await editCatalogV2(first, data => {
      Object.assign(data, {entries,views,nextOrder:3,lastPlayableSystem:'gbc',target:{key:gameKey(games[1]),order:2}})
    })
  } finally { first.close() }

  const before = peekCatalogV2(root, options)
  const stores = () => games.map(game => snapshot(join(root,'games',gameKey(game))))
  const saved = stores()
  assert.equal(games[0].digest, games[1].digest)
  assert.deepEqual(retiredContent(before,options), {systems:['gb','gbc'],target:{...before.target,game:games[1]}})
  assert.equal(resolveLastPlayableSystem(before,options),'gba')
  assert.equal(before.lastPlayableSystem,'gbc')
  assert.equal(before.target.key,gameKey(games[1]))
  const page = browse(before,options)
  assert.deepEqual(page.systems,['gba'])
  assert.deepEqual(page.counts,{gba:1})
  assert.equal(page.showConsolePicker,false)
  assert.deepEqual(page.rows.map(row => row.game),[active])
  for (const search of ['gb:', 'gbc:', 'Dual cartridge'])
    assert.deepEqual(browse(before,{...options,search}).rows,[])
  for (const view of ['recent','favorites']) assert.deepEqual(browse(before,{...options,view}).rows,[])
  assert.equal(consoleQuery(before,'gba',options)().selectedKey,gameKey(active))
  assert.throws(() => consoleQuery(before,'gbc',options),{code:'EUNSUPPORTED'})
  assert.throws(() => resolveId(before,'gb:'+games[0].digest,options),{code:'ENOENT'})
  const preview = previewServiceV2(root,options)
  assert.equal(preview.tagFor(before.entries[1]),'unavailable')
  assert.deepEqual(preview.read(before.entries[1]),{action:'Unavailable'})

  const lease = await openWriter(root,{version:3})
  try {
    await assert.rejects(removeGameV2(lease,before.entries[1],options),{code:'EUNSUPPORTED'})
    await assert.rejects(editCatalogV2(lease, data => {
      data.entries = data.entries.filter(row => row.game.system === 'gba')
      data.views = {}
      data.target = null
    },options),{code:'ECATALOG'})
    const lock = lease.claim({games:[active]}).sessions.get(gameKey(active))
    await saveConsoleView(lease,'gba',{sort:'alphabetical',selectedKey:gameKey(active),scroll:0},options)
    const ticket = await reserveOrderV2(lease,lock,{...options,path,direct:false,fresh:true})
    assert.deepEqual(peekCatalogV2(root,options).target,before.target)
    const initial = {...savedMoment(candidateBuild,7),game:active}
    initial.payloads.state.writeUInt32LE(crc32(gbaBytes),8)
    initial.payloads.frame.fill(255)
    recordOpenV2(lock,ticket,{path,playedAt:300,initial},positionReader(candidateBuild))
    assert.equal((await recordActivityV2(lease,lock,ticket,300,options)).status,'target')
    assert.equal((await repairActivityV2(lease,lock,positionReader(candidateBuild),options)).status,'stale')
  } finally { lease.close() }

  const reopened = await openWriter(root,{version:3})
  try {
    const after = peekCatalogV2(root,options)
    paired(root)
    assert.deepEqual(after.target,{key:gameKey(active),order:3})
    assert.equal(after.lastPlayableSystem,'gba')
    assert.deepEqual(after.entries.slice(1),before.entries.slice(1))
    assert.deepEqual(stores(),saved)
    const lock = reopened.claim({games:[active]}).sessions.get(gameKey(active))
    assert.equal(fixturePosition(lock).manifest.frameNumber,7)
    for (const row of after.entries.slice(1)) {
      assert.deepEqual(after.views[row.game.system],before.views[row.game.system])
      assert.deepEqual(hashPrivateFile(row.path,rom.length),row.managedCopy)
    }
  } finally { reopened.close() }
})

test('per-console views persist independently without changing activity', async t => {
  const f = storageFixture(t)
  const registry = multiConsoleRegistry()
  const gbaExternal1 = game('a'), gbcGame = {system:'gbc',digest:'a'.repeat(64)}
  const initial = await updateCatalogV2(f.dir, data => {
    data.entries.push(libraryEntryV2(gbaExternal1,'/example/A.gba',1,{ordinal:1}),
      libraryEntryV2(gbcGame,'/example/A.gbc',1,{ordinal:2}))
  },{registry})
  assert.deepEqual(consoleSorts,['last-played','recently-added','alphabetical'])
  assert.equal(resolveLastPlayableSystem(initial,{registry}),'gba')
  const beforeActivity = initial.entries.map(row => row.activity)
  const afterGbaView = await rememberConsoleView(f.dir, 'gba', {
    sort: 'recently-added',
    selectedKey: gameKey(gbaExternal1),
    scroll: 1
  }, {registry})
  // Repeating identical view update is a no-op.
  const sameGbaView = await rememberConsoleView(f.dir, 'gba', {
    sort: 'recently-added',
    selectedKey: gameKey(gbaExternal1),
    scroll: 1
  }, {registry})
  assert.equal(sameGbaView.revision, afterGbaView.revision)

  await rememberConsoleView(f.dir, 'gbc', {
    sort: 'alphabetical',
    selectedKey: gameKey(gbcGame),
    scroll: 0
  }, {registry})
  const afterSystem = await rememberLastPlayableSystem(f.dir, 'gbc', {registry})
  const sameSystem = await rememberLastPlayableSystem(f.dir, 'gbc', {registry})
  assert.equal(sameSystem.revision, afterSystem.revision)

  const after = peekCatalogV2(f.dir, {registry})
  assert.deepEqual(after.entries.map(row => row.activity), beforeActivity)
  assert.equal(after.lastPlayableSystem, 'gbc')
  assert.equal(resolveLastPlayableSystem(after, {registry}), 'gbc')
  assert.equal(resolveLastPlayableSystem(after), expectedSystems.includes('gbc') ? 'gbc' : 'gba')
  assert.equal(resolveLastPlayableSystem({...after, lastPlayableSystem: 'nes'}), 'gba')

  assert.deepEqual(after.views.gba,{sort:'recently-added',selectedKey:gameKey(gbaExternal1),scroll:1})
  assert.deepEqual(after.views.gbc,{sort:'alphabetical',selectedKey:gameKey(gbcGame),scroll:0})
  // Reject disabled consoles and cross-console selections.
  await assert.rejects(rememberLastPlayableSystem(f.dir, 'snes', {registry}), {code: 'EUNSUPPORTED'})
  await assert.rejects(rememberLastPlayableSystem(f.dir, 'nes'), {code: 'EUNSUPPORTED'})
  if (expectedSystems.includes('gbc')) assert.deepEqual(await rememberLastPlayableSystem(f.dir, 'gbc'), after)
  else await assert.rejects(rememberLastPlayableSystem(f.dir, 'gbc'), {code: 'EUNSUPPORTED'})
  await assert.rejects(rememberConsoleView(f.dir, 'snes', {
    sort: 'last-played', selectedKey: null, scroll: 0
  }, {registry}), {code: 'EUNSUPPORTED'})
  await assert.rejects(rememberConsoleView(f.dir, 'gba', {
    sort: 'last-played', selectedKey: gameKey(gbcGame), scroll: 0
  }, {registry}), {code: 'ESTALE'})
  assert.deepEqual(peekCatalogV2(f.dir,{registry}),after)
})

if (process.platform === 'win32') test('Windows registered catalog and preferences', async () => {
  const {execFileSync} = await import('node:child_process')
  const {stageWindows,bootstrapHeader,launcherFlags} = await import('../../scripts/inputs.mjs')
  const {Stage:stage,UcrtBin:bin,SystemRoot} = process.env
  const pin = stageWindows(stage,process.env,process.execPath)
  const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  // Only the disposable controller can interleave a full commit between
  // reading both original names and reopening the first for confirmation.
  const service = join(stage,'src/data/files.mjs')
  const hook = 'export function readWindowsRecord(path, limit, {sync = false} = {}) {'
  fs.writeFileSync(service,fs.readFileSync(service,'utf8').replace(hook,hook+'\n  globalThis.beforeRead?.(path)'))
  fs.writeFileSync(join(stage,'terminal.mjs'),`
    import assert from 'node:assert/strict'
    import fs from 'node:fs'
    import {join} from 'node:path'
    import {openWindowsFile} from './src/systems/identity.mjs'
    import {createRegistry} from './src/systems/registry.mjs'
    import {gba} from './src/systems/profile.mjs'
    import {candidateBuild} from './src/systems/mgba/compat.mjs'
    import {openCurrentWriter} from './src/data/upgrade/replay.mjs'
    import {lockGuard} from './src/data/lock.mjs'
    import {publishWindowsFile,readWindowsRecord,writeNew} from './src/data/files.mjs'
    import {gameKey,guardedCatalogV2,peekCatalogV2,repairGuardedCatalogV2,writeRecents} from './src/data/library/catalog.mjs'
    import {switchPosition} from './src/data/launch.mjs'
    import {finishTargetV2,recordActivityV2,reserveOrderV2} from './src/data/library/activity.mjs'
    import {preferenceFiles,storePreferencesV2} from './src/data/preferences.mjs'
    import {openSettingsV2} from './src/data/settings-writer.mjs'
    await import('./src/systems/windows.mjs')
    const root = join(import.meta.dirname,'inputs','store')
    const registry = createRegistry([{profile:gba,factory:'fixture',bridge:null,builds:[candidateBuild]}])
    const games = ['a','b'].map(id => ({system:'gba',digest:id.repeat(64)}))
    const lease = await openCurrentWriter(root,{registry})
    const {sessions} = lease.claim({games})
    const path = join(root,'library.json')
    const read = file => readWindowsRecord(file,65536)
    const peek = () => peekCatalogV2(root,{registry})
    function substitute(guard,file) {
      const prior = read(file)
      const stage = join(root,'.substitute')
      writeNew(stage,prior.bytes)
      publishWindowsFile(guard,stage,file,prior.bytes,prior)
      assert.notEqual(read(file).info.ino,prior.info.ino)
    }
    if (process.argv[2] === 'write') {
      const lock = sessions.get(gameKey(games[0]))
      const prior = read(path), held = openWindowsFile(path,'read')
      const ticket = await reserveOrderV2(lease,lock,{registry,path:join(root,'a.gba'),direct:true})
      assert.deepEqual(held.read(Buffer.alloc(prior.bytes.length)),prior.bytes)
      assert.throws(() => held.check(),{code:'ESTALE'})
      held.close()
      assert.equal((await recordActivityV2(lease,lock,ticket,100,{registry})).status,'target')
      assert.deepEqual(peek().target,{key:ticket.key,order:ticket.order})
      const guard = lockGuard(lease,'catalog',true)
      const edit = change => guardedCatalogV2(guard,change,{registry})
      const before = peek()
      let reads = 0
      globalThis.beforeRead = file => {
        if (file !== path || ++reads !== 2) return
        delete globalThis.beforeRead
        edit(data => { data.entries[0].favorite = true })
      }
      assert.throws(peek,{code:'EBUSY'})
      assert.equal(reads,2)
      const after = peek()
      assert.equal(after.revision,before.revision+1)
      assert.equal(after.entries[0].favorite,true)
      assert.deepEqual(read(path).bytes,read(join(root,'library.backup.json')).bytes)
      assert.throws(() => edit(data => {
        substitute(guard,path)
        data.entries[0].favorite = false
      }),{code:'ESTALE'})
      assert.deepEqual(peek(),after)
      writeNew(join(root,'catalog.pending.json'),read(path).bytes)
      assert.throws(peek,{code:'EBUSY'})
      guard.close()
      assert.throws(peek,{code:'ECATALOG'})
      assert.deepEqual(await repairGuardedCatalogV2(lease,{registry}),after)
      assert.deepEqual(peek(),after)
      const link = join(import.meta.dirname,'inputs','redirect')
      const fresh = {system:'gba',digest:'c'.repeat(64)}
      assert.equal(switchPosition(root,fresh,registry,{}),'new')
      fs.symlinkSync(root,link,'junction')
      try { assert.equal(switchPosition(link,fresh,registry,{}),undefined) }
      finally { fs.unlinkSync(link) }
      const rows = [{key:ticket.key,order:ticket.order}]
      await writeRecents(lease,after.revision,rows)
      assert.equal((await finishTargetV2(lease,lock,ticket,'home',{registry})).status,'cleared')
      await writeRecents(lease,peek().revision,rows)
      assert.deepEqual(JSON.parse(read(join(root,'recents.json')).bytes).data.items,rows)
      assert.equal(peek().target,null)
    }
    for (const [i,game] of games.entries()) {
      const lock = sessions.get(gameKey(game))
      const settings = openSettingsV2({root,lease,lock,registry})
      const edit = (scope,value) => settings.command({op:'edit',scope,field:'volume',value})
      const volume = i ? 40 : 20
      if (process.argv[2] === 'write') {
        if (!i) await edit('user',80)
        await edit('game',30)
        await edit('game',volume)
        const stale = preferenceFiles(lock.dir,'settings')
        globalThis.beforeRead = file => {
          if (file !== stale.good.path) return
          delete globalThis.beforeRead
          const writer = lockGuard(lease,'settings',true)
          try { substitute(writer,stale.main.path) } finally { writer.close() }
        }
        assert.throws(() => preferenceFiles(lock.dir,'settings'),{code:'EBUSY'})
        assert.equal(globalThis.beforeRead,undefined)
        const guard = lockGuard(lease,'settings',true)
        assert.throws(() => preferenceFiles(lock.dir,'settings'),{code:'EBUSY'})
        assert.throws(() => storePreferencesV2(stale,{volume:90},() => guard.assertHeld(),guard),{code:'ESTALE'})
        guard.close()
      }
      const report = await settings.command({op:'reload'})
      assert.deepEqual(report.errors,[])
      assert.equal(report.choices.user.values.volume,80)
      assert.equal(report.actual.volume,volume)
      assert.equal(report.source.volume,'game')
      assert.deepEqual(report.lastGood,['user','game'])
      await settings.close()
    }
    assert.equal(peek().entries[0].activity.playedAt,100)
    assert.equal(peek().target,null)
    lease.close()
    console.log('Windows catalog passed',process.argv[2])
  `)
  const files = {}
  for (const name of fs.readdirSync(stage,{recursive:true})) {
    const id = name.replaceAll('\\','/')
    if (id !== 'tames.exe' && !/^(inputs|images)\//.test(id) && fs.statSync(join(stage,name)).isFile())
      files[id] = checksum(fs.readFileSync(join(stage,name)))
  }
  assert.equal(files['registration.json'],pin)
  fs.writeFileSync(join(cwd,'bootstrap.h'),bootstrapHeader(files),{flag:'wx'})
  execFileSync(join(bin,'gcc.exe'),launcherFlags,{cwd,timeout:30000,
    env:{...env,PATH:bin+';'+env.PATH,TMP:cwd,TEMP:cwd}})
  fs.copyFileSync(join(cwd,'tames.exe'),exe)
  for (const mode of ['write','restart']) {
    const output = execFileSync(exe,[mode],{cwd,env,timeout:30000,encoding:'utf8',stdio:'pipe'})
    assert.ok(output.includes('Windows catalog passed '+mode))
  }
})
