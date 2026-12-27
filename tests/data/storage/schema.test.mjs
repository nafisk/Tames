import assert from 'node:assert/strict'
import {test} from 'node:test'
import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {writerHistory} from '../../../scripts/history.mjs'
import {generationSnapshot, sealSnapshot, timedCapture, verifySnapshot} from '../../../src/contracts/snapshot.mjs'
import {game, build, capture, manifest, populatedIndex, savedMoment} from '../../fixtures/records.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'
import {deflateRawSync} from 'node:zlib'
import {recordOpenV2} from '../../../src/data/storage/activity.mjs'
import {describeGeneration, ownCapture, prepareGenerationV2, stageGeneration} from '../../../src/data/storage/generation.mjs'
import {activityForVisibility, checkpointIndex, convertIndexesV1, decodeIndexesV2, initializeIndex,
  launchActivityV2, ownedIndexesV2, publishIndexV2, retryPublication, verifyReferences}
  from '../../../src/data/storage/index.mjs'
import {decodeTransitionV2} from '../../../src/data/storage/transition.mjs'
import {decodePart, positionReader, readGeneration, verifyGeneration} from '../../../src/data/storage/read.mjs'
import {saveWriter} from '../../../src/data/storage/writer.mjs'
import {expectedBuild} from '../../../src/systems/mgba/compat.mjs'
import {decodeCheckpoint, maxStateBytes} from '../../../src/systems/mgba/state.mjs'
import {gbaDescriptor, prepareBoundary} from '../../../src/systems/registry.mjs'
import {lockGame, privateDirectory, publicationPending} from '../../../src/data/lock.mjs'
import {checkPayloadSize, checksum, filenames, fingerprintId, gbaSave, limits} from '../../../src/contracts/records.mjs'
import {decodeRecord, emptyIndex, emptyIndexV2, encodeRecord, indexV1Codec, indexV2Codec,
  readGenerationPart} from '../../../src/data/storage/schema.mjs'

// Give malformed records a correct checksum so validation has to reject
// their structure independently of accidental corruption.
function envelope(record) {
  return Buffer.from(JSON.stringify({record, checksum: checksum(JSON.stringify(record))}))
}

test('empty and populated indexes and manifests round trip only for the right game and record', () => {
  const noBattery = manifest()
  noBattery.cartridge = noBattery.clock = 'none'
  delete noBattery.payloads.battery
  delete noBattery.payloads.clock
  noBattery.payloads.state.stored = noBattery.payloads.state.decoded = 0x61000 + 32 + 16
  for (const value of [emptyIndex(game), populatedIndex(), manifest(), noBattery]) {
    const bytes = encodeRecord(value)
    const read = (data, target = game) => decodeRecord(data, value.kind, target, value.id)
    assert.deepEqual(read(bytes), value)
    assert.throws(() => read(bytes, {...game, digest: '0'.repeat(64)}))
    assert.throws(() => read(bytes, {...game, system: 'other'}))
    assert.throws(() => read(bytes.subarray(0, -1)))
    assert.throws(() => read(envelope({...value, version: 99})))
    assert.throws(() => read(envelope({...value, file: '../other'})))
    assert.throws(() => read(Buffer.alloc(limits[value.kind] + 1)), /size/)
    const bad = JSON.parse(bytes)
    bad.checksum = '0'.repeat(64)
    assert.throws(() => read(Buffer.from(JSON.stringify(bad))), /checksum/)
    assert.throws(() => read(Buffer.from(bytes.toString().replace('"version":1', '"version":2,"version":1'))))
  }
  assert.throws(() => decodeRecord(encodeRecord(manifest()), 'manifest', game, 'a'.repeat(32)))
})

test('decoded lengths, geometry, clock evidence and cartridge sizes are bounded before native restore', () => {
  for (const change of [
    m => m.width = 0, m => m.height = 161, m => m.width = 2 ** 40,
    m => m.frameNumber = Number.MAX_SAFE_INTEGER + 1, m => m.capturedAt = -1,
    m => m.parent = m.id, m => m.format = 'unknown', m => m.build.abi = 0,
    m => m.payloads.state.decoded = limits.state + 1,
    m => m.payloads.frame.decoded = m.payloads.frame.stored = 4,
    m => m.payloads.state.encoding = 'zip', m => m.payloads.state.hash = 'invalid',
    m => m.payloads.battery.stored = m.payloads.battery.decoded = 65537,
    m => delete m.payloads.clock, m => m.clock = 'none', m => m.cartridge = 'none',
    m => m.id = '../escape', m => m.payloads.frame.file = '/etc/passwd'
  ]) {
    const value = manifest()
    change(value)
    assert.throws(() => decodeRecord(envelope(value), 'manifest', game, value.id), /Invalid save/)
  }
  const reversed = Object.fromEntries(Object.entries(build).reverse())
  assert.equal(fingerprintId(build), fingerprintId(reversed))
  assert.notEqual(fingerprintId(build), fingerprintId({...build, patch: checksum('other')}))
})

