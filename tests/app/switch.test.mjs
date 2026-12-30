import {openRunner} from '../fixtures/legacy-runner.mjs'
import {memoryPaint} from '../fixtures/presentation.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import {join,relative} from 'node:path'
import {checksum} from '../../src/contracts/records.mjs'
import {nesRom} from '../fixtures/cartridges.mjs'
import {resolveLaunchV2} from '../../src/app/launch.mjs'
import {openVerified,openPlayerRunner} from '../../src/app/controller.mjs'
import {launchPagesV2} from '../../src/app/library.mjs'
import {navigation,playSession} from '../../src/app/routes.mjs'
import {switchGame} from '../../src/app/switch.mjs'
import {presentFirst} from '../../src/app/startup.mjs'
import {createV1} from '../fixtures/v1.mjs'
import {saveFault,storageFixture} from '../fixtures/storage.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {simulated} from '../fixtures/console.mjs'
import {resolveSettings} from '../../src/data/settings.mjs'
import {gameKey,peekCatalog,peekCatalogV2} from '../../src/data/library/catalog.mjs'
import {readGba} from '../../src/systems/identity.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {initializeIndex} from '../../src/data/storage/index.mjs'
import {readGeneration} from '../../src/data/storage/generation.mjs'

function fixture(t) {
  const f = storageFixture(t)
  const game = (name,rom) => {
    const path = join(f.root,name+'.gba')
    fs.writeFileSync(path,rom)
    return {kind:'open',path,identity:readGba(path).identity}
  }
  const a = game('source',keypadRom()), b = game('other',testRom())
  const frame = async (_,message) => {
    return memoryPaint(message)
  }
  const options = {openRunner,root:f.dir,pane:{epoch:1},view:{request:frame},audioSink:'silent',scripted:true}
  async function simulatedOptions(fail = false) {
    // Only simulations load the local adapter. Windows starts its own registered runner.
    const {testRunner} = await import('../fixtures/runner.mjs')
    return {...options,openRunner:testRunner,resolve:async () => ({screen:'ready',root:f.dir,system:simulated.id,
      settings:resolveSettings({},{},simulated),rom:fail ? Buffer.from('wrong') : simulated.probe('fixture.sim').rom})}
  }
  function track(session) {
    if (session.runner) t.after(() => session.runner.disconnect())
    return session
  }
  async function open(request = a) {
    const session = track(await openVerified(request,options))
    assert.equal(session.screen,'game',session.message)
    return session
  }
  return {...f,a,b,options,simulatedOptions,open,track,frame,
    target: () => peekCatalog(f.dir).target,
    busy: game => assert.throws(() => lockGame(game,f.dir),{code:'EBUSY'})}
}

function playerFixture(t) {
  const f = fixture(t)
  Object.assign(f.options,{openRunner:openPlayerRunner,resolve:resolveLaunchV2})
  return f
}

test('All games limits hold through live keys, Pause edits and reopening the player', async t => {
  const f = playerFixture(t)
  f.options.audioSink = 'offline'
  const {runner} = await f.open()
  const event = type => runner.request('event', {type})
  const edit = (scope, field, value) => runner.request('settings', {op:'edit', scope, field, value})
  async function press(action) {
    const reply = await runner.request('key', {action, down:true})
    await runner.request('key', {action, down:false})
    return reply
  }
  assert.equal((await press('louder')).audio.volume, 70)
  await event('menu')
  const limited = await edit('user', 'volume', 20)
  assert.equal(limited.audio.volume, 20)
  assert.equal(limited.settings.requested.volume, 70)
  await event('resume')
  assert.equal((await press('louder')).audio.effectiveVolume, 20)
  assert.equal((await press('mute')).settings.requested.volume, 70)
  await event('menu')
  await edit('user', 'muted', true)
  await edit('game', 'muted', false)
  await event('resume')
  assert.equal((await press('mute')).audio.effectiveVolume, 0)
  assert.equal((await press('quieter')).settings.requested.muted, false)
  await event('menu')
  await edit('user', 'muted', false)
  await edit('game', 'volume', 0)
  await edit('user', 'volume', 5)
  await event('resume')
  assert.equal((await press('mute')).audio.effectiveVolume, 5)
  await event('menu')
  await edit('game', 'volume', 80)
  await edit('user', 'volume', 0)
  await event('resume')
  assert.equal((await press('mute')).audio.volume, 0)
  assert.equal((await press('louder')).settings.requested.volume, 80)
  await event('menu')
  await edit('user', 'volume', 20)
  await runner.close()
  const reopened = await f.open()
  assert.equal(reopened.first.audio.volume, 20)
  assert.equal(reopened.settings.requested.volume, 80)
  assert.equal(reopened.first.audio.muted, false)
  await reopened.runner.close()
})

