import {memoryPaint} from '../fixtures/presentation.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {storageFixture, snapshot} from '../fixtures/storage.mjs'
import {createV1} from '../fixtures/v1.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {openRunner} from '../fixtures/legacy-runner.mjs'
import {openRecoveryRunner} from '../fixtures/candidate-runner.mjs'
import {playerServices} from '../../src/app/app.mjs'
import {openVerified, runnerFactory} from '../../src/app/controller.mjs'
import {launchResolved,launchSlot} from '../../src/app/launch.mjs'
import {fork} from 'node:child_process'
import {createRegistry,v2Registry} from '../../src/systems/registry.mjs'
import {gba, systemProfile} from '../../src/systems/profile.mjs'
import {candidateRecovery} from '../../src/app/recovery.mjs'
import {readArchive} from '../../src/data/library/selection.mjs'
import {stageManagedImport} from '../../src/data/library/managed.mjs'
import {addImportedGame} from '../../src/data/library/import.mjs'
import {openAdapter, registry as legacyRegistry} from '../fixtures/mgba.mjs'
import {loadCandidateAdapter} from '../../src/systems/mgba/load.mjs'
import {reconcileLibrary,withCatalogWriter} from '../../src/app/reconcile.mjs'
import {hideGame,removeGameV2} from '../../src/data/library/activity.mjs'
import {browse} from '../../src/data/library/query.mjs'
import {peekCatalog, gameKey} from '../../src/data/library/catalog.mjs'
import {lockGame, lockGuard} from '../../src/data/lock.mjs'
import {readGba} from '../../src/systems/identity.mjs'
import {parseCommand} from '../../src/app/cli.mjs'

function fixture(t, original, runner = openRunner) {
  const f = original ?? storageFixture(t)
  const path = original?.path ?? join(f.root, 'My test.gba')
  if (!original) fs.writeFileSync(path, keypadRom())
  const game = readGba(path).identity
  const pictures = []
  async function run(args, options = {}) {
    const result = await openVerified(parseCommand(args), {openRunner:runner,scripted:true, audioSink:'offline',
      root:f.dir, pane:{epoch:1}, view:{async request(type, request) {
        assert.equal(type, 'frame')
        pictures.push(request.frame)
        return memoryPaint(request)
      }}, ...options})
    if (result.runner) t.after(() => result.runner.disconnect())
    return result
  }
  return {...f, path, game, pictures, run, catalog: () => peekCatalog(f.dir)}
}
const check = result => assert.equal(result.screen, 'game', result.message ?? result.screen)
async function finish(result) {
  check(result)
  assert.equal((await result.runner.close()).code, 0)
  assert.ok(result.runner.receipt)
}

test('launch probes the selected system and never asks to locate an unsupported cartridge',async t => {
  const {resolveLaunch} = await import('../../src/app/launch.mjs')
  const {libraryEntry,updateCatalog} = await import('../../src/data/library/catalog.mjs')
  const f = fixture(t)
  const root = f.dir
  const game = {...f.game,system:'other'}
  await updateCatalog(root,catalog=>{catalog.entries.push(libraryEntry(game,f.path,1))})
  const before = f.snapshot()
  // The initial installation check has no selected cartridge.
  const probe = t.mock.fn(() => ({status:'ready'}))
  const inspect = request => request === undefined ? {status:'ready'} : probe(request)
  const unsupported = await resolveLaunch({kind:'play',id:'other:'+game.digest},{root,inspect})
  assert.equal(unsupported.screen,'library')
  assert.equal(unsupported.error,true)
  assert.equal(probe.mock.callCount(),0)
  assert.deepEqual(f.snapshot(),before)
  const result = await resolveLaunch({kind:'open',path:f.path},{root,inspect})
  assert.equal(probe.mock.callCount(),1)
  assert.deepEqual(probe.mock.calls[0].arguments,[{system:'gba'}])
  assert.equal(result.screen,'ready')
  assert.equal(result.identity.digest,f.game.digest)
  assert.deepEqual(f.snapshot(),before)
})

test('Home, preview, personal file and identical demo stay independent', async t => {
  const f = fixture(t)
  assert.equal((await f.run([])).screen, 'home')
  assert.equal((await f.run(['--resume'])).report.reason, 'no-history')
  assert.equal((await f.run(['--preview'])).screen, 'preview')
  await finish(await f.run(['--test-rom']))
  assert.equal(f.catalog().target, null)
  fs.writeFileSync(f.path,testRom())
  await finish(await f.run([f.path]))
  const catalog = f.catalog()
  assert.equal(catalog.entries.length, 1)
  assert.equal(catalog.entries[0].path, f.path)
  const demo = await f.run(['--test-rom'])
  assert.equal(demo.first.activity.status, 'demo')
  assert.equal(demo.runner.ready.resumed, true)
  await finish(demo)
  assert.deepEqual(f.catalog(),catalog)
})

test('restore by ID and auto, observe ownership, refuse missing and changed ROMs and preserve last target', async t => {
  const f = fixture(t)
  const first = await f.run([f.path])
  check(first)
  assert.equal(first.first.activity.status, 'target')
  assert.equal(f.catalog().target.key, gameKey(f.game))
  const frame = await first.runner.request('advance', {}, 50)
  const busy = await f.run([f.path])
  assert.equal(busy.report.reason, 'busy')
  assert.equal(busy.report.owner, first.runner.pid)
  await finish(first)
  const id = browse(f.catalog()).rows[0].id
  const resumed = await f.run(['resume', id])
  check(resumed)
  assert.deepEqual(f.pictures.at(-1).pixels, frame.result.frame.pixels)
  await finish(resumed)
  const paused = await f.run(['--resume-paused', '--video', 'blocks'])
  check(paused)
  assert.equal(paused.settings.actual.video, 'blocks')
  assert.equal(paused.first.audio.running, false)
  assert.deepEqual(paused.first.status.reasons,['wake'])
  assert.equal((await paused.runner.request('advance', {}, 1000)).status.frameNumber,frame.status.frameNumber)
  await finish(paused)
  const before = f.catalog()
  fs.unlinkSync(f.path)
  assert.equal((await f.run([])).screen, 'locate')
  fs.writeFileSync(f.path, testRom())
  assert.equal((await f.run(['resume',id])).report.reason, 'wrong-game')
  assert.deepEqual(f.catalog(), before)
})

test('a superseded first paint keeps one reservation and the exact stopped picture', async t => {
  const f = fixture(t)
  const first = await f.run([f.path])
  check(first)
  const saved = await first.runner.request('advance', {}, 100)
  await finish(first)
  const before = f.catalog()
  const paints = []
  const view = {paneRevision:1, async request(type, data) {
    paints.push(data)
    if (paints.length === 1) view.paneRevision = null
    return memoryPaint(data)
  }}
  const paused = []
  const result = await f.run([f.path], {view, async beforePresent(runner) {
    if (view.paneRevision === null) {
      await runner.request('event',{type:'blur'})
      paused.push(await runner.request('advance',{},5000))
      assert.deepEqual(f.catalog().target,before.target)
      assert.throws(() => lockGame(f.game,f.dir), {code:'EBUSY',owner:runner.pid})
      await runner.request('event',{type:'focus'})
      view.paneRevision = 2
    }
    return {epoch:view.paneRevision}
  }})
  check(result)
  assert.deepEqual(paints.map(p => p.geometry), [1,2])
  assert.equal(paints[0].session, paints[1].session)
  assert.notEqual(paints[0].ticket, paints[1].ticket)
  for (const paint of paints) {
    assert.deepEqual(paint.frame.pixels,saved.result.frame.pixels)
    assert.equal(paint.frameNumber,saved.status.frameNumber)
  }
  assert.equal(paused.length,1)
  for (const reply of [...paused,result.first]) {
    assert.equal(reply.status.activeMs,saved.status.activeMs)
    assert.equal(reply.audio.running,false)
  }
  assert.deepEqual(result.first.status.reasons,['wake'])
  assert.equal(f.catalog().nextOrder,before.nextOrder+1)
  assert.equal(result.first.activity.status,'target')
  await finish(result)
})

for (const closed of [true,false]) test('first paint fails closed on '+(closed?'shutdown':'a bad current receipt'), async t => {
  const f = fixture(t)
  const before = f.catalog()
  let writes = 0
  const view = {paneRevision:1, async request(type, data) {
    ++writes
    if (closed) view.paneRevision = null
    return {...memoryPaint(data), submitted:false}
  }}
  const result = await f.run([f.path], {view,beforePresent:() => view.paneRevision === null ? undefined : {epoch:1}})
  assert.equal(result.screen,'setup')
  assert.equal(writes,1)
  assert.deepEqual(f.catalog().target,before.target)
  lockGame(f.game,f.dir).close()
})

test('reserve before rendering, retain hidden state on failure and unhide only on success', async t => {
  const f = fixture(t)
  await finish(await f.run([f.path]))
  await hideGame(f.dir,f.game)
  assert.equal((await f.run([])).screen,'home')
  const other = join(f.root, 'Other.gba')
  fs.writeFileSync(other,testRom())
  await finish(await f.run([other]))
  const before = f.catalog()
  const failed = await f.run([f.path],{view:{request() {
    const current = f.catalog()
    assert.equal(current.nextOrder, before.nextOrder+1)
    assert.deepEqual(current.target,before.target)
    assert.ok(current.entries[0].hidden)
    return {submitted:false}
  }}})
  assert.equal(failed.screen,'setup')
  assert.equal(f.catalog().nextOrder,before.nextOrder+1)
  assert.deepEqual(f.catalog().target,before.target)
  assert.ok(f.catalog().entries[0].hidden)
  lockGame(f.game,f.dir).close()
  const opened = await f.run([f.path])
  await finish(opened)
  assert.equal(f.catalog().entries[0].hidden,false)
  assert.equal(f.catalog().target.key,gameKey(f.game))
})

test('unavailable build leaves all files untouched and invalid settings require explicit choice', async t => {
  const f = fixture(t)
  await finish(await f.run([f.path]))
  const before = f.snapshot()
  for (const args of [[],['--resume'],[f.path]]) {
    const response = await f.run(args, {inspect: async () => ({status:'missing'})})
    assert.equal(response.screen,'setup')
    assert.equal(response.error, args.length > 0)
    assert.deepEqual(f.snapshot(),before)
  }
  const config = join(f.dir,'config.json')
  fs.writeFileSync(config, '{"bindings":{"a":"z","b":"z"}}',{mode:0o600})
  const previous = f.catalog()
  const choice = await f.run([f.path])
  assert.equal(choice.screen,'settings-choice')
  assert.ok(choice.settings.errors.length)
  assert.deepEqual(f.catalog(),previous)
  for (const choice of ['defaults','last-good']) {
    const result = await f.run([f.path], {choice})
    check(result)
    assert.ok(result.settings.temporaryOnly)
    assert.equal(result.settings.actual.bindings.a,'z')
    await finish(result)
    assert.equal(fs.readFileSync(config,'utf8'), '{"bindings":{"a":"z","b":"z"}}')
  }
})

test('a corrupt catalog permits only verified paths, without changing visibility, orders or target', async t => {
  const f = fixture(t)
  await finish(await f.run([f.path]))
  await hideGame(f.dir,f.game)
  const primary = join(f.dir, 'library.json'), secondary = join(f.dir,'library.backup.json')
  fs.writeFileSync(primary,'damaged')
  const before = fs.readFileSync(secondary)
  assert.equal((await f.run([])).screen, 'repair')
  const opened = await f.run([f.path])
  check(opened)
  assert.match(opened.warning,/unavailable/)
  assert.equal(opened.first.activity.status,'unlisted')
  await finish(opened)
  assert.equal(fs.readFileSync(primary,'utf8'),'damaged')
  assert.deepEqual(fs.readFileSync(secondary),before)
  fs.writeFileSync(join(f.dir,f.game.digest+'.srm'), 'orphan', {mode:0o600})
  assert.equal((await f.run([f.path])).screen,'recovery')
})

