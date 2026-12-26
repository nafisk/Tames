import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {openVerified} from '../../src/app/controller.mjs'
import {switchGame} from '../../src/app/switch.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {simulated} from '../fixtures/console.mjs'
import {resolveSettings} from '../../src/data/settings.mjs'
import {gameKey,peekCatalog} from '../../src/data/library/catalog.mjs'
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
    const {session,branch,geometry,sequence,ticket} = message
    return {session,branch,geometry,sequence,ticket,submitted:true}
  }
  const options = {root:f.dir,pane:{epoch:1},view:{request:frame},audioSink:'silent',scripted:true}
  function simulatedOptions(fail = false) {
    return {...options,resolve:async () => ({screen:'ready',root:f.dir,system:simulated.id,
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

test('a lost park reply rolls back under the original lock and preserves terminal pauses',async t => {
  const f = fixture(t)
  const a = await f.open()
  const before = f.target()
  const original = a.runner
  const runner = {...original,async request(action,...args) {
    const result = await original.request(action,...args)
    if (action === 'park') {
      await original.request('event',{type:'blur'})
      await original.request('event',{type:'resize',columns:8,rows:4})
      throw Error('Lost park acknowledgment.')
    }
    return result
  }}
  const result = await switchGame({...a,runner},f.b,f.options)
  assert.equal(result.switched,false)
  assert.equal(result.screen,'game')
  assert.deepEqual(result.first.status.reasons,['wake','blur','tiny'])
  assert.equal((await original.request('key',{action:'a',down:true})).result,'paused')
  assert.deepEqual(f.target(),before)
  lockGame(f.b.identity,f.dir).close()
  await original.close()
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
