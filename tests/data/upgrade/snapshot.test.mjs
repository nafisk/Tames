import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {crc32} from 'node:zlib'
import {handheld} from '../../fixtures/handhelds.mjs'
import {gb as gbProfile, gbc as gbcProfile} from '../../../src/systems/gb-profile.mjs'
import {gbBuild} from '../../../src/systems/mgba/compat.mjs'
import {capture, game} from '../../fixtures/records.mjs'
import {snapshot, storageFixture} from '../../fixtures/storage.mjs'
import {libraryEntryV2} from '../../../src/data/library/catalog-records.mjs'
import {fingerprintId} from '../../../src/contracts/records.mjs'
import {hashPrivateFile} from '../../../src/data/files.mjs'
import {guardedCatalogV2, libraryEntry, peekCatalog, peekCatalogV2, updateCatalog} from '../../../src/data/library/catalog.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {preferenceFiles, storePreferencesV2} from '../../../src/data/preferences.mjs'
import {validatePosition} from '../../../src/systems/mgba/state.mjs'
import {checkpointIndex, initializeIndex, initializeIndexV2, publishIndex, publishIndexV2} from '../../../src/data/storage/index.mjs'
import {prepareGenerationV2, stageGeneration} from '../../../src/data/storage/generation.mjs'
import {beginUpgrade, publishConversion} from '../../../src/data/upgrade/convert.mjs'
import {guardWriters} from '../../../src/data/upgrade/guards.mjs'
import {inventoryTree} from '../../../src/data/upgrade/inventory.mjs'
import {readIntent} from '../../../src/data/upgrade/journal.mjs'
import {abortUpgrade, openWriter, prepareStorage, verifyFormat} from '../../../src/data/upgrade/replay.mjs'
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
  return {...f,path,resume,acquire,start:() => guardWriters(beginUpgrade(acquire()))}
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

const released = {version:2,verify:verifyFormat}
const mixedRelease = {skip:process.platform !== 'darwin' && 'Only the Mac release wrote mixed libraries'}

async function mixedHome(t) {
  const f = fixture(t)
  save(f.dir)
  const writer = await openWriter(f.dir)
  try {
    const rom = handheld({model:'dual',sound:'silent'})
    const gb = gbProfile.identify(rom)
    const gbc = gbcProfile.identify(rom)
    const {sessions,guards} = writer.claim({games:[gbc,gb],locks:['settings','catalog']})
    const managed = join(writer.dir,'roms/gb',gb.digest+'.gb')
    fs.mkdirSync(join(writer.dir,'roms/gb'),{mode:0o700})
    fs.writeFileSync(managed,rom,{mode:0o600})
    const proof = hashPrivateFile(managed,gbProfile.maxBytes)
    const legacyRom = handheld({model:'cgb',sound:'silent'})
    const legacy = gbcProfile.identify(legacyRom)
    const unproven = join(writer.dir,'roms/gbc',legacy.digest+'.gbc')
    fs.mkdirSync(join(writer.dir,'roms/gbc'),{mode:0o700})
    fs.writeFileSync(unproven,legacyRom,{mode:0o600})
    const linked = join(f.root,'external.gbc')
    fs.writeFileSync(linked,rom)
    guardedCatalogV2(guards.catalog, catalog => {
      catalog.entries.push(libraryEntryV2(gb,managed,2,{ordinal:1,managedCopy:proof,hidden:true}),
        libraryEntryV2(gbc,linked,2,{ordinal:2}),libraryEntryV2(legacy,unproven,2,{ordinal:3}))
    })
    storePreferencesV2(preferenceFiles(writer.dir,'config'),{systems:{gb:{volume:37}}})
    const lock = sessions.get('gb/'+gb.digest)
    const base = initializeIndexV2(lock)
    const state = Buffer.alloc(0x11800)
    state.writeUInt32LE(0x00400003)
    state.writeUInt32LE(crc32(rom),4)
    const shot = {...capture(),build:gbBuild,width:160,height:144,clock:'none',cartridge:'none',
      payloads:{state,frame:Buffer.alloc(160*144*4,255)}}
    const ref = prepareGenerationV2(shot,false,gb,{
      destination:fingerprintId(gbBuild),
      check(_, {manifest,payloads}, destination) {
        assert.equal(fingerprintId(manifest.build),destination)
        validatePosition(manifest,payloads)
      }
    })(lock)
    publishIndexV2(lock,base,checkpointIndex(base,gbBuild,ref))
    storePreferencesV2(preferenceFiles(lock.dir,'settings'),{smooth:true})
    return {...f,gb,managed,linked,unproven,proof,frame:join(lock.dir,'generations',ref.id,'frame.bin')}
  } finally { writer.close() }
}