test('lost indexes forbid journal replay and migration, while unrelated damage does not block a verified file', async t => {
  const f = fixture(t)
  const lock = lockGame(f.game, f.dir)
  const dir = lock.dir
  lock.close()
  for (const name of ['game.json','game.previous.json','transition.json'])
    fs.writeFileSync(join(dir,name),'damaged',{mode:0o600})
  const before = snapshot(dir)
  for (let restart=0; restart<2; restart++) {
    const refused = await f.run([f.path])
    assert.equal(refused.report.reason,'lost-indexes')
    assert.deepEqual(refused.report.actions,['inspect','copy'])
    assert.deepEqual(snapshot(dir),before)
    assert.ok(!fs.existsSync(join(f.dir,f.game.digest+'.json.pid')))
  }
  const other = join(f.root,'other.gba')
  fs.writeFileSync(other,testRom())
  await finish(await f.run([other]))
  assert.deepEqual(snapshot(dir),before)
})

for (const direct of [true,false]) test('v1 migration opens the exact picture before presentation, direct='+direct, async t => {
  const f = fixture(t, await createV1(t, 2))
  const old = fs.readFileSync(join(f.dir,f.id+'.json'))
  const result = await f.run(direct ? [f.path] : [])
  check(result)
  assert.equal(result.runner.ready.resumed,true)
  assert.equal(result.first.status.frameNumber,f.saved.frames)
  const opaque = f.saved.pixels.map(value => value | 0xff000000)
  assert.equal(f.pictures[0].pixels.length, opaque.length)
  assert.equal(f.pictures[0].pixels.findIndex((value, i) => value !== opaque[i]), -1)
  assert.equal(result.settings.requested.volume,70)
  await finish(result)
  assert.deepEqual(fs.readFileSync(join(f.dir,f.id+'.json')),old)
  assert.equal(f.catalog().target.key,gameKey(f.game))
})

test('a direct path cannot cold boot or substitute a different save after Locate recorded legacy evidence', async t => {
  const f = fixture(t, await createV1(t, 0))
  fs.unlinkSync(join(f.dir,'last.json'))
  assert.equal((await reconcileLibrary(f.dir))[0].status, 'locate')
  const before = f.catalog()
  const path = join(f.dir, f.id+'.json')
  const original = fs.readFileSync(path)
  const sidecar = join(f.dir,f.id+'.srm')
  const memory = fs.readFileSync(sidecar)
  fs.unlinkSync(path)
  fs.unlinkSync(sidecar)
  for (const modified of [false, true]) {
    if (modified) {
      fs.writeFileSync(path, original, {mode:0o600})
      fs.writeFileSync(sidecar, Buffer.alloc(memory.length, 91), {mode:0o600})
    }
    const result = await f.run([f.path])
    assert.equal(result.screen, 'recovery')
    assert.equal(result.report.reason, 'conflict')
    assert.deepEqual(f.catalog(),before)
    assert.equal(f.pictures.length,0)
  }
  fs.writeFileSync(sidecar, memory)
  await finish(await f.run([f.path]))
  assert.equal(f.catalog().target.key,gameKey(f.game))
})

test('a missing v1 target goes to Locate and never starts another available title', async t => {
  const f = fixture(t, await createV1(t, 1))
  fs.renameSync(f.path, f.path+'.moved')
  const result = await f.run([])
  assert.equal(result.screen,'locate')
  assert.deepEqual(result.entry.game,f.game)
  assert.equal(f.catalog().target,null)
  assert.equal(f.pictures.length,0)
})

test('a replaced path during the first picture cannot publish a library entry or retain a lock', async t => {
  const f = fixture(t)
  const failed = await f.run([f.path], {view:{async request(type, message) {
    fs.writeFileSync(f.path,testRom())
    return memoryPaint(message)
  }}})
  assert.equal(failed.screen,'recovery')
  assert.equal(f.catalog().target,null)
  assert.equal(f.catalog().entries.length,0)
  lockGame(f.game,f.dir).close()
})

test('direct reopen with a read-only library still requires an independently verified fenced game', async t => {
  const f = fixture(t)
  await finish(await f.run([f.path]))
  await hideGame(f.dir,f.game)
  const before = f.catalog()
  const marker = join(f.dir,'migration.lock')
  fs.unlinkSync(marker)
  async function reopen(choice = 'defaults') {
    fs.chmodSync(f.dir,0o500)
    try {
      const result = await f.run([f.path],{choice})
      if (result.runner) await finish(result)
      return result
    } finally { fs.chmodSync(f.dir,0o700) }
  }
  assert.equal((await reopen(null)).screen,'settings-choice')
  const result = await reopen()
  check(result)
  assert.equal(result.runner.ready.resumed,true)
  assert.equal(result.first.activity.status,'unlisted')
  assert.match(result.warning,/unavailable/)
  assert.deepEqual(f.catalog(),before)
  assert.equal(fs.existsSync(marker),false)
  const catalog = join(f.dir,'library.json')
  const original = fs.readFileSync(catalog)
  fs.writeFileSync(catalog,'ambiguous')
  assert.equal((await reopen()).screen,'repair')
  fs.writeFileSync(catalog,original)
  const folder = join(f.dir,'games',f.game.system,f.game.digest,'v1')
  fs.mkdirSync(folder,{mode:0o700})
  assert.equal((await reopen()).screen,'recovery')
  fs.rmdirSync(folder)
  fs.writeFileSync(marker,'blocked',{mode:0o400})
  assert.equal((await reopen()).screen,'recovery')
  fs.unlinkSync(marker)
  const battery = join(f.dir,f.game.digest+'.srm')
  fs.writeFileSync(battery,'unexpected',{mode:0o600})
  assert.equal((await reopen()).screen,'recovery')
  fs.unlinkSync(battery)
  const barrier = join(f.dir,f.game.digest+'.json.pid')
  fs.renameSync(barrier,barrier+'.aside')
  assert.equal((await reopen()).screen,'recovery')
  assert.equal(fs.existsSync(barrier),false)
  assert.deepEqual(f.catalog(),before)
})

test('Home and Library reconcile v1 once and repair never restores a hidden title', async t => {
  const {openMenu,repairFromMenu} = (await import('../../src/app/library.mjs')).libraryPages
  const f = fixture(t,await createV1(t,3))
  const calls = []
  const options = {root:f.dir,async reconcile(root) {
    const result = await reconcileLibrary(root)
    calls.push(result[0]?.status)
    return result
  }}
  const home = await openMenu(parseCommand(['--menu']),options)
  assert.deepEqual(home.model.items.map(item=>item.id),['console','settings','quit'])
  assert.deepEqual(calls,['registered'])
  const before = f.catalog()
  const game = join(f.dir,'games','gba',f.id)
  const missing = await openMenu(parseCommand([]),{root:f.dir,inspect:async()=>({status:'missing'})})
  assert.equal(missing.screen,'setup')
  assert.equal(missing.report.build.status,'missing')
  assert.match(missing.model.description,/npm run core/)
  const index = fs.readFileSync(join(game,'game.json'))
  const listing = await openMenu(parseCommand(['library']),options)
  assert.equal(listing.catalog.entries[0].legacy.status,'registered')
  assert.deepEqual(f.catalog(),before)
  assert.deepEqual(fs.readFileSync(join(game,'game.json')),index)
  await hideGame(f.dir,f.game)
  const hidden = f.catalog()
  for (const back of ['home','recovery']) {
    fs.writeFileSync(join(f.dir,'library.json'),'corrupt')
    const repair = await openMenu(parseCommand(['--menu']),options)
    assert.ok(repair.model.items.some(item=>item.id==='repair'))
    const page = await repairFromMenu({...options,back})
    assert.equal(page.screen,'home')
    assert.equal(calls.at(-1),'hidden')
    assert.ok(!page.model.items.some(item=>item.id==='library'||item.id==='repair'))
    assert.deepEqual(f.catalog(),hidden)
    assert.deepEqual(fs.readFileSync(join(game,'game.json')),index)
  }
  assert.equal((await openMenu(parseCommand([]),options)).screen,'home')
})

test('Open game launches a quoted local path through the verified runner and restores its checkpoint',async t=>{
  const {picker} = (await import('../../src/app/library.mjs')).libraryPages
  const f = fixture(t)
  const path = join(f.root,'- Island $USER & clouds.gba')
  fs.renameSync(f.path,path)
  const page = picker('open',{openRunner,root:f.dir,cwd:f.root,scripted:true,audioSink:'silent',pane:{epoch:1},
    view:{async request(_,message) {
      return memoryPaint(message)
    }}})
  page.handle({type:'paste',text:'"'+path+'"'})
  const enter = () => page.handle({type:'ui',key:{name:'return'}})
  const first = await enter()
  check(first)
  const at = await first.runner.request('advance',{},115)
  await finish(first)
  assert.equal(f.catalog().entries[0].path,path)
  const second = await enter()
  check(second)
  assert.equal(second.runner.ready.resumed,true)
  assert.equal(second.first.status.frameNumber,at.status.frameNumber)
  await finish(second)
})

import {keypadLog} from '../fixtures/keypad.mjs'
import {navigation,playSession,recoveryMenu,slotsMenu} from '../../src/app/routes.mjs'

function playFixture(result,source='kitty') {
  let clock=0
  const play=playSession(result,{pane:{epoch:1,source},now:()=>clock})
  const key=(name,down=true,extra={})=>play.input({type:'key',key:{name,eventType:down?'press':'release',...extra}},clock)
  async function tap(name) {
    const intent=await key(name)
    await key(name,false)
    return intent
  }
  async function advance(ms) {
    const reply=await result.runner.request('advance',{},clock+=ms)
    play.update(reply)
    return reply
  }
  function paint() { play.focus.presented(play.focus.status().epoch) }
  return {play,key,tap,advance,paint}
}

test('Play sends the ten physical controls and quick settings through one real game owner',async t=>{
  const f=fixture(t)
  // The scripted clock has no consumer for an offline device ring.
  const result=await f.run([f.path],{audioSink:'silent'})
  check(result)
  const {play,key,tap,advance}=playFixture(result)
  assert.match(play.picture().label,/Pause.*Detach.*My test/)
  await advance(50)
  for (const [bit,name] of ['z','x','backspace','return','right','left','up','down','s','a'].entries()) {
    await key(name)
    await advance(40)
    const trace=keypadLog((await result.runner.request('memory')).result)
    assert.equal(trace.samples.at(-1),1<<bit,name)
    await key(name,false)
    await advance(40)
  }
  await key('space')
  assert.equal((await advance(50)).status.speed,4)
  assert.equal(play.picture().toast,'4×')
  await key('space',false)
  assert.equal((await advance(10)).status.speed,1)
  await tap('h')
  assert.ok(play.picture().hideHud)
  await tap('m')
  assert.equal(play.picture().toast,'Muted')
  assert.equal(play.audio.muted,true)
  await tap('+')
  await tap('+')
  await tap('-')
  assert.equal(play.audio.volume,70)
  await tap('f')
  assert.equal(play.picture().layout,'Fill')
  await tap('f')
  assert.equal(play.picture().layout,'Integer')
  await tap('p')
  assert.equal(play.picture().smooth,true)
  await tap('g')
  assert.equal(play.picture().video,'Fast')
  await tap('p')
  assert.equal(play.picture().toast,'Sharp only')
  await tap('g')
  assert.equal(play.picture().video,'Blocks')
  await play.draw()
  await advance(750)
  await advance(750)
  assert.equal(play.picture().toast,'')
  assert.equal((await tap('escape')).screen,'pause')
  play.focus.presented(play.focus.status().epoch)
  assert.equal((await play.resume())?.kind,'play')
  play.focus.presented(play.focus.status().epoch)
  assert.equal((await key('d',true,{ctrl:true})).kind,'detach')
  await finish(result)
  const file=join(f.dir,'games','gba',f.game.digest,'settings.json')
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).overrides,
    {statusRow:false,volume:70,muted:true,layout:'integer',smooth:true,video:'blocks'})
  const resumed=await f.run(['--resume'])
  check(resumed)
  assert.equal(resumed.first.audio.muted,true)
  assert.equal(resumed.settings.actual.volume,70)
  assert.equal(resumed.settings.actual.statusRow,false)
  await finish(resumed)
})