test('index rejects conflicting references, unsafe names, unknown migration and excessive history', () => {
  for (const change of [
    i => i.histories.push(i.histories[0]), i => i.histories[0].previous = i.histories[0].current,
    i => i.histories[0].current.id = '../another-game', i => i.pins = Array(129).fill(i.undo),
    i => i.pins = [{...i.undo, hash: checksum('conflict')}], i => i.slots.push(null),
    i => i.slots[0].locked = 'yes', i => i.slots[0].name = '\x1b[2J',
    i => i.slots[0].name = '🐈'.repeat(33), i => i.activity.path = '../game.gba',
    i => i.migration.digest = '1'.repeat(64), i => i.migration.phase = 'unknown',
    i => i.migration.revision = 4, i => i.undo.id = '/tmp/state', i => i.revision = 0
  ]) {
    const value = populatedIndex()
    change(value)
    assert.throws(() => decodeRecord(envelope(value), 'index', game), /Invalid save/)
  }
})

function convertedIndex(source = {...populatedIndex(), revision: 1}) {
  const copies = convertIndexesV1(game, {current: encodeRecord(source)})
  return decodeIndexesV2(game, copies).current
}

function damagedChecksum(bytes) {
  const bad = JSON.parse(bytes)
  bad.checksum = '0'.repeat(64)
  return Buffer.from(JSON.stringify(bad))
}

test('v1 conversion preserves each checked copy independently and leaves the installed codec on v1', () => {
  const current = populatedIndex()
  current.slots[1] = {name: 'Bay', locked: true, ref: current.undo}
  const previous = structuredClone(current)
  previous.revision--
  previous.slots[0].name = 'Earlier'
  previous.slots[1] = null
  previous.histories[0].current = previous.undo
  previous.histories[0].previous = null
  const originals = {current: encodeRecord(current), previous: encodeRecord(previous)}
  const copies = convertIndexesV1(game, originals)
  const decoded = decodeIndexesV2(game, copies)
  for (const [key, old] of Object.entries({current, previous})) {
    const [{fingerprint, current: ref}] = old.histories
    assert.deepEqual(decoded[key], {...old, version: 2, slots: [...old.slots, null],
      preReset: null, automatic: {fingerprint, ref}, activity: {...old.activity, visibility: null}})
    assert.deepEqual(indexV1Codec.decode(originals[key], game), old)
    assert.deepEqual(indexV2Codec.encode(decoded[key]), copies[key])
    assert.throws(() => decodeRecord(copies[key], 'index', game), /version/)
    assert.throws(() => encodeRecord(decoded[key]), /version/)
    assert.throws(() => indexV2Codec.decode(originals[key], game), /version/)
    assert.throws(() => convertIndexesV1(game, {...originals, [key]: damagedChecksum(originals[key])}), /checksum/)
    assert.throws(() => decodeIndexesV2(game, {...copies, [key]: damagedChecksum(copies[key])}), /checksum/)
    assert.throws(() => decodeIndexesV2(game, {...copies, [key]: originals[key]}), /version/)
  }
  const same = convertIndexesV1(game, {current: originals.current, previous: originals.current})
  assert.deepEqual(same.current, same.previous)
  assert.throws(() => convertIndexesV1(game, {current: originals.current}), /pair/)
  assert.throws(() => convertIndexesV1(game, {...originals, previous: encodeRecord({...previous, revision: 3})}), /pair/)
  assert.throws(() => decodeIndexesV2(game, {current: copies.previous, previous: copies.current}), /pair/)
  assert.throws(() => decodeIndexesV2({...game, digest: checksum('other')}, copies), {code: 'EIDENTITY'})
})

test('only absent history is empty and conflicting v1 histories remain unresolved in either order', () => {
  const initial = convertedIndex(emptyIndex(game))
  assert.deepEqual(initial, emptyIndexV2(game))
  assert.equal(initial.automatic, 'empty')
  assert.deepEqual(initial.slots, [null, null, null, null])
  const manual = {...emptyIndex(game), revision: 1, slots: populatedIndex().slots, undo: populatedIndex().undo}
  assert.equal(convertedIndex(manual).automatic, 'empty')
  assert.throws(() => convertedIndex({...manual, activity: populatedIndex().activity}), /empty automatic/)
  const legacy = {...populatedIndex(), revision: 1}
  const other = {fingerprint: checksum('another build'), previous: null,
    current: {id: 'd'.repeat(32), hash: checksum('another generation')}}
  legacy.histories.push(other)
  for (let n = 0; n < 2; n++) {
    const index = convertedIndex(legacy)
    assert.equal(index.automatic, 'unresolved')
    assert.deepEqual(index.histories, legacy.histories)
    const automatic = {fingerprint: other.fingerprint, ref: other.current}
    assert.deepEqual(indexV2Codec.decode(envelope({...index, automatic}), game).automatic, automatic)
    legacy.histories.reverse()
  }
  const previous = encodeRecord(legacy)
  assert.throws(() => convertIndexesV1(game, {previous, current: encodeRecord({...manual, revision: 2})}),
    /missing automatic history/)
  // One immutable generation cannot belong to two different builds.
  // Reject that claim even before the user chooses a recovery source.
  legacy.histories[1].current = legacy.histories[0].current
  assert.throws(() => convertedIndex(legacy), /duplicate current/)
})

