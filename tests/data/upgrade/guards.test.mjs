import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {pathToFileURL} from 'node:url'
import {writerHistory} from '../../../scripts/history.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'
import {beginUpgrade} from '../../../src/data/upgrade/convert.mjs'
import {guardWriters, verifyGuards} from '../../../src/data/upgrade/guards.mjs'
import {preparationLease} from '../../../src/data/upgrade/lease.mjs'

const folders = ['games/gba','roms/gba']
const root = join(import.meta.dirname,'../../..')
const mode = path => fs.statSync(path).mode & 0o777
const ino = path => String(fs.statSync(path,{bigint:true}).ino)

function fixture(t) {
  // Restore traversal before the fixture's cleanup hook removes managed files.
  t.after(() => {
    for (const name of folders) if (fs.existsSync(path(name))) fs.chmodSync(path(name),0o700)
  })
  const f = storageFixture(t)
  fs.chmodSync(f.dir,0o700)
  const path = name => join(f.dir,name)
  return {...f,path}
}

test('new home records parents and marker before protection, rejects changed guards', t => {
  const {dir,path} = fixture(t)
  const lease = preparationLease(dir)
  t.after(lease.close)
  const setup = beginUpgrade(lease)
  assert.equal(setup.intent.phase,'setup')
  assert.equal(setup.guards.catalog.initialized(),false)
  const guarded = guardWriters(setup)
  const journal = JSON.parse(fs.readFileSync(path('upgrade.json')))
  assert.equal(journal.phase,'guarded')
  assert.equal(journal.locks['catalog.lock'],'absent')
  assert.deepEqual(guarded.intent,journal)
  for (const name of folders) {
    assert.ok(journal.created.includes(name))
    const prior = journal.entries.find(item => item.name === name)
    assert.equal(prior.mode,0o700)
    assert.equal(ino(path(name)),prior.ino)
    assert.equal(mode(path(name)),0o500)
  }
  assert.equal(fs.readFileSync(path('catalog.lock'),'utf8'),'1')
  for (const name of ['catalog','settings','migration']) {
    assert.equal(mode(path(name+'.lock')),0o400)
    assert.throws(() => fs.openSync(path(name+'.lock'),'r+'),{code:'EACCES'})
  }
  fs.chmodSync(path('settings.lock'),0o600)
  assert.throws(() => verifyGuards(guarded),/writable/)
})

test('a substituted game parent prevents protection on its replacement', t => {
  const {dir,path} = fixture(t)
  fs.mkdirSync(path('games/gba'),{mode:0o700,recursive:true})
  const lease = preparationLease(dir)
  t.after(lease.close)
  const setup = beginUpgrade(lease)
  fs.renameSync(path('games/gba'),path('former'))
  fs.mkdirSync(path('games/gba'),{mode:0o700})
  assert.throws(() => guardWriters(setup),/changed/)
  for (const name of ['former','games/gba']) assert.equal(mode(path(name)),0o700)
  assert.equal(fs.statSync(path('catalog.lock')).size,0)
})

// Exercise the actual previous writer without loading a core or a player UI.
function archive(f) {
  const {threeSlot} = writerHistory(root)
  const cwd = join(f.root,'archive')
  fs.mkdirSync(cwd,{mode:0o700})
  const input = execFileSync('git',['archive',threeSlot.revision],{cwd:root,maxBuffer:32<<20,
    env:{...f.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',
      GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_ALLOW_PROTOCOL:'file'}})
  execFileSync('tar',['-xf','-'],{input,cwd,env:f.env})
  return name => import(pathToFileURL(join(cwd,name+'.mjs')))
}

test('after owner death archived imports, removal, launch and settings cannot write', async t => {
  const f = fixture(t)
  const load = archive(f)
  const {previewAdd} = await load('library/import')
  const {removeGame} = await load('library/activity')
  const old = await load('storage/lock')
  const {openSettings} = await load('settings')
  const {testRom} = await load('test-rom')
  const {copyManagedRom} = await load('library/managed')
  const {initializeIndex} = await load('storage/index')
  const file = join(f.root,'test.gba')
  const rom = testRom()
  fs.writeFileSync(file,rom)
  const options = {root:f.dir,system:'gba'}
  const added = await previewAdd(file,options)
  assert.equal((await added.confirm()).status,'added')
  const game = added.items[0].game
  const existing = old.lockGame(game,f.dir)
  try { initializeIndex(existing) } finally { existing.close() }
  rom[rom.length-1] ^= 1
  fs.writeFileSync(file,rom)
  const pending = await previewAdd(file,options)
  assert.equal(pending.counts.new,1)
  const next = pending.items[0].game
  const marker = ino(f.path('catalog.lock'))
  const killed = spawnSync(process.execPath,['--experimental-ffi','--input-type=module','-e',`
    import {preparationLease} from './src/data/upgrade/lease.mjs'
    import {beginUpgrade} from './src/data/upgrade/convert.mjs'
    import {guardWriters} from './src/data/upgrade/guards.mjs'
    guardWriters(beginUpgrade(preparationLease(process.env.TAMES_HOME)))
    process.kill(process.pid,'SIGKILL')
  `],{cwd:root,env:f.env,timeout:10000})
  assert.equal(killed.signal,'SIGKILL',killed.stderr.toString())
  const before = f.snapshot()
  const denied = {code:'EACCES'}
  await assert.rejects(pending.confirm(),denied)
  await assert.rejects((await previewAdd(file,options)).confirm(),denied)
  assert.throws(() => copyManagedRom(f.dir,next,rom),denied)
  assert.throws(() => old.lockGame(next,f.dir),denied)
  assert.throws(() => old.lockMigration(f.dir),denied)
  assert.throws(() => old.lockSettings(f.dir),denied)
  const settings = openSettings({root:f.dir}).edit('user','volume',20)
  assert.equal(settings.temporaryOnly,true)
  assert.deepEqual(settings.errors,[{scope:'user',field:'volume',code:'write-failed'}])
  assert.equal(fs.existsSync(f.path('config.json')),false)
  await assert.rejects(removeGame(f.dir,game),denied)
  assert.equal(ino(f.path('catalog.lock')),marker)
  assert.deepEqual(f.snapshot(),before)
  const lease = preparationLease(f.dir)
  try {
    const held = lease.claim({games:[game]})
    const intent = JSON.parse(fs.readFileSync(f.path('upgrade.json')))
    verifyGuards({lease,intent,...held})
    assert.throws(() => held.guards.catalog.initialize(),/read-only/)
    assert.deepEqual(f.snapshot(),before)
  } finally { lease.close() }
})