test('searchable Pause never wakes a sleeping session. Resume consumes the wake at normal speed',async t=>{
  const f=fixture(t)
  await finish(await f.run([f.path]))
  const result=await f.run(['--resume-paused'])
  check(result)
  const {play,tap,key,advance,paint}=playFixture(result)
  const frame=play.status.frameNumber
  assert.match(play.picture().label,/Press a key/)
  const menu=await tap('f1')
  assert.equal(menu.screen,'pause')
  paint()
  assert.deepEqual(menu.model.items.map(row=>row.id),['resume','return-home','detach','slots','settings'])
  assert.deepEqual(menu.model.aside.frame.pixels,f.pictures.at(-1).pixels)
  menu.handle(await tap('/'))
  paint()
  menu.handle(await play.input({type:'paste',text:'slots'},0))
  assert.equal(menu.model.items.length,1)
  menu.handle(await tap('escape'))
  paint()
  assert.equal(menu.model.items.length,5)
  await tap('escape')
  assert.deepEqual(play.status.reasons,['wake'])
  assert.equal((await advance(100)).status.frameNumber,frame)
  assert.equal(play.audio.running,false)
  await play.draw()
  await tap('x')
  assert.deepEqual(play.status.reasons,[])
  await advance(40)
  assert.equal(keypadLog((await result.runner.request('memory')).result).samples.at(-1),0)
  await key('space')
  await advance(20)
  assert.equal(play.status.speed,4)
  const next=await tap('?')
  assert.equal(play.status.speed,1)
  assert.equal(play.audio.running,false)
  paint()
  const paused=play.status.frameNumber
  await advance(250)
  assert.equal(play.status.frameNumber,paused)
  assert.equal(next.handle(await tap('return')).kind,'resume')
  await play.resume()
  assert.equal(play.status.paused,false)
  assert.equal(play.status.speed,1)
  await finish(result)
})

test('an invalid scope keeps quick changes temporary and overrides the hidden row with a warning',async t=>{
  const f=fixture(t)
  const config=join(f.dir,'config.json')
  fs.writeFileSync(config,'bad',{mode:0o600})
  const result=await f.run([f.path],{choice:'defaults'})
  check(result)
  const {play,tap}=playFixture(result)
  await tap('h')
  await tap('-')
  assert.equal(play.settings.requested.volume,50)
  assert.equal(play.settings.requested.statusRow,false)
  assert.equal(play.picture().hideHud,false)
  assert.match(play.picture().label,/Temporary settings/)
  await finish(result)
  assert.equal(fs.readFileSync(config,'utf8'),'bad')
  assert.ok(!fs.existsSync(join(f.dir,'games','gba',f.game.digest,'settings.json')))
})

test('choosing Resume from search clears wake and quarantines Enter',async t=>{
  const f=fixture(t)
  await finish(await f.run([f.path]))
  const result=await f.run(['--resume-paused'])
  check(result)
  const {play,key,tap,paint,advance}=playFixture(result)
  const menu=await tap('f1')
  paint()
  menu.handle(await tap('/'))
  paint()
  for (const letter of 'res') menu.handle(await tap(letter))
  paint()
  assert.equal(menu.handle(await key('return')).kind,'resume')
  assert.equal((await play.resume())?.kind,'play')
  assert.deepEqual(play.status.reasons,[])
  assert.equal(play.status.speed,1)
  assert.equal(play.focus.status().owner,'play')
  await play.draw()
  await key('return')
  await key('return',false)
  await advance(36)
  assert.equal(keypadLog((await result.runner.request('memory')).result).samples.at(-1),0)
  await finish(result)
})

import {settingsMenu} from '../../src/app/preferences.mjs'
import {settingsChoice} from '../../src/ui/screens/settings.mjs'
function chooseItem(menu,id) {
  const index=menu.model.items.findIndex(item=>item.id===id)
  assert.ok(index>=0,menu.screen+' is missing '+id)
  const press=name=>menu.handle({type:'ui',key:{name}})
  press('home')
  for (let i=0;i<index;i++) press('down')
  return press('return')
}

test('Pause edits use the live owner, apply volume and toggle, and stop writing both scopes after an external edit',async t=>{
  const f=fixture(t)
  const result=await f.run([f.path],{audioSink:'silent'})
  check(result)
  const {play,advance,tap,paint}=playFixture(result)
  await assert.rejects(play.preferences({op:'read'}))
  const paused=await tap('f1')
  paint()
  let page=await settingsMenu({play,frame:paused.model.aside.frame})
  assert.equal(page.scope,'game')
  page=await chooseItem(page,'volume')
  assert.equal(play.audio.volume,70)
  page=await chooseItem(page,'speedMode')
  assert.equal(page.report.actual.speedMode,'toggle')
  page=await chooseItem(page,'scope')
  assert.equal(page.scope,'user')
  fs.writeFileSync(join(f.dir,'config.json'),'changed',{mode:0o600})
  page=await chooseItem(page,'volume')
  assert.match(page.model.warning,/Temporary/)
  page=await chooseItem(page,'scope')
  page=await chooseItem(page,'volume')
  assert.equal(play.audio.volume,80)
  await play.resume()
  await play.draw()
  await tap('space')
  assert.equal((await advance(50)).status.speed,4)
  await tap('space')
  assert.equal((await advance(50)).status.speed,1)
  await tap('-')
  assert.equal(play.audio.volume,70)
  await finish(result)
  assert.equal(fs.readFileSync(join(f.dir,'config.json'),'utf8'),'changed')
  const file=join(f.dir,'games','gba',f.game.digest,'settings.json')
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).overrides,{volume:70,speedMode:'toggle'})
})

test('game reset before launch checks the exact reviewed settings before backing up',async t=>{
  const f=fixture(t)
  await finish(await f.run([f.path]))
  const file=join(f.dir,'games','gba',f.game.digest,'settings.json')
  fs.writeFileSync(file,'invalid',{mode:0o600})
  const before=await f.run([f.path])
  assert.equal(before.screen,'settings-choice')
  const choose=report=>chooseItem(chooseItem(settingsChoice(report),'reset'),'reset').choice
  const choice=choose(before.settings)
  fs.writeFileSync(file,'updated')
  const stale=await f.run([f.path],{choice})
  assert.equal(stale.screen,'settings-choice')
  assert.equal(fs.readFileSync(file,'utf8'),'updated')
  const fresh=await f.run([f.path],{choice:choose(stale.settings)})
  check(fresh)
  assert.equal(fresh.settings.temporaryOnly,false)
  assert.equal(fresh.runner.ready.resumed,true)
  await finish(fresh)
  assert.ok(f.snapshot().some(([path,bytes])=>path.includes('backup')&&bytes?.toString()==='updated'))
})

import {classifyIndexes} from '../../src/data/storage/index.mjs'
import {prepareGenerationV2, readGeneration} from '../../src/data/storage/generation.mjs'
import {cartridgeRom} from '../fixtures/cartridges.mjs'

async function damagedGame(t,damage) {
  const f=fixture(t,undefined,openRecoveryRunner)
  fs.writeFileSync(f.path,cartridgeRom('sram'))
  const game=readGba(f.path).identity
  for (const ms of [380,420]) {
    const result=await f.run([f.path],{audioSink:'silent'})
    check(result)
    await result.runner.request('advance',{},ms)
    await finish(result)
  }
  const lock=lockGame(game,f.dir)
  let earlier
  try {
    const history=classifyIndexes(lock).current.index.histories[0]
    earlier=readGeneration(lock,history.previous)
    if (damage==='both' || damage==='primary') fs.unlinkSync(join(lock.dir,'game.json'))
    if (damage==='both') fs.unlinkSync(join(lock.dir,'game.previous.json'))
    if (damage==='state') fs.unlinkSync(join(lock.dir,'generations',history.current.id,'state.bin'))
  } finally { lock.close() }
  let menu,choices
  for (let pass=0;pass<2;pass++) {
    const failure=await f.run([f.path])
    assert.equal(failure.screen,'recovery')
    menu=await recoveryMenu({...failure,root:f.dir})
    const ids=menu.model.items.map(item=>item.id)
    if (!pass) {
      choices=ids
      await menu.close()
    } else {
      t.after(menu.close)
      assert.deepEqual(ids,choices)
    }
  }
  return {...f,game,menu,earlier}
}

async function pathPrompt(menu,id,path) {
  const field=await chooseItem(menu,id)
  assert.equal(field.owner,'field')
  await field.handle({type:'paste',text:path})
  return field.handle({type:'ui',key:{name:'return'}})
}

for (const damage of ['state','primary']) test('Recovery restores the precise earlier save after '+damage+' loss',async t=>{
  const f=await damagedGame(t,damage)
  const destination=join(f.root,'kept')
  const before=f.snapshot()
  const prompt=await pathPrompt(f.menu,'restore-earlier',destination)
  assert.match(prompt.model.consequence,/Checkpoint from/)
  assert.throws(()=>lockGame(f.game,f.dir),{code:'EBUSY'})
  const again=await chooseItem(prompt,'cancel')
  assert.ok(!fs.existsSync(destination))
  assert.deepEqual(f.snapshot(),before)
  const confirm=await pathPrompt(again,'restore-earlier',destination)
  const replay=await chooseItem(confirm,'accept')
  assert.equal(replay.kind,'retry',replay.model?.warning)
  assert.ok(fs.existsSync(join(destination,'backup.json')))
  const lock=lockGame(f.game,f.dir)
  try {
    const base=classifyIndexes(lock).current.index
    assert.deepEqual(base.pins,[replay.ref])
    assert.deepEqual(readGeneration(lock,replay.ref),f.earlier)
  } finally { lock.close() }
  const resumed=await f.run(['--resume-paused'])
  check(resumed)
  assert.equal(resumed.first.status.frameNumber,f.earlier.manifest.frameNumber)
  assert.equal(resumed.first.status.activeMs,f.earlier.manifest.activeMs)
  assert.deepEqual(Buffer.from(f.pictures.at(-1).pixels.buffer),f.earlier.payloads.frame)
  assert.deepEqual((await resumed.runner.request('memory')).result,f.earlier.payloads.battery)
  await finish(resumed)
})

test('Recovery offers only inspection and a new copy after both indexes are lost',async t=>{
  const f=await damagedGame(t,'both')
  assert.deepEqual(f.menu.model.items.map(item=>item.id),['inspect','copy','cancel'])
  const before=f.snapshot()
  const page=await pathPrompt(f.menu,'copy',join(f.root,'raw backup'))
  assert.match(page.model.warning,/unverified/)
  assert.deepEqual(f.snapshot(),before)
  const info=await chooseItem(page,'inspect')
  assert.match(info.model.description,/Index missing/)
  await f.menu.close()
})

test('cartridge trial requires a separate review after backup and can be cancelled and repeated',async t=>{
  const f=await damagedGame(t,'state')
  const before=f.snapshot()
  const confirm=await pathPrompt(f.menu,'trial',join(f.root,'first copy'))
  assert.equal(confirm.owner,'confirm',confirm.model.warning)
  assert.match(confirm.model.consequence,/last in-game save/)
  assert.match(confirm.model.consequence,/32768 bytes/)
  const back=await chooseItem(confirm,'cancel')
  assert.deepEqual(f.snapshot(),before)
  const retry=await pathPrompt(back,'trial',join(f.root,'second copy'))
  const result=await chooseItem(retry,'accept')
  assert.equal(result.kind,'retry',result.model?.warning)
  const restored=await f.run(['--resume-paused'])
  check(restored)
  assert.equal(restored.runner.ready.resumed,true)
  await finish(restored)
})

