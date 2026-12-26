import {trialService} from '../../../src/data/storage/trial.mjs'
import {runTrial} from '../../../src/runtime/trial.mjs'
import assert from 'node:assert/strict'
import {libraryPages} from '../../../src/app/library.mjs'
import {test} from 'node:test'
import fs from 'node:fs'
import {join} from 'node:path'
import {inflateRawSync,deflateRawSync} from 'node:zlib'
import {nativeBuild,restoreCheckpoint} from '../../../src/systems/mgba/mgba.mjs'
import {createV1} from '../../fixtures/v1.mjs'
import {cartridgeRom} from '../../fixtures/cartridges.mjs'
import {convertLegacy, migrateLibrary as migrate} from '../../../src/data/upgrade/migrate.mjs'
import {stageOffline} from '../../../src/data/upgrade/convert.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {classifyIndexes} from '../../../src/data/storage/index.mjs'
import {checksum} from '../../../src/contracts/records.mjs'
import {gameKey, readCatalog, updateCatalog} from '../../../src/data/library/catalog.mjs'
import {hideGame} from '../../../src/data/library/activity.mjs'
import {browse, locate, rowAction} from '../../../src/data/library/query.mjs'
import {resolveLaunch} from '../../../src/app/launch.mjs'

const migrateLibrary = (root,paths) => migrate(root,paths,trialService(runTrial))

async function convert(f) {
  const lock = lockGame(id(f),f.dir)
  try { return await convertLegacy(lock,fs.readFileSync(f.path),undefined,trialService(runTrial)) }
  finally { lock.close() }
}

const {repairFromMenu} = libraryPages

const id = f => ({system: 'gba', digest: f.id})
function withLock(f, fn) {
  const lock = lockGame(id(f), f.dir)
  try { return fn(lock) }
  finally { lock.close() }
}
async function pair(t) {
  const a = await createV1(t, 1)
  const b = await createV1(t, 2, cartridgeRom('sram'))
  function addB() {
    for (const ext of ['.json', '.srm'])
      fs.copyFileSync(join(b.dir, b.id + ext), join(a.dir, b.id + ext))
  }
  return {a, b, addB}
}

test('the final bridge refuses an unknown build and missing clock evidence before touching the core',async t=>{
  const f=await createV1(t,3)
  const {game}=JSON.parse(fs.readFileSync(join(f.dir,f.id+'.json')))
  const build=nativeBuild()
  const screen=Buffer.alloc(240*160*4)
  const ram=inflateRawSync(Buffer.from(game.ram,'base64'))
  const core={
    gba_write_ram:t.mock.fn(()=>1),gba_restore:t.mock.fn(()=>1),gba_seed_frame:t.mock.fn(()=>1),
    gba_get_clock:()=>0,gba_ram_type:()=>1,gba_ram_size:()=>ram.length,gba_read_ram:dst=>ram.copy(dst)
  }
  const state=inflateRawSync(Buffer.from(game.state,'base64'))
  state[0x2b7]|=1 // v1 reports an RTC without a complete clock extension
  const incomplete={...game,state:deflateRawSync(state).toString('base64')}
  for (const [bad,reason] of [[{...game,build:'unknown'},/different/],[incomplete,/clock/]]) {
    assert.throws(()=>restoreCheckpoint(core,bad,build,screen),reason)
    for (const call of [core.gba_write_ram,core.gba_restore,core.gba_seed_frame])
      assert.equal(call.mock.callCount(),0)
  }
  restoreCheckpoint(core,game,build,screen)
  assert.equal(core.gba_restore.mock.callCount(),1)
})

test('finish registration after conversion, stop after A, retry A and B twice and preserve a hide', async t => {
  const {a, b, addB} = await pair(t)
  const root = a.dir
  const saved = await convert(a)
  const readIndex = () => withLock(a, lock => classifyIndexes(lock).current.index)
  assert.equal((await readCatalog(root)).entries.length, 0)
  assert.equal((await migrateLibrary(root))[0].status, 'registered')
  const first = await readCatalog(root)
  assert.deepEqual(first.target, {key: gameKey(id(a)), order: 1})
  assert.deepEqual(first.legacyPointer, {hash: checksum(fs.readFileSync(join(root, 'last.json'))),
    disposition: 'resumed'})
  assert.deepEqual(readIndex(), saved.index)
  addB()
  const run = () => migrateLibrary(root, [b.path])
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await run()).map(x => x.status), ['registered', 'registered'])
    const catalog = await readCatalog(root)
    assert.equal(catalog.revision, first.revision + 1)
    assert.equal(catalog.entries.length, 2)
    assert.ok(catalog.entries.every(row => row.legacy.status === 'registered'))
    assert.deepEqual(catalog.target, first.target)
    assert.equal(catalog.nextOrder, 2)
  }
  const hidden = await hideGame(root, id(a))
  for (let i = 0; i < 2; i++) {
    await run()
    const catalog = await readCatalog(root)
    assert.deepEqual(catalog, hidden)
    assert.equal(catalog.target, null)
    assert.deepEqual(browse(catalog).rows.map(row => row.game.digest), [b.id])
  }
  assert.deepEqual(readIndex(), saved.index)
})

