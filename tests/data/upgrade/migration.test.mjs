import {upgradeAutomatic} from '../../../src/data/storage/trial.mjs'
import {recover} from '../../../src/app/app.mjs'
import {runPlayerTrial} from '../../../src/app/controller.mjs'
import {runTrial, trialService} from '../../fixtures/legacy-runner.mjs'
import {restoreTrial} from '../../../src/runtime/trial.mjs'
import {createRegistry, v2Registry} from '../../../src/systems/registry.mjs'
import {openCandidateAdapter} from '../../../src/systems/mgba/load.mjs'
import {memoryPaint} from '../../fixtures/presentation.mjs'
import assert from 'node:assert/strict'
import {libraryPages} from '../../../src/app/library.mjs'
import {test} from 'node:test'
import fs from 'node:fs'
import {join} from 'node:path'
import {inflateRawSync,deflateRawSync} from 'node:zlib'
import {mgba,nativeBuild,restoreCheckpoint} from '../../fixtures/mgba.mjs'
import {generationSnapshot} from '../../../src/systems/mgba/compat.mjs'
import {captureMoment} from '../../../src/runtime/snapshot.mjs'
import {createV1} from '../../fixtures/v1.mjs'
import {cartridgeRom} from '../../fixtures/cartridges.mjs'
import {convertLegacy, migrateLibrary as migrate} from '../../../src/data/upgrade/migrate.mjs'
import {stageOffline} from '../../../src/data/upgrade/convert.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {classifyIndexes, inspectIndexesV2, ownedIndexesV2, publishIndexV2, checkpointIndex} from '../../../src/data/storage/index.mjs'
import {checksum} from '../../../src/contracts/records.mjs'
import {gameKey, readCatalog, updateCatalog} from '../../../src/data/library/catalog.mjs'
import {hideGame} from '../../../src/data/library/activity.mjs'
import {browse, locate, rowAction} from '../../../src/data/library/query.mjs'
import {resolveLaunch, resolveLaunchV2} from '../../../src/app/launch.mjs'
import {reconcileGame} from '../../../src/data/launch.mjs'
import {openSettingsV2} from '../../../src/data/settings-writer.mjs'
import {openCurrentWriter as openWriter, verifyFormat} from '../../../src/data/upgrade/replay.mjs'
import {positionReader, readGeneration} from '../../../src/data/storage/read.mjs'
import {prepareGenerationV2} from '../../../src/data/storage/generation.mjs'
import {indexV2Codec} from '../../../src/data/storage/schema.mjs'
import {archivedPlayer} from '../../fixtures/archived-v1.mjs'
import {createV1Homes, reopenV1} from '../../fixtures/v1-homes.mjs'
import {offlineController} from '../../fixtures/runner.mjs'
import {peekCatalogV2} from '../../../src/data/library/catalog.mjs'
import {storageRoot} from '../../../src/data/root.mjs'

const migrateLibrary = (root,paths) => migrate(root,paths,trialService(runTrial))

async function reopen(home, inspect, verify = trialService(runTrial)) {
  const writer = await openWriter(home.dir)
  try {
    const {lock,migration} = await reconcileGame(writer,home.game,home.path,verify,nativeBuild())
    const {current} = ownedIndexesV2(lock)
    const saved = positionReader(nativeBuild()).read(lock.dir,current)
    const settings = openSettingsV2({root:writer.dir,lease:writer,lock})
    try { return await inspect({lock,migration,current,saved,preferences:settings.review()}) }
    finally { await settings.close() }
  } finally { writer.close({abandon:true}) }
}

