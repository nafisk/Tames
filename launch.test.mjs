import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {storageFixture, snapshot} from './fixtures/storage.mjs'
import {createV1} from './fixtures/v1.mjs'
import {keypadRom} from './fixtures/keypad.mjs'
import {testRom} from './test-rom.mjs'
import {openVerified} from './host/controller.mjs'
import {reconcileLibrary} from './host/reconcile.mjs'
import {hideGame} from './library/activity.mjs'
import {browse} from './library/query.mjs'
import {peekCatalog, gameKey} from './library/catalog.mjs'
import {lockGame} from './storage/lock.mjs'
import {readGba} from './identity.mjs'
import {parseCommand} from './cli.mjs'

function fixture(t, original) {
  const f = original ?? storageFixture(t)
  const path = original?.path ?? join(f.root, 'My test.gba')
  if (!original) fs.writeFileSync(path, keypadRom())
  const game = readGba(path).identity
  const pictures = []
  async function run(args, options = {}) {
    const result = await openVerified(parseCommand(args), {scripted:true, audioSink:'offline',
      root:f.dir, pane:{epoch:1}, view:{async request(type, request) {
        assert.equal(type, 'frame')
        pictures.push(request.frame)
        const {session, branch, geometry, sequence, ticket} = request
        return {session, branch, geometry, sequence, ticket, submitted:true}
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
    assert.equal(result.settings.actual.bindings.a,'x')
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
  const refused = await f.run([f.path])
  assert.equal(refused.report.reason,'lost-indexes')
  assert.deepEqual(snapshot(dir),before)
  assert.ok(!fs.existsSync(join(f.dir,f.game.digest+'.json.pid')))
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
    const {session, branch, geometry, sequence, ticket} = message
    return {session, branch, geometry, sequence, ticket, submitted:true}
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
  const {openMenu,repairFromMenu} = await import('./ui/home.mjs')
  const f = fixture(t,await createV1(t,3))
  const calls = []
  const options = {root:f.dir,async reconcile(root) {
    const result = await reconcileLibrary(root)
    calls.push(result[0]?.status)
    return result
  }}
  const home = await openMenu(parseCommand(['--menu']),options)
  assert.ok(home.model.items.some(item=>item.id==='library'))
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
  const {picker} = await import('./ui/picker.mjs')
  const f = fixture(t)
  const path = join(f.root,'- Island $USER & clouds.gba')
  fs.renameSync(f.path,path)
  const page = picker('open',{root:f.dir,cwd:f.root,scripted:true,audioSink:'silent',pane:{epoch:1},
    view:{async request(_,message) {
      const {session,branch,geometry,sequence,ticket} = message
      return {session,branch,geometry,sequence,ticket,submitted:true}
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