test('retrying a video fallback never saves the downgrade or cycles away from the requested mode',async t=>{
  const f=fixture(t)
  const result=await f.run([f.path])
  check(result)
  const {tap,play}=playFixture(result)
  play.output.reason='Upload failed'
  play.output.protocol='blocks'
  for (let i=0;i<2;i++) {
    assert.equal((await tap('g')).kind,'retry-video')
    assert.equal(play.settings.requested.video,'sharp')
    assert.equal(fs.existsSync(join(f.dir,'games','gba',f.game.digest,'settings.json')),false)
  }
  play.output.reason=''
  await tap('g')
  assert.equal(play.settings.requested.video,'fast')
  play.output.reason='Graphics unconfirmed'
  await tap('g')
  assert.equal(play.settings.requested.video,'fast')
  await finish(result)
  const resumed=await f.run(['--resume'])
  check(resumed)
  assert.equal(resumed.settings.requested.video,'fast')
  await finish(resumed)
})

test('slot commands under the runner lock preserve Undo through detach and exact reopen',async t=>{
  const f=fixture(t)
  const result=await f.run([f.path],{audioSink:'silent'})
  check(result)
  const {runner}=result
  const slot=async (action,revision,other={})=>(await runner.request('slots',{action,revision,...other})).result
  await assert.rejects(slot('read'))
  const first=await runner.request('advance',{},110)
  const one=(await runner.request('memory')).result
  await runner.request('event',{type:'menu'})
  const start=await slot('read')
  assert.equal(start.slots.length,3)
  assert.equal((await slot('save',start.revision,{number:1,name:'At the bridge'})).status,'committed')
  const saved=await slot('read')
  assert.equal(saved.slots[0].name,'At the bridge')
  await runner.request('event',{type:'resume'})
  const second=await runner.request('advance',{},470)
  const two=(await runner.request('memory')).result
  assert.notDeepEqual(one,two)
  await runner.request('event',{type:'menu'})
  assert.equal((await slot('load',saved.revision,{number:1,confirmed:'load'})).status,'completed')
  assert.deepEqual((await runner.request('memory')).result,one)
  const loaded=(await runner.request('status')).status
  assert.equal(loaded.frameNumber,first.status.frameNumber)
  assert.deepEqual(loaded.reasons,['menu'])
  await finish(result)
  const resumed=await f.run(['--resume-paused'],{audioSink:'silent'})
  check(resumed)
  const next=resumed.runner
  await next.request('event',{type:'menu'})
  const state=(await next.request('slots',{action:'read'})).result
  assert.equal(state.undo.frameNumber,second.status.frameNumber)
  const undone=await next.request('slots',{action:'undo',revision:state.revision,confirmed:'undo'})
  assert.equal(undone.result.status,'completed')
  assert.equal(undone.status.activeMs,second.status.activeMs)
  assert.deepEqual((await next.request('memory')).result,two)
  assert.equal((await next.request('slots',{action:'read'})).result.undo,null)
  await finish(resumed)
})

import {clockRom} from '../fixtures/cartridges.mjs'
import {readBackup} from '../../src/data/storage/portable.mjs'

async function enterPath(page,text) {
  assert.equal(page.owner,'field')
  await page.handle({type:'paste',text})
  return page.handle({type:'ui',key:{name:'return'}})
}

test('portable save review, failed backup, cancel and adoption preserve the frozen source or start from the verified copy',async t=>{
  const f=fixture(t)
  fs.writeFileSync(f.path,cartridgeRom('sram'))
  const result=await f.run([f.path],{audioSink:'silent'})
  check(result)
  const {play,tap,advance}=playFixture(result)
  await advance(360)
  await tap('f1')
  const memory=async ()=>(await result.runner.request('memory')).result
  const before=await memory()
  const saved=join(f.root,'original')
  const portable=async ()=>chooseItem(await slotsMenu(play),'portable')
  const prompt=await enterPath(chooseItem(await portable(),'cartridge'),saved)
  assert.match(prompt.model.consequence,/sram · 32768 bytes · Clock none/)
  assert.ok(prompt.model.consequence.includes(saved))
  assert.equal((await chooseItem(prompt,'accept')).screen,'slots')
  assert.deepEqual(readBackup(saved).battery,before)
  await result.runner.request('event',{type:'resume'})
  await result.runner.request('key',{action:'a',down:true,source:'kitty'})
  await advance(360)
  await result.runner.request('event',{type:'menu'})
  const current=await memory()
  assert.notDeepEqual(current,before)
  const position=play.status.frameNumber
  async function trial(path) {
    const choose=await enterPath(chooseItem(await portable(),'import'),saved)
    const review=await enterPath(choose,path)
    for (const value of [saved,path,'sram','32768','Clock none']) assert.ok(review.model.consequence.includes(value))
    return chooseItem(review,'accept')
  }
  const failed=await trial(saved)
  assert.equal(failed.screen,'slots')
  assert.match(failed.model.warning,/verify/)
  assert.deepEqual(await memory(),current)
  const proposed=await trial(join(f.root,'cancelled'))
  assert.equal(proposed.screen,'confirm')
  assert.match(proposed.model.consequence,/in-game save/)
  await proposed.handle({type:'cancel'})
  assert.deepEqual(await memory(),current)
  assert.equal(play.status.frameNumber,position)
  await trial(join(f.root,'unconfirmed'))
  const refreshed=await play.slots({action:'read'})
  assert.equal((await play.slots({action:'adopt',confirmed:'adopt',revision:refreshed.revision})).status,'unavailable')
  assert.deepEqual(await memory(),current)
  const backup=join(f.root,'backup')
  const final=await trial(backup)
  assert.deepEqual(fs.readFileSync(join(backup,'frozen','battery.srm')),current)
  const after=await chooseItem(final,'accept')
  assert.equal(after.screen,'slots')
  assert.equal(play.status.activeMs,0)
  // This fixture increments the first byte once per cold boot. Import
  // runs the cartridge, while a checkpoint restore must not run it again.
  const booted=Buffer.from(before)
  booted[0]++
  assert.deepEqual(await memory(),booted)
  assert.deepEqual(readBackup(saved).battery,before)
  await finish(result)
  const restarted=await f.run(['--resume-paused'])
  check(restarted)
  assert.deepEqual((await restarted.runner.request('memory')).result,booted)
  await finish(restarted)
})

test('a delayed trial returns to adoption review after retry, with Cancel still available',async()=>{
  const history=[]
  const state={status:'ready',revision:1,slots:[],portable:true}
  const play={info:{snapshots:true},title:'Fixture',async slots({action}){
    history.push(action)
    if (action==='read') return state
    if (action==='inspect') return {header:{game:{system:'gba',digest:'a'.repeat(64)},
      cartridge:'sram',size:32768,clock:'none',ref:{hash:'b'.repeat(64)}}}
    if (action==='trial') return {status:'uncertain'}
    if (action==='retry') return {verified:true,explanation:'Start from the in-game save.'}
    if (action==='cancel') return {status:'cancelled'}
    assert.fail(action)
  }}
  const portable=chooseItem(await slotsMenu(play),'portable')
  const backup=await enterPath(chooseItem(portable,'import'),'/source')
  const interrupted=await chooseItem(await enterPath(backup,'/backup'),'accept')
  assert.equal(interrupted.screen,'slot-retry')
  const confirm=await chooseItem(interrupted,'retry')
  assert.equal(confirm.owner,'confirm')
  assert.match(confirm.model.consequence,/Start from the in-game save/)
  await chooseItem(confirm,'cancel')
  assert.deepEqual(history,['read','inspect','trial','retry','cancel','read'])
})

test('a clock game offers a complete checkpoint and the owner denies a forced cartridge export',async t=>{
  const f=fixture(t)
  fs.writeFileSync(f.path,clockRom())
  const result=await f.run([f.path],{audioSink:'silent'})
  check(result)
  const {play,tap,advance}=playFixture(result)
  await advance(420)
  await tap('f1')
  const portable=chooseItem(await slotsMenu(play),'portable')
  assert.match(portable.model.description,/clock/)
  assert.deepEqual(portable.model.items.map(i=>i.id),['checkpoint'])
  const destination=join(f.root,'clock')
  await assert.rejects(play.slots({action:'export',kind:'cartridge',destination,confirmed:'export'}),{code:'EUNSUPPORTED'})
  assert.ok(!fs.existsSync(destination))
  const prompt=await enterPath(chooseItem(portable,'checkpoint'),destination)
  assert.match(prompt.model.consequence,/Clock included/)
  await chooseItem(prompt,'accept')
  assert.ok(readBackup(destination).payloads.clock)
  await finish(result)
})

test('a moved game during cartridge confirmation invalidates the trial and permits a new review',async t=>{
  const f=await damagedGame(t,'state')
  const before=f.snapshot()
  const trial=await pathPrompt(f.menu,'trial',join(f.root,'first backup'))
  const away=join(f.root,'moved.gba')
  fs.renameSync(f.path,away)
  const failed=await chooseItem(trial,'accept')
  assert.match(failed.model.warning,/Could not confirm/)
  fs.renameSync(away,f.path)
  assert.deepEqual(f.snapshot(),before)
  const fresh=await pathPrompt(failed,'trial',join(f.root,'fresh backup'))
  assert.equal(fresh.owner,'confirm',fresh.model?.warning ?? fresh.kind ?? fresh.screen)
  assert.equal((await chooseItem(fresh,'accept')).kind,'retry')
  await finish(await f.run(['--resume-paused']))
})

test('two path launches under catalog failure keep distinct owners and hidden IDs private',async t=>{
  const f=fixture(t)
  const other=join(f.root,'Second.gba')
  fs.writeFileSync(other,testRom())
  const b=readGba(other).identity
  await finish(await f.run([f.path]))
  await finish(await f.run([other]))
  const id='gba:'+f.game.digest
  await hideGame(f.dir,f.game)
  const hidden=f.catalog()
  assert.equal(hidden.target.key,gameKey(b))
  const denied=await f.run(['resume',id])
  assert.equal(denied.screen,'library')
  assert.equal(denied.error,true)

  const file=join(f.dir,'library.json')
  const intact=fs.readFileSync(file)
  fs.writeFileSync(file,'damaged')
  assert.equal((await f.run(['resume',id])).screen,'repair')
  const a=await f.run([f.path])
  check(a)
  assert.equal(a.first.activity.status,'unlisted')
  assert.match(a.warning,/unavailable/)
  assert.throws(()=>lockGame(f.game,f.dir),{code:'EBUSY'})
  assert.equal(fs.readFileSync(file,'utf8'),'damaged')
  fs.writeFileSync(file,intact)
  fs.chmodSync(f.dir,0o500)
  try {
    const second=await f.run([other],{choice:'defaults'})
    check(second)
    assert.match(second.warning,/unavailable/)
    assert.equal(second.first.activity.status,'unlisted')
    assert.throws(()=>lockGame(b,f.dir),{code:'EBUSY'})
    await finish(second)
    assert.throws(()=>lockGame(f.game,f.dir),{code:'EBUSY'})
    await finish(a)
  } finally { fs.chmodSync(f.dir,0o700) }
  for (const identity of [f.game,b]) lockGame(identity,f.dir).close()
  assert.deepEqual(f.catalog(),hidden)
  assert.equal((await f.run(['resume',id])).screen,'library')
  await finish(await f.run([f.path]))
  assert.equal(f.catalog().target.key,gameKey(f.game))
  const byId=await f.run(['resume',id])
  assert.equal(byId.runner.ready.resumed,true)
  await finish(byId)
})