test('all flat styles survive newer three-slot progress and repeated v2 trials', async t => {
  const archive = await archivedPlayer(t)
  for (const style of [0,1,2,3]) {
    const {flat,mixed,clock} = await createV1Homes(t,archive,{
      style,
      only:style === 0 ? ['flat','mixed','clock'] : ['flat','mixed']
    })
    fs.chmodSync(join(mixed.dir,'Original fixture.gba'),0o600)
    const prior = reopenV1(archive,mixed).index
    assert.notEqual(prior.migration.ref.id,prior.histories[0].current.id)
    const folder = join(mixed.dir,'games/gba',mixed.game.digest)
    const old = archive.locks.lockGame(mixed.game,mixed.dir)
    try {
      assert.equal(archive.settings.openSettings({lock:old}).edit('game','volume',31).temporaryOnly,false)
    } finally { old.close() }
    const prefs = fs.readFileSync(join(folder,'settings.json'))
    const original = fs.readFileSync(join(flat.dir,flat.id+'.json'))
    assert.equal(JSON.parse(original).style,style)
    for (let pass = 0; pass < 3; pass++) {
      await reopen(mixed,({migration,current,saved,preferences}) => {
        assert.deepEqual(migration.current,prior.histories[0].current)
        assert.deepEqual(current.migration.ref,prior.migration.ref)
        for (const part of ['checkpoint','battery'])
          assert.equal(current.migration[part],prior.migration[part])
        assert.equal(current.migration.phase,'verified')
        assert.deepEqual(saved.payloads,mixed.automatic.saved.payloads)
        assert.deepEqual(fs.readFileSync(join(folder,'settings.json')),prefs)
        assert.equal(preferences.requested.volume,31)
        for (const dir of [mixed.dir,migration.rollback])
          assert.deepEqual(fs.readFileSync(join(dir,flat.id+'.json')),original)
      })
    }
    if (style === 0) {
      await reopen(clock,({saved}) => {
        assert.ok(saved.payloads.clock)
        assert.deepEqual(saved.payloads,clock.automatic.saved.payloads)
      })
      const file = join(mixed.dir,flat.id+'.srm')
      const bytes = fs.readFileSync(file)
      bytes[0] ^= 1
      fs.writeFileSync(file,bytes)
      await assert.rejects(reopen(mixed,assert.fail),{code:'ECONFLICT'})
    } else if (style === 1) {
      const file = join(folder,'game.json')
      const ambiguous = indexV2Codec.decode(fs.readFileSync(file),mixed.game)
      ambiguous.automatic = 'unresolved'
      ambiguous.histories.push({fingerprint:'f'.repeat(64),current:prior.migration.ref,previous:null})
      const bytes = indexV2Codec.encode(ambiguous)
      fs.writeFileSync(file,bytes)
      await assert.rejects(reopen(mixed,assert.fail,assert.fail),{code:'ECONFLICT'})
      assert.deepEqual(fs.readFileSync(file),bytes)
    }
  }
})

function advance(home, {lock,current,saved}) {
  const player = mgba.open(fs.readFileSync(home.path))
  try {
    player.restore(generationSnapshot(saved,saved.ref))
    for (let i=0;i<8;i++) player.step(['a'])
    const capture = captureMoment(player,{frameNumber:saved.manifest.frameNumber+8,
      activeMs:saved.manifest.activeMs+136,capturedAt:Date.now()})
    const reader = positionReader(nativeBuild())
    const ref = prepareGenerationV2(capture,false,home.game,reader)(lock,saved.ref.id)
    publishIndexV2(lock,current,checkpointIndex(current,capture.build,ref))
    return capture
  } finally { player.close() }
}

test('trial first, then import once and retain the pin through a changed save and reopen', async t => {
  const f = await createV1(t,2)
  fs.chmodSync(f.path,0o600)
  const home = {...f,game:id(f)}
  const raw = fs.readFileSync(join(f.dir,f.id+'.json'))
  await assert.rejects(reopen(home,assert.fail,async () => ({verified:false})),{code:'ECONFLICT'})
  assert.equal(fs.existsSync(join(f.dir,'games/gba',f.id,'game.json')),false)
  const rename = fs.renameSync
  const stop = t.mock.method(fs,'renameSync',(from,to) => {
    if (to.endsWith('/game.json')) throw Error('stopped after staging')
    return rename(from,to)
  })
  try { await assert.rejects(reopen(home,assert.fail),/stopped after staging/) }
  finally { stop.mock.restore() }
  const staged = fs.readdirSync(join(f.dir,'games/gba',f.id,'generations'))
  const pin = await reopen(home,({lock,migration,current,saved,preferences}) => {
    assert.equal(current.migration.phase,'converted')
    assert.deepEqual(staged,[current.migration.ref.id])
    assert.deepEqual(migration.current,current.migration.ref)
    assert.equal(preferences.requested.layout,'integer')
    advance(home,{lock,current,saved})
    return saved.ref
  })
  for (let i=0;i<2;i++) await reopen(home,({lock,current,migration}) => {
    assert.equal(current.migration.phase,'verified')
    assert.deepEqual(current.migration.ref,pin)
    assert.notDeepEqual(migration.current,pin)
    assert.deepEqual(readGeneration(lock,pin).payloads.battery,f.saved.ram)
    assert.deepEqual(fs.readFileSync(join(f.dir,f.id+'.json')),raw)
    assert.deepEqual(fs.readFileSync(join(migration.rollback,f.id+'.json')),raw)
  })
})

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

