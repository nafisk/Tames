import {renameSync,writeFileSync} from 'node:fs'
import {resolveLaunch} from '../../../src/app/launch.mjs'
import {peekCatalog,peekCatalogV2} from '../../../src/data/library/catalog.mjs'
import {browse,locate} from '../../../src/data/library/query.mjs'
import {removeGame} from '../../../src/data/library/activity.mjs'
import {previewAdd,readPreview,verifiedProgress} from '../../../src/data/preview.mjs'
import {snapshot} from '../../fixtures/storage.mjs'
import {openWriter} from '../../../src/data/upgrade/replay.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {existsSync, readFileSync} from 'node:fs'
import {attach} from '../../fixtures/v1-attach.mjs'
import {gba} from '../../../src/systems/profile.mjs'
import {createV1, frameClock, inputs, sample} from '../../fixtures/v1.mjs'
import {archivedPlayer} from '../../fixtures/archived-v1.mjs'
import {createV1Homes, reopenV1} from '../../fixtures/v1-homes.mjs'

for (const style of [0, 1, 2, 3]) {
  test(`v1 style ${style} resumes and persists subsequent cartridge writes`, async t => {
    const {dir, path, id, prefs, saved, trace} = await createV1(t, style)
    const read = name => readFileSync(join(dir, name))
    assert.deepEqual(JSON.parse(read('last.json')), {id, path})
    const checkpoint = JSON.parse(read(id + '.json'))
    assert.equal(checkpoint.version, 1)
    for (const [key, value] of Object.entries(prefs)) assert.equal(checkpoint[key], value)
    assert.deepEqual(read(id + '.srm'), saved.ram)
    assert.equal(saved.frames, 24)
    assert.equal(saved.ram[1], 1) // fixture boot counter

    const clock = frameClock(gba.bindings.a)
    const resumed = attach('--resume', {dir, now: clock.now})
    try {
      assert.equal(Object.hasOwn(resumed.ui, 'style'), false)
      assert.deepEqual(sample(resumed), saved)
      for (const key of ['layout', 'smooth', 'hideHud', 'muted', 'volume'])
        assert.equal(resumed.ui[key], prefs[key])
      for (const [i, pressed] of inputs.entries()) {
        clock.step(resumed, pressed)
        const actual = sample(resumed)
        assert.equal(actual.frames, saved.frames + i + 1)
        assert.deepEqual(actual, trace[i])
        assert.equal(actual.pixels[actual.ram[0] * 240], pressed ? 0xffba18 : 0x4afbbd)
      }
      resumed.save()
      assert.equal(JSON.parse(read(id + '.json')).style, 0)
    } finally {
      resumed.close()
    }
    const expected = trace.at(-1)
    assert.notEqual(expected.ram[0], saved.ram[0])
    assert.deepEqual(read(id + '.srm'), expected.ram)
    const reopened = attach(path, {dir, now: clock.now})
    try { assert.deepEqual(sample(reopened), expected) }
    finally { reopened.close() }
  })
}

function samePayloads(actual, expected, parts) {
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort())
  for (const part of parts) {
    if (expected[part]) assert.ok(Buffer.from(actual[part]).equals(expected[part]), part + ' changed')
  }
}

function verifyReopen(archive, home, slot) {
  const expected = slot ? home.slots[slot - 1] : home.automatic
  const {generation, restored, next, index} = reopenV1(archive, home, slot)
  assert.equal(index.histories.length, 1)
  assert.equal(generation.manifest.frameNumber, expected.saved.frameNumber)
  assert.deepEqual(generation.manifest.game, home.game)
  assert.deepEqual(generation.manifest.build, archive.build)
  // On disk even the serialized state must be byte exact. A new native
  // capture after restore can have different internal scheduling data.
  samePayloads(generation.payloads, expected.saved.payloads, ['state', 'frame', 'battery', 'clock'])
  samePayloads(restored.payloads, expected.saved.payloads, ['frame', 'battery', 'clock'])
  samePayloads(next.payloads, expected.next.payloads, ['frame', 'battery', 'clock'])
  return index
}

