import assert from 'node:assert/strict'
import {execFileSync, fork, spawnSync} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {pathToFileURL} from 'node:url'
import {archivedPlayer} from '../../fixtures/archived-v1.mjs'
import {createV1Homes, reopenV1} from '../../fixtures/v1-homes.mjs'
import {storageFixture, snapshot} from '../../fixtures/storage.mjs'
import {game, savedMoment} from '../../fixtures/records.mjs'
import {mgba, nativeBuild} from '../../fixtures/mgba.mjs'
import {recoverGbaHome} from '../../../src/app/recovery.mjs'
import {boundaryIdentity} from '../../../src/contracts/records.mjs'
import {testRom} from '../../../src/diagnostics/test-rom.mjs'
import {stageBridge} from '../../../src/systems/adapter.mjs'
import {createRegistry, v2Registry} from '../../../src/systems/registry.mjs'
import {gba} from '../../../src/systems/profile.mjs'
import {openCandidateAdapter} from '../../../src/systems/mgba/load.mjs'
import {candidateBuild, expectedBuild, generationSnapshot} from '../../../src/systems/mgba/compat.mjs'
import {captureMoment} from '../../../src/runtime/snapshot.mjs'
import {hashPrivateFile} from '../../../src/data/files.mjs'
import {libraryEntryV2} from '../../../src/data/library/catalog-records.mjs'
import {gameKey, guardedCatalogV2, peekCatalogV2} from '../../../src/data/library/catalog.mjs'
import {lockGame, lockUpgrade} from '../../../src/data/lock.mjs'
import {recordOpen, recordOpenV2} from '../../../src/data/storage/activity.mjs'
import {initializeIndex, ownedIndexesV2} from '../../../src/data/storage/index.mjs'
import {positionReader} from '../../../src/data/storage/read.mjs'
import {upgradeAutomatic} from '../../../src/data/storage/trial.mjs'
import {saveWriter, saveWriterV2} from '../../../src/data/storage/writer.mjs'
import {copyHome} from '../../../src/data/upgrade/copy-home.mjs'
import {inventoryTree} from '../../../src/data/upgrade/inventory.mjs'
import {openWriter} from '../../../src/data/upgrade/replay.mjs'

const root = join(import.meta.dirname,'../../..')
const rom = home => fs.readFileSync(home.path)
const timing = n => ({frameNumber:n,activeMs:n*17,capturedAt:1760000000000+n*17})

async function save(writer,kind,capture) {
  const state = writer.status()
  const result = await writer.submit({...state,kind,sequence:state.sequence+1,snapshot:capture})
  assert.equal(result.outcome,'committed')
  assert.equal(result.revision,state.revision+1)
  return result
}

test('rolling history upgrades lazily and a writable v1 duplicate stays independent', async t => {
  const f = storageFixture(t)
  fs.chmodSync(f.dir,0o700)
  const root = fs.realpathSync(f.dir)
  const build = nativeBuild()
  const shot = n => ({...savedMoment(build,n),activeMs:n*5000})
  const old = lockGame(game,root)
  try { await save(saveWriter(old),'detach',shot(1)) }
  finally { old.close() }
  const original = snapshot(join(root,'games'))
  const lease = await openWriter(root)
  const sealed = join(root,'rollback/v1')
  try {
    const lock = lease.claim({games:[game]}).sessions.get(gameKey(game))
    const positions = positionReader(build)
    const prior = ownedIndexesV2(lock).current
    assert.equal(positions.read(lock.dir,prior,'autosave:1'),null)
    assert.equal(positions.read(lock.dir,prior).manifest.activeMs,5000)
    const writer = saveWriterV2(lock,{positions})
    for (let i=2;i<=12;i++) await save(writer,'autosave',shot(i))
    const {current} = ownedIndexesV2(lock)
    assert.deepEqual(current.autosaves.map((_,i) =>
      positions.read(lock.dir,current,'autosave:'+(i+1)).manifest.activeMs),[60000,50000,40000,30000,20000])
  } finally { lease.close({abandon:true}) }
  assert.deepEqual(snapshot(join(sealed,'games')),original)
  const live = snapshot(root)
  const duplicate = join(f.root,'writable')
  assert.equal(recoverGbaHome(root,game,duplicate),fs.realpathSync(duplicate))
  const rollback = lockGame(game,duplicate)
  try {
    assert.equal(initializeIndex(rollback).revision,1)
    await save(saveWriter(rollback),'detach',shot(99))
    assert.equal(initializeIndex(rollback).revision,2)
  } finally { rollback.close() }
  assert.deepEqual(snapshot(root),live)
})