test('one upgrade ticket must restore the destination serialization before changing the active save',async t => {
  const f = await createV1(t,2)
  const rom = fs.readFileSync(f.path)
  await reopen({...f,game:id(f)},async ({lock,current,saved}) => {
    const upgrade = (run,present = assert.fail) => upgradeAutomatic(lock,{systems:v2Registry,rom,run,present})
    const {profile,factory,bridge,defaultBuild} = v2Registry.resolve('gba')
    const systems = createRegistry([{profile,factory,bridge,builds:[{...defaultBuild,options:'f'.repeat(64)}]}])
    await assert.rejects(upgradeAutomatic(lock,{systems,rom,run:assert.fail,present:assert.fail}),
      {code:'EINCOMPATIBLE'})
    assert.deepEqual(ownedIndexesV2(lock).current,current)

    const builds = []
    await assert.rejects(upgrade(({ticket,input}) => {
      const player = openCandidateAdapter(ticket.identity,rom)
      return restoreTrial({...player,restore(snapshot) {
        builds.push(snapshot.build.abi)
        if (builds.length === 2) throw Error('Destination rejected.')
        return player.restore(snapshot)
      }},ticket,input)
    }),/Destination rejected/)
    assert.deepEqual(builds,[3,4])
    assert.deepEqual(ownedIndexesV2(lock).current,current)
    const calls = []
    const result = await upgrade(request => {
      calls.push(request.ticket.kind)
      return runPlayerTrial(request)
    },picture => {
      const pending = {...picture,action:'frame',kind:'first',epoch:1,paneRevision:1,geometry:1,sequence:1,ticket:1}
      return {pending,receipt:memoryPaint(pending)}
    })
    assert.deepEqual(calls,['upgrade'])
    assert.equal(result.outcome,'committed')
    const after = ownedIndexesV2(lock).current
    assert.deepEqual(after.fallback,current.automatic)
    assert.equal(after.automatic.fingerprint,v2Registry.resolve('gba').defaultBuildId)
    assert.deepEqual(readGeneration(lock,saved.ref).payloads,saved.payloads)
  })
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

test('current recovery verifies a flat save on the installed GBA build and can retry', async t => {
  const f = await createV1(t,3)
  const game = id(f)
  fs.writeFileSync(join(f.dir,f.id+'.json.pid'),'2147483647',{mode:0o600})
  const destination = join(storageFixture(t).root,'recovered')
  const copy = () => recover({path:f.path,destination},{root:f.dir})
  await copy()
  const root = fs.realpathSync(destination)
  assert.equal(verifyFormat(root,3),true)
  const dir = join(root,'games',gameKey(game))
  const {current} = inspectIndexesV2(dir,game)
  assert.equal(current.automatic.fingerprint,v2Registry.resolve('gba').defaultBuildId)
  await copy()
  assert.deepEqual(inspectIndexesV2(dir,game).current,current)
})

test('private controller retries a stopped offline upgrade without rewinding later play', async t => {
  const f = await createV1(t,3)
  const game = id(f)
  const marker = join(f.dir,f.id+'.json.pid')
  const open = name => offlineController({[name]:f.dir},game,f.path)
  assert.equal(open('TAMES_HOME'),null)
  fs.writeFileSync(marker,String(process.pid),{mode:0o600})
  assert.throws(() => open('TAMES_HOME'),/still be running/)
  fs.writeFileSync(marker,'2147483647')
  const originals = () => ['.json','.json.pid','.srm'].map(ext => fs.readFileSync(join(f.dir,f.id+ext)))
  const before = originals()
  const dest = join(storageFixture(t).root,'offline')
  const menu = open('TAMES_HOME')
  assert.deepEqual(menu.actions,['cancel','copy'])
  assert.match(menu.message,/Quit.*Ctrl\+D.*TermGBA/)
  assert.equal((await menu.choose('cancel')).status,'cancelled')
  assert.equal(fs.existsSync(dest),false)
  const unlink = fs.unlinkSync
  const cut = t.mock.method(fs,'unlinkSync',path => {
    if (path.endsWith('/upgrade.json')) throw Error('interrupted at publication')
    return unlink(path)
  })
  try { await assert.rejects(menu.choose('copy',dest),/interrupted at publication/) }
  finally { cut.mock.restore() }
  assert.ok(fs.existsSync(join(dest,'upgrade.json')))
  const guards = () => ['migration','catalog','settings'].map(name => {
    const path = join(dest,name+'.lock')
    const stat = fs.lstatSync(path,{bigint:true})
    assert.equal(stat.mode & 0o777n,0o400n)
    return [stat.ino,fs.readFileSync(path)]
  })
  const inodes = guards()
  const result = await open('TERMGBA_HOME').choose('copy',dest)
  assert.equal(result.status,'copied')
  assert.equal(fs.existsSync(join(dest,'upgrade.json')),false)
  assert.equal(verifyFormat(result.root,3),true)
  const {operation} = JSON.parse(fs.readFileSync(join(dest,'format.json')))
  const archived = join(dest,'rollback','pre-m2-'+operation,'format.json')
  const prior = fs.readFileSync(archived)
  assert.equal(JSON.parse(prior).version,2)
  assert.equal(JSON.parse(prior).snapshot,null)
  const unexpected = join(dest,'rollback','pre-m2-other')
  fs.mkdirSync(unexpected,{mode:0o700})
  await assert.rejects(menu.choose('copy',dest),/destination/)
  fs.rmdirSync(unexpected)
  fs.writeFileSync(archived,Buffer.concat([prior,Buffer.from(' ')]))
  await assert.rejects(menu.choose('copy',dest),/Rollback evidence/)
  fs.writeFileSync(archived,prior)
  const home = {dir:result.root,game,path:f.path}
  const newest = await reopen(home, data => advance(home,data))
  for (const name of ['TAMES_HOME','TERMGBA_HOME']) {
    const retry = await open(name).choose('copy',dest)
    const dir = storageRoot({[name]:dest})
    const [row] = peekCatalogV2(dir).entries
    assert.deepEqual(row.game,game)
    assert.notDeepEqual(retry.current,result.current)
    await reopen({dir,game,path:name === 'TAMES_HOME' ? f.path : row.path},({saved,current}) => {
      assert.deepEqual(saved.ref,retry.current)
      assert.deepEqual(saved.payloads,newest.payloads)
      assert.deepEqual(current.migration.ref,result.current)
    })
    assert.deepEqual(guards(),inodes)
    assert.deepEqual(originals(),before)
  }
  const personal = join(dest,'personal')
  fs.writeFileSync(personal,'preserve',{mode:0o600})
  await assert.rejects(menu.choose('copy',dest),/destination/)
  assert.equal(fs.readFileSync(personal,'utf8'),'preserve')
  fs.unlinkSync(personal)
  const replaced = join(dest,'settings.lock')
  fs.renameSync(replaced,dest+'.prior')
  fs.writeFileSync(replaced,inodes[2][1],{mode:0o400})
  await assert.rejects(menu.choose('copy',dest))
  assert.deepEqual(originals(),before)
})

test('an interrupted offline copy never promotes rollback evidence to a playable selection', async t => {
  const f = await createV1(t,3)
  const game = id(f)
  fs.writeFileSync(join(f.dir,f.id+'.json.pid'),'2147483647',{mode:0o600})
  const request = {kind:'open',path:f.path}
  const inspect = async () => ({status:'ready'})
  for (const action of [request,{kind:'auto'},{kind:'resume'}]) {
    const result = await resolveLaunchV2(action,{root:f.dir,inspect})
    assert.equal(result.report?.reason,'old-session')
    assert.match(result.message,/tames recover/)
  }
  const root = stageOffline(game,f.dir,join(storageFixture(t).root,'copy'))
  assert.ok(fs.existsSync(join(root,'rollback/last.json')))
  for (const prepared of [false,true]) {
    if (prepared) (await openWriter(root)).close()
    const before = fs.readdirSync(root)
    assert.equal((await resolveLaunchV2({kind:'auto'},{root,inspect})).screen,'home')
    assert.equal((await resolveLaunchV2({kind:'resume'},{root,inspect})).report?.reason,'no-history')
    assert.equal((await resolveLaunchV2(request,{root,inspect})).report?.reason,'unfinished-copy')
    assert.deepEqual(fs.readdirSync(root),before)
  }
  const menu = offlineController({TAMES_HOME:f.dir},game,f.path)
  assert.equal((await menu.choose('copy',root)).status,'copied')
  assert.equal(peekCatalogV2(root).entries[0].legacy.status,'registered')
})

test('an offline home already played on v1 retains its nested sealed rollback', async t => {
  const f = await createV1(t,1)
  const game = id(f)
  const env = {TAMES_HOME:f.dir}
  fs.writeFileSync(join(f.dir,f.id+'.json.pid'),'2147483647',{mode:0o600})
  const root = stageOffline(game,f.dir,join(storageFixture(t).root,'upgrade'))
  assert.equal((await migrateLibrary(root,[f.path]))[0].status,'registered')
  const menu = offlineController(env,game,f.path)
  const first = await menu.choose('copy',root)
  assert.deepEqual(await menu.choose('copy',root),first)
  assert.equal(verifyFormat(root,3),true)
  const original = join(root,'rollback/v1/rollback/original.pid')
  assert.equal(fs.readFileSync(original,'utf8'),'2147483647')
  fs.writeFileSync(original,'2147483646')
  await assert.rejects(menu.choose('copy',root),/Rollback evidence/)
  assert.equal(fs.readFileSync(join(root,'rollback/original.pid'),'utf8'),'2147483647')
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
