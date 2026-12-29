import {openRunner} from '../fixtures/legacy-runner.mjs'
import {memoryPaint} from '../fixtures/presentation.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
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
import {testRunner} from '../fixtures/runner.mjs'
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
  function simulatedOptions(fail = false) {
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
  const options = fault === 'native open' ? f.simulatedOptions(true) : f.options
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
  const sim = f.track(await switchGame(a,{},f.simulatedOptions()))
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