test('v1 rollback verifies a managed activity path omitted from the seal', async t => {
  const f = storageFixture(t)
  fs.chmodSync(f.dir,0o700)
  const root = fs.realpathSync(f.dir)
  const bytes = testRom()
  const id = gba.identify(bytes)
  const name = join('roms',gameKey(id)+'.gba')
  const path = join(root,name)
  const owner = lockGame(id,root)
  try {
    recordOpen(owner,{order:1},{path,playedAt:1,initial:{...savedMoment(expectedBuild,1),game:id}})
    await save(saveWriter(owner),'detach',savedMoment(expectedBuild,2))
  } finally { owner.close() }
  const upgraded = await openWriter(root)
  upgraded.close()
  assert.equal(fs.existsSync(join(root,'rollback/v1/roms')),false)
  const dest = join(f.root,'duplicate')
  assert.throws(() => recoverGbaHome(root,id,dest),{code:'ENOENT'})
  fs.writeFileSync(path,Buffer.alloc(bytes.length),{mode:0o600})
  assert.throws(() => recoverGbaHome(root,id,dest))
  assert.equal(fs.existsSync(dest),false)
  fs.writeFileSync(path,bytes)
  function checkLegacy(copy) {
    assert.equal(fs.existsSync(join(copy,'format.json')),false)
    assert.deepEqual(fs.readFileSync(join(copy,name)),bytes)
    for (const file of ['game.json','game.previous.json']) {
      const {record} = JSON.parse(fs.readFileSync(join(copy,'games',gameKey(id),file)))
      assert.equal(record.version,1)
      assert.equal(record.activity.path,join(copy,name))
    }
  }
  const before = inventoryTree(root)
  checkLegacy(recoverGbaHome(root,id,dest))
  assert.deepEqual(inventoryTree(root),before)

  // The next upgrade seals the unlisted ROM independently of the v1 tree.
  // A later change at the live path must not supersede its archived bytes.
  const current = await openWriter(root,{version:3})
  current.close()
  fs.renameSync(path,join(f.root,'unlisted.gba'))
  fs.writeFileSync(path,Buffer.alloc(bytes.length),{mode:0o600})
  const both = inventoryTree(root)
  const legacy = recoverGbaHome(root,id,join(f.root,'three-slot'),{originFormat:1})
  checkLegacy(legacy)
  const rollback = lockGame(id,legacy)
  try {
    assert.equal(initializeIndex(rollback).revision,2)
    await save(saveWriter(rollback),'detach',savedMoment(expectedBuild,3))
    assert.equal(initializeIndex(rollback).revision,3)
  } finally { rollback.close() }
  const released = recoverGbaHome(root,id,join(f.root,'released'),{originFormat:2})
  assert.equal(JSON.parse(fs.readFileSync(join(released,'format.json'))).version,2)
  assert.deepEqual(fs.readFileSync(join(released,name)),bytes)
  assert.deepEqual(inventoryTree(root),both)
})

// Run a real writer after owner death. No exception handlers can undo the
// selected boundary, and the archived player has no modern lease to consult.
function interrupt(archive,home,phase) {
  const run = spawnSync(process.execPath,['--experimental-ffi','--input-type=module','-e',`
    import {preparationLease} from './src/data/upgrade/lease.mjs'
    import {guardWriters} from './src/data/upgrade/guards.mjs'
    import {beginUpgrade,publishConversion} from './src/data/upgrade/convert.mjs'
    import {sealSnapshot} from './src/data/upgrade/snapshot.mjs'
    const ctx = guardWriters(beginUpgrade(preparationLease(process.env.TAMES_HOME)))
    if (process.argv[1] !== 'guarded') sealSnapshot(ctx)
    if (process.argv[1] === 'converted') publishConversion(ctx)
    process.kill(process.pid,'SIGKILL')
  `,phase],{cwd:root,env:{...archive.env,TAMES_HOME:home.dir,TERMGBA_HOME:home.dir},timeout:30000})
  assert.equal(run.signal,'SIGKILL',run.stderr.toString())
  assert.equal(JSON.parse(fs.readFileSync(join(home.dir,'upgrade.json'))).phase,phase)
}

