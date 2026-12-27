import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {capture, game} from '../../fixtures/records.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'
import {libraryEntry, peekCatalog, peekCatalogV2, updateCatalog} from '../../../src/data/library/catalog.mjs'
import {decodeCatalogV2} from '../../../src/data/library/catalog-records.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {openSettings} from '../../../src/data/settings.mjs'
import {stageGeneration} from '../../../src/data/storage/generation.mjs'
import {checkpointIndex, classifyIndexesV2, decodeIndexesV2, initializeIndex, publishIndex}
  from '../../../src/data/storage/index.mjs'
import {beginUpgrade, publishConversion} from '../../../src/data/upgrade/convert.mjs'
import {guardWriters} from '../../../src/data/upgrade/guards.mjs'
import {preparationLease} from '../../../src/data/upgrade/lease.mjs'
import {sealSnapshot, verifySnapshot} from '../../../src/data/upgrade/snapshot.mjs'

const unlisted = {...game,digest:'b'.repeat(64)}
const unplayed = {...game,digest:'c'.repeat(64)}
function fixture(t) {
  const path = name => join(f.dir,name)
  t.after(() => {
    for (const name of ['games/gba','roms/gba']) if (fs.existsSync(path(name)))
      fs.chmodSync(path(name),0o700)
  })
  const f = storageFixture(t)
  fs.chmodSync(f.dir,0o700)
  const read = name => fs.readFileSync(path(name))
  function captureRoot() {
    const lease = preparationLease(f.dir)
    t.after(lease.close)
    const context = guardWriters(beginUpgrade(lease))
    sealSnapshot(context)
    return context
  }
  function catalog() {
    const bytes = read('library.json')
    assert.deepEqual(read('library.backup.json'),bytes)
    assert.equal(read('catalog.lock').toString(),'1')
    assert.throws(() => peekCatalog(f.dir))
    assert.throws(() => peekCatalogV2(f.dir))
    return decodeCatalogV2(bytes)
  }
  return {...f,path,read,captureRoot,catalog}
}

function seed(dir, identity, manual = false) {
  const lock = lockGame(identity,dir)
  try {
    const base = initializeIndex(lock)
    const first = capture(3)
    const ref = stageGeneration(lock,first)
    const index = manual ? {...base,revision:1,slots:[null,{ref,name:'Bay',locked:true},null],undo:ref} :
      checkpointIndex(base,first.build,ref)
    publishIndex(lock,base,index)
    return ref
  } finally { lock.close() }
}

test('conversion preserves hidden, unlisted and manual-only progress behind durable intents', async t => {
  const f = fixture(t)
  const manual = seed(f.dir,game,true)
  const active = seed(f.dir,unlisted)
  await updateCatalog(f.dir, data => {
    data.entries.push({...libraryEntry(game,'/old.gba',1),hidden:true},libraryEntry(unplayed,'/next.gba',1))
  })
  const context = f.captureRoot()
  const folder = identity => 'games/gba/'+identity.digest+'/'
  const original = fs.renameSync
  let interrupted = false
  const hook = t.mock.method(fs,'renameSync',(from,to) => {
    if (to.endsWith('/game.json') && !interrupted) {
      const operation = context.intent.operation
      for (const name of ['catalog.pending.json',folder(game)+'transition.json',
        folder(unlisted)+'transition.json']) assert.equal(JSON.parse(f.read(name)).operation,operation)
      assert.equal(fs.existsSync(f.path(folder(game)+'.upgrade-'+operation+'-game.previous.json')),true)
      original(from,to)
      interrupted = true
      throw Error('Interrupt with mixed versions')
    }
    original(from,to)
  })
  assert.throws(() => publishConversion(context),/mixed versions/)
  hook.mock.restore()
  assert.equal(interrupted,true)
  assert.equal(classifyIndexesV2(context.sessions.get('gba/'+game.digest)).writable,false)
  assert.throws(() => peekCatalog(f.dir))
  publishConversion(context)
  assert.equal(context.intent.phase,'converted')
  assert.equal(verifySnapshot(context.lease.dir,context.intent),context.intent.seal.digest)
  const converted = f.catalog()
  assert.equal(converted.entries[0].hidden,true)
  assert.equal(converted.entries.length,2)
  assert.equal(fs.existsSync(f.path(folder(unplayed))),false)
  for (const key of [game,unlisted]) {
    const copies = decodeIndexesV2(key,{current:f.read(folder(key)+'game.json'),
      previous:f.read(folder(key)+'game.previous.json')})
    assert.equal(copies.current.slots.length,4)
    assert.equal(copies.current.slots[3],null)
    assert.equal(copies.current.preReset,null)
    if (key === game) {
      assert.equal(copies.current.automatic,'empty')
      assert.deepEqual(copies.current.slots[1],{ref:manual,name:'Bay',locked:true})
      assert.deepEqual(copies.current.undo,manual)
    } else assert.deepEqual(copies.current.automatic.ref,active)
  }
  const before = f.snapshot()
  publishConversion(context)
  assert.deepEqual(f.snapshot(),before)
})

test('a new or settings-only home gets a marked empty v2 pair and keeps its preferences', t => {
  for (const configured of [true,false]) {
    const f = fixture(t)
    if (configured) openSettings({root:f.dir}).edit('user','volume',23)
    const files = ['config.json','config.last-good.json']
    const prior = configured && files.map(f.read)
    const context = f.captureRoot()
    publishConversion(context)
    assert.deepEqual(f.catalog().entries,[])
    assert.equal(fs.existsSync(f.path('rollback/v1')),false)
    if (configured) assert.deepEqual(files.map(f.read),prior)
  }
})

test('late pending work and changed sources block conversion before publication', t => {
  for (const name of ['catalog.pending.json','games/gba/'+game.digest+'/transition.json',
    'games/gba/'+game.digest+'/game.json']) {
    const f = fixture(t)
    seed(f.dir,game)
    const context = f.captureRoot()
    fs.writeFileSync(f.path(name),'unknown',{mode:0o600})
    const prior = f.snapshot()
    assert.throws(() => publishConversion(context),/evidence changed/)
    assert.deepEqual(f.snapshot(),prior)
  }
})