test('v2 binds one current reference and validates the fourth slot and reset pin independently of undo', () => {
  const value = convertedIndex()
  value.slots[3] = {name: 'Fourth', locked: true, ref: value.undo}
  value.preReset = {id: 'e'.repeat(32), hash: checksum('frozen')}
  assert.deepEqual(indexV2Codec.decode(indexV2Codec.encode(value), game), value)
  for (const change of [
    i => delete i.automatic, i => i.automatic = 'empty', i => i.automatic = 'unresolved',
    i => i.automatic.fingerprint = checksum('wrong build'), i => i.automatic.ref = i.histories[0].previous,
    i => i.automatic.ref.hash = checksum('wrong manifest'), i => i.automatic.ref.id = 'f'.repeat(32),
    i => i.histories.push(i.histories[0]),
    i => i.histories.push({...i.histories[0], fingerprint: checksum('duplicate current')}),
    i => i.slots.pop(), i => i.slots.push(null), i => i.slots[3].locked = 1,
    i => i.slots[3].name = 'x'.repeat(129), i => i.preReset.id = '../other',
    i => i.preReset = {...i.undo, hash: checksum('changed')}, i => delete i.preReset,
    i => delete i.activity.visibility, i => i.activity.visibility = -1, i => i.version = 3
  ]) {
    const bad = structuredClone(value)
    change(bad)
    assert.throws(() => indexV2Codec.encode(bad), /Invalid save/)
    assert.throws(() => indexV2Codec.decode(envelope(bad), game), /Invalid save/)
  }
  assert.throws(() => indexV2Codec.decode(Buffer.alloc(limits.index + 1), game), /size/)
  const duplicate = envelope(value).toString().replace('"version":2', '"version":1,"version":2')
  assert.throws(() => indexV2Codec.decode(Buffer.from(duplicate), game), /encoding/)
})

test('v2 verifies the reset generation separately and installed saves cannot publish over v2', t => {
  const io = storageFixture(t)
  const lock = lockGame(game, io.dir)
  t.after(() => lock.close({abandon: true}))
  const current = stageGeneration(lock, capture(1))
  const preReset = stageGeneration(lock, capture(2))
  const fingerprint = fingerprintId(build)
  const index = {...emptyIndexV2(game), revision: 1, preReset, automatic: {fingerprint, ref: current},
    histories: [{fingerprint, current, previous: null}]}
  const bytes = indexV2Codec.encode(index)
  fs.writeFileSync(join(lock.dir, 'game.json'), bytes)
  const before = io.snapshot()
  assert.throws(() => initializeIndex(lock), /inspect the indexes/)
  assert.deepEqual(io.snapshot(), before)
  const decoded = indexV2Codec.decode(bytes, game)
  assert.equal(verifyReferences(lock, decoded).get(preReset.id), fingerprint)
  fs.unlinkSync(join(lock.dir, 'generations', preReset.id, 'frame.bin'))
  assert.throws(() => verifyReferences(lock, decoded), {code: 'ENOENT'})
})