import {once} from 'node:events'
import {MessageChannel} from 'node:worker_threads'
import {boundaryIdentity, fingerprintId} from '../../src/contracts/records.mjs'
import {timedCapture} from '../../src/contracts/snapshot.mjs'
import {frameDelivery} from '../../src/runtime/frames.mjs'
import {presentFirst} from '../../src/app/startup.mjs'
import {prepareLaunchV2, repairActivityV2} from '../../src/data/launch.mjs'
import {openCurrentWriter as openWriter} from '../../src/data/upgrade/replay.mjs'
import {runStorageWorkerV2} from '../../src/data/storage/worker.mjs'
import {checkpointIndex, initializeIndexV2, inspectIndexesV2, publishIndexV2} from '../../src/data/storage/index.mjs'
import {indexV2Codec} from '../../src/data/storage/schema.mjs'
import {positionReader} from '../../src/data/storage/read.mjs'
import {libraryEntryV2} from '../../src/data/library/catalog-records.mjs'
import {editCatalogV2, peekCatalogV2} from '../../src/data/library/catalog.mjs'
import {expectedBuild} from '../../src/systems/mgba/compat.mjs'
import {savedMoment} from '../fixtures/records.mjs'

function launchHome(t) {
  const f = fixture(t)
  const root = fs.realpathSync(f.dir)
  fs.chmodSync(root,0o700)
  const other = join(f.root,'Other.gba')
  fs.writeFileSync(other,testRom())
  let serial = 0
  async function start(path = f.path, options = {}, prepareTransition) {
    const game = readGba(path).identity
    const session = 'launch-' + ++serial
    const {port1,port2} = new MessageChannel()
    const receive = () => once(port1,'message').then(([message]) => message)
    const ready = receive()
    const route = {path,direct:true,...options}
    await runStorageWorkerV2(port2, {root,game,session,route,build:expectedBuild,
      identity:boundaryIdentity(game,expectedBuild)}, legacyRegistry, {openWriter,prepareLaunchV2}, prepareTransition)
    const info = await ready
    if (!info.ready) {
      port1.close()
      throw Object.assign(Error('Launch failed.'),{code:info.error})
    }
    let id = 0, closed = false
    async function close() {
      if (closed) return
      closed = true
      const done = once(port1,'close')
      port1.postMessage({op:'release',request:{abandon:true}})
      await done
    }
    t.after(close)
    const index = () => inspectIndexesV2(join(root,'games',game.system,game.digest),game).current
    function send(op,request) {
      const answer = receive()
      port1.postMessage({id:++id,op,request})
      return answer
    }
    let snapshot = info.resume?.snapshot ?? {...savedMoment(expectedBuild,serial),game}
    if (route.launchSlot && info.resume)
      snapshot = timedCapture(snapshot,{...info.resume,capturedAt:info.resume.capturedAt ?? Date.now()})
    const target = {session,branch:'playing',resumed:!!info.resume,preparation:info.launch}
    function show(paint = memoryPaint, first) {
      if (first) snapshot = first
      const delivery = frameDelivery({request:(_,picture) => paint(picture)})
      return presentFirst({ready:target,async request(action,data) {
        if (action === 'picture') return {...target,action,geometry:data.geometry,
          sequence:1,type:'result',status:{frameNumber:snapshot.frameNumber ?? serial},result:{width:240,height:160,
            aspect:1.5,pixels:new Uint32Array(Buffer.from(snapshot.payloads.frame).buffer)}}
        assert.equal(data.type,'presented')
        const reply = await send('present',info.launch.initial ? snapshot : undefined)
        if (reply.error) throw Object.assign(Error('Cannot publish.'),{code:reply.error})
        return {activity:reply.result,status:reply.status}
      }}, delivery, {pane:{epoch:1}})
    }
    return {index,show,send,info,close,game,key:gameKey(game)}
  }
  async function edit(change) {
    const lease = await openWriter(root)
    try { return await editCatalogV2(lease,change) } finally { lease.close() }
  }
  return {...f,root,other,start,edit,catalog:() => peekCatalogV2(root)}
}

import {archive} from '../fixtures/archive.mjs'
import {managedRomPath, verifyManagedOwnership} from '../../src/data/library/managed.mjs'

// Both profiles accept the very same cartridge. The worker has only
// its local registration and the serialized launch record.
const dual = systemProfile({...gba,id:'dual',name:'Dual',save:gba.save,
  probe(path,options) {
    const file = readGba(path,options)
    return {...file,identity:dual.identify(file.rom)}
  }})
const base = v2Registry.resolve('gba')
const paired = createRegistry([base,{profile:dual,bridge:null,factory:'dual',builds:base.builds}])

async function workerLaunch(t,root,route,game,{systems = paired,standby = false,inspectImport} = {}) {
  const {port1,port2} = new MessageChannel()
  const receive = () => once(port1,'message').then(([message]) => message)
  const build = base.defaultBuild
  const data = {game,identity:boundaryIdentity(game,build),root,session:'selected',build,route,standby}
  const first = receive()
  const running = runStorageWorkerV2(port2,structuredClone(data),systems,{
    readArchive,prepareLaunchV2,
    openWriter:(dir,options) => openWriter(dir,{...options,inspectImport})
  })
  let info = await first
  if (info.reserved) {
    const active = receive()
    port1.postMessage({op:'activate',session:data.session})
    info = await active
  }
  await running
  if (!info.ready) { port1.close(); return info }
  let closed = false
  async function close() {
    if (closed) return
    closed = true
    const done = once(port1,'close')
    port1.postMessage({op:'release',request:{abandon:true}})
    await done
  }
  t.after(close)
  return {...info,close,async present() {
    const response = receive()
    port1.postMessage({id:1,op:'present',request:{...savedMoment(build,1),game}})
    return response
  }}
}

test('direct second system survives ZIP standby, publication and raw reopen with no relabeling', async t => {
  const {resolveLaunchV2} = await import('../../src/app/launch.mjs')
  const f = fixture(t)
  const root = join(f.dir,'new'), path = f.path+'.zip'
  const rom = fs.readFileSync(f.path)
  fs.writeFileSync(path,archive([{name:'note.txt'},{name:'one.gba',data:rom}]).bytes)
  const resolve = request => resolveLaunchV2(request,{systems:paired,root,interactive:true,
    inspect:({system}) => ({status:'ready',system,buildId:base.defaultBuildId})})
  const prompt = await resolve({kind:'open',path})
  prompt.handle({type:'ui',key:{name:'down'}})
  const picked = await prompt.handle({type:'ui',key:{name:'return'}})
  const selected = await resolve({kind:'open',path,archive:picked.archive})
  const game = dual.identify(rom)
  assert.deepEqual(selected.identity,boundaryIdentity(game,base.defaultBuild))
  const {route} = selected
  assert.deepEqual(route.archive,{path,index:1,stamp:picked.archive.stamp,...game})
  const disabled = createRegistry([base,{profile:dual,status:'disabled'}])
  for (const standby of [false,true]) {
    for (const change of [{system:'gba'},{digest:'0'.repeat(64)},{index:0}]) {
      const other = {...game,...change}
      const altered = {system:other.system,digest:other.digest}
      const input = {...route,path:managedRomPath(root,altered,{registry:paired}),archive:{...route.archive,...change}}
      const result = await workerLaunch(t,root,input,altered,{standby})
      assert.equal(result.error,'ESTALE')
      assert.equal(fs.existsSync(root),false)
    }
    const rejected = await workerLaunch(t,root,route,game,{systems:disabled,standby})
    assert.equal(rejected.error,'EUNSUPPORTED')
    assert.equal(fs.existsSync(root),false)
  }
  const opened = await workerLaunch(t,root,route,game,{standby:true})
  assert.deepEqual(opened.identity,selected.identity)
  assert.equal(opened.launch.settings.system,'dual')
  const reply = await opened.present()
  assert.equal(reply.result?.status,'target',reply.error)
  await opened.close()
  assert.deepEqual(peekCatalogV2(root,{registry:paired}).entries[0].game,game)
  const reopened = await workerLaunch(t,root,{path:route.path,resume:true},game)
  assert.deepEqual(reopened.resume.snapshot.game,game)
  await reopened.close()
})

test('ready GBA cannot replay another pending system without its own import evidence', async t => {
  const f = fixture(t)
  const root = fs.realpathSync(f.dir), rom = testRom(), game = dual.identify(rom)
  const lease = await openWriter(root,{registry:paired})
  const pending = join(root,'catalog.pending.json')
  const journal = join(root,'games',gameKey(game),'import.json')
  try {
    const lock = lease.claim({games:[game]}).sessions.get(gameKey(game))
    const staged = stageManagedImport(lease,lock,{game,rom})
    const rename = fs.renameSync
    const cut = t.mock.method(fs,'renameSync',(from,to) => {
      if (to === join(root,'library.json')) throw Error('Test interruption')
      return rename(from,to)
    })
    try {
      assert.throws(() => staged.publish((data,fields) => { addImportedGame(data,fields,'Other',false) }),/Test interruption/)
    } finally { cut.mock.restore() }
  } finally { lease.close() }
  const before = [pending,journal].map(file => fs.readFileSync(file))
  const probes = []
  const other = await workerLaunch(t,root,{direct:true,path:f.path},f.game,{inspectImport(system) {
    probes.push(system)
    return {status:'ready',system:'gba',buildId:base.defaultBuildId}
  }})
  assert.equal(other.ready,true)
  await other.close()
  assert.deepEqual(probes,['dual'])
  for (const status of ['missing','incompatible']) {
    const writer = await openWriter(root,{registry:paired,inspectImport:system => ({status,system})})
    try { assert.throws(() => writer.claim({games:[game]}),{code:'EUNSUPPORTED'}) }
    finally { writer.close() }
    assert.deepEqual([pending,journal].map(file => fs.readFileSync(file)),before)
  }
  const allowed = await openWriter(root,{registry:paired,
    inspectImport:system => ({status:'ready',system,buildId:base.defaultBuildId})})
  try { allowed.recoverPendingImport() } finally { allowed.close() }
  assert.equal(fs.existsSync(journal),false)
  assert.equal(fs.existsSync(pending),false)
})

test('disabled recovery keeps inspection and verified backup without a core or new writer', async t => {
  const f = fixture(t)
  const lease = await openWriter(f.dir)
  const lock = lease.claim({games:[f.game]}).sessions.get(gameKey(f.game))
  fs.writeFileSync(join(lock.dir,'settings.json'),'saved bytes',{mode:0o600})
  lease.close()
  const before = f.snapshot()
  const systems = createRegistry([{profile:gba,status:'disabled'}])
  const unexpected = t.mock.fn(() => assert.fail('Unexpected core or trial'))
  const page = await candidateRecovery({root:f.dir,entry:{game:f.game},systems,
    inspect:unexpected,run:unexpected,present:unexpected})
  try {
    assert.deepEqual(page.model.items.map(item => item.id),['cancel','inspect','copy'])
    const destination = join(f.root,'copy')
    const copied = await enterPath(await chooseItem(page,'copy'),destination)
    assert.match(copied.model.warning,/copied and checked/)
    assert.equal(fs.readFileSync(join(destination,'game','settings.json'),'utf8'),'saved bytes')
    assert.equal(unexpected.mock.callCount(),0)
  } finally { await page.close() }
  assert.deepEqual(f.snapshot(),before)
})

