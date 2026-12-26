import assert from 'node:assert/strict'
import {test} from 'node:test'
import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {writerHistory} from '../../../scripts/history.mjs'
import {generationSnapshot, sealSnapshot, verifySnapshot} from '../../../src/contracts/snapshot.mjs'
import {game, build, capture, manifest, populatedIndex} from '../../fixtures/records.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'
import {privateDirectory} from '../../../src/data/lock.mjs'
import {checksum, fingerprintId, limits} from '../../../src/contracts/records.mjs'
import {decodeRecord, emptyIndex, encodeRecord, readGenerationPart} from '../../../src/data/storage/schema.mjs'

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

test('generation reads reject redirected roots, directories, payloads and shared inodes', t => {
  const {dir, root} = storageFixture(t)
  const id = manifest().id
  const base = privateDirectory(dir, 'game')
  const folder = privateDirectory(base, 'generations', id)
  const file = join(folder, 'state.bin')
  fs.writeFileSync(file, 'state', {mode: 0o600})
  const read = () => readGenerationPart(base, id, 'state')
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