test('committed activity carries the original visibility and older activity supplies no target evidence', t => {
  const io = storageFixture(t)
  const index = convertedIndex()
  const ticket = {key: game.system + '/' + game.digest, order: 43, visibility: 7}
  const launch = {path: '/fixtures/New.gba', playedAt: 1700000000001}
  for (const old of [populatedIndex(), index]) {
    for (const revision of [null, undefined, 0, ticket.visibility])
      assert.equal(activityForVisibility(old, revision), null)
  }
  for (const visibility of [null, undefined, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => launchActivityV2(game, {...ticket, visibility}, launch))
  assert.throws(() => launchActivityV2(game, {...ticket, key: 'another game'}, launch))
  assert.throws(() => launchActivityV2(game, {...ticket, unlisted: true}, launch))
  for (const visibility of [0, ticket.visibility]) {
    index.activity = launchActivityV2(game, {...ticket, visibility}, launch)
    const file = join(io.dir, 'index-' + visibility)
    fs.writeFileSync(file, indexV2Codec.encode(index), {flag: 'wx', mode: 0o600, flush: true})
    const committed = indexV2Codec.decode(fs.readFileSync(file), game)
    assert.deepEqual(committed.activity, {...launch, order: ticket.order, visibility})
    assert.deepEqual(activityForVisibility(committed, visibility), visibility ? committed.activity : null)
    assert.equal(activityForVisibility(committed, visibility + 1), null)
    const other = {fingerprint: checksum('second build'), previous: null,
      current: {id: 'f'.repeat(32), hash: checksum('second generation')}}
    committed.histories.push(other)
    committed.automatic = 'unresolved'
    assert.equal(activityForVisibility(indexV2Codec.decode(indexV2Codec.encode(committed), game), visibility), null)
  }
})

test('v2 commits the first launch in one revision and rechecks the active position on reopen', t => {
  const {dir} = storageFixture(t)
  const lock = lockGame(game, dir)
  t.after(() => lock.close({abandon: true}))
  const positions = positionReader(expectedBuild)
  const ticket = {key: game.system + '/' + game.digest, order: 10, visibility: 0}
  const launch = {path: '/fixtures/First.gba', playedAt: 100}
  const initial = {...savedMoment(expectedBuild, 1), game}
  const open = (request, data, reader = positions) => recordOpenV2(lock, request, data, reader)
  assert.throws(() => open(ticket, launch), /Missing initial/)
  assert.throws(() => open(ticket, {...launch, path: 'relative', initial}))
  const other = {...initial, game: {...game, digest: checksum('other')}}
  assert.throws(() => open(ticket, {...launch, initial: other}), {code: 'EIDENTITY'})
  assert.equal(fs.existsSync(join(lock.dir, 'generations')), false)
  assert.equal(open(ticket, {...launch, initial}), true)
  const first = ownedIndexesV2(lock).current
  assert.equal(first.revision, 1)
  assert.deepEqual(first.activity, {...launch, order: 10, visibility: 0})
  assert.deepEqual(positions.read(lock.dir, first).payloads, initial.payloads)
  assert.equal(open(ticket, {...launch, initial}), false)

  const stage = prepareGenerationV2(savedMoment(expectedBuild, 2), false, game, positions)
  const ref = stage(lock, first.automatic.ref.id)
  const next = checkpointIndex(first, expectedBuild, ref)
  const later = {...ticket, order: 11, visibility: 7}
  const moved = {path: '/fixtures/Moved.gba', playedAt: 200}
  const activity = launchActivityV2(game, later, moved)
  assert.throws(() => publishIndexV2(lock, first, {...next, activity}), /Unexpected checkpoint successor/)
  publishIndexV2(lock, first, next)
  assert.throws(() => open(later, moved, positionReader(expectedBuild, () => [])), {code: 'EINCOMPATIBLE'})
  assert.equal(open(later, moved), true)
  assert.equal(open(ticket, launch), false)
  const copies = ownedIndexesV2(lock)
  assert.deepEqual(copies.previous, next)
  assert.deepEqual(copies.current, {...next, revision: 3, activity})
  assert.deepEqual(copies.current.fallback, first.automatic)
})

test('v2 retries a renamed first generation and an unconfirmed index without changing the launch', t => {
  const {dir} = storageFixture(t)
  const lock = lockGame(game, dir)
  t.after(() => lock.close({abandon: true}))
  const positions = positionReader(expectedBuild)
  const ticket = {key: game.system + '/' + game.digest, order: 1, visibility: 3}
  const initial = {...savedMoment(expectedBuild, 5), game}
  const launch = {path: '/fixtures/Game.gba', playedAt: 100, initial}
  const folder = join(lock.dir, 'generations')
  const {fsyncSync} = fs
  const hook = t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory() && fs.existsSync(folder) &&
        fs.readdirSync(folder).some(name => !name.startsWith('.'))) throw Error('Sync failed')
    return fsyncSync(fd)
  })
  assert.throws(() => recordOpenV2(lock, ticket, launch, positions), /Sync failed/)
  hook.mock.restore()
  const [id] = fs.readdirSync(folder)
  assert.throws(() => recordOpenV2(lock, {...ticket}, launch, positions), /unreferenced progress/)
  assert.throws(() => recordOpenV2(lock, ticket, {...launch, path: '/other.gba'}, positions), /Different launch/)
  initial.payloads.frame.fill(0)
  const confirm = t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory() && publicationPending(lock)) throw Error('Unconfirmed launch')
    return fsyncSync(fd)
  })
  assert.throws(() => recordOpenV2(lock, ticket, launch, positions), /Unconfirmed launch/)
  confirm.mock.restore()
  const committed = retryPublication(lock)
  assert.equal(committed.revision, 1)
  assert.equal(committed.automatic.ref.id, id)
  assert.deepEqual(committed.activity, {path: launch.path, playedAt: 100, order: 1, visibility: 3})
  assert.deepEqual(positions.read(lock.dir, committed).payloads, savedMoment(expectedBuild, 5).payloads)
  assert.deepEqual(fs.readdirSync(folder), [id])
})

test('v2 transition decoding checks both embedded indexes and the complete journal without replay', () => {
  const prior = convertedIndex()
  const candidate = {...prior, revision: prior.revision + 1, undo: prior.automatic.ref}
  const before = indexV2Codec.encode(prior)
  const after = indexV2Codec.encode(candidate)
  const journal = (a, b, version = 2) => envelope({version, id: 'd'.repeat(32), operation: 'load',
    previous: null, before: a.toString('base64'), after: b.toString('base64')})
  const bytes = journal(before, after)
  const decoded = decodeTransitionV2(bytes, game)
  assert.deepEqual(decoded.prior, prior)
  assert.deepEqual(decoded.candidate, candidate)
  const old = encodeRecord({...populatedIndex(), revision: 1})
  const lost = indexV2Codec.encode({...emptyIndexV2(game), revision: candidate.revision})
  for (const bad of [damagedChecksum(bytes), journal(damagedChecksum(before), after),
    journal(before, damagedChecksum(after)), journal(before, after, 1), journal(old, after),
    journal(before, old), journal(after, before), journal(before, lost)])
    assert.throws(() => decodeTransitionV2(bad, game))
})