async function rejectOld(archive,home,others,add) {
  const before = snapshot(home.dir)
  for (const {game,path} of [home,...others]) {
    await assert.rejects(async () => {
      const lock = archive.locks.lockGame(game,home.dir)
      try { await archive.launch.prepareLaunch(lock,archive.build,{path,direct:true}) }
      finally { lock.close({abandon:true}) }
    },error => ['ERECOVERY','ECATALOG','EACCES','EPERM'].includes(error.code) ||
      error.message === 'Check migration ownership and originals.')
  }
  assert.equal(archive.settings.openSettings({root:home.dir}).edit('user','volume',18).temporaryOnly,true)
  const refused = error => ['EACCES','ECATALOG'].includes(error.code)
  await assert.rejects(add.confirm(),refused)
  await assert.rejects(archive.activity.removeGame(home.dir,home.game),refused)
  assert.deepEqual(snapshot(home.dir),before)
}

async function exerciseV2(home,count) {
  const lease = await openWriter(home.dir)
  const positions = positionReader(nativeBuild())
  const player = mgba.open(rom(home))
  try {
    const lock = lease.claim({games:[home.game]}).sessions.get(gameKey(home.game))
    const initial = ownedIndexesV2(lock).current
    assert.equal(initial.autosaves,undefined)
    const read = () => positions.read(lock.dir,ownedIndexesV2(lock).current)
    const start = read()
    assert.deepEqual(start.payloads,home.automatic.saved.payloads)
    player.restore(generationSnapshot(start,start.ref))
    const writer = saveWriterV2(lock,{positions})
    let latest
    for (let i=1;i<=count;i++) {
      player.step(i%2 ? ['a'] : [])
      latest = captureMoment(player,{...timing(start.manifest.frameNumber+i),activeMs:start.manifest.activeMs+i*5000})
      const receipt = await save(writer,'autosave',latest)
      assert.equal(receipt.cleanup,'complete')
      if (i%100 === 0) process.stderr.write('Committed '+i+' autosaves\n')
    }
    const {current} = ownedIndexesV2(lock)
    assert.equal(current.revision,initial.revision+count)
    assert.deepEqual(current.slots,initial.slots)
    assert.deepEqual(current.undo,initial.undo)
    assert.equal(current.autosaves.length,5)
    for (let i=0;i<5;i++)
      assert.equal(positions.read(lock.dir,current,'autosave:'+(i+1)).manifest.activeMs,latest.activeMs-i*10000)
    assert.deepEqual(read().payloads,latest.payloads)
    assert.ok(fs.readdirSync(join(lock.dir,'generations')).length <= 12)
  } finally {
    player.close()
    lease.close({abandon:true})
  }
}

async function exerciseOld(archive,home) {
  assert.deepEqual(reopenV1(archive,home).generation.payloads,home.automatic.saved.payloads)
  const lock = archive.locks.lockGame(home.game,home.dir)
  const open = () => archive.mgba.open(rom(home))
  let player = open()
  try {
    const index = () => archive.index.initializeIndex(lock)
    const ref = index().histories[0].current
    player.restore(archive.snapshot.generationSnapshot(archive.generations.readGeneration(lock,ref),ref))
    const writer = archive.writer.saveWriter(lock)
    const capture = n => archive.snapshot.captureMoment(player,timing(n))
    for (const number of [1,2,3]) {
      const result = await archive.slots.loadSlot({lock,player,writer,open,timing:capture(60+number)},
        {number,revision:index().revision,confirmed:'load'})
      if (result.player) player = result.player
      assert.equal(result.status,'completed')
      const expected = home.slots[number-1].saved.payloads
      const actual = player.capture().payloads
      assert.deepEqual(actual.frame,expected.frame)
      assert.deepEqual(actual.battery,expected.battery)
    }
    player.step(['a'])
    await save(writer,'autosave',capture(70))
    player.step([])
    const last = capture(71)
    await save(writer,'detach',last)
    assert.equal(writer.status().closed,true)
    return last
  } finally {
    player.close()
    lock.close({abandon:true})
  }
}