test('pre-M2 seals a released mixed home without changing its v1 rollback, marker or links',
  mixedRelease, async t => {
    const f = await mixedHome(t)
    const lease = f.acquire()
    const before = inventoryTree(lease.dir)
    const files = f.snapshot().filter(([name]) => !name.startsWith('rollback/'))
    const context = beginUpgrade(lease,released)
    assert.deepEqual(context.intent.stores.map(({game}) => game.system),['gb','gba','gbc'])
    const digest = sealSnapshot(context)
    const intent = readIntent(lease,2)
    assert.equal(intent.version,2)
    assert.equal(intent.phase,'sealed')
    assert.equal(intent.seal.final,'rollback/pre-m2-'+intent.operation)
    assert.equal(verifySnapshot(lease.dir,intent),digest)
    const target = join(lease.dir,intent.seal.final)
    assert.deepEqual(snapshot(target),files)
    const [owned,link,legacy] = peekCatalogV2(target).entries
    assert.deepEqual(owned.managedCopy,f.proof)
    assert.equal(link.path,f.linked)
    assert.equal(legacy.managedCopy,null)
    assert.notEqual(fs.statSync(join(target,'roms/gb',f.gb.digest+'.gb')).ino,fs.statSync(f.managed).ino)
    assert.throws(() => publishConversion(context),/Conversion evidence/)
    assert.throws(() => prepareStorage(lease),/upgrade intent/)
    lease.close()
    assert.throws(() => abortUpgrade(f.dir),/upgrade intent/)
    assert.deepEqual(inventoryTree(lease.dir,new Set(['upgrade.json',intent.seal.final])),before)
    fs.unlinkSync(join(target,'config.last-good.json'))
    assert.throws(() => verifySnapshot(lease.dir,intent),/evidence changed/)
  })

test('pre-M2 can still seal a mixed home after GB and GBC retire', mixedRelease, t => {
  const {env} = storageFixture(t)
  // Run the same fixture and assertions with no playable handheld profiles.
  const hook = `
    import {registerHooks} from 'node:module'
    registerHooks({load(url,context,next) {
      if (!url.endsWith('/src/systems/registry.mjs')) return next(url,context)
      return {shortCircuit:true,format:'module',source:
        'export * from "./registry.mjs?actual";' +
        'import {createRegistry} from "./registry.mjs?actual";' +
        'export const v2Registry = createRegistry(["gb","gbc"].map(system => ({system,label:system,status:"retired"})))'}
    }})
  `
  const child = spawnSync(process.execPath,['--experimental-ffi','--import=data:text/javascript,'+encodeURIComponent(hook),
    '--test','--test-name-pattern=^pre-M2 seals a released mixed home',import.meta.filename],
    {env,timeout:15000,encoding:'utf8'})
  assert.equal(child.status,0,child.stdout+child.stderr)
  assert.match(child.stdout,/pre-M2 seals a released mixed home/)
})

test('pre-M2 refuses busy and incomplete stores before publishing any intent',
  mixedRelease, async t => {
    const f = await mixedHome(t)
    function refuse(pattern) {
      const before = f.snapshot()
      const lease = f.acquire()
      try { assert.throws(() => beginUpgrade(lease,released),pattern) }
      finally { lease.close() }
      assert.deepEqual(f.snapshot(),before)
    }
    const busy = lockGame(game,f.dir,undefined,true)
    try { refuse({code:'EBUSY'}) } finally { busy.close() }
    for (const [file,error] of [
      [f.frame,{code:'ENOENT'}],
      [f.path('config.last-good.json'),/settings/],
      [f.path('library.backup.json'),{code:'ECATALOG'}],
      [f.path('games/gb/'+f.gb.digest+'/session.lock'),{code:'ERECOVERY'}],
      [f.path('rollback/v1/library.json'),/Rollback evidence/]
    ]) {
      const aside = join(f.root,'missing')
      fs.renameSync(file,aside)
      try { refuse(error) } finally { fs.renameSync(aside,file) }
    }
    const original = fs.readFileSync(f.unproven)
    fs.writeFileSync(f.unproven,fs.readFileSync(f.linked))
    try { refuse(/managed game copy/) } finally { fs.writeFileSync(f.unproven,original) }
    fs.renameSync(f.managed,join(f.root,'original'))
    fs.writeFileSync(f.managed,fs.readFileSync(f.linked),{mode:0o600})
    refuse(/managed game copy/)
  })

test('pre-M2 checks marker bytes and pins its identity before copying', async t => {
  const f = fixture(t)
  const writer = await openWriter(f.dir)
  writer.close()
  const file = f.path('format.json')
  const marker = fs.readFileSync(file)
  fs.appendFileSync(file,' ')
  const lease = f.acquire()
  assert.throws(() => beginUpgrade(lease,released),{code:'ERECOVERY'})
  lease.close()
  assert.equal(fs.existsSync(f.path('upgrade.json')),false)
  fs.writeFileSync(file,marker)
  const context = beginUpgrade(f.acquire(),released)
  fs.renameSync(file,join(f.root,'old-format'))
  fs.writeFileSync(file,marker,{mode:0o600})
  assert.throws(() => sealSnapshot(context),/Rollback evidence/)
  assert.equal(fs.existsSync(f.path('rollback')),false)
  assert.equal(readIntent(context.lease,2).phase,'guarded')
})