test('a new demo needs idle preparation and can then switch back to the saved game',async t => {
  const f = playerFixture(t)
  const source = await f.open()
  const request = {kind:'demo',demo:'stripe-v1'}
  const before = f.snapshot()
  const kept = await switchGame(source,request,f.options)
  assert.equal(kept.runner,source.runner)
  const pages = launchPagesV2({settingsMenu:assert.fail})
  const play = playSession(source,{pane:f.options.pane,pauseMenu:pages.pauseMenu})
  const nav = navigation({root:f.dir,pages,context:() => ({play}),open:async () => kept.failure})
  const page = await nav.route(request)
  assert.equal(page.screen,'pause')
  assert.match(page.model.warning,/Save and return Home/)
  assert.ok(page.model.items.some(item => item.id === 'return-home'))
  assert.deepEqual(f.snapshot(),before)
  await source.runner.close({destination:'home'})
  const demo = await f.open(request)
  const resumed = f.track(await switchGame(demo,f.a,f.options))
  assert.equal(resumed.switched,true,resumed.failure?.message)
  assert.equal(resumed.runner.ready.resumed,true)
  assert.deepEqual(resumed.game,source.game)
  await resumed.runner.close()
})

test('a flat save arriving after preflight blocks reservation until Save and return Home',async t => {
  const f = playerFixture(t)
  const old = await createV1(t,0,testRom())
  assert.equal(old.id,f.b.identity.digest)
  const source = await f.open()
  const before = await source.runner.request('advance',{},180)
  const catalog = peekCatalogV2(f.dir)
  const path = join(f.dir,old.id+'.json')
  const bytes = fs.readFileSync(join(old.dir,old.id+'.json'))
  let attempts = 0, reserved = false
  const options = {...f.options,async openRunner(config) {
    attempts++
    fs.writeFileSync(path,bytes,{flag:'wx',mode:0o600})
    const runner = await openPlayerRunner(config)
    reserved = true
    return runner
  }}
  // The first attempt reaches the locked check. The second stops at preflight.
  for (let i=0; i<2; i++) {
    const kept = await switchGame(source,f.b,options)
    assert.equal(kept.switched,false)
    assert.equal(kept.runner,source.runner)
    assert.match(kept.failure.message,/Save and return Home/)
    assert.equal(attempts,1)
    assert.equal(reserved,false)
    const status = await source.runner.request('status')
    assert.deepEqual(status.status.reasons,['menu'])
    assert.equal(status.saves.revision,before.saves.revision)
    assert.equal(status.status.frameNumber,before.status.frameNumber)
    assert.deepEqual(peekCatalogV2(f.dir),catalog)
    assert.deepEqual(fs.readFileSync(path),bytes)
    assert.equal(fs.existsSync(path+'.pid'),false)
    f.busy(source.game)
    assert.deepEqual(fs.readdirSync(join(f.dir,'games',gameKey(f.b.identity))),['session.lock'])
    lockGame(f.b.identity,f.dir).close()
  }
  await source.runner.request('event',{type:'resume'})
  assert.ok((await source.runner.request('advance',{},300)).status.frameNumber > before.status.frameNumber)
  assert.equal((await source.runner.close({destination:'home'})).code,0)
  const migrated = await f.open(f.b)
  assert.equal(migrated.runner.ready.resumed,true)
  assert.equal(migrated.first.status.frameNumber,old.saved.frames)
  assert.deepEqual(fs.readFileSync(path),bytes)
  assert.deepEqual(fs.readFileSync(join(f.dir,'games',gameKey(f.b.identity),'v1',old.id+'.json')),bytes)
  await migrated.runner.close()
})