async function zipLaunchHome(t) {
  const {resolveLaunchV2} = await import('../../src/app/launch.mjs')
  const {root,other:plain,catalog} = launchHome(t)
  const {rom,identity:game} = readGba(plain)
  const path = fs.realpathSync(plain) + '.zip'
  fs.unlinkSync(plain)
  const copy = managedRomPath(root,game)
  const dir = join(root,'games',gameKey(game))
  const index = () => inspectIndexesV2(dir,game).current
  const {bytes} = archive([{name:'note.txt'},{name:'One.gba',data:rom,method:8}])
  fs.writeFileSync(path,bytes)
  const systems = createRegistry([loadCandidateAdapter().descriptor])
  const open = runnerFactory(systems,(args,options) =>
    fork(new URL('../fixtures/slot-launch.mjs',import.meta.url),args,options),{allowSlot:true})
  const resolve = request => resolveLaunchV2(request,{root,systems,interactive:false,
    inspect:async () => ({status:'ready'})})
  const zip = await resolve({kind:'open',path})
  assert.equal(zip.screen,'ready')
  assert.equal(zip.route.direct,true)
  assert.equal(zip.route.path,copy)
  assert.equal(zip.route.archive.path,path)
  assert.equal(zip.route.archive.index,1)
  assert.ok(zip.route.archive.stamp)
  assert.deepEqual(zip.rom,rom)

  async function launch(destination,paint = memoryPaint) {
    let owner
    const result = await launchResolved(open,destination,{scripted:true,audioSink:'silent',
      beforePresent(runner) { owner = runner; return {epoch:1} },
      view:{request:(_,picture) => paint(picture,owner)}})
    if (result.runner) t.after(() => result.runner.disconnect())
    return result
  }
  function unpublished() {
    const {entries,target} = catalog()
    assert.deepEqual(entries,[])
    assert.equal(target,null)
    assert.equal(fs.existsSync(copy),false)
    if (fs.existsSync(join(dir,'game.json'))) {
      const current = index()
      assert.equal(current.revision,0)
      assert.equal(current.activity,null)
    }
  }
  unpublished()
  return {root,plain,game,rom,path,copy,dir,bytes,index,catalog,zip,launch,resolve,unpublished,open}
}

test('a changed ZIP cannot reserve a standby worker before switching games', async t => {
  const f = await zipLaunchHome(t)
  const {root,rom,route,system,identity} = f.zip
  fs.unlinkSync(f.path)
  await assert.rejects(f.open({root,rom,route,system,identity,standby:true,scripted:true,audioSink:'silent'}),
    {code:'ENOENT'})
  f.unpublished()
})

test('v2 direct ZIP publishes after paint and resumes the managed game without its archive', async t => {
  const f = await zipLaunchHome(t)
  const opened = await f.launch(f.zip,async (picture,runner) => {
    const lease = await openWriter(f.root)
    try { lockGuard(lease,'catalog').close() } finally { lease.close() }
    const key = await runner.request('key',{action:'a',down:true,source:'kitty'})
    assert.equal(key.result,'paused')
    assert.equal(key.saves.revision,0)
    f.unpublished()
    return memoryPaint(picture)
  })
  check(opened)
  assert.equal(opened.first.activity.status,'target')
  const {entries:[entry],target} = f.catalog()
  assert.deepEqual(target,{key:gameKey(f.game),order:entry.activity.order})
  assert.equal(entry.path,f.copy)
  assert.ok(entry.importId)
  assert.ok(verifyManagedOwnership(f.root,entry).verified)
  assert.deepEqual(fs.readFileSync(f.copy),f.rom)
  const index = f.index()
  assert.ok(index.automatic.ref)
  assert.equal(index.activity.path,f.copy)
  assert.equal(index.activity.order,target.order)
  const saved = await opened.runner.request('advance',{},150)
  assert.ok(saved.status.frameNumber > opened.first.status.frameNumber)
  const memory = await opened.runner.request('memory')
  await finish(opened)
  assert.deepEqual(fs.readFileSync(f.path),f.bytes)
  fs.unlinkSync(f.path)

  const resume = await f.resolve({kind:'resume'})
  assert.equal(resume.screen,'ready')
  assert.equal(resume.route.path,f.copy)
  let shown
  const resumed = await f.launch(resume,picture => { shown = picture; return memoryPaint(picture) })
  check(resumed)
  assert.equal(resumed.runner.ready.resumed,true)
  assert.equal(shown.frameNumber,saved.status.frameNumber)
  assert.deepEqual(shown.frame.pixels,saved.result.frame.pixels)
  assert.equal(resumed.first.status.activeMs,saved.status.activeMs)
  assert.deepEqual((await resumed.runner.request('memory')).result,memory.result)
  await finish(resumed)

  fs.writeFileSync(f.plain,f.rom)
  const direct = await f.resolve({kind:'open',path:f.plain})
  assert.equal(direct.route.direct,true)
  const plain = await f.launch(direct)
  await finish(plain)
  assert.equal(plain.first.activity.status,'target')
  const [again] = f.catalog().entries
  assert.equal(again.path,f.copy)
  assert.deepEqual(again.managedCopy,entry.managedCopy)
  assert.ok(verifyManagedOwnership(f.root,again).verified)
})

test('a plain launch keeps the verified reused ZIP copy without taking deletion rights', async t => {
  const f = await zipLaunchHome(t)
  const lease = await openWriter(f.root)
  try { fs.writeFileSync(f.copy,f.rom,{mode:0o600,flag:'wx'}) } finally { lease.close() }
  await finish(await f.launch(f.zip))
  fs.writeFileSync(f.plain,f.rom)
  await finish(await f.launch(await f.resolve({kind:'open',path:f.plain})))
  const [row] = f.catalog().entries
  assert.equal(row.managedCopy,null)
  assert.equal(row.path,f.copy)
  assert.equal(f.index().activity.path,f.copy)
})

for (const fault of ['bad receipt','replacement before launch','replacement during paint','catalog edit during paint','busy catalog'])
  test('v2 direct ZIP leaves no activity or copy after ' + fault, async t => {
    const f = await zipLaunchHome(t)
    function replace() {
      fs.writeFileSync(f.path + '.new',f.bytes)
      fs.renameSync(f.path + '.new',f.path)
    }
    if (fault === 'replacement before launch') replace()
    let paints = 0, contender, guard
    t.after(() => { guard?.close(); contender?.close() })
    const failed = await f.launch(f.zip,async picture => {
      if (fault === 'busy catalog') {
        contender = await openWriter(f.root)
        guard = lockGuard(contender,'catalog')
      }
      if (fault === 'replacement during paint') replace()
      if (fault === 'catalog edit during paint') {
        const lease = await openWriter(f.root)
        try { await editCatalogV2(lease,data => { data.nextOrder++ }) } finally { lease.close() }
      }
      paints++
      return {...memoryPaint(picture),submitted:fault !== 'bad receipt'}
    })
    assert.equal(paints,fault === 'replacement before launch' ? 0 : 1)
    assert.equal(failed.screen,fault === 'bad receipt' ? 'setup' : 'recovery')
    assert.equal(failed.runner,undefined)
    await failed.runner?.disconnect()
    f.unpublished()
    assert.deepEqual(fs.readFileSync(f.path),f.bytes)
    assert.equal(fs.existsSync(join(f.dir,'import.json')),false)
    const roms = join(f.root,'roms','gba')
    if (fs.existsSync(roms)) assert.deepEqual(fs.readdirSync(roms),[])
  })

test('v2 checks the automatic revision and reference before reserving a launch', async t => {
  const f = await slotLaunchHome(t,{automatic:true})
  const {revision,automatic:{ref},slots} = f.before
  const other = slots[0].ref
  const route = {path:f.path,direct:false,resume:true,expectedPosition:{revision,ref}}
  const before = f.snapshot()
  const systems = createRegistry([loadCandidateAdapter().descriptor])
  const open = runnerFactory(systems,(args,options) =>
    fork(new URL('../fixtures/slot-launch.mjs',import.meta.url),args,options),{allowSlot:true})
  const stale = {...route,expectedPosition:{revision:revision - 1,ref}}
  const options = {root:f.root,system:f.game.system,route:stale,rom:fs.readFileSync(f.path),standby:true}
  await assert.rejects(openRunner(options),/Unexpected launch option/)
  await assert.rejects(open(options).then(runner => runner.disconnect()),{code:'ESTALE'})
  assert.deepEqual(f.snapshot(),before)
  for (const expectedPosition of [
    {revision,ref:{...ref,id:other.id}},
    {revision,ref:{...ref,hash:other.hash}}
  ]) {
    await assert.rejects(f.start(f.path,{...route,expectedPosition}),{code:'ESTALE'})
    assert.deepEqual(f.snapshot(),before)
  }
  const resumed = await f.start(f.path,route)
  assert.equal(resumed.info.resume.frameNumber,65)
  assert.equal((await resumed.show()).activity.status,'target')
})

for (const destination of ['home','detach']) test('v2 owns the game until the ' + destination + ' decision', async t => {
  const f = launchHome(t)
  const active = await f.start()
  const {status} = await active.show()
  const before = f.catalog()
  const contender = await openWriter(f.root)
  t.after(() => contender.close())
  const guard = lockGuard(contender,'catalog')
  let answered = false
  const snapshot = {...savedMoment(expectedBuild,42),game:active.game}
  const answer = active.send('submit',{...status,sequence:1,kind:'detach',destination,snapshot})
    .then(reply => { answered = true; return reply })
  try {
    // Observe the new checkpoint while the catalog lock still blocks the reply.
    const deadline = performance.now() + 2500
    while (active.index().revision === status.revision && performance.now() < deadline)
      await new Promise(resolve => setTimeout(resolve,10))
    assert.equal(active.index().revision,status.revision + 1)
    assert.equal(answered,false)
    assert.throws(() => contender.claim({games:[active.game]}),{code:'EBUSY'})
  } finally { guard.close() }
  const {result} = await answer
  assert.equal(result.outcome,'committed')
  assert.equal(result.shortcut.status,destination === 'home' ? 'cleared' : 'kept')
  assert.deepEqual(f.catalog().target,destination === 'home' ? null : before.target)
  assert.equal(f.catalog().nextOrder,before.nextOrder)
  await active.close()
  const reopened = await f.start(f.path,{direct:false,resume:true})
  assert.equal(reopened.info.resume.frameNumber,42)
})

test('v2 branch barriers use the writer reopened after presenting the first picture', async t => {
  const f = launchHome(t)
  const active = await f.start(f.path, {}, () => assert.fail('Unexpected trial'))
  assert.equal(active.info.transitions,true)
  const barrier = state => active.send('submit',{...state,kind:'barrier',sequence:1})
  assert.equal((await barrier(active.info.status)).error,'ESAVE')
  const {status} = await active.show()
  const first = active.index()
  const drained = await barrier(status)
  assert.equal(drained.result.outcome,'drained')
  assert.equal(drained.status.paused,true)
  assert.equal(drained.status.sequence,1)
  assert.deepEqual(drained.result.original,first.automatic.ref)
  assert.equal((await active.send('return')).error,'ESAVE')
  const resumed = await active.send('resume',drained.result)
  assert.equal(resumed.status.paused,false)
  assert.equal(resumed.status.branch,status.branch+1)
  assert.equal(resumed.status.revision,first.revision)
  const snapshot = {...savedMoment(expectedBuild,42),game:active.game}
  const exit = await active.send('submit',{...resumed.status,kind:'detach',destination:'detach',sequence:2,snapshot})
  assert.equal(exit.result.outcome,'committed')
  assert.equal(exit.result.shortcut.status,'kept')
  await active.close()
  const next = await f.start(f.path,{direct:false,resume:true})
  assert.equal(next.info.resume.frameNumber,42)
})