test('sealed upgrade survives the archived writer and a writable rollback remains independent',async t => {
  const archive = await archivedPlayer(t)
  const {manual,clock,starter} = await createV1Homes(t,archive,{only:['manual','clock','starter']})
  const f = storageFixture(t)
  const file = join(f.root,'unplayed.gba')
  const unplayed = archive.cartridges.cartridgeRom('sram')
  fs.writeFileSync(file,unplayed,{mode:0o600})
  const options = {root:manual.dir,system:'gba',copy:false}
  const preview = await archive.imports.previewAdd(file,options)
  assert.equal((await preview.confirm()).status,'added')
  const others = [{game:preview.items[0].game,path:file},clock,starter]
  for (const phase of ['guarded','sealed','converted']) {
    const dir = join(f.root,phase)
    fs.cpSync(manual.dir,dir,{recursive:true})
    t.after(() => {
      for (const name of ['games/gba','roms/gba'])
        if (fs.existsSync(join(dir,name))) fs.chmodSync(join(dir,name),0o700)
    })
    const home = {...manual,dir}
    const add = await archive.imports.previewAdd(clock.path,{...options,root:dir,copy:true})
    assert.equal(add.counts.new,1)
    interrupt(archive,home,phase)
    await rejectOld(archive,home,others,add)
    const sealed = join(dir,'rollback/v1')
    const prior = phase === 'guarded' ? null : snapshot(sealed)
    for (let attempt=0;attempt<2;attempt++) {
      const lease = await openWriter(dir)
      lease.close()
      assert.equal(peekCatalogV2(dir).version,2)
      if (prior) assert.deepEqual(snapshot(sealed),prior)
    }
    if (phase !== 'sealed') continue
    const count = process.env.TAMES_ROLLBACK_STRESS === '1' ? 10000 : 12
    await exerciseV2(home,count)
    assert.deepEqual(snapshot(sealed),prior)
    const live = snapshot(dir)
    const duplicate = {...home,dir:join(f.root,'writable')}
    fs.cpSync(sealed,duplicate.dir,{recursive:true})
    const last = await exerciseOld(archive,duplicate)
    assert.deepEqual(reopenV1(archive,duplicate).generation.payloads,last.payloads)
    assert.deepEqual(snapshot(dir),live)
    t.diagnostic('Verified all three slots and detach after '+count+' v2 autosaves')
  }
})

// A transitional controller can be past the catalog read without holding
// catalog.lock. Suspend the real importer just before creating its copy.
test('a paused importer survives an in-place update without an upgrade touching its home',async t => {
  const f = storageFixture(t)
  fs.chmodSync(f.dir,0o700)
  const script = join(f.root,'src/app/v1-entry.mjs')
  fs.mkdirSync(dirname(script),{recursive:true})
  const file = join(f.root,'preview.gba')
  const {testRom} = await import('../../../src/diagnostics/test-rom.mjs')
  fs.writeFileSync(file,testRom())
  const preview = pathToFileURL(join(root,'src/data/preview.mjs')).href
  fs.writeFileSync(script,`
    import fs from 'node:fs'
    import {previewAdd} from ${JSON.stringify(preview)}
    const pending = await previewAdd(process.argv[3],{root:process.env.TAMES_HOME,system:'gba'})
    const open = fs.openSync
    fs.openSync = function(path,...args) {
      if (typeof path === 'string' && path.includes('/roms/gba/.import-')) {
        fs.openSync = open
        fs.writeSync(1,'copy')
        if (fs.readSync(0,Buffer.alloc(1)) !== 1) throw Error('Expected resume.')
      }
      return open(path,...args)
    }
    const result = await pending.confirm()
    if (result.status !== 'added') throw Error('Import failed.')
  `)
  const child = fork(script,['controller',file],{env:f.env,execArgv:['--experimental-ffi'],
    stdio:['pipe','pipe','pipe','ipc'],timeout:20000})
  const exit = once(child,'exit')
  let errors = ''
  child.stderr.on('data',bytes => { errors += bytes })
  try {
    const [pause] = await Promise.race([once(child.stdout,'data'),exit])
    assert.equal(pause?.toString(),'copy',errors)
    const before = f.snapshot()
    for (const update of [false,true]) {
      if (update) {
        fs.renameSync(script,script+'.old')
        fs.writeFileSync(script,'// Updated checkout\n')
      }
      await assert.rejects(openWriter(f.dir),{code:'EBUSY',owner:child.pid})
      assert.deepEqual(f.snapshot(),before)
    }
  } finally { child.stdin.end('1') }
  assert.deepEqual(await exit,[0,null],errors)
  const {peekCatalog} = await import('../../../src/data/library/catalog.mjs')
  const [row] = peekCatalog(f.dir).entries
  assert.deepEqual(fs.readFileSync(row.path),fs.readFileSync(file))
  assert.equal(fs.existsSync(join(f.dir,'format.json')),false)
})

