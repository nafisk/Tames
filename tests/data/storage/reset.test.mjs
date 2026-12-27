import assert from 'node:assert/strict'
import fs from 'node:fs'
import {basename,join} from 'node:path'
import {test} from 'node:test'
import {MessageChannel} from 'node:worker_threads'
import {cartridgeRom,clockRom} from '../../fixtures/cartridges.mjs'
import {mgba} from '../../fixtures/mgba.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'
import {memoryPaint} from '../../fixtures/presentation.mjs'
import {candidateTrial} from '../../fixtures/candidate-trial.mjs'
import {timedCapture} from '../../../src/contracts/snapshot.mjs'
import {resetFromLibraryV2} from '../../../src/data/launch.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {classifyIndexesV2,ownedIndexesV2,publishIndexV2} from '../../../src/data/storage/index.mjs'
import {positionReader,readGeneration} from '../../../src/data/storage/read.mjs'
import {slotServiceV2} from '../../../src/data/storage/slot-service.mjs'
import {readSlotsV2} from '../../../src/data/storage/slots.mjs'
import {runStorageWorkerV2} from '../../../src/data/storage/worker.mjs'
import {saveWriterV2} from '../../../src/data/storage/writer.mjs'
import {checkpointService,slotCommandsV2} from '../../../src/runtime/checkpoints.mjs'
import {resetTrial,restoreTrial} from '../../../src/runtime/trial.mjs'
import {candidateBuild,expectedBuild} from '../../../src/systems/mgba/compat.mjs'
import {loadCandidateAdapter,openCandidateAdapter} from '../../../src/systems/mgba/load.mjs'
import {createRegistry} from '../../../src/systems/registry.mjs'

const systems = createRegistry([loadCandidateAdapter().descriptor])
const positions = positionReader(candidateBuild)
const clock = {civilTime:() => 1800000000000}

// Use the real cold machine. Observe both devices before its first step,
// and keep the returned picture independently of the later save and paint.
function machine(rom) {
  const {game,identity} = systems.prepareBoundary({system:'gba',rom})
  const open = () => openCandidateAdapter(identity,rom,clock)
  const log = {events:[],seeds:[],pictures:[],boots:[]}
  const event = name => log.events.push(name)
  function cold(...args) {
    const core = openCandidateAdapter(...args)
    return {...core,
      seedCartridge(input) {
        const readback = core.seedCartridge(input)
        event('seed')
        log.seeds.push({...readback, memory:readback.battery && core.readMemory()})
        if (['clock','battery'].includes(log.fault)) readback[log.fault][4] ^= 1
        return readback
      },
      step(keys) {
        event('step')
        if (log.fault === 'boot') throw Error('Boot failed.')
        const frame = core.step(keys)
        log.first = Buffer.from(frame.pixels.buffer,frame.pixels.byteOffset,frame.pixels.byteLength)
        if (log.fault === 'pixels') frame.pixels[0] ^= 1
        return frame
      }}
  }
  async function run(request) {
    const {ticket,input} = request
    event(ticket.kind)
    if (ticket.kind !== 'reset') {
      const reply = restoreTrial(open(),ticket,input)
      if (log.fault === 'restore' && (ticket.kind === 'restore' || log.events.includes('step')))
        reply.result.snapshot.payloads.clock[4] ^= 1
      return reply
    }
    const reply = await resetTrial(cold,request,clock)
    log.boots.push(reply.result.snapshot)
    if (log.fault === 'receipt') reply.result.seeded.clock = '0'.repeat(64)
    if (log.fault === 'ticket') reply.ticket.operation = 'earlier'
    return reply
  }
  function present(picture) {
    event('paint')
    log.pictures.push({picture, before:classifyIndexesV2(log.lock).current.index})
    const pending = {...picture,action:'frame',kind:'first',epoch:1,paneRevision:2,geometry:2,sequence:3,ticket:4}
    const receipt = memoryPaint(pending)
    if (log.fault === 'paint') receipt.branch = 'stale'
    return {pending,receipt}
  }
  return Object.assign(log,{rom,game,open,run,present})
}