test('v2 launch records the exact first position only after a complete matching picture', async t => {
  const f = launchHome(t)
  const pending = await f.start()
  assert.equal(f.catalog().target,null)
  assert.equal(pending.index().revision,0)
  const guard = {...pending.info.status,kind:'barrier',sequence:1}
  assert.equal((await pending.send('return')).error,'ESAVE')
  assert.equal((await pending.send('submit',guard)).error,'ESAVE')
  await assert.rejects(pending.show(frame => ({...memoryPaint(frame),ticket:12})),{code:'EPICTURE'})
  assert.equal(pending.index().activity,null)
  await pending.close()
  const again = await f.start()
  assert.equal((await again.show()).activity.status,'target')
  const first = again.index()
  assert.equal(first.revision,1)
  assert.ok(first.automatic.ref)
  assert.deepEqual(first.activity,{path:f.path,order:2,visibility:0,playedAt:f.catalog().entries[0].activity.playedAt})
  assert.equal((await again.send('present')).error,'ESAVE')
  await again.close()
  const reopened = await f.start(f.path,{direct:false,resume:true})
  assert.equal(reopened.info.resume.frameNumber,2)
  assert.equal((await reopened.show()).activity.status,'target')
  assert.equal(reopened.index().activity.visibility,f.catalog().entries[0].visibility)
  assert.deepEqual(reopened.index().automatic,first.automatic)
  await reopened.close()
})

async function slotLaunchHome(t, {undo = true, automatic = false, native = false} = {}) {
  const f = launchHome(t)
  const key = gameKey(f.game)
  let selected
  if (native) {
    const player = openAdapter(boundaryIdentity(f.game,expectedBuild),fs.readFileSync(f.path))
    try {
      for (let i=0; i<47; i++) player.step(['a'])
      selected = timedCapture(player.capture(),{frameNumber:47,activeMs:735,capturedAt:1700000000000})
    } finally { player.close() }
  } else selected = savedMoment(expectedBuild,47,{clock:true})
  const positions = positionReader(expectedBuild)
  const lease = await openWriter(f.root)
  try {
    const lock = lease.claim({games:[f.game]}).sessions.get(key)
    const stage = moment => prepareGenerationV2(moment,false,f.game,positions)(lock)
    const empty = initializeIndexV2(lock)
    const fourth = {name:'Harbor',locked:true,ref:stage(selected)}
    const first = publishIndexV2(lock,empty,{...empty,revision:1,slots:[null,null,null,fourth]})
    const other = {name:'Pier',locked:false,ref:stage(savedMoment(expectedBuild,12))}
    const manual = publishIndexV2(lock,first,{...first,revision:2,slots:[other,null,null,fourth],
      undo:undo ? stage(savedMoment(expectedBuild,31)) : null})
    if (automatic) {
      const ref = stage(savedMoment(expectedBuild,65))
      publishIndexV2(lock,manual,checkpointIndex(manual,expectedBuild,ref))
    }
  } finally { lease.close() }
  await f.edit(catalog => {
    catalog.entries.push(libraryEntryV2(f.game,f.path,catalog.revision + 1,{ordinal:1}))
  })
  const dir = join(f.root,'games',key)
  const before = inspectIndexesV2(dir,f.game)
  const catalog = f.catalog()
  const launch = overrides => f.start(f.path,{direct:false,launchSlot:{
    key,slot:4,expectedRevision:before.current.revision,confirmed:'load',...overrides}})
  function unchanged(current = before.current) {
    assert.deepEqual(inspectIndexesV2(dir,f.game),{...before,current})
    const now = f.catalog()
    assert.deepEqual(now.entries,catalog.entries)
    assert.deepEqual(now.target,catalog.target)
  }
  return {...f,key,dir,selected,launch,unchanged,before:before.current}
}

test('v2 manual launch shows the old build picture before any step and reopens the converted frame',async t => {
  const f = await slotLaunchHome(t,{native:true})
  const systems = createRegistry([loadCandidateAdapter().descriptor])
  const open = runnerFactory(systems,(args,options) =>
    fork(new URL('../fixtures/slot-launch.mjs',import.meta.url),args,options),{allowSlot:true})
  const select = confirmed => launchSlot(f.key,4,f.before.revision,{root:f.root,systems,confirmed})
  const original = f.catalog()
  assert.equal(select('cancel').screen,'library')
  assert.deepEqual(f.catalog(),original)
  const destination = select('load')
  assert.equal(destination.screen,'ready')
  const {route,system,identity,rom} = destination
  await assert.rejects(openRunner({root:f.root,route,system,identity,rom}),/Unexpected launch option/)
  let painted = 0
  const result = await launchResolved(open,destination,{pane:{epoch:1},scripted:true,audioSink:'silent',
    view:{request(action,picture) {
      assert.equal(action,'frame')
      assert.equal(picture.frameNumber,47)
      assert.deepEqual(Buffer.from(picture.frame.pixels.buffer),f.selected.payloads.frame)
      f.unchanged()
      painted++
      return memoryPaint(picture)
    }}})
  if (result.runner) t.after(() => result.runner.disconnect())
  assert.equal(result.screen,'game',JSON.stringify(result.report))
  assert.equal(painted,1)
  assert.equal(result.first.status.frameNumber,47)
  assert.equal(result.first.status.activeMs,735)
  assert.equal(result.first.activity.status,'target')
  const {current,previous} = inspectIndexesV2(f.dir,f.game)
  assert.deepEqual(previous,f.before)
  assert.deepEqual(current.undo,f.before.undo)
  assert.deepEqual(current.slots,f.before.slots)
  const reader = positionReader(systems.resolve('gba').defaultBuild)
  const selected = reader.read(f.dir,current)
  assert.equal(selected.source,reader.destination)
  assert.equal(selected.manifest.parent,f.before.slots[3].ref.id)
  assert.equal(selected.manifest.capturedAt,f.selected.capturedAt)
  assert.deepEqual(selected.payloads.frame,f.selected.payloads.frame)
})

test('v2 cancelling Slot 4 or rejecting its first receipt leaves manual progress unpublished', async t => {
  const f = await slotLaunchHome(t)
  const cancelled = await f.launch()
  f.unchanged()
  await cancelled.close()
  f.unchanged()
  const failed = await f.launch()
  await assert.rejects(failed.show(frame => ({...memoryPaint(frame),ticket:frame.ticket + 1})),{code:'EPICTURE'})
  f.unchanged()
  await failed.close()
  f.unchanged()
})

test('v2 slot launch requires confirmation and the reviewed revision', async t => {
  const f = await slotLaunchHome(t)
  await assert.rejects(f.launch({confirmed:undefined}))
  f.unchanged()
  await assert.rejects(f.launch({expectedRevision:f.before.revision - 1}))
  f.unchanged()
})

test('v2 refuses the wrong slot picture before sending pixels to the terminal', async t => {
  const f = await slotLaunchHome(t)
  const pending = await f.launch()
  pending.info.launch.slot.hash = '0'.repeat(64)
  let sent = false
  await assert.rejects(pending.show(() => { sent = true }),{code:'EPICTURE'})
  assert.equal(sent,false)
  await pending.close()
  f.unchanged()
})

test('v2 replacing the selected slot at the same revision blocks publication', async t => {
  const f = await slotLaunchHome(t)
  const pending = await f.launch()
  const changed = pending.index()
  changed.slots[3].ref = changed.slots[0].ref
  await assert.rejects(pending.show(picture => {
    fs.writeFileSync(join(f.dir,'game.json'),indexV2Codec.encode(changed))
    return memoryPaint(picture)
  }))
  await pending.close()
  f.unchanged(changed)
})

for (const undo of [true,false]) test('v2 presents Slot 4 before making it automatic, existing undo=' + undo, async t => {
  const f = await slotLaunchHome(t,{undo})
  const pending = await f.launch()
  const {resume,launch} = pending.info
  assert.equal(launch.initial,true)
  assert.equal(resume.frameNumber,f.selected.frameNumber)
  assert.equal(resume.activeMs,f.selected.activeMs)
  for (const [part,bytes] of Object.entries(f.selected.payloads))
    assert.deepEqual(Buffer.from(resume.snapshot.payloads[part]),bytes)
  f.unchanged()
  const {activity} = await pending.show(picture => {
    assert.equal(picture.frameNumber,f.selected.frameNumber)
    assert.deepEqual(Buffer.from(picture.frame.pixels.buffer),f.selected.payloads.frame)
    f.unchanged()
    return memoryPaint(picture)
  })
  assert.equal(activity.status,'target')
  const {entries:[row],target} = f.catalog()
  assert.deepEqual(target,{key:f.key,order:row.activity.order})
  const ref = f.before.slots[3].ref
  const fingerprint = fingerprintId(expectedBuild)
  assert.deepEqual(pending.index(),{...f.before,revision:f.before.revision + 1,
    automatic:{fingerprint,ref},histories:[{fingerprint,current:ref,previous:null}],
    activity:{...row.activity,path:f.path,visibility:row.visibility}})
  await pending.close()
  const reopened = await f.start(f.path,{direct:false,resume:true})
  assert.equal(reopened.info.resume.frameNumber,f.selected.frameNumber)
  assert.deepEqual(Buffer.from(reopened.info.resume.snapshot.payloads.frame),f.selected.payloads.frame)
})

test('v2 a missing automatic generation requires recovery even with a verified Slot 4', async t => {
  const f = await slotLaunchHome(t,{automatic:true})
  const folder = join(f.dir,'generations',f.before.automatic.ref.id)
  fs.renameSync(folder,join(f.root,'offline'))
  await assert.rejects(f.launch(),{code:'ERECOVERY'})
  f.unchanged()
})

test('v2 late first frames cannot replace a newer launch, resurrect hidden rows or survive a changed ROM', async t => {
  const f = launchHome(t)
  const a = await f.start()
  const wait = Promise.withResolvers(), first = Promise.withResolvers()
  const delayed = a.show(frame => { first.resolve(); return wait.promise.then(() => memoryPaint(frame)) })
  await first.promise
  const b = await f.start(f.other)
  assert.equal((await b.show()).activity.status,'target')
  const target = {key:b.key, order:2}
  assert.deepEqual(f.catalog().target,target)
  wait.resolve()
  assert.equal((await delayed).activity.status,'recorded')
  assert.deepEqual(f.catalog().target,target)
  await a.close()
  await b.close()
  const hidden = await f.start(f.path,{direct:false})
  await f.edit(catalog => {
    const entry = catalog.entries.find(row => gameKey(row.game) === a.key)
    entry.hidden = true
    entry.visibility = catalog.revision + 1
  })
  assert.equal((await hidden.show()).activity.status,'stale')
  assert.deepEqual(f.catalog().target,target)
  await hidden.close()
  await assert.rejects(f.start(f.path,{direct:false}),{code:'EHIDDEN'})
  const changed = await f.start(f.other)
  fs.copyFileSync(f.path,f.other)
  await assert.rejects(changed.show(),{code:'EIDENTITY'})
  assert.deepEqual(f.catalog().target,target)
  await changed.close()
})

test('v2 direct play during catalog damage leaves the shortcut and hidden history untouched', async t => {
  const f = launchHome(t)
  const a = await f.start()
  await a.show()
  await a.close()
  const target = f.catalog().target
  const path = join(f.root,'library.json')
  const good = fs.readFileSync(path)
  fs.writeFileSync(path,'damaged')
  const b = await f.start(f.other)
  assert.match(b.info.launch.warning,/Reopen by file path/)
  assert.equal((await b.show()).activity.status,'unlisted')
  assert.equal(b.index().activity,null)
  await b.close()
  assert.equal(fs.readFileSync(path,'utf8'),'damaged')
  fs.writeFileSync(path,good)
  assert.deepEqual(f.catalog().target,target)
})