test('a failed activation after parking restores the exact source through a new picture',async t => {
  const f = playerFixture(t)
  const source = await f.open()
  const live = await source.runner.request('advance',{},120)
  const memory = (await source.runner.request('memory')).result
  const target = peekCatalogV2(f.dir).target
  let parked, restored
  f.options.view.request = (_,picture) => {
    restored = picture
    return memoryPaint(picture)
  }
  const result = await switchGame(source,f.b,{...f.options,async openRunner(config) {
    const runner = await openPlayerRunner(config)
    return {...runner,async activate() {
      parked = await source.runner.request('status')
      fs.unlinkSync(f.b.path)
      await runner.activate()
    }}
  }})
  assert.equal(parked.parked,true)
  assert.equal(parked.status.paused,true)
  assert.equal(parked.audio.running,false)
  assert.equal(result.switched,false)
  assert.equal(result.runner,source.runner)
  assert.equal(result.first.presented,true)
  assert.equal(restored.session,source.runner.ready.session)
  assert.deepEqual(restored.frame.pixels,live.result.frame.pixels)
  assert.deepEqual((await source.runner.request('memory')).result,memory)
  assert.deepEqual(result.first.status.reasons,['wake'])
  assert.deepEqual(peekCatalogV2(f.dir).target,target)
  f.busy(source.game)
  lockGame(f.b.identity,f.dir).close()
  await source.runner.close()
})

test('a save failure after the accepted first picture stays with the destination',async t => {
  const f = playerFixture(t)
  const fail = saveFault(t,f.dir)
  const source = await f.open()
  let adopted
  const result = f.track(await switchGame(source,f.b,{...f.options,setRunner(next) { adopted = next },
    view:{request(_,picture) {
      f.busy(source.game)
      f.busy(f.b.identity)
      fail('stage')
      return memoryPaint(picture)
    }}}))
  assert.equal(result.switched,true,result.failure?.message)
  assert.equal(result.runner,adopted)
  assert.equal(result.first.presented,true)
  assert.equal(result.screen,'recovery')
  assert.equal(result.report.reason,'save-failed')
  assert.deepEqual(result.game,f.b.identity)
  assert.equal((await source.runner.closed).code,0)
  lockGame(source.game,f.dir).close()
  f.busy(result.game)
  assert.equal((await result.runner.request('recover',{action:'retry'})).activity.status,'target')
  assert.equal(peekCatalogV2(f.dir).target.key,gameKey(result.game))
  await result.runner.close()
})

test('a file replaced during an accepted switch cannot retry publication or revive the source',async t => {
  const f = playerFixture(t)
  const source = await f.open()
  const target = peekCatalogV2(f.dir).target
  const result = f.track(await switchGame(source,f.b,{...f.options,view:{request(_,picture) {
    fs.writeFileSync(f.b.path,keypadRom())
    return memoryPaint(picture)
  }}}))
  assert.equal(result.switched,true,result.failure?.message)
  assert.equal(result.screen,'recovery')
  assert.deepEqual(result.report.actions,['confirm-exit'])
  assert.equal((await source.runner.closed).code,0)
  assert.deepEqual(peekCatalogV2(f.dir).target,target)
  f.busy(f.b.identity)
  await assert.rejects(result.runner.request('recover',{action:'retry'}))
  await result.runner.request('recover',{action:'confirm-exit',confirmed:true})
  await result.runner.closed
})

for (const destination of ['home','detach']) test('older exit on ' + destination + ' preserves the newer game', async t => {
  const f = fixture(t)
  const first = await f.open()
  const second = await f.open(f.b)
  const before = peekCatalog(f.dir)
  assert.equal(before.target.key,gameKey(second.game))
  assert.equal((await first.runner.close({destination})).code,0)
  assert.equal(first.runner.receipt.shortcut.status,'stale')
  assert.deepEqual(peekCatalog(f.dir),before)
  await second.runner.close()
  assert.deepEqual(peekCatalog(f.dir),before)
})

test('switch keeps both locks until presentation, commits the source and releases its core first', async t => {
  const f = fixture(t)
  const a = await f.open()
  const live = await a.runner.request('advance',{},180)
  const previous = f.target()
  let observed
  f.options.view.request = async (...args) => {
    const status = await a.runner.request('status')
    f.busy(a.game)
    f.busy(f.b.identity)
    observed = {parked:status.parked,paused:status.status.paused,target:f.target()}
    return f.frame(...args)
  }
  const b = f.track(await switchGame(a,f.b,f.options))
  assert.equal(b.switched,true,b.failure?.message)
  assert.deepEqual(observed,{parked:true,paused:true,target:previous})
  assert.equal((await a.runner.closed).code,0)
  assert.equal(f.target().key,gameKey(f.b.identity))
  const lock = lockGame(a.game,f.dir)
  try {
    const saved = readGeneration(lock,initializeIndex(lock).histories[0].current)
    assert.equal(saved.manifest.frameNumber,live.status.frameNumber)
    assert.equal(saved.manifest.activeMs,180)
  } finally { lock.close() }
  await b.runner.close()
})