test('the archived three-slot writer creates independent upgrade sources', async t => {
  const archive = await archivedPlayer(t)
  const {flat, mixed, manual, clock, starter, hidden, damaged, preferences} = await createV1Homes(t, archive)

  await t.test('three named positions and a newer automatic picture survive the next A press', () => {
    const index = verifyReopen(archive, manual)
    assert.deepEqual(index.slots.map(slot => [slot.name, slot.locked]),
      [['Stage 1', false], ['Stage 2', true], ['Stage 3', false]])
    for (const number of [1, 2, 3]) verifyReopen(archive, manual, number)
    const frames = [...manual.slots, manual.automatic].map(point => point.saved.frameNumber)
    assert.deepEqual(frames, [40, 45, 51, 59])
    assert.ok(!manual.automatic.saved.payloads.frame.equals(manual.automatic.next.payloads.frame))
  })

  await t.test('a clock cartridge and a retired starter use their actual archived data', () => {
    const index = verifyReopen(archive, clock)
    assert.equal(index.slots[1].locked, true)
    assert.deepEqual(index.histories[0].current, index.slots[1].ref)
    const lock = archive.locks.lockGame(clock.game, clock.dir)
    try {
      const undo = archive.generations.readGeneration(lock, index.undo)
      assert.equal(undo.manifest.frameNumber, clock.before.frameNumber)
      samePayloads(undo.payloads, clock.before.payloads, ['state', 'frame', 'battery', 'clock'])
    } finally { lock.close() }
    assert.equal(clock.automatic.saved.payloads.clock.subarray(0, 4).toString(), 'RTC1')
    assert.equal(starter.game.digest, archive.starters.starterById('riverbend').digest)
    verifyReopen(archive, starter)
  })

  await t.test('the installed library can recover and re-add a real earlier title without rebuilding it', async () => {
    const {dir:root,game,path} = starter
    const rows = () => browse(peekCatalog(root),{root}).rows
    const [original] = rows()
    const before = snapshot(root)
    const request = {kind:'play',id:original.id}
    const options = {root,inspect:() => ({status:'ready'})}
    assert.equal(original.label,'Riverbend')
    assert.equal(readPreview({root,row:original,available:true}).action,'Resume')
    assert.equal((await resolveLaunch(request,options)).screen,'ready')
    assert.deepEqual(snapshot(root),before)

    const moved = path+'.elsewhere.gba'
    renameSync(path,moved)
    assert.equal((await resolveLaunch(request,options)).screen,'locate')
    assert.ok(!existsSync(path))
    writeFileSync(path,'changed')
    assert.equal((await resolveLaunch(request,options)).screen,'locate')
    assert.equal((await locate(root,game,moved,original)).status,'located')
    assert.equal(readFileSync(path,'utf8'),'changed')
    await assert.rejects(removeGame(root,game,original),{code:'ESTALE'})
    assert.equal((await removeGame(root,game,rows()[0])).removed,true)
    assert.deepEqual(rows(),[])
    assert.equal(peekCatalog(root).target,null)
    const importAgain = await previewAdd(moved,{root})
    assert.equal(importAgain.counts.new,1)
    assert.equal((await importAgain.confirm()).restored,true)
    const [copy] = rows()
    assert.notEqual(copy.path,moved)
    assert.equal(readPreview({root,row:copy,available:true}).action,'Resume')
    verifyReopen(archive,{...starter,path:copy.path})
    assert.equal(peekCatalog(root).target,null)
    assert.deepEqual(readFileSync(copy.path),readFileSync(moved))
    assert.equal((await removeGame(root,game,copy)).retainedCopy,true)
    assert.deepEqual(rows(),[])
    assert.equal((await (await previewAdd(moved,{root})).confirm()).restored,true)
    verifyReopen(archive,{...starter,path:copy.path})

    const lease = await openWriter(root)
    lease.close()
    const converted = peekCatalogV2(root)
    const [row] = converted.entries
    assert.equal(converted.target,null)
    assert.equal(row.hidden,false)
    assert.equal(row.path,copy.path)
    assert.equal(row.managedCopy,null)
    assert.equal(verifiedProgress(root,row),true)
  })

  await t.test('hiding or truncating one slot on a duplicate leaves its source untouched', () => {
    const original = archive.catalog.peekCatalog(manual.dir)
    const removed = archive.catalog.peekCatalog(hidden.dir)
    assert.equal(original.entries[0].hidden, false)
    assert.equal(removed.entries[0].hidden, true)
    assert.equal(removed.target, null)
    verifyReopen(archive, hidden, 1)
    assert.throws(() => reopenV1(archive, damaged, 1), /Invalid generation payload: frame/)
    verifyReopen(archive, damaged)
    verifyReopen(archive, damaged, 2)
    verifyReopen(archive, manual, 1)
  })

  await t.test('later progress, the migration pin and a pending flat game coexist', () => {
    const index = verifyReopen(archive, mixed)
    assert.equal(index.migration.phase, 'converted')
    const [history] = index.histories
    assert.deepEqual(index.migration.ref, history.previous)
    assert.notEqual(index.migration.ref.id, history.current.id)
    assert.ok(mixed.automatic.saved.frameNumber > flat.saved.frames)
    for (const ext of ['.srm', '.json']) {
      const file = flat.id + ext
      const original = readFileSync(join(flat.dir, file))
      assert.ok(readFileSync(join(mixed.dir, file)).equals(original))
      assert.ok(readFileSync(join(mixed.dir, 'games', 'gba', flat.id, 'v1', file)).equals(original))
      assert.ok(readFileSync(join(mixed.dir, mixed.pending + ext)).length)
    }
    assert.equal(existsSync(join(mixed.dir, 'games', 'gba', mixed.pending)), false)
    assert.deepEqual(flat.reopen(flat.dir), flat.saved)
  })

  await t.test('preferences alone create neither a game nor a library', () => {
    const current = archive.settings.openSettings({root:preferences}).describe()
    assert.deepEqual(current.errors, [])
    assert.equal(current.requested.volume, 37)
    assert.equal(existsSync(join(preferences, 'games')), false)
    assert.equal(existsSync(join(preferences, 'library.json')), false)
  })
  assert.equal(existsSync(archive.env.TAMES_HOME), false)
})