async function pausedGame(t,dir = storageFixture(t).dir,rom = clockRom()) {
  const f = machine(rom)
  const {port1,port2} = new MessageChannel()
  port1.once('close',() => port1.emit('exit',0))
  port1.terminate = () => port1.close()
  let player = f.open(), frameNumber = 0, activeMs = 0
  const saves = await checkpointService(player,{root:dir,game:f.game,session:'restart',
    trials:{run:f.run,close() {}},
    launch(options) {
      void runStorageWorkerV2(port2,options,systems,undefined,undefined,context => {
        f.lock = context.lock
        return slotServiceV2(context)
      })
      return port1
    }})
  t.after(async () => {
    player?.close()
    await saves.close({abandon:true})
  })
  async function restart() {
    player.close()
    player = undefined
    await saves.close()
    return pausedGame(t,dir,rom)
  }
  function restore(position) {
    player.restore(position.snapshot)
    f.restoredState = position.snapshot.payloads.state
    frameNumber = position.frameNumber
    activeMs = position.activeMs
  }
  const timing = () => ({paused:true,frameNumber,activeMs})
  const command = slotCommandsV2(saves,{rom:f.rom,present:f.present,paused:() => ({player,timing:timing()}),
    park() {
      f.events.push('park')
      player.close()
      player = undefined
    },
    reopen(position) {
      f.events.push('open')
      if (f.fault === 'open') throw Error('Reopen failed.')
      player = f.open()
      restore(position)
      return player
    }})
  async function send(action, options = {}) {
    const {stamp,revision} = await command({action:'read'})
    return command({action,stamp,revision,confirmed:action,...options})
  }
  const current = () => ownedIndexesV2(f.lock).current
  function advance(count,keys = []) {
    for (let i=0;i<count;i++) player.step(keys)
    frameNumber += count
    activeMs += count * 17
    return player.capture()
  }
  const resume = saves.takeResume()
  if (resume) restore(resume)
  else {
    advance(14)
    await saves.automatic(timing(),true)
  }
  return Object.assign(f,{saves,current,send,advance,command,timing,restart,
    position:target => positions.read(f.lock.dir,current(),target)})
}

test('Pause freezes between saves, verifies both flash banks and RTC, then commits the first complete frame',async t => {
  const f = await pausedGame(t)
  const old = f.current()
  const frozen = f.advance(5,['a','b','select'])
  const timing = f.timing()
  const {battery,clock} = frozen.payloads
  assert.deepEqual([battery[0],battery[1],battery[65536],battery[131071]],[0xfe,0x3c,0xa5,0x93])
  assert.equal((await f.send('reset',{confirmed:undefined})).status,'confirm')
  assert.deepEqual(f.current(),old)
  assert.deepEqual(f.events,[])
  assert.equal((await f.send('reset')).status,'completed')
  assert.deepEqual(f.events,['park','source','reset','seed','step','source','paint','open'])
  assert.deepEqual(f.seeds,[{battery,clock,memory:battery}])
  const [{before,picture}] = f.pictures
  const current = f.current()
  assert.equal(before.revision,old.revision + 1)
  assert.equal(before.preReset,null)
  assert.deepEqual(before.automatic,current.fallback)
  assert.deepEqual(current.preReset,before.automatic.ref)
  assert.equal(current.revision,before.revision + 1)
  const prior = f.position('preReset')
  assert.deepEqual(prior.payloads,frozen.payloads)
  assert.equal(prior.manifest.frameNumber,timing.frameNumber)
  assert.equal(prior.manifest.activeMs,timing.activeMs)
  assert.deepEqual(f.position().payloads,f.boots[0].payloads)
  assert.equal(f.position().manifest.parent,prior.ref.id)
  assert.deepEqual(picture.ref,current.automatic.ref)
  assert.deepEqual(Buffer.from(picture.frame.pixels.buffer),f.first)
  assert.deepEqual(f.position().payloads.frame,f.first)
  assert.deepEqual(f.timing(),{paused:true,frameNumber:1,activeMs:0})
  assert.equal(f.saves.status().nextSave,5000)
  assert.deepEqual(f.advance(0).payloads.frame,f.first)
  // Each boot of this generated flash game clears one additional bit.
  const after = f.advance(14).payloads.battery
  assert.equal(after[0],0xfc)
  assert.deepEqual(after.subarray(1),battery.subarray(1))
})