for (const fault of ['first picture','native open']) test('a failed '+fault+' restores the exact source paused',async t => {
  const f = fixture(t)
  const a = await f.open()
  await a.runner.request('key',{action:'fastForward',down:true})
  const before = await a.runner.request('advance',{},200)
  const memory = (await a.runner.request('memory')).result, target = f.target()
  const options = fault === 'native open' ? await f.simulatedOptions(true) : f.options
  let restored
  options.view.request = async (type,message) => {
    if (message.session !== a.runner.ready.session) throw Error('Incomplete first frame.')
    restored = message.frame.pixels
    return f.frame(type,message)
  }
  const result = await switchGame(a,f.b,options)
  assert.equal(result.switched,false)
  assert.equal(result.screen,'game')
  assert.equal(result.runner,a.runner)
  assert.deepEqual(restored,before.result.frame.pixels)
  assert.deepEqual((await a.runner.request('memory')).result,memory)
  const after = await a.runner.request('advance',{},700)
  assert.deepEqual(after.status.reasons,['wake'])
  assert.equal(after.status.speed,1)
  assert.equal(after.status.frameNumber,before.status.frameNumber)
  assert.equal(after.status.activeMs,before.status.activeMs)
  assert.equal(after.audio.running,false)
  f.busy(a.game)
  assert.deepEqual(f.target(),target)
  lockGame(f.b.identity,f.dir).close()
  await a.runner.close()
})

test('opposite switches fail immediately without waiting on each other or moving recents',{timeout:8000},async t => {
  const f = fixture(t)
  const a = await f.open(), b = await f.open(f.b)
  const target = f.target()
  const results = await Promise.all([switchGame(a,f.b,f.options),switchGame(b,f.a,f.options)])
  for (const session of results) {
    assert.equal(session.switched,false)
    assert.equal(session.failure.report.reason,'busy')
    assert.deepEqual((await session.runner.request('status')).status.reasons,['menu'])
    f.busy(session.game)
  }
  assert.deepEqual(f.target(),target)
  await Promise.all(results.map(row => row.runner.close()))
})

test('snapshot-free exit asks only after destination reservation, supports cancel and never serializes',async t => {
  const f = fixture(t), a = await f.open()
  const prior = f.target()
  const sim = f.track(await switchGame(a,{},await f.simulatedOptions()))
  assert.equal(sim.switched,true)
  assert.equal(sim.runner.ready.info.snapshots,false)
  assert.deepEqual(f.target(),prior)
  let asked = 0
  const confirmLeave = () => { ++asked; f.busy(f.b.identity); return false }
  const keep = await switchGame(sim,f.b,{...f.options,confirmLeave})
  assert.equal(keep.cancelled,true)
  assert.equal(asked,1)
  assert.equal((await sim.runner.request('advance',{},100)).result.stats.serializationAttempts,0)
  lockGame(f.b.identity,f.dir).close()
  const failed = await switchGame(sim,f.b,{...f.options,confirmLeave:() => true,
    view:{async request(){ throw Error('no picture') }}})
  assert.equal(failed.screen,'library')
  assert.equal((await sim.runner.closed).code,0)
  assert.deepEqual(f.target(),prior)
})

