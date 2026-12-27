import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {capture, game} from '../../fixtures/records.mjs'
import {snapshot, storageFixture} from '../../fixtures/storage.mjs'
import {libraryEntry, peekCatalog, updateCatalog} from '../../../src/data/library/catalog.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from '../../../src/data/storage/index.mjs'
import {stageGeneration} from '../../../src/data/storage/generation.mjs'
import {beginUpgrade} from '../../../src/data/upgrade/convert.mjs'
import {guardWriters} from '../../../src/data/upgrade/guards.mjs'
import {inventoryTree} from '../../../src/data/upgrade/inventory.mjs'
import {preparationLease} from '../../../src/data/upgrade/lease.mjs'
import {sealSnapshot, verifySnapshot} from '../../../src/data/upgrade/snapshot.mjs'

function fixture(t) {
  const path = name => join(f.dir,name)
  t.after(() => {
    for (const name of ['games/gba','roms/gba']) if (fs.existsSync(path(name)))
      fs.chmodSync(path(name),0o700)
  })
  const f = storageFixture(t)
  fs.chmodSync(f.dir,0o700)
  function acquire() {
    const lease = preparationLease(f.dir)
    t.after(lease.close)
    return lease
  }
  function resume() {
    const intent = JSON.parse(fs.readFileSync(path('upgrade.json')))
    const lease = acquire()
    return {lease,intent,...lease.claim({games:intent.stores.map(store => store.game)})}
  }
  return {...f,path,resume,start:() => guardWriters(beginUpgrade(acquire()))}
}

function save(dir) {
  const lock = lockGame(game,dir)
  try {
    const base = initializeIndex(lock)
    const first = capture(3)
    const next = checkpointIndex(base,first.build,stageGeneration(lock,first))
    publishIndex(lock,base,next)
  } finally { lock.close() }
}

test('a clean home skips rollback, preferences get only their own verified pair', t => {
  const clean = fixture(t)
  assert.equal(sealSnapshot(clean.start()),null)
  assert.equal(fs.existsSync(clean.path('rollback')),false)
  const f = fixture(t)
  for (const name of ['config.json','config.last-good.json','settings.lock'])
    fs.writeFileSync(f.path(name),name,{mode:0o600})
  const context = f.start()
  const digest = sealSnapshot(context)
  assert.equal(verifySnapshot(context.lease.dir,context.intent),digest)
  const dir = f.path('rollback/config-v1')
  assert.deepEqual(fs.readdirSync(dir).sort(),['config.json','config.last-good.json'])
  assert.equal(fs.existsSync(f.path('rollback/v1')),false)
  for (const name of fs.readdirSync(dir)) {
    const file = join(dir,name)
    assert.equal(fs.readFileSync(file,'utf8'),name)
    assert.notEqual(fs.statSync(file).ino,fs.statSync(f.path(name)).ino)
  }
})

test('an unlisted game gets a private, v1-readable rollback catalog only in the copy', t => {
  const f = fixture(t)
  save(f.dir)
  const context = f.start()
  const hash = sealSnapshot(context)
  assert.equal(context.intent.seal.digest,hash)
  const dir = f.path('rollback/v1')
  assert.equal(peekCatalog(dir).revision,1)
  assert.deepEqual(peekCatalog(dir).entries,[])
  assert.equal(fs.existsSync(f.path('library.json')),false)
  assert.equal(fs.readFileSync(join(dir,'catalog.lock'),'utf8'),'1')
  assert.deepEqual(snapshot(join(dir,'games')),snapshot(f.path('games')))
  for (const item of inventoryTree(fs.realpathSync(dir))) {
    assert.equal(item.mode,item.dir ? 0o700 : 0o600)
    if (fs.existsSync(f.path(item.name)))
      assert.notEqual(item.ino,String(fs.statSync(f.path(item.name),{bigint:true}).ino))
  }
})

test('kill after exclusive rename and retry twice reuses the exact sealed tree', async t => {
  const f = fixture(t)
  save(f.dir)
  const rom = f.path('roms/gba/'+game.digest+'.gba')
  fs.mkdirSync(f.path('roms/gba'),{mode:0o700,recursive:true})
  fs.writeFileSync(rom,'fixture',{mode:0o600})
  await updateCatalog(f.dir, data => { data.entries.push({...libraryEntry(game,rom,1),hidden:true}) })
  const child = spawnSync(process.execPath,['--experimental-ffi','--input-type=module','-e',`
    import fs from 'node:fs'
    import {beginUpgrade} from './src/data/upgrade/convert.mjs'
    import {preparationLease} from './src/data/upgrade/lease.mjs'
    import {guardWriters} from './src/data/upgrade/guards.mjs'
    import {sealSnapshot} from './src/data/upgrade/snapshot.mjs'
    const dir = process.env.TAMES_HOME
    const sync = fs.fsyncSync
    fs.fsyncSync = fd => {
      if (fs.existsSync(dir+'/rollback/v1')) process.kill(process.pid,'SIGKILL')
      sync(fd)
    }
    sealSnapshot(guardWriters(beginUpgrade(preparationLease(dir))))
  `],{env:f.env,cwd:join(import.meta.dirname,'../../..'),timeout:10000})
  assert.equal(child.signal,'SIGKILL',child.stderr.toString())
  const target = fs.realpathSync(f.path('rollback/v1'))
  const before = inventoryTree(target)
  for (const phase of ['publishing','sealed']) {
    const context = f.resume()
    assert.equal(context.intent.phase,phase)
    assert.equal(sealSnapshot(context),context.intent.seal.digest)
    assert.deepEqual(inventoryTree(target),before)
    assert.equal(fs.existsSync(join(target,'roms')),false)
    const [row] = peekCatalog(target).entries
    assert.equal(row.path,rom)
    assert.equal(row.hidden,true)
    context.lease.close()
  }
  fs.renameSync(join(target,'catalog.lock'),f.path('old-marker'))
  fs.writeFileSync(join(target,'catalog.lock'),'1',{mode:0o600})
  assert.throws(() => sealSnapshot(f.resume()),/evidence changed/)
})

test('unexpected destination and late source changes are left for inspection', t => {
  for (const late of [true,false]) {
    const f = fixture(t)
    save(f.dir)
    const context = f.start()
    const file = f.path(late ? 'settings.lock' : 'rollback/v1')
    if (!late) fs.mkdirSync(f.path('rollback'),{mode:0o700})
    if (late) fs.chmodSync(file,0o600)
    fs.writeFileSync(file,'unexpected',{mode:0o600})
    assert.throws(() => sealSnapshot(context))
    assert.equal(fs.readFileSync(file,'utf8'),'unexpected')
    if (late) assert.equal(fs.existsSync(f.path('rollback/v1')),false)
    context.lease.close()
  }
})