async function protectedGame(t) {
  const f = await pausedGame(t)
  assert.equal((await f.send('save',{number:2,name:'Keep'})).status,'committed')
  assert.equal((await f.send('lock',{number:2})).status,'committed')
  f.advance(3,['a'])
  assert.equal((await f.send('load',{number:2})).status,'completed')
  assert.equal((await f.send('reset')).status,'completed')
  f.advance(14,['b','select'])
  const {undo,preReset} = f.current()
  assert.ok(undo && preReset)
  assert.notDeepEqual(undo,preReset)
  f.events.length = 0
  return f
}

test('a failed frozen save, false readback, failed boot or stale paint cannot replace prior pins',async t => {
  const f = await protectedGame(t)
  const before = f.current()
  const backup = f.position('preReset')
  for (const options of [{},{copyTo:2},{copyTo:0},{copyTo:5},{copyTo:'4'},{copyTo:4,replaceBackup:true}])
    assert.equal((await f.send('reset',options)).status,'unavailable')
  const restart = () => f.send('reset',{copyTo:4})
  const cut = t.mock.method(fs,'writeFileSync',() => { throw Error('No space.') })
  try { assert.equal((await restart()).status,'uncertain') }
  finally { cut.mock.restore() }
  assert.deepEqual(f.current(),before)
  assert.ok(f.saves.status().failed)
  assert.equal((await f.command({action:'retry'})).status,'unavailable')
  assert.deepEqual(f.events,[])
  for (const fault of ['battery','clock','boot','pixels','receipt','ticket','restore','paint']) {
    f.fault = fault
    f.events.length = 0
    const frozen = f.advance(1)
    assert.equal((await restart()).status,'unavailable',fault)
    assert.deepEqual(f.events.slice(0,4),['park','source','reset','seed'])
    assert.equal(f.events.includes('step'),!['battery','clock'].includes(fault))
    assert.equal(f.events.includes('paint'),fault === 'paint')
    if (fault === 'restore') assert.deepEqual(f.events.slice(-2),['source','open'])
    assert.equal(f.events.at(-1),'open')
    assert.deepEqual(f.current().slots,before.slots)
    assert.deepEqual(f.current().undo,before.undo)
    assert.deepEqual(f.current().preReset,before.preReset)
    assert.deepEqual(f.position('preReset').payloads,backup.payloads)
    assert.deepEqual(f.position().payloads,frozen.payloads)
    for (const key of ['frame','battery','clock'])
      assert.deepEqual(f.advance(0).payloads[key],frozen.payloads[key])
  }
})

test('an interrupted reset resolves the visible index once and never repeats boot or paint',async t => {
  const f = await protectedGame(t)
  const prior = f.current()
  const original = f.position('preReset')
  for (const committed of [false,true]) {
    f.events.length = 0
    const frozen = f.advance(1)
    const rename = fs.renameSync
    const cut = t.mock.method(fs,'renameSync',(from,to) => {
      if (to !== join(f.lock.dir,'game.json') || !basename(from).startsWith('.transition-')) return rename(from,to)
      if (committed) rename(from,to)
      throw Error('Interrupted publication.')
    })
    try { assert.equal((await f.send('reset',{copyTo:4})).status,'uncertain') }
    finally { cut.mock.restore() }
    assert.equal((await f.command({action:'read'})).status,'uncertain')
    const {before} = f.pictures.at(-1)
    assert.deepEqual(before.preReset,prior.preReset)
    assert.deepEqual(before.slots,prior.slots)
    const retry = () => f.command({action:'retry'})
    f.fault = 'open'
    assert.equal((await retry()).status,'uncertain')
    const decided = f.current()
    f.fault = undefined
    assert.equal((await retry()).status,committed ? 'completed' : 'unavailable')
    assert.deepEqual(f.current(),decided)
    assert.deepEqual(f.events,['park','source','reset','seed','step','source','paint','open','open'])
    assert.deepEqual(decided.undo,prior.undo)
    if (!committed) {
      assert.deepEqual(decided,before)
      assert.deepEqual(f.position().payloads,frozen.payloads)
    } else {
      assert.deepEqual(decided.preReset,before.automatic.ref)
      assert.deepEqual(f.position('preReset').payloads,frozen.payloads)
      assert.deepEqual(decided.slots[3],{name:'Before Start fresh',locked:false,ref:prior.preReset})
      assert.deepEqual(f.position(4).payloads,original.payloads)
      assert.deepEqual(decided.slots[1],prior.slots[1])
    }
  }
})