for (const events of [['blur','tiny'],['tiny','blur'],['blur'],['tiny']])
test('a lost park reply keeps the lock and defers rollback for '+events.join(' then '),async t => {
  const f = fixture(t)
  const a = await f.open()
  const before = f.target()
  const original = a.runner
  const live = await original.request('advance',{},180)
  const memory = (await original.request('memory')).result
  const counts = peekCatalog(f.dir)
  let writes = 0
  f.options.view.request = (...args) => { ++writes; return f.frame(...args) }
  const runner = {...original,async request(action,...args) {
    const result = await original.request(action,...args)
    if (action === 'park') {
      for (const type of events)
        await original.request('event',type==='blur'?{type}:{type:'resize',columns:8,rows:4})
      throw Error('Lost park acknowledgment.')
    }
    return result
  }}
  const result = await switchGame({...a,runner},f.b,f.options)
  assert.equal(result.switched,false)
  assert.equal(result.screen,'game')
  assert.equal(result.first.presented,false)
  assert.equal(result.first.deferred,true)
  assert.equal(writes,0)
  assert.deepEqual(result.first.status.reasons,['present','wake',...['blur','tiny'].filter(e=>events.includes(e))])
  assert.equal((await original.request('key',{action:'a',down:true})).result,'paused')
  assert.deepEqual(f.target(),before)
  f.busy(a.game)
  lockGame(f.b.identity,f.dir).close()
  for (const type of events) {
    await original.request('event',type==='blur'?{type:'focus'}:{type:'resize',columns:80,rows:24})
    const still = await original.request('advance',{},700)
    assert.equal(still.status.paused,true)
    assert.equal(still.audio.running,false)
    assert.equal(still.status.speed,1)
    assert.equal(still.status.frameNumber,live.status.frameNumber)
    assert.equal(still.status.activeMs,live.status.activeMs)
    assert.deepEqual(still.result.frame.pixels,live.result.frame.pixels)
  }
  assert.deepEqual((await original.request('memory')).result,memory)
  if (events.length>1) {
    const first=await presentFirst(original,a.delivery,{pane:{epoch:2}})
    assert.equal(first.presented,true)
    assert.equal(writes,1)
    assert.deepEqual(first.status.reasons,['wake'])
    assert.deepEqual(peekCatalog(f.dir),counts)
    assert.equal((await original.request('key',{action:'b',down:true})).result,'consumed')
  }
  await original.close()
  assert.equal(original.receipt.outcome,'committed')
})

test('rollback waits for a usable pane and retries only the superseded write',async t => {
  const f = fixture(t)
  const source = await f.open()
  const target = peekCatalog(f.dir)
  const {runner} = source
  const {view} = f.options
  const writes = []
  const proxy = {...runner,async request(action,...args) {
    const result = await runner.request(action,...args)
    if (action === 'park') {
      await runner.request('event',{type:'blur'})
      view.paneRevision = null
      throw Error('Lost park acknowledgment.')
    }
    return result
  }}
  view.request = async (type,data) => {
    writes.push(data)
    if (writes.length===1) {
      ++view.paneRevision
      await runner.request('event',{type:'resize',columns:80,rows:24})
    }
    return f.frame(type,data)
  }
  const result = await switchGame({...source,runner:proxy},f.b,{...f.options,async rollbackPane() {
    f.busy(source.game)
    const {status} = await runner.request('status')
    assert.ok(status.reasons.includes('present'))
    if (view.paneRevision===null) {
      await runner.request('event',{type:'focus'})
      view.paneRevision=2
    }
    return {epoch:view.paneRevision,state:{columns:80,rows:24}}
  }})
  assert.equal(result.screen,'game')
  assert.equal(result.first.presented,true)
  assert.deepEqual(writes.map(item=>item.geometry),[2,3])
  assert.notEqual(writes[0].ticket,writes[1].ticket)
  assert.equal(result.first.picture.ticket,writes[1].ticket)
  assert.deepEqual(result.first.status.reasons,['wake'])
  assert.deepEqual(peekCatalog(f.dir),target)
  await runner.close()
})

test('a failed rollback picture leaves an independently resumable source',async t => {
  const f = fixture(t)
  const a = await f.open(), target = f.target()
  const before = await a.runner.request('advance',{},110)
  f.options.view.request = async () => { throw Error('lost output') }
  const result = await switchGame(a,f.b,f.options)
  assert.equal(result.screen,'recovery')
  assert.equal(result.report.durability,'verified')
  assert.deepEqual(f.target(),target)
  f.options.view.request = f.frame
  const next = await f.open({kind:'resume',paused:true})
  assert.equal(next.first.status.frameNumber,before.status.frameNumber)
  assert.equal(next.first.status.activeMs,110)
  await next.runner.close()
})

for (const rollback of [false,true]) test('shutdown during '+(rollback?'rollback':'adoption')+' releases both game owners',
  {timeout:8000}, async t => {
    const f = fixture(t)
    const a = await f.open()
    if (rollback) f.options.view.request = async () => { throw Error('Terminal closed.') }
    let destination, attempted = false
    try {
      await assert.rejects(switchGame(a,f.b,{...f.options,setRunner(next) {
        attempted = true
        destination = next
        throw Error('Terminal is closing.')
      }}),/Terminal is closing/)
      assert.equal(attempted,true)
      assert.equal(!!destination,!rollback)
      for (const game of [a.game,f.b.identity]) lockGame(game,f.dir).close()
      for (const client of [a.runner,destination].filter(Boolean)) {
        await client.closed
        assert.throws(() => process.kill(client.pid,0),{code:'ESRCH'})
      }
      const expected = rollback ? a.game : f.b.identity
      assert.equal(f.target().key,gameKey(expected))
    } finally {
      await Promise.all([a.runner.disconnect(),destination?.disconnect()])
    }
  })