// Keep the archived writer, reader and their private lock registry together.
function releasedModules(f) {
  const cwd = join(f.root,'release')
  fs.mkdirSync(cwd,{mode:0o700})
  const input = execFileSync('git',['archive','3f4094f2e31160a23d034f3746cfc1efcc037aff',
    'src/data','src/contracts','src/systems'],{cwd:root,maxBuffer:32<<20,
    env:{...f.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',
      GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_ALLOW_PROTOCOL:'file'}})
  execFileSync('tar',['-xf','-'],{cwd,input,env:f.env})
  const descriptor = v2Registry.resolve('gba')
  const stage = stageBridge(descriptor)
  try {
    fs.mkdirSync(join(cwd,'.native'),{mode:0o700})
    fs.copyFileSync(stage.path,join(cwd,'.native',descriptor.bridge),fs.constants.COPYFILE_EXCL)
  } finally { stage.close() }
  return name => import(pathToFileURL(join(cwd,'src/data',name+'.mjs')))
}

async function advanceAndReject(upgraded,id,bytes,saved) {
  const key = gameKey(id)
  const {sessions,guards} = upgraded.claim({games:[id],locks:['catalog'],existing:true})
  const lock = sessions.get(key)
  const positions = positionReader(candidateBuild)
  const read = () => positions.read(lock.dir,ownedIndexesV2(lock).current)
  const start = read()
  const session = openCandidateAdapter(boundaryIdentity(id,candidateBuild),bytes)
  try {
    session.restore(generationSnapshot(start,start.ref))
    for (let i=0;i<4;i++) session.step(['a'])
    await save(saveWriterV2(lock,{positions}),'detach',captureMoment(session,timing(10)))
  } finally { session.close() }
  const live = read()
  assert.equal(live.manifest.frameNumber,10)
  assert.notDeepEqual(live.payloads.frame,saved.payloads.frame)
  guardedCatalogV2(guards.catalog,catalog => { catalog.entries[0].favorite = true })
  const before = inventoryTree(upgraded.dir)
  const systems = createRegistry([{profile:gba,factory:'unavailable',bridge:null,
    builds:[{...candidateBuild,options:'0'.repeat(64)}]}])
  await assert.rejects(upgradeAutomatic(lock,{systems,rom:bytes,run:assert.fail,present:assert.fail}),
    {code:'EINCOMPATIBLE'})
  assert.deepEqual(inventoryTree(upgraded.dir),before)
}