test('v2 catalog failure after first checkpoint preserves the previous target and the new position', async t => {
  const f = launchHome(t)
  const a = await f.start()
  await a.show()
  await a.close()
  const target = f.catalog().target
  const b = await f.start(f.other)
  const path = join(f.root,'library.json')
  const afterReservation = fs.readFileSync(path)
  fs.writeFileSync(path,'damaged')
  const {activity} = await b.show()
  assert.equal(activity.status,'library-failed')
  assert.equal(activity.durable,true)
  assert.equal(b.index().activity.order,2)
  assert.equal(b.index().revision,1)
  await b.close()
  fs.writeFileSync(path,afterReservation)
  assert.deepEqual(f.catalog().target,target)
  const reopened = await f.start(f.other,{resume:true})
  assert.equal(reopened.info.resume.frameNumber,2)
  await reopened.close()
})

test('v2 return to play abandons only a failed, unpublished first checkpoint', async t => {
  const f = launchHome(t)
  const active = await f.start()
  const full = t.mock.method(fs,'writeFileSync',() => { throw Object.assign(Error('Disk full.'),{code:'ENOSPC'}) })
  try { await assert.rejects(active.show(),{code:'ENOSPC'}) }
  finally { full.mock.restore() }
  const recovery = await active.send('return')
  assert.equal(recovery.result?.outcome,'unsaved')
  assert.equal(f.catalog().target,null)
  const snapshot = {...savedMoment(expectedBuild,37),game:active.game}
  const {result} = await active.send('submit',{...recovery.status,kind:'detach',sequence:1,snapshot})
  assert.equal(result.outcome,'committed')
  assert.equal(result.shortcut.status,'library-failed')
  assert.equal(f.catalog().target,null)
  await active.close()
  const reopened = await f.start()
  assert.equal(reopened.info.resume.frameNumber,37)
})

test('v2 failed checkpoint preserves the frozen copy, ownership and Home intent through retry', async t => {
  const f = launchHome(t)
  const active = await f.start()
  const {status} = await active.show()
  const before = f.catalog()
  const snapshot = {...savedMoment(expectedBuild,55,{clock:true}), game:active.game}
  const request = {...status,kind:'detach',destination:'home',sequence:1,snapshot}
  const full = t.mock.method(fs,'writeFileSync',() => { throw Object.assign(Error('Disk full.'),{code:'ENOSPC'}) })
  try {
    const failed = await active.send('submit',request)
    assert.equal(failed.error,'ENOSPC')
    assert.equal(failed.status.failed,true)
    assert.equal(failed.status.closed,false)
  } finally { full.mock.restore() }
  await assert.rejects(f.start(),{code:'EBUSY'})
  assert.equal((await active.send('copy',{snapshot,destination:join(f.root,'inside')})).error,'ESAVE')
  const destination = join(f.root,'..','emergency-copy')
  assert.equal((await active.send('copy',{snapshot,destination})).result.status,'copied')
  assert.deepEqual(readBackup(destination).payloads,snapshot.payloads)
  assert.deepEqual(f.catalog(),before)
  assert.equal((await active.send('submit',{...request,destination:'detach'})).error,'ESAVE')
  const retry = await active.send('retry')
  assert.equal(retry.status.closed,true)
  assert.equal(retry.result.shortcut.status,'cleared')
  assert.equal(f.catalog().target,null)
  await active.close()
  const reopened = await f.start(f.path,{direct:false,resume:true})
  assert.equal(reopened.info.resume.frameNumber,55)
})

test('installed menu repair preserves hidden games, resume by ID and the next launch order', async t => {
  const f = launchHome(t)
  const {pages,openRunner} = await playerServices()
  const options = {root:f.root,resolve:pages.resolve,openRunner,audioSink:'silent'}
  await finish(await f.run([f.other],options))
  const [other] = f.catalog().entries
  await withCatalogWriter(f.root,lease => removeGameV2(lease,other,{confirmed:true}))
  const before = await f.edit(catalog => {
    catalog.entries.push(libraryEntryV2(f.game,f.path,catalog.revision + 1,{ordinal:2}))
  })
  assert.equal(before.entries[0].hidden,true)
  const damage = () => fs.writeFileSync(join(f.root,'library.json'),'damaged')
  const started = await f.run([f.path],{...options,view:{request(_,picture) {
    damage()
    return memoryPaint(picture)
  }}})
  check(started)
  assert.equal(started.first.activity.status,'library-failed')
  const exact = await started.runner.request('advance',{},180)
  await finish(started)
  const key = gameKey(f.game)
  const {order,visibility} = inspectIndexesV2(join(f.root,'games',key),f.game).current.activity
  assert.equal(order,before.nextOrder)
  assert.equal(visibility,before.entries[1].visibility)

  const nav = navigation({root:f.root,pages,context:() => ({}),open:assert.fail})
  t.after(() => nav.dispose())
  async function repair() {
    const home = await nav.route({kind:'home'})
    const confirm = await nav.route(chooseItem(home,'repair'),home)
    const repaired = await nav.route(chooseItem(confirm,'repair-library'),confirm)
    assert.equal(repaired.screen,'home')
    return f.catalog()
  }
  const after = await repair()
  assert.deepEqual(after.entries[0],before.entries[0])
  assert.equal(after.cleared,before.cleared)
  assert.equal(after.nextOrder,order + 1)
  // Menu repair restores the mirror but misses the checkpoint's newer activity.
  const resumed = await f.run(['resume','gba:'+f.game.digest],options)
  check(resumed)
  assert.equal(resumed.first.status.frameNumber,exact.status.frameNumber)
  assert.deepEqual(f.pictures.at(-1).pixels,exact.result.frame.pixels)
  await finish(resumed)
  const latest = f.catalog()
  assert.deepEqual(latest.target,{key,order:order + 1})
  damage()
  assert.deepEqual(await repair(),latest)
})

async function pendingActivity(t, {played = false, first} = {}) {
  const f = launchHome(t)
  if (played) {
    const first = await f.start()
    assert.equal((await first.show()).activity.status,'target')
    await first.close()
  } else {
    await f.edit(catalog => {
      catalog.entries.push(libraryEntryV2(f.game,f.path,catalog.revision + 1,{ordinal:1}))
    })
  }
  const launch = await f.start(f.path,{direct:false})
  const path = join(f.root,'library.json')
  const reserved = fs.readFileSync(path)
  fs.writeFileSync(path,'damaged')
  const {activity} = await launch.show(memoryPaint,first?.(f))
  assert.equal(activity.status,'library-failed')
  assert.equal(activity.durable,true)
  await launch.close()
  fs.writeFileSync(path,reserved)

  async function repair() {
    const lease = await openWriter(f.root)
    try {
      const lock = lease.claim({games:[launch.game]}).sessions.get(launch.key)
      return await repairActivityV2(lease,lock,positionReader(expectedBuild))
    } finally { lease.close() }
  }
  return {...f,launch,repair}
}

test('both launcher names resume the exact first picture after a catalog repair and honor paused wake', async t => {
  const {resolveLaunchV2} = await import('../../src/app/launch.mjs')
  let saved
  const f = await pendingActivity(t,{first({game,path}) {
    const player = openAdapter(boundaryIdentity(game,expectedBuild),fs.readFileSync(path))
    try {
      for (let i=0;i<47;i++) player.step(['a'])
      saved = timedCapture(player.capture(),{frameNumber:47,activeMs:735,capturedAt:1700000000000})
      return saved
    } finally { player.close() }
  }})
  const systems = createRegistry([loadCandidateAdapter().descriptor])
  const openRunner = runnerFactory(systems,(args,options) =>
    fork(new URL('../fixtures/slot-launch.mjs',import.meta.url),args,options),{allowSlot:true})
  assert.equal((await f.repair()).status,'target')
  const id = 'gba:'+f.game.digest.slice(0,8)
  for (const name of ['tames','termgba']) for (const args of [['resume',id],['--resume-paused']]) {
    const command = parseCommand(args,name)
    let painted = 0
    const result = await openVerified(command,{openRunner,resolve:(request,options) =>
      resolveLaunchV2(request,{...options,systems,inspect:async () => ({status:'ready'})}),
      root:f.root,pane:{epoch:1},scripted:true,audioSink:'silent',view:{
        request(action,picture) {
          assert.equal(action,'frame')
          assert.equal(picture.frameNumber,47)
          assert.deepEqual(Buffer.from(picture.frame.pixels.buffer),saved.payloads.frame)
          painted++
          return memoryPaint(picture)
        }
      }})
    if (result.runner) t.after(() => result.runner.disconnect())
    check(result)
    assert.equal(painted,1)
    if (command.paused) {
      assert.deepEqual(result.first.status.reasons,['wake'])
      assert.equal((await result.runner.request('advance',{},1000)).status.frameNumber,47)
    }
    await finish(result)
  }
})

test('v2 repair publishes a visible first checkpoint once without another launch', async t => {
  const f = await pendingActivity(t)
  const before = f.catalog()
  const [row] = before.entries
  assert.equal(row.hidden,false)
  assert.equal(row.activity,null)
  assert.equal(before.target,null)
  const saved = f.launch.index()
  const {order,playedAt,visibility} = saved.activity
  assert.equal(visibility,row.visibility)
  assert.equal((await f.repair()).status,'target')
  const after = f.catalog()
  assert.deepEqual(after.entries,[{...row,activity:{order,playedAt}}])
  assert.deepEqual(after.target,{key:f.launch.key,order})
  assert.equal(after.nextOrder,before.nextOrder)
  await f.repair()
  assert.deepEqual(f.catalog(),after)
  assert.deepEqual(f.launch.index(),saved)
})

test('v2 repair rejects a damaged first frame before publishing activity', async t => {
  const f = await pendingActivity(t)
  const before = f.catalog()
  const {ref} = f.launch.index().automatic
  const frame = join(f.root,'games',f.launch.key,'generations',ref.id,'frame.bin')
  const bytes = fs.readFileSync(frame)
  bytes[0] ^= 1
  fs.writeFileSync(frame,bytes)
  await assert.rejects(f.repair())
  assert.deepEqual(f.catalog(),before)
})

test('v2 repair suppresses the old launch while hidden and after re-adding the same game', async t => {
  const f = await pendingActivity(t)
  for (const hidden of [true,false]) {
    const before = await f.edit(catalog => {
      catalog.entries[0].hidden = hidden
      catalog.entries[0].visibility = catalog.revision + 1
    })
    assert.equal((await f.repair()).status,'stale')
    assert.deepEqual(f.catalog(),before)
  }
})

for (const guard of ['cleared order','newer target']) test('v2 repair records play behind a ' + guard, async t => {
  const f = await pendingActivity(t,{played:true})
  const {order,playedAt} = f.launch.index().activity
  if (guard === 'cleared order') {
    await f.edit(catalog => {
      catalog.target = null
      catalog.cleared = order
    })
  } else {
    const other = await f.start(f.other)
    assert.equal((await other.show()).activity.status,'target')
    await other.close()
  }
  const before = f.catalog()
  assert.ok(before.entries[0].activity.order < order)
  assert.equal((await f.repair()).status,'recorded')
  const after = f.catalog()
  assert.deepEqual(after.entries[0].activity,{order,playedAt})
  assert.equal(after.cleared,before.cleared)
  assert.deepEqual(after.target,before.target)
  assert.equal(after.nextOrder,before.nextOrder)
})

test('v2 selection refuses stale paths and missing checkpoints without consuming another order', async t => {
  const f = launchHome(t)
  const a = await f.start()
  await a.show()
  await a.close()
  const catalog = f.catalog()
  const duplicate = join(f.root,'same bytes.gba')
  fs.copyFileSync(f.path,duplicate)
  await assert.rejects(f.start(duplicate,{direct:false}),{code:'EHIDDEN'})
  assert.deepEqual(f.catalog(),catalog)
  const folder = join(f.root,'games',a.key)
  fs.renameSync(folder,folder+'.offline')
  await assert.rejects(f.start(f.path),{code:'EMISSINGCHECKPOINT'})
  assert.deepEqual(f.catalog(),catalog)
})