// These helpers run in the sealed QA controller. Use keyboard actions and
// the real clock, with an in-memory view acknowledging the first picture.
async function playAndSave({runner,first},layout,number) {
  assert.equal(first.audio.running,false)
  assert.equal(first.status.speed,1)
  assert.equal((await runner.request('key',{action:'a',down:true})).result,'posted')
  const until = performance.now()+3000
  while ((await runner.request('status')).status.frameNumber < first.status.frameNumber+12) {
    assert.ok(performance.now() < until,'No gameplay progress')
    await delay(20)
  }
  assert.equal((await runner.request('key',{action:'menu',down:true})).result,'menu')
  const edit = await runner.request('settings',{op:'edit',scope:'game',field:'layout',value:layout})
  assert.equal(edit.settings.requested.layout,layout)
  const {result:{revision,stamp,status}} = await runner.request('slots',{action:'read'})
  assert.equal(status,'ready')
  const save = await runner.request('slots',{action:'save',confirmed:'save',number,revision,stamp})
  assert.equal(save.result.status,'committed')
  const held = await runner.request('picture',{geometry:1})
  assert.equal(held.status.paused,true)
  return [held.status.frameNumber,checksum(held.result.pixels)]
}

async function resumeChoice(pages,root,game,number,exact) {
  const page = await pages.library({root,system:game.system,catalog:peekCatalogV2(root),reducedMotion:true})
  const press = name => page.handle({type:'ui',key:{name}})
  try {
    await page.ready
    assert.equal(page.selected,gameKey(game))
    assert.equal(checksum(page.model.aside.frame.pixels),exact[1])
    await press('right')
    const {items} = page.model
    assert.equal(items[0].tree,'expanded')
    assert.deepEqual(items.map(item => [item.action,item.target]),
      [['Resume',undefined],['Load',number],['Review','backups']])
    assert.ok(items.slice(1).every(item => item.treeChild))
    for (const target of [number,'backups']) {
      await press('down')
      assert.equal(page.model.items[page.model.selected].target,target)
    }
    await press('left')
    assert.equal(page.model.items.length,1)
    assert.equal(page.model.items[0].tree,'collapsed')
    const request = await press('return')
    assert.equal(request.kind,'play')
    assert.equal(request.id,game.system+':'+game.digest)
    assert.ok(request.ref && request.revision)
    return request
  } finally { page.close() }
}