for (const rollback of [false,true]) test(rollback
  ? 'a rejected migration resumes the sealed managed game in a writable v0.1.0 rollback'
  : 'a writable home opens a managed game and saves independently with the v0.1.0 writer',
  {skip:process.platform !== 'darwin' && 'The archived writer requires Mac storage'}, async t => {
    const f = storageFixture(t)
    fs.chmodSync(f.dir,0o700)
    const bytes = testRom()
    const id = gba.identify(bytes)
    const key = gameKey(id)
    const identity = boundaryIdentity(id,candidateBuild)
    const writer = await openWriter(f.dir)
    const source = writer.dir
    const external = join(f.root,'missing.gba')
    const path = join(source,'roms',key+'.gba')
    const player = openCandidateAdapter(identity,bytes)
    let saved
    try {
      const {guards,sessions} = writer.claim({games:[game,id],locks:['catalog']})
      fs.writeFileSync(path,bytes,{mode:0o600})
      guardedCatalogV2(guards.catalog,catalog => {
        catalog.entries.push(libraryEntryV2(id,path,2,{ordinal:1,managedCopy:hashPrivateFile(path,gba.maxBytes)}),
          libraryEntryV2({system:'gba',digest:'b'.repeat(64)},external,2,{ordinal:2}))
        catalog.nextOrder = 2
      })
      const lock = sessions.get(key)
      const positions = positionReader(candidateBuild)
      for (let i=0;i<5;i++) player.step([])
      recordOpenV2(lock,{key,order:1,visibility:2},{path,playedAt:10,initial:captureMoment(player,timing(5))},positions)
      player.step([])
      saved = captureMoment(player,timing(6))
      await save(saveWriterV2(lock,{positions}),'detach',saved)
    } finally {
      player.close()
      writer.close({abandon:true})
    }
    const upgraded = await openWriter(source,{version:3})
    const {operation} = JSON.parse(fs.readFileSync(join(source,'format.json')))
    const seal = join(source,'rollback/pre-m2-'+operation)
    const sealed = inventoryTree(seal)
    try {
      if (rollback) await advanceAndReject(upgraded,id,bytes,saved)
    } finally { upgraded.close({abandon:true}) }
    const before = inventoryTree(source)
    const space = t.mock.method(fs,'statfsSync',() => assert.fail('Copy must not reserve source space'))
    const destination = join(f.root,'writable home')
    if (rollback) {
      // Simulate a missing sealed file without touching either tree.
      const list = fs.readdirSync
      const missing = t.mock.method(fs,'readdirSync',(dir,...args) => {
        const names = list(dir,...args)
        return dir === seal ? names.filter(name => name !== 'format.json') : names
      })
      try { assert.throws(() => recoverGbaHome(source,id,destination),/Rollback evidence changed/) }
      finally { missing.mock.restore() }
      assert.equal(fs.existsSync(destination),false)
    }
    const dest = rollback ? recoverGbaHome(source,id,destination) : copyHome(source,destination)
    space.mock.restore()
    const copy = inventoryTree(dest)
    const original = new Set(before.filter(item => !item.dir).map(item => item.dev+':'+item.ino))
    for (const item of copy) if (!item.dir) assert.ok(!original.has(item.dev+':'+item.ino))
    assert.equal(fs.existsSync(join(dest,'rollback')),false)
    assert.equal(fs.statSync(join(dest,'games',gameKey(game),'session.lock')).size,0)
    const load = releasedModules(f)
    const {openWriter:openOld} = await load('upgrade/replay')
    const {peekCatalogV2:readCatalog} = await load('library/catalog')
    const {verifyManagedOwnership} = await load('library/managed')
    const {ownedIndexesV2:readIndexes} = await load('storage/index')
    const {positionReader:reader} = await load('storage/read')
    const {saveWriterV2:saveOld} = await load('storage/writer')
    const {openCandidateAdapter:openReleased} = await load('../systems/mgba/load')
    const {generationSnapshot:restore,timedCapture} = await load('../contracts/snapshot')
    const old = await openOld(dest)
    try {
      const [row,link] = readCatalog(dest).entries
      assert.equal(row.favorite,false)
      assert.equal(row.path,join(dest,'roms',key+'.gba'))
      assert.equal(link.path,external)
      assert.equal(verifyManagedOwnership(dest,row).verified,true)
      const lock = old.claim({games:[id],existing:true}).sessions.get(key)
      const positions = reader(candidateBuild)
      const {current,previous} = readIndexes(lock)
      for (const index of [current,previous]) assert.equal(index.activity.path,row.path)
      const start = positions.read(lock.dir,current)
      assert.deepEqual(start.payloads,saved.payloads)
      assert.equal(start.manifest.frameNumber,6)
      const session = openReleased(identity,fs.readFileSync(row.path))
      try {
        session.restore(restore(start,start.ref))
        assert.deepEqual(session.capture().payloads.frame,saved.payloads.frame)
        session.step([])
        const next = timedCapture(session.capture(),timing(7))
        await save(saveOld(lock,{positions}),'detach',next)
        assert.deepEqual(positions.read(lock.dir,readIndexes(lock).current).payloads,next.payloads)
      } finally { session.close() }
    } finally { old.close({abandon:true}) }
    assert.deepEqual(inventoryTree(seal),sealed)
    assert.deepEqual(inventoryTree(source),before)
  })

