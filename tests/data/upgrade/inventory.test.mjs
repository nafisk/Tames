import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {storageFixture} from '../../fixtures/storage.mjs'
import {libraryEntry, updateCatalog} from '../../../src/data/library/catalog.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {initializeIndex} from '../../../src/data/storage/index.mjs'
import {preparationLease} from '../../../src/data/upgrade/lease.mjs'
import {claimInventory, inventoryHome} from '../../../src/data/upgrade/inventory.mjs'
import {beginUpgrade, writeIntent} from '../../../src/data/upgrade/convert.mjs'

const game = {system:'gba',digest:'b'.repeat(64)}
const other = {...game,digest:'a'.repeat(64)}
function home(t) {
  const {dir,snapshot} = storageFixture(t)
  fs.chmodSync(dir,0o700)
  const lease = preparationLease(dir)
  t.after(lease.close)
  const path = name => join(lease.dir,name)
  const add = (name,bytes = '') => fs.writeFileSync(path(name),bytes,{mode:0o600})
  return {lease,path,add,snapshot}
}

test('inventory separates new, preferences and flat files without modifying them', t => {
  const {lease,add,snapshot} = home(t)
  const empty = inventoryHome(lease)
  assert.equal(empty.kind,'new')
  assert.equal(empty.snapshot,null)
  assert.equal(empty.locks['catalog.lock'],'absent')
  add('catalog.lock')
  add('settings.lock','21\n')
  add('config.json','{}')
  add('config.last-good.json','{"volume":50}')
  const preferences = inventoryHome(lease)
  assert.equal(preferences.kind,'settings')
  assert.equal(preferences.snapshot,'config-v1')
  assert.equal(preferences.locks['catalog.lock'],'empty')
  add(game.digest+'.json','flat')
  const original = snapshot()
  const mixed = inventoryHome(lease)
  assert.equal(mixed.kind,'flat')
  assert.equal(mixed.settings,true)
  assert.deepEqual(snapshot(),original)
  const {intent} = beginUpgrade(lease)
  assert.equal(intent.snapshot,'config-v1')
  assert.deepEqual(intent.created,['migration.lock'])
  assert.ok(BigInt(intent.space.available) >= intent.space.required)
  assert.ok(intent.entries.some(file => file.name === 'config.json' &&
    file.mode === 0o600 && file.hash.length === 64 && file.ino && file.dev))
})

test('catalog includes hidden unplayed rows and preserves lock-only unlisted folders', async t => {
  const {lease,path} = home(t)
  await updateCatalog(lease.dir, data => {
    data.entries.push({...libraryEntry(game,'/unplayed.gba',1),hidden:true})
  })
  const lock = lockGame(other,lease.dir)
  const ino = fs.statSync(join(lock.dir,'session.lock'),{bigint:true}).ino
  lock.close()
  assert.equal(inventoryHome(lease).kind,'catalog')
  const {intent} = beginUpgrade(lease)
  assert.deepEqual(intent.stores,[{game:other,listed:false,revision:null,previous:null}])
  assert.equal(intent.revision,1)
  assert.equal(intent.locks['catalog.lock'],'initialized')
  assert.equal(intent.snapshot,'v1')
  assert.equal(fs.existsSync(path('games/gba/'+game.digest)),false)
  assert.equal(fs.statSync(join(lock.dir,'session.lock'),{bigint:true}).ino,ino)
  assert.deepEqual(JSON.parse(fs.readFileSync(path('upgrade.json'))),intent)
  assert.throws(() => writeIntent(lease,null,intent))
  assert.throws(() => writeIntent(lease,{...intent,phase:'other'},intent),/changed/)
  assert.throws(() => inventoryHome(lease), /pending/)
})

test('unlisted v1 game with no library keeps the evidence of original absence', t => {
  const {lease} = home(t)
  const lock = lockGame(game,lease.dir)
  initializeIndex(lock)
  lock.close()
  const {intent} = beginUpgrade(lease)
  assert.equal(intent.kind,'unlisted')
  assert.equal(intent.stores[0].revision,0)
  assert.equal(intent.locks['catalog.lock'],'absent')
  assert.equal(intent.entries.find(item => item.name === 'catalog.lock').size,0)
})

test('inventory refuses lost markers, pending operations, unsafe files and insufficient space', t => {
  const {lease,path,add} = home(t)
  const inspect = () => inventoryHome(lease)
  for (const name of ['library.json','catalog.lock','catalog.pending.json','import.json',
      'config.json',game.digest+'.json.pid']) {
    add(name,'1')
    assert.throws(inspect)
    fs.unlinkSync(path(name))
  }
  fs.symlinkSync(path('upgrade.lock'),path('link'))
  assert.throws(inspect,/Unsafe/)
  fs.unlinkSync(path('link'))
  fs.linkSync(path('upgrade.lock'),path('alias'))
  assert.throws(inspect,/Unsafe|replaced/)
  fs.unlinkSync(path('alias'))
  add('loose')
  fs.chmodSync(path('loose'),0o644)
  assert.throws(inspect,/Unsafe/)
  fs.unlinkSync(path('loose'))
  const real = fs.lstatSync
  const stat = t.mock.method(fs,'lstatSync',(file,options) => {
    const info = real(file,options)
    if (file === path('upgrade.lock') && options?.bigint) info.uid += 1n
    return info
  })
  assert.throws(inspect,/Unsafe/)
  stat.mock.restore()
  t.mock.method(fs,'statfsSync',() => ({bsize:4096n,bavail:0n}))
  assert.throws(() => beginUpgrade(lease),{code:'ENOSPC'})
  assert.equal(fs.existsSync(path('migration.lock')),false)
})

for (const change of ['parent','title','contents','lock','guard']) {
  test('inventory detects a late change to '+change+' before publication', t => {
    const {lease,path,add} = home(t)
    const lock = lockGame(game,lease.dir)
    initializeIndex(lock)
    lock.close()
    add('settings.lock','21\n')
    const captured = inventoryHome(lease)
    if (change === 'parent') {
      fs.renameSync(path('games/gba'),path('former'))
      fs.mkdirSync(path('games/gba'),{mode:0o700})
      fs.renameSync(path('former/'+game.digest),lock.dir)
      fs.rmdirSync(path('former'))
    } else if (change === 'title') lockGame(other,lease.dir).close()
    else if (change === 'contents') add('settings.lock','42\n')
    else if (change === 'guard') fs.unlinkSync(path('settings.lock'))
    else fs.unlinkSync(join(lock.dir,'session.lock'))
    assert.throws(() => claimInventory(lease,captured))
    assert.equal(fs.existsSync(path('upgrade.json')),false)
    if (change === 'lock') assert.equal(fs.existsSync(join(lock.dir,'session.lock')),false)
    if (change === 'guard') assert.equal(fs.existsSync(path('settings.lock')),false)
  })
}