async function keyboardSwitch() {
  await windowsController()
  assert.deepEqual(registry.ids,['gba','nes'])
  assert.equal(windowsAudio,null)
  assert.equal(windowsView.gamepad,undefined)
  const {pages,openRunner} = await playerServices()
  const root = join(import.meta.dirname,'inputs','library')
  const open = system => ({kind:'open',path:join(import.meta.dirname,'inputs','Generated.'+system),system})
  const busy = game => sessionBusy(game,root)
  const target = () => peekCatalogV2(root).target?.key
  let owner, painted
  const view = {request(type,data) {
    assert.equal(type,'frame')
    painted = [data.frameNumber,checksum(data.frame.pixels)]
    return memoryPaint(data)
  }}
  const options = {root,resolve:pages.resolve,openRunner,pane:{epoch:1},view,setRunner(next) { owner = next }}
  function restored(session,layout,exact) {
    assert.equal(session.runner.ready.resumed,true)
    assert.equal(session.settings.requested.layout,layout)
    assert.equal(session.first.status.frameNumber,exact[0])
    assert.deepEqual(painted,exact)
  }
  async function finish({runner,game}) {
    assert.equal((await runner.close({destination:'home'})).code,0)
    assert.equal(runner.receipt.outcome,'committed')
    assert.equal(busy(game),false)
    assert.equal(target(),undefined)
  }
  if (process.argv[2]) {
    const blocked = await pages.resolve(open('nes'),{root})
    assert.equal(blocked.screen,'setup')
    assert.equal(blocked.report.system,'nes')
    const gba = await openVerified(open('gba'),options)
    assert.equal(gba.screen,'game',gba.message)
    restored(gba,'fill',JSON.parse(process.argv[2]))
    await finish(gba)
    process.stdout.write('GBA only')
    return
  }

  const source = await openVerified(open('gba'),options)
  assert.equal(source.screen,'game',source.message)
  owner = source.runner
  const gba = source.game, gbaExact = await playAndSave(source,'fill',1)
  const nes = registry.profile('nes').probe(open('nes').path).identity
  const locks = () => [busy(gba),busy(nes)]
  let parked
  const rollback = await switchGame(source,open('nes'),{...options,view:{async request(type,data) {
    if (data.session === source.runner.ready.session) return view.request(type,data)
    const state = await source.runner.request('status')
    parked = [state.parked,state.status.paused,state.audio.running,...locks()]
    return {...memoryPaint(data),submitted:false}
  }}})
  assert.deepEqual(parked,[true,true,false,true,true])
  assert.equal(rollback.switched,false)
  assert.equal(rollback.runner,source.runner)
  assert.equal(owner,source.runner)
  assert.equal(rollback.first.presented,true)
  assert.deepEqual(rollback.first.status.reasons,['wake'])
  assert.equal(rollback.first.status.speed,1)
  assert.deepEqual(painted,gbaExact)
  assert.deepEqual(locks(),[true,false])
  assert.equal(target(),gameKey(gba))

  const next = await switchGame(rollback,open('nes'),options)
  assert.equal(next.switched,true,next.failure?.message)
  assert.equal(next.screen,'game')
  assert.equal(next.runner,owner)
  assert.deepEqual(next.game,nes)
  assert.equal((await source.runner.closed).code,0)
  assert.deepEqual(locks(),[false,true])
  assert.equal(target(),gameKey(nes))
  assert.equal(next.settings.requested.layout,'fit')
  const nesExact = await playAndSave(next,'integer',4)
  const resume = await resumeChoice(pages,root,gba,1,gbaExact)

  // Hold a write-capable handle across the accepted picture. NTFS must
  // reject fallback replacement before the launch activity can commit.
  let blocker, returning, during
  try {
    returning = await switchGame(next,resume,{...options,view:{request(type,data) {
      during = locks()
      blocker = openWindowsFile(join(root,'games','gba',gba.digest,'game.previous.json'),'sync')
      return view.request(type,data)
    }}})
    assert.ok(blocker)
    assert.deepEqual(during,[true,true])
    assert.equal(returning.switched,true,returning.failure?.message)
    assert.equal(returning.screen,'recovery')
    assert.equal(returning.report.reason,'save-failed')
    assert.equal(returning.first.presented,true)
    assert.equal(returning.runner,owner)
    assert.deepEqual(returning.game,gba)
    restored(returning,'fill',gbaExact)
    assert.equal((await next.runner.closed).code,0)
    assert.deepEqual(locks(),[true,false])
    assert.equal(target(),gameKey(nes))
    const held = await owner.request('key',{action:'a',down:true})
    assert.equal(held.result,'paused')
    assert.equal(held.saves.failed,true)
    assert.equal(held.status.frameNumber,gbaExact[0])
  } finally { blocker?.close() }
  const retry = await owner.request('recover',{action:'retry'})
  assert.equal(retry.activity.status,'target')
  assert.equal(retry.saves.failed,false)
  assert.deepEqual(locks(),[true,false])
  assert.equal(target(),gameKey(gba))
  await finish(returning)

  const reopened = await openVerified(await resumeChoice(pages,root,nes,4,nesExact),options)
  assert.equal(reopened.screen,'game',reopened.message)
  restored(reopened,'integer',nesExact)
  await finish(reopened)
  process.stdout.write(JSON.stringify(gbaExact))
}

const switchController = `
  import assert from 'node:assert/strict'
  import {join} from 'node:path'
  import {setTimeout as delay} from 'node:timers/promises'
  import {playerServices,windowsController} from './src/app/app.mjs'
  import {openVerified} from './src/app/controller.mjs'
  import {switchGame} from './src/app/switch.mjs'
  import {gameKey,peekCatalogV2} from './src/data/library/catalog.mjs'
  import {sessionBusy} from './src/data/lock.mjs'
  import {openWindowsFile} from './src/systems/identity.mjs'
  import {registry,windowsAudio,windowsView} from './src/systems/registry.mjs'
  import {checksum} from './src/contracts/records.mjs'
  ${memoryPaint}
  ${playAndSave}
  ${resumeChoice}
  await (${keyboardSwitch})()
`