test('generation reads reject redirected roots, directories, payloads and shared inodes', t => {
  const {dir, root} = storageFixture(t)
  const id = manifest().id
  const base = privateDirectory(dir, 'game')
  const folder = privateDirectory(base, 'generations', id)
  const file = join(folder, 'state.bin')
  fs.writeFileSync(file, 'state', {mode: 0o600})
  const record = manifest()
  const read = () => readGenerationPart(base, id, 'state', record)
  assert.equal(read().toString(), 'state')
  assert.throws(() => readGenerationPart(base, id, '../../outside'))
  assert.throws(() => readGenerationPart(base, '../' + id, 'manifest'))
  const other = join(root, 'external')
  fs.linkSync(file, other)
  assert.throws(read)
  fs.unlinkSync(file)
  fs.symlinkSync(other, file)
  assert.throws(read)
  fs.unlinkSync(file)
  fs.renameSync(other, file)
  for (const path of [folder, join(base, 'generations'), base]) {
    fs.renameSync(path, other)
    fs.symlinkSync(other, path)
    assert.throws(read)
    fs.unlinkSync(path)
    fs.renameSync(other, path)
    assert.equal(read().toString(), 'state')
  }
})

test('the in-memory contracts import only the hash primitive and each other', t => {
  const {root, env, snapshot} = storageFixture(t)
  const contracts = new URL('../../../src/contracts/', import.meta.url)
  const urls = ['records.mjs', 'snapshot.mjs'].map(path => new URL(path, contracts).href)
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import {registerHooks} from 'node:module'
    const urls = process.argv.slice(1)
    registerHooks({
      resolve(specifier, context, next) {
        const result = next(specifier, context)
        if (result.url !== 'node:crypto' && !urls.includes(result.url))
          throw Error('Unexpected dependency ' + specifier)
        return result
      }
    })
    for (const url of urls) await import(url)
  `, ...urls], {cwd:root, env})
  assert.deepEqual(snapshot(), [])
})

// Use the pinned historical modules directly. No installed core, personal
// game files or reimplementation of the old decoder belongs in this check.
test('the original three-slot player and the contracts agree on bytes and failures', async t => {
  const {root, env} = storageFixture(t)
  const {threeSlot} = writerHistory()
  const cwd = new URL('../../../', import.meta.url)
  const input = execFileSync('git', ['archive', '--format=tar', threeSlot.revision, '--',
    'storage/schema.mjs', 'storage/files.mjs', 'storage/lock.mjs', 'session.mjs', 'host/snapshot.mjs'],
    {cwd, env:{...env, GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1',
      GIT_ALLOW_PROTOCOL:'file', GIT_NO_LAZY_FETCH:'1', GIT_NO_REPLACE_OBJECTS:'1'}})
  execFileSync('tar', ['-xf', '-'], {input, cwd:root, env})
  const original = await import(pathToFileURL(join(root, 'storage/schema.mjs')))
  const snapshots = await import(pathToFileURL(join(root, 'host/snapshot.mjs')))

  function compare(before, after, ...args) {
    let expected
    try { expected = before(...args) }
    catch (error) {
      assert.throws(() => after(...args), actual => actual.name === error.name &&
        actual.message === error.message && actual.code === error.code)
      return
    }
    assert.deepEqual(after(...args), expected)
  }

  for (const value of [original.emptyIndex(game), populatedIndex(), manifest()]) {
    const bytes = original.encodeRecord(value)
    assert.deepEqual(encodeRecord(value), bytes)
    assert.equal(checksum(bytes), original.checksum(bytes))
    const corrupt = Buffer.from(bytes)
    corrupt[corrupt.length - 3] ^= 1
    for (const data of [bytes, corrupt, bytes.subarray(0, -1), envelope({...value, version:2}),
      envelope({...value, game:{...game, digest:checksum('wrong')}}), Buffer.alloc(limits[value.kind] + 1)])
      compare(original.decodeRecord, decodeRecord, data, value.kind, game, value.id)
  }
  const m = manifest()
  const ref = {id:m.id, hash:original.checksum(original.encodeRecord(m))}
  for (const id of [m.id, 'a'.repeat(32), '../elsewhere'])
    compare(original.decodeRecord, decodeRecord, envelope(m), 'manifest', game, id)
  for (const decoded of [0, 4, limits.frame + 1, Number.MAX_SAFE_INTEGER + 1]) {
    const bad = manifest()
    bad.payloads.frame.decoded = bad.payloads.frame.stored = decoded
    compare(original.decodeRecord, decodeRecord, envelope(bad), 'manifest', game, bad.id)
  }
  for (const candidate of [build, {...build, abi:0}, {...build, revision:''}, {...build, patch:'bad'}])
    compare(original.fingerprintId, fingerprintId, candidate)
  const {payloads} = capture()
  for (const target of [ref, {...ref, id:'../'}, {...ref, hash:checksum('changed')}])
    compare(snapshots.generationSnapshot, generationSnapshot, {manifest:m, payloads}, target)

  const info = {width:m.width, height:m.height, clock:true, maxStateBytes:limits.state, build}
  const snapshot = snapshots.generationSnapshot({manifest:m, payloads}, ref)
  assert.doesNotThrow(() => snapshots.verifySnapshot(snapshot, game, info))
  compare(snapshots.sealSnapshot, sealSnapshot, snapshot)
  compare(snapshots.verifySnapshot, verifySnapshot, snapshot, game, info)
  compare(snapshots.verifySnapshot, verifySnapshot, snapshot, game, {...info, build:{...build, abi:2}})
  for (const part of Object.keys(payloads)) {
    const bytes = Buffer.from(payloads[part])
    bytes[0] ^= 1
    const modified = {...snapshot, payloads:{...payloads, [part]:bytes}}
    compare(snapshots.verifySnapshot, verifySnapshot, modified, game, info)
  }
})

const ceilings = {state: 16 << 20, frame: 16 << 20, battery: 1 << 20, clock: 64 << 10}
const maxima = {state: 0x61000 + 48 + 131072 + 16, frame: 240 * 160 * 4, battery: 131072, clock: 20}

function moment(cartridge = 'flash', size = 131072) {
  const result = {...capture(), game}
  result.cartridge = cartridge
  const {payloads} = result
  payloads.state = Buffer.alloc(0x61000 + (size ? 48 : 32) + size + 16)
  if (size) payloads.battery = Buffer.alloc(size)
  else delete payloads.battery
  return result
}

function recordFor(snapshot) {
  const id = manifest().id
  const raw = describeGeneration(game, id, null, snapshot)
  return decodeRecord(raw, 'manifest', game, id)
}

test('storage ceilings apply independently to stored and decoded lengths', () => {
  for (const [part, max] of Object.entries(ceilings)) {
    assert.equal(limits[part], max)
    checkPayloadSize(part, max, max)
    for (const bad of [0, max + 1, NaN, Infinity, 1.5, '1']) {
      assert.throws(() => checkPayloadSize(part, bad, max))
      assert.throws(() => checkPayloadSize(part, max, bad))
    }
  }
  for (const name of ['manifest', 'index', 'constructor', '__proto__'])
    assert.throws(() => checkPayloadSize(name, 1, 1))
})

test('GBA v11 requires the exact RAM layout, state, frame and RTC1 lengths on both sides', () => {
  assert.deepEqual(gbaSave.maxima, maxima)
  assert.equal(maxStateBytes, maxima.state)
  assert.equal(gbaDescriptor.clockFormat, 'cartridge-v1')
  assert.deepEqual(gbaDescriptor.memorySizes, {
    none: [0], undetected: [131072], sram: [32768], flash: [65536, 131072], eeprom: [512, 8192]
  })
  for (const [kind, sizes] of Object.entries(gbaDescriptor.memorySizes)) {
    for (const size of sizes) {
      const snapshot = moment(kind, size)
      const m = recordFor(snapshot)
      assert.deepEqual(ownCapture(snapshot), snapshot)
      const sealed = sealSnapshot(snapshot)
      const info = {build, width: 240, height: 160, clock: true, maxStateBytes}
      verifySnapshot(sealed, game, info)
      const ref = {id: m.id, hash: checksum(encodeRecord(m))}
      for (const [part, bytes] of Object.entries(snapshot.payloads)) {
        assert.equal(m.payloads[part].stored, bytes.length)
        assert.equal(m.payloads[part].decoded, bytes.length)
        for (const delta of [-1, 1]) {
          const length = bytes.length + delta
          for (const field of ['stored', 'decoded', 'both']) {
            const bad = structuredClone(m)
            if (field !== 'decoded') bad.payloads[part].stored = length
            if (field !== 'stored') bad.payloads[part].decoded = length
            assert.throws(() => decodeRecord(envelope(bad), 'manifest', game, m.id), /Invalid save/)
            assert.throws(() => encodeRecord(bad), /Invalid save/)
          }
          const payloads = {...snapshot.payloads, [part]: Buffer.alloc(length)}
          assert.throws(() => ownCapture({...snapshot, payloads}))
          assert.throws(() => sealSnapshot({...snapshot, payloads}), {code: 'ECHECKPOINT'})
          assert.throws(() => generationSnapshot({manifest: m, payloads}, ref), {code: 'ECHECKPOINT'})
          const hashes = {...sealed.hashes, [part]: checksum(payloads[part])}
          assert.throws(() => verifySnapshot({...sealed, payloads, hashes}, game, info), {code: 'ECHECKPOINT'})
        }
      }
    }
  }
})

test('no unknown system, unsupported memory, shared view or late excess can trigger a payload copy', t => {
  const valid = moment()
  const m = recordFor(valid)
  const ref = {id: m.id, hash: checksum(encodeRecord(m))}
  // Both flash capacities are legal, but the reference binds one of them.
  assert.throws(() => generationSnapshot({manifest: m, payloads: moment('flash', 65536).payloads}, ref),
    {code: 'ECHECKPOINT'})
  const bad = []
  for (const system of ['gb', 'gbc', 'fixture', 'other', 'constructor', '__proto__']) {
    const target = {...game, system}
    assert.throws(() => decodeRecord(envelope({...m, game: target}), 'manifest', target, m.id),
      system === '__proto__' ? /system or adapter/ : {code: 'EUNSUPPORTED'})
    bad.push({...valid, game: target})
  }
  bad.push({...valid, cartridge: 'sram'}, {...valid, width: 160, height: 240},
    {...valid, unexpected: Buffer.alloc(maxima.state + 1)},
    {...valid, payloads: {...valid.payloads, clock: new Uint8Array(new SharedArrayBuffer(20))}})
  for (const [part, size] of Object.entries(maxima)) {
    for (const bound of [size, ceilings[part]])
      bad.push({...valid, payloads: {...valid.payloads, [part]: Buffer.alloc(bound + 1)}})
  }
  const original = Buffer.from
  let copies = 0
  const hook = t.mock.method(Buffer, 'from', (value, ...args) => {
    if (value instanceof Uint8Array) ++copies
    return original(value, ...args)
  })
  try {
    for (const snapshot of bad) assert.throws(() => ownCapture(snapshot))
    assert.equal(copies, 0)
    ownCapture(valid)
    assert.equal(copies, 4)
  } finally { hook.mock.restore() }
})

test('deflate verifies the stored length and caps real expansion at the exact decoded length', () => {
  const original = moment()
  const m = recordFor(original)
  for (const part of ['state', 'frame']) {
    const raw = original.payloads[part]
    const packed = deflateRawSync(raw)
    const compressed = bytes => ({...m, payloads: {...m.payloads, [part]: {
      ...m.payloads[part], encoding: 'deflate', stored: bytes.length, storedHash: checksum(bytes)
    }}})
    const valid = compressed(packed)
    assert.deepEqual(decodePart(packed, valid, part), raw)
    for (const bound of [maxima[part], ceilings[part]]) {
      const bad = compressed(packed)
      bad.payloads[part].decoded = bound + 1
      assert.throws(() => decodeRecord(envelope(bad), 'manifest', game, bad.id), /Invalid save/)
      assert.throws(() => decodePart(packed, bad, part), /Invalid save/)
    }
    const extra = deflateRawSync(Buffer.alloc(raw.length + 1))
    assert.throws(() => decodePart(extra, compressed(extra), part), {code: 'ERR_BUFFER_TOO_LARGE'})
    const tooLarge = Buffer.alloc(raw.length + 1)
    assert.throws(() => describeGeneration(game, m.id, null, original, {[part]: tooLarge}))
    assert.throws(() => decodePart(tooLarge, compressed(tooLarge), part), /Invalid save/)
  }
})

test('oversized files and metadata fail before payload allocation and leave the committed position intact', async t => {
  const io = storageFixture(t)
  const unsupported = lockGame({...game, system: 'gb'}, io.dir)
  try {
    const before = io.snapshot()
    assert.throws(() => saveWriter(unsupported), {code: 'EUNSUPPORTED'})
    assert.throws(() => stageGeneration(unsupported, capture()), {code: 'EUNSUPPORTED'})
    assert.deepEqual(io.snapshot(), before)
  } finally { unsupported.close() }
  const lock = lockGame(game, io.dir)
  t.after(() => lock.close({abandon: true}))
  const writer = saveWriter(lock, {compress: true})
  const submit = (snapshot, sequence) => writer.submit({...writer.status(), kind: 'autosave', sequence, snapshot})
  const original = moment()
  assert.equal((await submit(original, 1)).outcome, 'committed')
  const ref = initializeIndex(lock).histories[0].current
  const before = io.snapshot()
  const {manifest: m} = readGeneration(lock, ref)
  const folder = join(lock.dir, 'generations', ref.id)
  for (const [part, max] of Object.entries(maxima)) {
    const invalid = {...original, payloads: {...original.payloads, [part]: Buffer.alloc(max + 1)}}
    assert.throws(() => submit(invalid, 2))
    assert.throws(() => stageGeneration(lock, invalid))
    assert.equal(writer.status().sequence, 1)
    assert.deepEqual(io.snapshot(), before)

    const path = join(folder, filenames[part])
    const stored = fs.readFileSync(path)
    assert.equal(stored.length, m.payloads[part].stored)
    fs.appendFileSync(path, Buffer.alloc(1))
    const hook = t.mock.method(Buffer, 'alloc')
    try {
      assert.throws(() => readGeneration(lock, ref), /oversized/)
      assert.throws(() => readGenerationPart(lock.dir, ref.id, part, m), /oversized/)
      assert.ok(!hook.mock.calls.some(call => call.arguments[0] === stored.length + 1))
    } finally {
      hook.mock.restore()
      fs.writeFileSync(path, stored)
    }
    assert.deepEqual(io.snapshot(), before)
  }
  const metadata = join(folder, 'manifest.json')
  const saved = fs.readFileSync(metadata)
  const forged = structuredClone(m)
  forged.payloads.clock.stored = forged.payloads.clock.decoded = maxima.clock + 1
  const data = envelope(forged)
  fs.writeFileSync(metadata, data)
  const opens = t.mock.method(fs, 'openSync')
  try {
    assert.throws(() => verifyGeneration(folder, game, {...ref, hash: checksum(data)}), /Invalid save/)
    assert.deepEqual(opens.mock.calls.map(call => call.arguments[0]), [metadata])
  } finally {
    opens.mock.restore()
    fs.writeFileSync(metadata, saved)
  }
  assert.deepEqual(io.snapshot(), before)
  assert.deepEqual(readGeneration(lock, ref).payloads, original.payloads)
  // A larger DEFLATE result must fall back to the original bounded view.
  const noise = moment()
  let value = 42
  for (const part of ['state', 'frame']) {
    const bytes = noise.payloads[part]
    for (let i = 0; i < bytes.length; ++i) {
      value ^= value << 13
      value ^= value >>> 17
      value ^= value << 5
      bytes[i] = value
    }
    assert.ok(deflateRawSync(bytes, {level: 1}).length > bytes.length)
  }
  assert.equal((await submit(noise, 2)).revision, 2)
  const next = readGeneration(lock, initializeIndex(lock).histories[0].current)
  assert.deepEqual(next.payloads, noise.payloads)
  for (const part of ['state', 'frame']) assert.equal(next.manifest.payloads[part].encoding, 'raw')
})

test('the flat v1 decoder bounds padded base64 and actual expansion without changing the wire format', t => {
  // A minimal v11 image with 128 KiB of flash and a civil RTC.
  const raw = {state: Buffer.alloc(maxima.state), picture: Buffer.alloc(maxima.frame),
    ram: Buffer.alloc(maxima.battery), clock: Buffer.alloc(maxima.clock)}
  const {state, ram, clock} = raw
  state.writeUInt32LE(0x0100000b)
  state[0x2b7] = 1
  state[0x2e0] = 3
  state.writeUInt32LE(2, 0x61000)
  state.writeUInt32LE(ram.length, 0x61004)
  state.writeBigUInt64LE(0x61030n, 0x61008)
  state.writeUInt32LE(4, 0x61010)
  state.writeUInt32LE(16, 0x61014)
  state.writeBigUInt64LE(BigInt(state.length - 16), 0x61018)
  clock.write('RTC1')
  const pack = bytes => deflateRawSync(bytes).toString('base64')
  const saved = {build: expectedBuild.revision, fingerprint: expectedBuild}
  for (const [key, bytes] of Object.entries(raw)) saved[key] = pack(bytes)
  assert.deepEqual(decodeCheckpoint(saved, expectedBuild), {...raw, cartridge: 'flash'})
  for (const size of [0, 512]) {
    const excess = pack(Buffer.alloc(gbaSave.stateBytes(size) + 1))
    const small = {...saved, ram:pack(Buffer.alloc(size)), state:excess}
    assert.throws(() => decodeCheckpoint(small, expectedBuild), {code:'ERR_BUFFER_TOO_LARGE'})
  }
  for (const [key, bytes] of Object.entries(raw)) {
    const decode = encoded => decodeCheckpoint({...saved, [key]: encoded}, expectedBuild)
    assert.throws(() => decode(pack(Buffer.alloc(bytes.length + 1))), {code: 'ERR_BUFFER_TOO_LARGE'})
    const over = Buffer.alloc(bytes.length + 1024 + 1).toString('base64')
    const from = t.mock.method(Buffer, 'from')
    try {
      assert.throws(() => decode(over), /compressed checkpoint length/)
      assert.ok(!from.mock.calls.some(call => call.arguments[0] === over))
    } finally { from.mock.restore() }
  }
})

// Time the entire submit-to-commit path, then independently measure each
// file and its verified decoded bytes. Keep timing outside the live writer.
test('GBA saves report observed stored and decoded maxima and durable commit times', async t => {
  const {openAdapter} = await import('../../../src/systems/mgba/load.mjs')
  const {cartridges, cartridgeRom, clockRom} = await import('../../fixtures/cartridges.mjs')
  const {dir} = storageFixture(t)
  const stored = {}, decoded = {}, commitMs = {}
  for (const id of [...cartridges.map(item => item.id), 'clock']) {
    const rom = id === 'clock' ? clockRom() : cartridgeRom(id)
    const {game, identity} = prepareBoundary({system: 'gba', rom})
    const lock = lockGame(game, dir)
    let adapter
    try {
      adapter = openAdapter(identity, rom)
      for (let n = 0; n < 20; ++n) adapter.step()
      const snapshot = timedCapture(adapter.capture(), {frameNumber: 20, activeMs: 333, capturedAt: 1000})
      const writer = saveWriter(lock, {compress: true})
      const request = {...writer.status(), sequence: 1, kind: 'autosave', snapshot}
      const start = performance.now()
      const receipt = await writer.submit(request)
      commitMs[id] = performance.now() - start
      assert.equal(receipt.outcome, 'committed')
      assert.ok(Number.isFinite(commitMs[id]) && commitMs[id] >= 0)
      const ref = initializeIndex(lock).histories[0].current
      const {manifest, payloads} = readGeneration(lock, ref)
      assert.deepEqual(payloads, snapshot.payloads)
      for (const [part, bytes] of Object.entries(payloads)) {
        const size = fs.statSync(join(lock.dir, 'generations', ref.id, filenames[part])).size
        assert.equal(size, manifest.payloads[part].stored)
        assert.equal(bytes.length, manifest.payloads[part].decoded)
        stored[part] = Math.max(stored[part] ?? 0, size)
        decoded[part] = Math.max(decoded[part] ?? 0, bytes.length)
      }
    } finally { adapter?.close(); lock.close({abandon: true}) }
  }
  assert.deepEqual(decoded, maxima)
  t.diagnostic(JSON.stringify({system: 'gba', ceilings, maxima, stored, decoded, commitMs}))
})