function assertPlaying(f,{ref,manifest:{frameNumber,activeMs},payloads}) {
  const active = f.position()
  assert.deepEqual(active.ref,ref)
  assert.deepEqual(active.payloads,payloads)
  assert.deepEqual(f.timing(),{paused:true,frameNumber,activeMs})
  assert.deepEqual(f.restoredState,payloads.state)
  const live = f.advance(0)
  for (const part of ['frame','battery','clock']) assert.deepEqual(live.payloads[part],payloads[part],part)
}

async function restartWithCopy(t) {
  const first = await protectedGame(t)
  const before = first.current()
  const copy = first.position('preReset')
  const undo = first.position('undo')
  const frozen = first.advance(0)
  assert.equal((await first.send('reset',{copyTo:4,confirmed:'cancel'})).status,'confirm')
  assert.deepEqual(first.current(),before)
  assert.deepEqual(first.events,[])
  assert.equal((await first.send('reset',{copyTo:4})).status,'completed')
  const backup = first.position('preReset')
  assert.deepEqual(backup.payloads,frozen.payloads)
  for (let i=0;i<3;i++) {
    first.advance(6)
    assert.equal((await first.saves.automatic(first.timing(),true)).outcome,'committed')
  }
  const saved = first.current()
  const latest = first.position()
  const f = await first.restart()
  assert.deepEqual(f.current(),saved)
  assertPlaying(f,latest)
  const shown = await f.command({action:'read'})
  assert.equal(shown.preReset.capturedAt,backup.manifest.capturedAt)
  assert.deepEqual(shown.slots[3].ref,copy.ref)
  return {f,copy,backup,undo}
}

test('three autosaves and a restart preserve Before Start fresh, Undo Load and the earlier manual copy',async t => {
  const {f,copy,backup,undo} = await restartWithCopy(t)
  const left = f.advance(5,['a'])
  assert.equal((await f.send('restore')).status,'completed')
  assert.deepEqual(f.events,['park','source','restore','paint','open'])
  const [{picture,before}] = f.pictures
  const current = f.current()
  assert.deepEqual(picture.ref,backup.ref)
  assert.deepEqual(Buffer.from(picture.frame.pixels.buffer),backup.payloads.frame)
  assert.deepEqual(before.preReset,backup.ref)
  assert.deepEqual(current.fallback,before.automatic)
  assert.deepEqual(readGeneration(f.lock,current.fallback.ref).payloads,left.payloads)
  assert.equal(current.preReset,null)
  assert.deepEqual(current.undo,undo.ref)
  assert.deepEqual(current.slots,before.slots)
  assertPlaying(f,backup)

  assert.equal((await f.send('undo')).status,'completed')
  assertPlaying(f,undo)
  assert.equal((await f.send('load',{number:4})).status,'completed')
  assertPlaying(f,copy)
})