test('private keyboard combined staging requires both consoles and excludes devices',async t => {
  const {stageWindows} = await import('../../scripts/inputs.mjs')
  const {dir} = storageFixture(t)
  const inputs = {Core:'all',Gba:'1',Nes:'1',KeyboardBoth:'1',MgbaTar:'gba.tar',FceummTar:'nes.tar'}
  for (const change of [{Core:'gba'},{Core:'nes'},{Gba:undefined},{Nes:undefined},{KeyboardBoth:'0'},
    {KeyboardGba:'1'},{Audio:'1'},{MgbaTar:''},{FceummTar:''}])
    assert.throws(() => stageWindows(dir,{...inputs,...change},process.execPath),/private keyboard/)
  assert.deepEqual(fs.readdirSync(dir),[])
  execFileSync(process.execPath,['--input-type=module','--check'],{input:switchController,timeout:5000})
})

test('private combined player staging requires both cores, audio and exclusive opt-in',async t => {
  const {stageWindows} = await import('../../scripts/inputs.mjs')
  const {dir} = storageFixture(t)
  const inputs = {Core:'all',CombinedPlayer:'1',Gba:'1',Nes:'1',Audio:'1',MgbaTar:'gba.tar',FceummTar:'nes.tar',
    UcrtBin:'bin',Recipe:'recipe.json',Packages:'packages',Reports:'{}'}
  for (const change of [{CombinedPlayer:'0'},{Core:'gba'},{Core:'nes'},{KeyboardGba:'1'},{KeyboardBoth:'1'},
    {Gba:undefined},{Nes:undefined},{Audio:undefined},{Audio:'0'},{MgbaTar:''},{FceummTar:''},
    {UcrtBin:''},{Recipe:''},{Packages:''},{Reports:''}])
    assert.throws(() => stageWindows(dir,{...inputs,...change},process.execPath),/complete private combined player/)
  assert.deepEqual(fs.readdirSync(dir),[])
})

if (process.platform === 'win32') test('Windows registered keyboard GBA and NES switch',async () => {
  const {stageWindows,bootstrapHeader,launcherFlags} = await import('../../scripts/inputs.mjs')
  const {Stage:stage,UcrtBin:bin,SystemRoot} = process.env
  const pin = stageWindows(stage,{...process.env,Core:'all',Gba:'1',Nes:'1',KeyboardBoth:'1'},process.execPath)
  const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
  assert.deepEqual(fs.readdirSync(join(stage,'images')).sort(),
    ['bridge.dll','fceumm.dll','files.dll','images.dll','libretro-host.dll','restrict.dll'])
  const entry = join(stage,'terminal.mjs')
  assert.deepEqual(fs.readFileSync(entry),fs.readFileSync(new URL('../../terminal.mjs',import.meta.url)))
  // Re-seal only a disposable QA controller. Leave the registered runner,
  // worker, probe, restore and image admission unchanged.
  fs.writeFileSync(entry,switchController)
  fs.writeFileSync(join(cwd,'Generated.gba'),testRom(),{flag:'wx'})
  fs.writeFileSync(join(cwd,'Generated.nes'),nesRom({chrRam:true}),{flag:'wx'})
  const files = {}
  for (const file of fs.readdirSync(stage,{recursive:true,withFileTypes:true})) {
    if (!file.isFile()) continue
    const path = join(file.parentPath,file.name)
    const name = relative(stage,path).replaceAll('\\','/')
    if (name !== 'tames.exe' && !/^(inputs|images)\//.test(name)) files[name] = checksum(fs.readFileSync(path))
  }
  assert.equal(files['registration.json'],pin)
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  fs.writeFileSync(join(cwd,'bootstrap.h'),bootstrapHeader(files),{flag:'wx'})
  execFileSync(join(bin,'gcc.exe'),launcherFlags,{cwd,timeout:30000,
    env:{...env,PATH:bin+';'+env.PATH,TMP:cwd,TEMP:cwd}})
  fs.copyFileSync(join(cwd,'tames.exe'),exe)
  const run = (...args) => execFileSync(exe,args,{cwd,env,encoding:'utf8',timeout:75000})
  const exact = run()
  assert.match(exact,/^\[\d+,"[a-f0-9]{64}"\]$/)
  const core = join(stage,'images','fceumm.dll'), removed = join(cwd,'removed-fceumm.dll')
  fs.renameSync(core,removed)
  try { assert.equal(run(exact),'GBA only') }
  finally { fs.renameSync(removed,core) }
})