test('a writable home refuses busy, missing or pending sources and protected destinations', async t => {
  const f = storageFixture(t)
  fs.chmodSync(f.dir,0o700)
  const source = fs.realpathSync(f.dir)
  const dest = join(f.root,'copy')
  const missing = join(f.root,'missing')
  assert.throws(() => copyHome(missing,dest),{code:'ENOENT'})
  assert.throws(() => lockUpgrade(missing,true,true),{code:'ENOENT'})
  assert.equal(fs.existsSync(missing),false)
  assert.throws(() => copyHome(source,dest),{code:'ERECOVERY'})
  assert.deepEqual(fs.readdirSync(source),[])
  const writer = await openWriter(source)
  const session = writer.claim({games:[game]}).sessions.get(gameKey(game))
  try { assert.throws(() => copyHome(source,dest),{code:'EBUSY'}) }
  finally { writer.close() }
  const lock = lockGame(game,source,undefined,true)
  try { assert.throws(() => copyHome(source,dest),{code:'EBUSY'}) }
  finally { lock.close() }
  const alias = join(f.root,'alias')
  fs.symlinkSync(source,alias)
  assert.throws(() => copyHome(alias,dest),/existing storage/)
  assert.throws(() => copyHome(source,join(alias,'games','copy')),/outside protected/)
  assert.throws(() => copyHome(source,dest,{protectedRoots:[f.root]}),/outside protected/)
  for (const path of [join(source,'upgrade.json'),join(source,'catalog.pending.json'),
    join(session.dir,'import.json'),join(session.dir,'transition.json')]) {
    fs.writeFileSync(path,'pending',{mode:0o600})
    const before = inventoryTree(source)
    assert.throws(() => copyHome(source,dest),/pending/)
    assert.deepEqual(inventoryTree(source),before)
    fs.unlinkSync(path)
  }
  for (const path of [join(session.dir,'session.lock'),join(source,'migration.lock'),join(source,'upgrade.lock')]) {
    fs.renameSync(path,path+'.held')
    const before = inventoryTree(source)
    assert.throws(() => copyHome(source,dest))
    assert.deepEqual(inventoryTree(source),before)
    fs.renameSync(path+'.held',path)
  }
  assert.equal(fs.existsSync(dest),false)
  const before = inventoryTree(source)
  const make = fs.mkdtempSync
  t.mock.method(fs,'mkdtempSync',prefix => {
    const stage = make(prefix)
    fs.mkdirSync(dest,{mode:0o700})
    return stage
  })
  assert.throws(() => copyHome(source,dest),/exclusively/)
  assert.throws(() => copyHome(source,dest),/new destination/)
  assert.deepEqual(fs.readdirSync(dest),[])
  assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('.tames-copy-')),false)
  assert.deepEqual(inventoryTree(source),before)
})

test('a writable home rejects late stage damage and leaves a substituted folder alone', async t => {
  const f = storageFixture(t)
  fs.chmodSync(f.dir,0o700)
  const writer = await openWriter(f.dir)
  writer.close()
  const before = inventoryTree(writer.dir)
  const dest = join(f.root,'copy')
  const make = fs.mkdtempSync, sync = fs.fsyncSync
  let stage, substitute, injected
  t.mock.method(fs,'mkdtempSync',prefix => stage = make(prefix))
  t.mock.method(fs,'fsyncSync',fd => {
    sync(fd)
    if (injected || !stage || !fs.fstatSync(fd).isDirectory() || !fs.existsSync(join(stage,'format.json'))) return
    injected = true
    if (substitute) {
      fs.renameSync(stage,join(f.root,'moved'))
      fs.mkdirSync(stage,{mode:0o700})
    }
    fs.writeFileSync(join(stage,'library.backup.json'),'changed',{mode:0o600})
  })
  for (substitute of [false,true]) {
    injected = false
    assert.throws(() => copyHome(writer.dir,dest))
    assert.ok(injected)
    assert.equal(fs.existsSync(dest),false)
    assert.equal(fs.existsSync(stage),substitute)
    assert.deepEqual(inventoryTree(writer.dir),before)
  }
  assert.equal(fs.readFileSync(join(stage,'library.backup.json'),'utf8'),'changed')
})