test('cancel and a failed restore keep both positions, and dismissal releases only the reset pin',async t => {
  const {f,copy,backup,undo} = await restartWithCopy(t)
  const before = f.current()
  for (const action of ['restore','dismiss-reset']) {
    assert.equal((await f.send(action,{confirmed:undefined})).status,'confirm')
    assert.equal((await f.send(action,{confirmed:'cancel'})).status,'confirm')
    assert.equal((await f.send(action,{stamp:'earlier'})).status,'stale')
    assert.equal((await f.send(action,{number:4})).status,'unavailable')
  }
  assert.deepEqual(f.current(),before)
  assert.deepEqual(f.events,[])

  const left = f.advance(3,['a'])
  f.fault = 'restore'
  assert.equal((await f.send('restore')).status,'unavailable')
  assert.deepEqual(f.events,['park','source','restore','open'])
  assert.deepEqual(f.current().preReset,backup.ref)
  f.events.length = 0
  f.fault = 'paint'
  assert.equal((await f.send('restore')).status,'unavailable')
  assert.deepEqual(f.events,['park','source','restore','paint','open'])
  const frozen = f.current()
  assert.deepEqual(frozen.slots,before.slots)
  assert.deepEqual(frozen.undo,undo.ref)
  assert.deepEqual(frozen.preReset,backup.ref)
  assert.deepEqual(f.position('preReset').payloads,backup.payloads)
  const active = f.position()
  assert.deepEqual(active.payloads,left.payloads)

  f.fault = undefined
  f.events.length = 0
  assert.equal((await f.send('dismiss-reset')).status,'committed')
  assert.deepEqual(f.current(),{...frozen,revision:frozen.revision + 1,preReset:null})
  assertPlaying(f,active)
  assert.deepEqual(f.position(4).payloads,copy.payloads)
  assert.deepEqual(f.position('undo').payloads,undo.payloads)
  assert.equal((await f.send('restore')).status,'unavailable')
  assert.deepEqual(f.events,[])
})

async function libraryGame(t, cartridge) {
  const {dir} = storageFixture(t)
  const f = machine(cartridgeRom(cartridge))
  const lock = f.lock = lockGame(f.game,dir)
  t.after(() => lock.close({abandon:true}))
  const player = mgba.open(f.rom,clock)
  let source
  try {
    for (let i=0;i<18;i++) player.step(['a'])
    source = player.capture()
  } finally { player.close() }
  const writer = saveWriterV2(lock,{positions:positionReader(expectedBuild)})
  await writer.submit({...writer.status(),sequence:1,kind:'manual',
    snapshot:timedCapture(source,{frameNumber:18,activeMs:300,capturedAt:1799999998000})})
  const current = () => ownedIndexesV2(lock).current
  const list = () => readSlotsV2(lock,positions)
  const reset = (shown,options) => resetFromLibraryV2(lock,positions,
    {systems,rom:f.rom,run:f.run,present:f.present,shown,confirmed:'reset',...options})
  return Object.assign(f,{source,current,list,reset})
}

test('Library retains the exact verified older build and boots a title-free SRAM game once',async t => {
  const f = await libraryGame(t,'sram')
  const shown = f.list()
  const before = f.current()
  assert.ok(shown.automatic.requiresUpgrade)
  assert.equal((await f.reset(shown,{confirmed:'cancel'})).result.outcome,'cancelled')
  await assert.rejects(f.reset({...shown,revision:shown.revision + 1}),{code:'ESTALE'})
  await assert.rejects(f.reset({...shown,automatic:{...shown.automatic,tag:'stale'}}),{code:'ESTALE'})
  await assert.rejects(f.reset(shown,{rom:cartridgeRom('none')}),{code:'EIDENTITY'})
  assert.deepEqual(f.events,[])
  assert.deepEqual(f.current(),before)
  const {result,retry} = await f.reset(shown)
  assert.equal(result.outcome,'completed')
  assert.deepEqual(await retry(),result)
  assert.deepEqual(await retry(),result)
  assert.deepEqual(f.events,['upgrade','reset','seed','step','source','paint'])
  assert.deepEqual(f.pictures[0].before,before)
  assert.deepEqual(f.seeds[0].battery,f.source.payloads.battery)
  assert.equal(f.seeds[0].battery[0],1)
  assert.equal(f.seeds[0].battery[1],0x3c)
  assert.deepEqual(result.position.snapshot,f.boots[0])
  assert.equal(result.position.frameNumber,1)
  assert.equal(result.position.activeMs,0)
  assert.deepEqual(result.manifest.build,candidateBuild)
  const current = f.current()
  assert.equal(current.revision,before.revision + 1)
  assert.deepEqual(current.preReset,before.automatic.ref)
  assert.deepEqual(ownedIndexesV2(f.lock).previous,before)
  const previous = positions.read(f.lock.dir,current,'preReset')
  assert.deepEqual(previous.manifest.build,expectedBuild)
  assert.deepEqual(previous.payloads,f.source.payloads)
  const player = f.open()
  try {
    const frame = player.restore(result.position.snapshot)
    assert.deepEqual(frame.pixels,f.pictures[0].picture.frame.pixels)
    for (let i=0;i<14;i++) player.step()
    assert.equal(player.readMemory()[0],2)
    assert.deepEqual(player.readMemory().subarray(1),f.source.payloads.battery.subarray(1))
  } finally { player.close() }
  await assert.rejects(f.reset(shown),{code:'ESTALE'})
  assert.equal(f.boots.length,1)
})