test('repair between conversion and registration preserves A, then hiding A returns to Home',async t=>{
  const {a,b,addB}=await pair(t)
  const root=a.dir
  await updateCatalog(root,()=>{})
  const converted=await convert(a)
  const index=()=>withLock(a,lock=>classifyIndexes(lock).current.index)
  assert.equal((await readCatalog(root)).entries.length,0)
  fs.writeFileSync(join(root,'library.json'),'broken')
  const page=await repairFromMenu({root,back:'library'})
  assert.equal(page.screen,'library')
  assert.equal(page.catalog.target.key,gameKey(id(a)))
  assert.deepEqual(index(),converted.index)
  addB()
  const retry=()=>migrateLibrary(root,[b.path])
  for (let i=0;i<2;i++) {
    await retry()
    const data=await readCatalog(root)
    assert.equal(data.entries.length,2)
    assert.deepEqual(data.target,page.catalog.target)
  }
  const hidden=await hideGame(root,id(a))
  for (let i=0;i<2;i++) {
    await retry()
    assert.equal((await resolveLaunch({kind:'auto'},{root})).screen,'home')
    assert.deepEqual(await readCatalog(root),hidden)
    assert.deepEqual(browse(hidden).rows.map(row=>row.game.digest),[b.id])
    assert.deepEqual(index(),converted.index)
  }
})

test('unknown and wrong locations stay recoverable until Locate verifies the original bytes', async t => {
  const {a, b, addB} = await pair(t)
  addB()
  const root = a.dir
  fs.writeFileSync(join(root, 'last.json'), JSON.stringify({id: a.id, path: b.path}))
  const run = () => migrateLibrary(root)
  assert.ok((await run()).every(r => r.status === 'locate'))
  const library = await readCatalog(root)
  assert.equal(library.target, null)
  assert.equal(library.legacyPointer, undefined)
  assert.ok(browse(library).rows.every(row => rowAction(row) === 'Locate' && row.label.includes(row.id)))
  await run()
  assert.deepEqual(await readCatalog(root), library)
  assert.equal((await locate(root, id(a), b.path)).status, 'mismatch')
  assert.equal((await locate(root, id(a), a.path)).status, 'located')
  await run()
  const registered = await readCatalog(root)
  assert.equal(registered.entries.length, 2)
  assert.equal(registered.target.key, gameKey(id(a)))
  fs.unlinkSync(join(root, a.id + '.srm'))
  for (let i = 0; i < 2; i++) {
    assert.equal((await run()).find(row => row.game.digest === a.id).code, 'ECONFLICT')
    assert.deepEqual(await readCatalog(root), registered)
  }
})

test('a demo pointer never fences the demo or becomes a personal resume decision', async t => {
  const {a, b, addB} = await pair(t)
  addB()
  const path = join(a.dir, 'last.json')
  fs.writeFileSync(path, JSON.stringify({id: a.id, path: '--test-rom'}))
  const run = () => migrateLibrary(a.dir, [b.path])
  assert.deepEqual((await run()).map(r => r.game.digest), [b.id])
  assert.equal(fs.existsSync(join(a.dir, a.id + '.json.pid')), false)
  const catalog = await readCatalog(a.dir)
  assert.equal(catalog.legacyPointer.disposition, 'demo')
  assert.equal(catalog.target, null)
  fs.writeFileSync(path, JSON.stringify({id: b.id, path: b.path}))
  await run()
  assert.deepEqual(await readCatalog(a.dir), catalog)
  assert.equal(fs.existsSync(join(a.dir, a.id + '.json.pid')), false)
})

test('a newer launch reservation or clear supersedes a legacy target forever', async t => {
  for (const cleared of [0, 1]) {
    const a = await createV1(t, 0)
    await updateCatalog(a.dir, data => { data.nextOrder = 2; data.cleared = cleared })
    await migrateLibrary(a.dir)
    const catalog = await readCatalog(a.dir)
    assert.equal(catalog.target, null)
    assert.equal(catalog.legacyPointer.disposition, 'superseded')
    assert.equal(catalog.nextOrder, 2)
    await migrateLibrary(a.dir)
    assert.deepEqual(await readCatalog(a.dir), catalog)
  }
})

test('offline registration consumes its rollback pointer once and checks originals on later retries', async t => {
  const a = await createV1(t, 3)
  fs.writeFileSync(join(a.dir, a.id + '.json.pid'), '2147483647', {mode: 0o600})
  const dest = join(storageFixture(t).root, 'upgraded')
  const stage = () => stageOffline(id(a), a.dir, dest)
  const root = stage()
  const [result] = await migrateLibrary(root)
  assert.equal(result.status, 'registered')
  const first = await readCatalog(root)
  assert.equal(first.target.key, gameKey(id(a)))
  for (let i = 0; i < 2; ++i) {
    await migrateLibrary(stage())
    assert.deepEqual(await readCatalog(root), first)
  }
  fs.unlinkSync(join(a.dir, a.id + '.srm'))
  assert.throws(stage)
  assert.deepEqual(await readCatalog(root), first)
})