test('the restricted trial process upgrades, boots and verifies without access to the save folder',async t => {
  const f = await libraryGame(t,'sram')
  const before = f.current()
  const kinds = []
  const {result} = await f.reset(f.list(),{run(request) {
    kinds.push(request.ticket.kind)
    return candidateTrial(request)
  }})
  assert.equal(result.outcome,'completed')
  assert.deepEqual(kinds,['upgrade','reset','source'])
  assert.deepEqual(f.pictures[0].before,before)
  assert.deepEqual(f.current().preReset,before.automatic.ref)
  const player = f.open()
  try {
    const frame = player.restore(result.position.snapshot)
    assert.deepEqual(frame.pixels,f.pictures[0].picture.frame.pixels)
    for (let i=0;i<14;i++) player.step()
    assert.equal(player.readMemory()[0],2)
  } finally { player.close() }
})

test('a battery-free Library restart needs explicit backup replacement and leaves four locked slots alone',async t => {
  const f = await libraryGame(t,'none')
  assert.equal((await f.reset(f.list())).result.outcome,'completed')
  const before = f.current()
  const slot = {ref:before.preReset,name:'Locked',locked:true}
  const full = publishIndexV2(f.lock,before,{...before,revision:before.revision + 1,
    undo:slot.ref,slots:[slot,slot,slot,slot]})
  f.events.length = f.seeds.length = 0
  const shown = f.list()
  await assert.rejects(f.reset({...shown,preReset:null},{replaceBackup:true}),/Review/)
  await assert.rejects(f.reset(shown),/backup/)
  await assert.rejects(f.reset(shown,{copyTo:4}),/empty slot/)
  assert.deepEqual(f.events,[])
  f.fault = 'paint'
  const failed = await f.reset(shown,{replaceBackup:true})
  assert.equal(failed.result.outcome,'rolled-back')
  assert.deepEqual(await failed.retry(),failed.result)
  assert.deepEqual(f.current(),full)
  f.fault = undefined
  const {result} = await f.reset(shown,{replaceBackup:true})
  assert.equal(result.outcome,'completed')
  assert.equal(result.position.snapshot.cartridge,'none')
  assert.equal(result.position.snapshot.payloads.battery,undefined)
  assert.deepEqual(f.seeds,[{memory:undefined},{memory:undefined}])
  assert.deepEqual(f.current().slots,full.slots)
  assert.deepEqual(f.current().undo,full.undo)
  assert.notDeepEqual(f.current().preReset,full.preReset)
  assert.deepEqual(f.current().preReset,full.automatic.ref)
})

test('Library cannot substitute a backup or a blank boot for missing automatic bytes',async t => {
  const f = await libraryGame(t,'sram')
  assert.equal((await f.reset(f.list())).result.outcome,'completed')
  f.events.length = 0
  const before = f.current()
  const shown = f.list()
  fs.unlinkSync(join(f.lock.dir,'generations',before.automatic.ref.id,'battery.srm'))
  assert.deepEqual(positions.read(f.lock.dir,before,'preReset').payloads,f.source.payloads)
  await assert.rejects(f.reset(shown))
  assert.deepEqual(f.events,[])
  assert.deepEqual(f.current(),before)
})
