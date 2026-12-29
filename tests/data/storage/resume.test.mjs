import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import fs, {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {crc32} from 'node:zlib'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {MessageChannel} from 'node:worker_threads'
import {createTestRenderer} from '@opentui/core/testing'
import {parseKeypress} from '@opentui/core'
import {attach} from '../../fixtures/v1-attach.mjs'
import {playback} from '../../../src/runtime/playback.mjs'
import {testRom} from '../../../src/diagnostics/test-rom.mjs'
import {showPreview} from '../../fixtures/preview.mjs'

import {mgba} from '../../fixtures/mgba.mjs'
import {cartridges, cartridgeRom, clockRom} from '../../fixtures/cartridges.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'
import {frameStream} from '../../../src/runtime/frame.mjs'
import {generationSnapshot, compatibleSources, expectedBuild} from '../../../src/systems/mgba/compat.mjs'
import {captureMoment} from '../../../src/runtime/snapshot.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {prepareGenerationV2, readGeneration, stageGeneration} from '../../../src/data/storage/generation.mjs'
import {resolveTransitionV2} from '../../../src/data/storage/transition.mjs'
import {checksum, fingerprintId} from '../../../src/contracts/records.mjs'
import {emptyIndexV2, indexV2Codec} from '../../../src/data/storage/schema.mjs'
import {inspectIndexesV2} from '../../../src/data/storage/index.mjs'
import {positionReader} from '../../../src/data/storage/read.mjs'
import {historyRecoveryV2, inspectRecoveryV2, readResumeV2} from '../../../src/data/storage/recovery.mjs'
import {memoryPaint} from '../../fixtures/presentation.mjs'
import {readSlotsV2} from '../../../src/data/storage/slots.mjs'
import {slotPositionV2} from '../../../src/data/storage/slot-service.mjs'
import {adoptionSourceV2} from '../../../src/data/storage/portable.mjs'
import {libraryPreviewV2} from '../../../src/data/library/preview.mjs'
import {savedMoment} from '../../fixtures/records.mjs'
import {simulated, testRegistry} from '../../fixtures/console.mjs'
import {adapterFor} from '../../../src/systems/adapter.mjs'
import {systemProfile, timing} from '../../../src/systems/profile.mjs'
import {createRegistry} from '../../../src/systems/registry.mjs'
import {checkpointService} from '../../../src/runtime/checkpoints.mjs'
import {gameRunner} from '../../../src/runtime/runner.mjs'
import {gameAudio} from '../../../src/runtime/audio.mjs'
import {checkTrialRequest, restoreTrial, trialChannel} from '../../../src/runtime/trial.mjs'
import {runStorageWorkerV2} from '../../../src/data/storage/worker.mjs'
import {trialService} from '../../../src/data/storage/trial.mjs'

const space={source:'kitty', name:'space'}
function temp(t){
  const dir=mkdtempSync(join(tmpdir(),'gba-resume-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('Space accelerates only while held. A lost raw key release expires.',()=>{
  let now=0, buttons=0
  const clock=playback({fps:60,now:()=>now,run:(_,mask)=>buttons=mask})
  function step(){now+=100;clock.tick()}
  step()
  assert.equal(clock.frames,6)
  clock.key({source:'kitty',name:'right'},true)
  clock.key(space,true)
  step()
  clock.key({...space,repeated:true},true)
  step()
  assert.equal(clock.frames,54)
  assert.equal(buttons,1<<7)
  clock.key(space,false)
  step()
  assert.equal(clock.frames,60)
  assert.equal(buttons,1<<7)
  clock.key({source:'raw',name:'space'},true)
  step()
  step()
  assert.equal(clock.speed(),1)
  assert.equal(clock.frames,99)
})

test('OpenTUI handles Kitty reports, blur, resize and detach without sticky input',async t=>{
  const dir=temp(t)
  const view=await createTestRenderer({width:121,height:43,kittyKeyboard:true})
  const p=attach('--preview',{dir})
  t.after(()=>view.dispose())
  showPreview(view.renderer,p)
  const send=(report,action='keypress')=>view.renderer.keyInput.emit(action,
      parseKeypress(report,{useKittyKeyboard:true}))
  send('\x1b[32;1:1u')
  assert.equal(p.clock.speed(),4)
  send('\x1b[32;1:3u','keyrelease')
  assert.equal(p.clock.speed(),1)
  send('\x1b[32;1:1u')
  view.renderer.emit('blur')
  assert.equal(p.clock.speed(),1)
  view.renderer.emit('focus')
  send('\x1b[32;1:2u')
  assert.equal(p.clock.speed(),1)
  send('\x1b[32;1:1u')
  view.resize(90,30)
  assert.equal(p.clock.speed(),1)
  view.resize(121,43)
  view.mockInput.pressKey('3')
  view.mockInput.pressKey('v')
  send('\x1b[32;1:1u')
  view.mockInput.pressKey('d')
  await view.renderer.closed
  const restored=attach('--preview',{dir})
  assert.deepEqual(restored.ui,{scene:1})
  assert.equal(restored.clock.speed(),1)
  restored.close()
})

test('a checkpoint cannot be clobbered by a second writer or invalid input',t=>{
  const dir=temp(t)
  const p=attach('--preview',{dir})
  p.save()
  assert.throws(()=>attach('--preview',{dir}),/already open/)
  p.close()
  const file=join(dir,'demos','preview','preview.json')
  writeFileSync(file,'{broken')
  assert.throws(()=>attach('--preview',{dir}))
  assert.equal(readFileSync(file,'utf8'),'{broken')
  assert.ok(!existsSync(file+'.pid'))
})

test('a missing checkpoint blocks direct launch and resume without replacing cartridge data',t=>{
  const dir=temp(t)
  const path=join(dir,'Fixture file.gba')
  writeFileSync(path,testRom())
  let now=0
  const opts={dir,now:()=>now}
  const p=attach(path,opts)
  try {
    now=100
    p.clock.tick()
    p.save()
  } finally { p.close() }
  const file=join(dir,p.id+'.json')
  const ramPath=join(dir,p.id+'.srm')
  const last=join(dir,'last.json')
  const checkpoint=readFileSync(file)
  const ram=readFileSync(ramPath)
  const previous=readFileSync(last)
  assert.ok(ram[0]>0)
  rmSync(file)

  for(const arg of [path,undefined,'--resume']) {
    assert.throws(()=>attach(arg,opts).close(),/Missing checkpoint.*\.srm/)
    assert.ok(!existsSync(file))
    assert.ok(!existsSync(file+'.pid'))
    assert.deepEqual(readFileSync(ramPath),ram)
    assert.deepEqual(readFileSync(last),previous)
  }

  writeFileSync(file,checkpoint)
  const restored=attach(undefined,opts)
  try { assert.deepEqual(restored.game.ram(),ram) }
  finally { restored.close() }
})

test('real mGBA runs at 1×/4×/1×, restores frames, input and cartridge data across multiple restarts', t=>{
  const dir=temp(t)
  const romPath=join(dir,'Fixture file.gba')
  const rom=testRom()
  writeFileSync(romPath,rom)
  let now=0
  const opts={dir,now:()=>now}
  let p=attach(romPath,opts)
  t.after(()=>p.close())
  function second(){
    let before=p.clock.frames
    for(let i=0;i<100;i++){
      now+=10
      p.clock.tick()
    }
    const y=p.game.ram()[0]
    assert.equal(y,(p.clock.frames-2)%144)
    assert.equal(y,p.game.pixels.findIndex(v=>v!==0x102852)/240)
    assert.equal(p.game.ram()[1],1)
    return p.clock.frames-before
  }
  assert.equal(second(),59)
  p.clock.key(space,true)
  assert.equal(second(),239)
  p.clock.key(space,false)
  assert.equal(second(),60)
  p.ui.volume=70
  p.clock.key({name:'z',source:'kitty'},true)
  p.clock.key(space,true)
  second()
  assert.ok(p.game.pixels.includes(0xffba18))
  for(let i=0;i<3;i++){
    const image=p.game.pixels.slice()
    const ram=p.game.ram()
    const frames=p.clock.frames
    p.save()
    p.close()
    assert.deepEqual(readFileSync(join(dir,p.id+'.srm')),ram)
    now+=60000
    p=attach(i%2?'--resume':undefined,opts)
    assert.equal(p.clock.frames,frames)
    assert.equal(p.clock.speed(),1)
    assert.equal(p.ui.volume,70)
    assert.deepEqual(p.game.pixels,image)
    assert.deepEqual(p.game.ram(),ram)
    assert.ok([59,60].includes(second()))
    assert.ok(p.game.pixels.includes(0x4afbbd))
  }
  p.close()
  rom[500]=7
  writeFileSync(romPath,rom)
  assert.throws(()=>attach(undefined,opts),/changed/)
  const other=attach(romPath,opts)
  assert.equal(other.clock.frames,0)
  assert.notEqual(p.id,other.id)
  other.close()
})

const start = 1798200000000
const keys = [['l'], ['r'], ['a'], [], ['up', 'a'], [], ['right'], []]
function warm(game) {
  let frame
  for (let i = 0; i < 20; i++) frame = game.step()
  return frame
}

for (const id of [...cartridges.map(item => item.id), 'clock']) {
  test(id + ' restores an owned first picture with zero steps and survives a later save', t => {
    const rom = id === 'clock' ? clockRom() : cartridgeRom(id)
    const {dir} = storageFixture(t)
    const lock = lockGame({system: 'gba', digest: checksum(rom)}, dir)
    const timing = {frameNumber: 20, activeMs: 333, capturedAt: start}
    let now = start
    const options = {civilTime: () => now}
    let player
    try {
      player = mgba.open(rom, options)
      assert.equal(player.describe().snapshots, true)
      assert.throws(() => player.capture(), {code: 'ENOFRAME'})
      const first = warm(player)
      const capture = captureMoment(player, timing)
      const ref = stageGeneration(lock, capture)
      assert.equal(capture.payloads.frame.length, first.pixels.byteLength)
      assert.deepEqual(capture.payloads.frame, Buffer.from(first.pixels.buffer))
      assert.equal(capture.clock, id === 'clock' ? 'cartridge-v1' : 'none')
      if (id === 'none') assert.ok(!Object.hasOwn(capture.payloads, 'battery'))
      const trace = keys.map((held, i) => {
        now = start + 1000 * (i + 1)
        const {pixels} = player.step(held)
        const {battery, clock} = player.capture().payloads
        return {pixels, battery, clock}
      })
      if (id !== 'none') assert.equal(trace.at(-1).battery[1], 0x3c)
      assert.deepEqual(capture.payloads.frame, Buffer.from(first.pixels.buffer))
      const stored = readGeneration(lock, ref)
      assert.equal(stored.manifest.frameNumber, 20)
      const saved = generationSnapshot(stored, ref)
      const restored = player.restore(structuredClone(saved))
      assert.equal(restored.samples.length, 0)
      assert.deepEqual(restored.pixels, first.pixels)
      const stream = frameStream()
      stream.push(restored)
      restored.pixels.fill(0)
      assert.deepEqual(stream.push({...restored, pixels: null}).pixels, first.pixels)
      const beforeStep = player.capture().payloads
      for (const part of ['frame', 'battery', 'clock'])
        assert.deepEqual(beforeStep[part], capture.payloads[part])
      for (const [i, held] of keys.entries()) {
        now = start + 1000 * (i + 1)
        const {pixels} = player.step(held)
        const {battery, clock} = player.capture().payloads
        assert.deepEqual({pixels, battery, clock}, trace[i])
      }
      const later = stageGeneration(lock, captureMoment(player,
        {frameNumber: 28, activeMs: 466, capturedAt: now}), ref.id)
      player.close()
      player = mgba.open(rom, options)
      const last = player.restore(generationSnapshot(readGeneration(lock, later), later))
      assert.deepEqual(last.pixels, trace.at(-1).pixels)
      if (id !== 'none') assert.deepEqual(player.readMemory(), trace.at(-1).battery)
      assert.deepEqual(player.capture().payloads.clock, trace.at(-1).clock)
    } finally { player?.close(); lock.close() }
  })
}

test('the adapter rejects changed payloads, identities and builds before play or autosave', () => {
  const rom = clockRom()
  const source = mgba.open(rom)
  let original
  try { warm(source); original = source.capture() } finally { source.close() }
  for (const field of ['state', 'frame', 'battery', 'clock', 'game', 'build', 'size', 'missing']) {
    const bad = structuredClone(original)
    let code = 'ECHECKPOINT'
    if (field === 'game') { bad.game.digest = '0'.repeat(64); code = 'EIDENTITY' }
    else if (field === 'build') { bad.build.abi++; code = 'EINCOMPATIBLE' }
    else if (field === 'size') bad.payloads.state = Buffer.alloc(600000)
    else if (field === 'missing') delete bad.payloads.clock
    else bad.payloads[field][10] ^= 1
    const player = mgba.open(rom)
    try {
      assert.throws(() => player.restore(bad), {code})
      assert.throws(() => player.step(), {code: 'ECLOSED'})
      assert.throws(() => player.capture(), {code: 'ECLOSED'})
    } finally { player.close() }
  }
})

test('a captured moment cannot be staged under another game or relabeled during transfer', t => {
  const {dir} = storageFixture(t)
  const player = mgba.open(cartridgeRom('sram'))
  let moment
  try {
    warm(player)
    moment = captureMoment(player, {frameNumber: 20, capturedAt: start, activeMs: 334})
  } finally { player.close() }
  const other = lockGame({system: 'gba', digest: '1'.repeat(64)}, dir)
  try { assert.throws(() => stageGeneration(other, moment), {code: 'EIDENTITY'}) }
  finally { other.close() }
  const lock = lockGame(moment.game, dir)
  try {
    const ref = stageGeneration(lock, moment)
    const copy = readGeneration(lock, ref)
    copy.manifest.frameNumber++
    assert.throws(() => generationSnapshot(copy, ref), {code: 'ECHECKPOINT'})
  } finally { lock.close() }
})

// This serializer has no handheld header. The core reports boot geometry
// throughout, and never supplies a framebuffer on restore or capture.
function variableConsole() {
  const {defaultBuild:build} = testRegistry.resolve(simulated.id)
  const mode = {width:256,height:144,aspect:4/3 + .00001,fps:50.001,sampleRate:48000,channels:2}
  const profile = systemProfile({...simulated,clock:'required',memory:['sram'],
    modes:[simulated,{...mode,aspect:4/3,fps:50}],save:{
      stateBase:1,stateBytes:() => 1,clockFormat:'timer',maxima:{state:1,battery:1,clock:1},
      memorySizes:{sram:[1]},portable:() => false,accepts:b => b.adapter === build.adapter,
      layout(kind,clock,size) {
        if (kind !== 'sram' || clock !== 'timer' || size !== 1) throw Error('Bad cartridge.')
        return 1
      }
    }})
  const systems = createRegistry([{profile,builds:[build],factory:profile.id,bridge:null}])
  const {rom} = simulated.probe('memory.sim')
  const game = profile.identify(rom)
  const log = {steps:0,restores:0}
  const adapter = adapterFor(profile,{open() {
    let n = 0
    return {
      describe:() => ({...timing(simulated),build,memory:'sram',clock:true,maxStateBytes:1}),
      readMemory:() => Buffer.of(n + 1 + Number(log.fault === 'memory')),
      restore(snapshot) {
        log.restores++
        n = snapshot.payloads.state[0]
        if (log.fault === 'repeat') return {...timing(simulated),duplicate:true,pixels:null,samples:new Int16Array()}
      },
      capture:() => ({game,build,format:'xrgb8888-le',cartridge:'sram',clock:'timer',
        payloads:{state:Buffer.of(n),battery:Buffer.of(n+1),clock:Buffer.of(n+2 + Number(log.fault === 'clock'))}}),
      step() {
        log.steps++
        const next = ++n === 3 ? timing(simulated) : mode
        const pixels = n === 2 ? null : new Uint32Array(next.width * next.height).fill(0xff000000 + n)
        return {...next,duplicate:!pixels,pixels,samples:new Int16Array()}
      },
      close() {},resetAudio() {},reset() { n = 0 }
    }
  }})
  return {mode,profile,systems,game,rom,build,log,open:() => adapter.open(rom)}
}

test('registered resume restores picture, sound and timing before immediate detach, repeat and next mode', async t => {
  const {dir:root} = storageFixture(t)
  const {open,mode,game,systems,log,build} = variableConsole()
  async function session() {
    const player = open()
    const saves = await checkpointService(player,{root,game,session:'resume',lookup:systems.saveProfile,
      launch(options) {
        const {port1,port2} = new MessageChannel()
        port1.once('close',() => port1.emit('exit',0))
        port1.terminate = () => port1.close()
        void runStorageWorkerV2(port2,options,systems)
        return port1
      }})
    t.after(() => saves.close({abandon:true}))
    return {player,saves,resume:saves.takeResume()}
  }
  const first = await session()
  assert.equal(first.resume,undefined)
  const original = first.player.step()
  const at = {frameNumber:1,activeMs:23}
  await first.saves.detach(at)
  await first.saves.close()
  first.player.close()
  const {player,saves,resume} = await session()
  const shown = player.restore(resume.snapshot)
  assert.deepEqual(shown.pixels,original.pixels)
  assert.deepEqual(timing(shown),mode)
  shown.pixels.fill(0)
  assert.deepEqual(player.readMemory(),Buffer.of(2))
  assert.deepEqual(timing(player.describe()),mode)
  const rates = []
  const audio = gameAudio(player,{output:{start:rate => rates.push(rate),stop() {},close() {},room:() => 8192}})
  const runner = gameRunner(player,{...resume,paused:true,resumed:true,now:() => 0})
  await assert.rejects(gameRunner(player,{paused:true,resumed:true}).boot(),/Cold boot/)
  audio.pause(false)
  audio.canStep()
  assert.deepEqual(rates,[mode.sampleRate])
  assert.equal(runner.resume(0).nextSample,1000 / mode.fps)
  audio.close()
  assert.equal((await saves.detach(runner.pause(0))).outcome,'committed')
  await saves.close()
  player.close()
  const next = await session()
  assert.deepEqual(next.resume,resume)
  next.player.restore(next.resume.snapshot)
  assert.equal(log.steps,1)
  const repeat = next.player.step()
  assert.equal(repeat.duplicate,true)
  assert.deepEqual(repeat.pixels,original.pixels)
  assert.deepEqual(timing(next.player.capture()),mode)
  assert.deepEqual(timing(next.player.step()),timing(simulated))
  assert.deepEqual(timing(next.player.describe()),timing(simulated))
  await next.saves.close()
  next.player.close()
  const lock = lockGame(game,root)
  try {
    const before = readFileSync(join(lock.dir,'game.json'))
    const positions = positionReader(build,undefined,systems.saveProfile)
    const {manifest} = readResumeV2(lock,positions,inspectRecoveryV2(lock,positions))
    assert.equal(manifest.version,2)
    assert.deepEqual(timing(manifest),mode)
    assert.equal(manifest.frameNumber,at.frameNumber)
    assert.equal(manifest.activeMs,at.activeMs)
    const incompatible = positionReader({...build,options:checksum('other')},undefined,systems.saveProfile)
    const report = inspectRecoveryV2(lock,incompatible)
    assert.equal(report.reason,'incompatible')
    assert.deepEqual(report.actions,['check-setup','copy','cancel'])
    assert.deepEqual(readFileSync(join(lock.dir,'game.json')),before)
  } finally { lock.close() }
})

test('variable restore and trial reject mismatched identity, mode, memory and clock without booting', async t => {
  const {dir} = storageFixture(t)
  const {open,game,rom,systems,log,profile,build} = variableConsole()
  const player = open()
  player.step()
  const input = player.capture()
  player.close()
  for (const change of [{game:{...game,digest:checksum('wrong')}},{build:{...build,options:checksum('wrong')}},
    {fps:simulated.fps},{sampleRate:simulated.sampleRate},{aspect:1},{clock:'none'},{cartridge:'none'}])
    assert.throws(() => open().restore({...input,...change}))
  assert.equal(log.restores,0)
  for (log.fault of ['memory','clock','repeat']) assert.throws(() => open().restore(input))
  log.fault = undefined
  const lock = lockGame(game,dir)
  t.after(() => lock.close())
  const disabled = createRegistry([{profile,builds:[build],status:'disabled'}])
  const verify = trialService(request => {
    const {ticket} = request
    checkTrialRequest(request,systems)
    assert.throws(() => checkTrialRequest(request,disabled),{code:'EUNSUPPORTED'})
    assert.throws(() => checkTrialRequest({...request,input:{...input,version:2}},systems))
    const channel = trialChannel(ticket.session,'runner',() => 1,{connected:true,send() {}},undefined,systems)
    const pending = channel.run(request)
    const reply = restoreTrial(open(),ticket,input)
    if (log.fault === 'aspect') reply.result.snapshot.aspect = 4/3
    if (log.fault === 'missing') delete reply.result.snapshot.channels
    channel.receive({type:'trial-result',session:ticket.session,branch:'runner',sequence:1,...reply})
    return pending
  },'trial',() => 0,systems)
  assert.equal((await verify(lock,rom,'restore',input)).verified,true)
  log.fault = 'aspect'
  await assert.rejects(verify(lock,rom,'restore',input),{code:'ESTALE'})
  log.fault = 'missing'
  await assert.rejects(verify(lock,rom,'restore',input),{code:'ETRIAL'})
  assert.equal(log.steps,1)
})

// Synthetic v11 payloads let us check selection and source validation
// without opening any core. Only the test reader knows the extra routes.
const original = expectedBuild
const laterSource = {...original, options: checksum('later build')}
const thirdBuild = {...original, patch: checksum('third build')}
const unknown = {...original, abi: 99}
const route = build => ({fingerprint: fingerprintId(build), loader: 'gba-v11'})
const tested = (system, destination) => {
  if (system !== 'gba') return []
  if ([original, thirdBuild].some(build => fingerprintId(build) === destination)) return [route(original), route(laterSource)]
  return []
}

function buildHistory(t, build = laterSource, options) {
  const io = storageFixture(t)
  const rom = cartridgeRom(options?.noBattery ? 'none' : 'flash64')
  const game = {system:'gba', digest:checksum(rom)}
  const path = join(io.dir, 'Test.gba')
  writeFileSync(path, rom)
  const lock = lockGame(game, io.dir)
  let abandoned = false
  function abandon() {
    lock.close({abandon:true})
    abandoned = true
  }
  t.after(() => { if (!abandoned) lock.close() })
  // The superseded generation has a later in-game frame and timestamp.
  const earlierMoment = savedMoment(original, 67)
  const moment = savedMoment(build, 9, options)
  for (const {payloads} of [earlierMoment, moment]) {
    payloads.state.writeUInt32LE(crc32(rom), 8)
    for (let i = 3; i < payloads.frame.length; i += 4) payloads.frame[i] = 255
  }
  if (options?.wrongRom) moment.payloads.state[8] ^= 1
  if (options?.badPicture) moment.payloads.frame[3] = 0
  const old = stageGeneration(lock, earlierMoment)
  const active = stageGeneration(lock, moment)
  const earlier = {fingerprint:fingerprintId(original), current:old, previous:null}
  const latest = {fingerprint:fingerprintId(build), current:active, previous:null}
  const index = {...emptyIndexV2(game), revision:2, histories:[earlier,latest],
    automatic:{fingerprint:latest.fingerprint, ref:active}, undo:old, preReset:active}
  index.slots[3] = {name:'Harbor', locked:true, ref:active}
  const previous = {...emptyIndexV2(game), revision:1, histories:[earlier],
    automatic:{fingerprint:earlier.fingerprint, ref:old}}
  writeFileSync(join(lock.dir, 'game.previous.json'), indexV2Codec.encode(previous), {mode:0o600})
  const write = () => writeFileSync(join(lock.dir, 'game.json'), indexV2Codec.encode(index))
  write()
  const row = {game, path, key:'gba/' + game.digest, activity:{order:1, playedAt:1}}
  const request = {root:io.dir, row, available:true}
  const file = part => join(lock.dir, 'generations', active.id, part)
  return {io, lock, index, old, active, write, request, file, moment, abandon}
}

test('v2 the next owner can finish a previous-generation selection without another trial',async t => {
  const {io,lock,index,old,write,abandon} = buildHistory(t)
  const positions = positionReader(original,tested)
  const selected = prepareGenerationV2(savedMoment(original,3),false,index.game,positions)(lock)
  index.histories[0].previous = selected
  index.automatic = 'unresolved'
  write()
  const history = historyRecoveryV2(lock,{positions,aspect:3/2,
    verify({manifest},ref) {
      assert.deepEqual(ref,selected)
      return {id:ref.hash,hashes:Object.fromEntries(Object.entries(manifest.payloads).map(([k,v]) => [k,v.hash]))}
    },
    present(picture) {
      assert.equal(picture.frameNumber,3)
      const pending = {...picture,action:'frame',kind:'first',epoch:2,paneRevision:3,geometry:3,sequence:4,ticket:5}
      return {pending,receipt:memoryPaint(pending)}
    }})
  const choice = history.inspect().choices.find(item => item.ref.id === selected.id)
  const replace = fs.renameSync
  const fault = t.mock.method(fs,'renameSync',(temp,target) => {
    replace(temp,target)
    if (target === join(lock.dir,'game.json')) throw Error('Lost save reply.')
  })
  try {
    const request = {choice,confirmed:'restore-earlier',destination:join(io.root,'copy')}
    assert.equal((await history.restore(request)).outcome,'uncertain')
    assert.equal(history.inspect().pending,true)
  } finally { fault.mock.restore(); abandon() }
  const next = lockGame(index.game,io.dir)
  try {
    assert.equal(resolveTransitionV2(next,undefined,positions).outcome,'completed')
    assert.equal(resolveTransitionV2(next,undefined,positions).outcome,'none')
    const after = inspectIndexesV2(next.dir,index.game).current
    assert.deepEqual(after.histories[0],{...index.histories[0],current:selected,previous:old})
    assert.deepEqual(after.automatic.ref,selected)
    assert.deepEqual(after.histories[1],index.histories[1])
    assert.deepEqual(after.slots,index.slots)
    assert.deepEqual(after.undo,index.undo)
    assert.deepEqual(after.preReset,index.preReset)
  } finally { next.close() }
})

test('v2 an unknown active build never authorizes a silent rewind or a changed backup', async t => {
  const {io,lock,index,old} = buildHistory(t,unknown)
  const positions = positionReader(original)
  const destination = join(io.root,'earlier')
  let corrupt = true
  const history = historyRecoveryV2(lock,{positions,aspect:3/2,
    verify({manifest},ref) {
      assert.deepEqual(ref,old)
      return {id:ref.hash,hashes:Object.fromEntries(Object.entries(manifest.payloads).map(([k,v]) => [k,v.hash]))}
    },
    present(picture) {
      assert.equal(picture.frameNumber,67)
      if (corrupt) writeFileSync(join(destination,'backup.json'),'changed')
      const pending = {...picture,action:'frame',kind:'first',epoch:2,paneRevision:3,
        geometry:3,sequence:4,ticket:5}
      return {pending,receipt:memoryPaint(pending)}
    }})
  const before = io.snapshot()
  const {report,choices} = history.inspect()
  assert.equal(report.reason,'incompatible')
  assert.deepEqual(report.requiredBuild,unknown)
  assert.deepEqual(choices.map(item => item.ref),[old])
  assert.deepEqual(io.snapshot(),before)
  const request = {choice:choices[0],confirmed:'restore-earlier',destination}
  await assert.rejects(history.restore(request),/backup/i)
  assert.deepEqual(io.snapshot(),before)
  corrupt = false
  const restored = await history.restore({...request,destination:join(io.root,'retry')})
  assert.equal(restored.outcome,'completed')
  const after = inspectIndexesV2(lock.dir,index.game).current
  assert.deepEqual(after.automatic.ref,old)
  assert.deepEqual(after.fallback,index.automatic)
  for (const key of ['histories','slots','undo','preReset']) assert.deepEqual(after[key],index[key])
})

test('v2 preview checks eligibility and the focused file before inspecting saves', t => {
  const {request} = buildHistory(t)
  const inspect = t.mock.fn(inspectIndexesV2)
  const preview = libraryPreviewV2(inspect, positionReader(original, tested))
  const missing = {...request, row:{...request.row, path:null}}
  assert.equal(preview.read({...missing, available:false, busy:true}).action, 'Unavailable')
  assert.equal(preview.read({...missing, busy:true}).action, 'Busy')
  assert.equal(preview.read(missing).action, 'Locate')
  writeFileSync(request.row.path, cartridgeRom('sram'))
  assert.equal(preview.read(request).action, 'Locate')
  rmSync(request.row.path)
  assert.equal(preview.read(request).action, 'Locate')
  assert.equal(inspect.mock.callCount(), 0)
})

test('v2 preview offers Play only for a clean first launch and never creates a store', t => {
  const io = storageFixture(t)
  const rom = cartridgeRom('flash64')
  const game = {system:'gba', digest:checksum(rom)}
  const row = {game, path:join(io.dir, 'First.gba'), key:'gba/' + game.digest}
  writeFileSync(row.path, rom)
  const preview = libraryPreviewV2(inspectIndexesV2, positionReader(original))
  const request = {root:io.dir, row}
  const before = io.snapshot()
  assert.equal(preview.read(request).action, 'Play')
  for (const evidence of [{activity:{order:1, playedAt:1}}, {legacy:{status:'locate'}}])
    assert.equal(preview.read({...request, row:{...row, ...evidence}}).action, 'Recover')
  assert.deepEqual(io.snapshot(), before)
  writeFileSync(join(io.dir, game.digest + '.srm'), 'unknown')
  assert.equal(preview.read(request).action, 'Recover')
  rmSync(join(io.dir, game.digest + '.srm'))
  const lock = lockGame(game, io.dir)
  try {
    writeFileSync(join(lock.dir, 'game.json'), indexV2Codec.encode(emptyIndexV2(game)), {mode:0o600})
    assert.equal(preview.read(request).action, 'Play')
    writeFileSync(join(lock.dir, 'battery.srm'), 'unknown')
    assert.equal(preview.read(request).action, 'Recover')
  } finally { lock.close() }
})

test('v2 preview rejects mismatched state identity and invalid pixels even with valid hashes', t => {
  const preview = libraryPreviewV2(inspectIndexesV2, positionReader(original, tested))
  for (const options of [{wrongRom:true}, {badPicture:true}]) {
    const {request} = buildHistory(t, laterSource, options)
    assert.deepEqual(preview.read(request), {action:'Recover'})
  }
})

test('v2 preview asks about adoption only for a missing active state and requires proof', t => {
  const {request, file, index, write, lock, active, io} = buildHistory(t)
  index.slots[3] = index.preReset = null
  write()
  const positions = positionReader(original, tested)
  let verified = false
  const inspectCartridge = t.mock.fn(() => verified)
  const preview = libraryPreviewV2(inspectIndexesV2, positions, {inspectCartridge})
  const picture = readFileSync(file('frame.bin'))
  rmSync(file('frame.bin'))
  assert.equal(preview.read(request).action, 'Recover')
  assert.equal(inspectCartridge.mock.callCount(), 0)
  writeFileSync(file('frame.bin'), picture, {mode:0o600})
  rmSync(file('state.bin'))
  const before = io.snapshot()
  assert.equal(preview.read(request).action, 'Recover')
  const {previous} = inspectIndexesV2(lock.dir, index.game)
  assert.deepEqual(inspectCartridge.mock.calls[0].arguments, [
    {dir:lock.dir, index, previous, row:request.row, positions}
  ])
  verified = true
  assert.deepEqual(preview.read(request), {action:'Adopt save', revision:index.revision, ref:active})
  assert.deepEqual(io.snapshot(), before)
})

test('v2 preview isolates a broken slot and rechecks the game after reading slots', t => {
  const {request, index, write, active, moment, io} = buildHistory(t)
  const lost = {name:'Keep', locked:true, ref:{id:'f'.repeat(32), hash:checksum('lost')}}
  index.slots[1] = lost
  write()
  const positions = positionReader(original, tested)
  const before = io.snapshot()
  const view = libraryPreviewV2(inspectIndexesV2, positions).read(request)
  assert.equal(view.action, 'Resume')
  assert.equal(view.revision, index.revision)
  assert.deepEqual(view.ref, active)
  assert.deepEqual(view.slots, [null, {...lost, damaged:true}, null,
    {...index.slots[3], capturedAt:moment.capturedAt}])
  assert.equal(view.thumbnails[2],undefined)
  assert.equal(view.thumbnails[4].id,index.slots[3].ref.hash)
  assert.deepEqual(view.undo.ref, index.undo)
  assert.deepEqual(view.preReset.ref, index.preReset)
  assert.deepEqual(io.snapshot(), before)
  const racing = libraryPreviewV2(inspectIndexesV2, {...positions, read(dir, current, target) {
    if (target === 4) rmSync(request.row.path)
    return positions.read(dir, current, target)
  }})
  assert.deepEqual(racing.read(request), {action:'Locate'})
})

test('v2 preview, resume, slot and reset reads follow the same active picture on a return to an earlier build', t => {
  const {io, lock, index, old, active, write, request, moment} = buildHistory(t)
  const {root, row} = request
  const frame = moment.payloads.frame
  const tags = new Set()
  for (const build of [original,thirdBuild]) {
    const positions = positionReader(build, tested)
    const preview = libraryPreviewV2(inspectIndexesV2, positions)
    for (let i = 0; i < 2; i++) {
      const before = io.snapshot()
      const tag = preview.tagFor(root, row)
      tags.add(tag)
      const picture = preview.read({...request, tag})
      assert.equal(picture.action, 'Resume')
      assert.equal(picture.frame.id, active.hash)
      assert.deepEqual(Buffer.from(picture.frame.pixels.buffer, picture.frame.pixels.byteOffset,
        picture.frame.pixels.byteLength), frame)
      const shown = inspectRecoveryV2(lock, positions)
      assert.equal(shown.reason, 'ready')
      assert.equal(shown.checkpoint.tag, tag)
      const opened = readResumeV2(lock, positions, shown)
      assert.equal(opened.loader, 'gba-v11')
      assert.equal(opened.source, fingerprintId(laterSource))
      assert.equal(opened.destination, fingerprintId(build))
      assert.deepEqual(opened.payloads, moment.payloads)
      const list = readSlotsV2(lock, positions)
      assert.deepEqual(list.automatic.ref, active)
      assert.deepEqual(list.undo.ref, old)
      assert.deepEqual(list.preReset.ref, active)
      assert.deepEqual(list.slots[3].frame, frame)
      for (const choice of [list.slots[3], list.preReset, list.automatic])
        assert.deepEqual(slotPositionV2(lock, positions, choice.target, list.revision, choice).snapshot.payloads.frame, frame)
      assert.throws(() => slotPositionV2(lock, positions, 4, list.revision, list.undo), {code:'ESTALE'})
      assert.throws(() => slotPositionV2(lock, positions, 5, list.revision, {...list.slots[3], target:5}), RangeError)
      assert.equal(adoptionSourceV2(lock, positions, old).verified, false)
      assert.equal(adoptionSourceV2(lock, positions, active).verified, false)
      assert.deepEqual(io.snapshot(), before)
      index.histories.reverse()
      write()
    }
  }
  assert.equal(tags.size, 2)
})

test('a cached preview and a shown launch choice expire with the revision, reference or destination', t => {
  const {lock, index, old, write, request} = buildHistory(t)
  const earlier = positionReader(original, tested), later = positionReader(thirdBuild, tested)
  const preview = libraryPreviewV2(inspectIndexesV2, earlier)
  const shown = inspectRecoveryV2(lock, earlier)
  const tag = preview.tagFor(request.root, request.row)
  assert.equal(libraryPreviewV2(inspectIndexesV2, later).read({...request, tag}).action, 'Recover')
  assert.throws(() => readResumeV2(lock, later, shown), {code:'ESTALE'})
  const oldTag = earlier.tag({...index, revision:1})
  assert.notEqual(oldTag, tag)
  index.automatic = {fingerprint:fingerprintId(original), ref:old}
  write()
  assert.equal(preview.read({...request, tag}).action, 'Recover')
  assert.throws(() => readResumeV2(lock, earlier, shown), {code:'ESTALE'})
  assert.equal(preview.read(request).frame.id, old.hash)
  assert.equal(libraryPreviewV2(inspectIndexesV2, positionReader(original)).read(request).action, 'Resume')
})

test('unknown, ambiguous, missing and conflicting active sources never fall back to an installed build', t => {
  const {io, lock, index, write, file, request} = buildHistory(t)
  const positions = positionReader(original, tested)
  const check = (reader, reason) => {
    const before = io.snapshot()
    const view = libraryPreviewV2(inspectIndexesV2, reader).read(request)
    assert.equal(view.action, 'Recover')
    assert.equal(view.frame, undefined)
    const report = inspectRecoveryV2(lock, reader)
    assert.equal(report.reason, reason)
    assert.ok(!report.actions.includes('resume'))
    assert.deepEqual(io.snapshot(), before)
  }
  assert.deepEqual(compatibleSources('gb', fingerprintId(original)), [])
  check(positionReader(original), 'incompatible')
  check(positionReader(unknown), 'incompatible')
  check(positionReader(original, () => [route(laterSource),route(laterSource)]), 'incompatible')
  check(positionReader(original, () => [{...route(laterSource),loader:'unknown'}]), 'incompatible')
  const previous = index.automatic
  index.automatic = 'unresolved'
  write()
  check(positions, 'conflict')
  index.automatic = previous
  write()
  const {automatic, ...withoutPointer} = index
  const damaged = Buffer.from(JSON.stringify({record:withoutPointer, checksum:checksum(JSON.stringify(withoutPointer))}))
  writeFileSync(join(lock.dir, 'game.json'), damaged)
  check(positions, 'damaged-checkpoint')
  write()
  const state = readFileSync(file('state.bin'))
  rmSync(file('state.bin'))
  check(positions, 'missing-checkpoint')
  writeFileSync(file('state.bin'), state, {mode:0o600})
  writeFileSync(join(lock.dir, 'transition.json'), 'pending')
  check(positions, 'uncertain')
})

test('the source decoder rejects unknown ABI, mismatched RAM and invalid clocks even with valid hashes', t => {
  for (const [build, options, reason] of [
    [unknown, {}, 'incompatible'], [laterSource, {badMemory:true}, 'damaged-checkpoint'],
    [laterSource, {clock:true,badClock:true}, 'damaged-checkpoint'], [laterSource, {clock:true}, 'ready']
  ]) {
    const {lock, request} = buildHistory(t, build, options)
    const reader = positionReader(original, tested)
    assert.equal(inspectRecoveryV2(lock, reader).reason, reason)
    assert.equal(libraryPreviewV2(inspectIndexesV2,reader).read(request).action,
      reason === 'ready' ? 'Resume' : 'Recover')
  }
})

test('only a verified cartridge from the active record can be considered for adoption', t => {
  const {lock, file, active, old, moment, io} = buildHistory(t)
  rmSync(file('state.bin'))
  const positions = positionReader(original, tested)
  const evidence = adoptionSourceV2(lock, positions, active)
  assert.equal(evidence.verified, true)
  assert.deepEqual(evidence.battery, moment.payloads.battery)
  assert.equal(adoptionSourceV2(lock, positions, old).verified, false)
  assert.throws(() => adoptionSourceV2(lock, positionReader(original), active), {code:'EINCOMPATIBLE'})
  writeFileSync(file('battery.srm'), Buffer.alloc(evidence.battery.length))
  const before = io.snapshot()
  assert.equal(adoptionSourceV2(lock, positions, active).verified, false)
  assert.deepEqual(io.snapshot(), before)
})

test('slot choices expire on a destination change even when the slot and revision are identical', t => {
  const {lock} = buildHistory(t)
  const positions = positionReader(original, tested)
  const list = readSlotsV2(lock, positions)
  assert.throws(() => slotPositionV2(lock, positionReader(thirdBuild, tested), 4,
    list.revision, list.slots[3]), {code:'ESTALE'})
})

test('slot choices cannot bypass a damaged automatic position, including through undo', t => {
  const {lock, file, index, write, old} = buildHistory(t)
  const positions = positionReader(original, tested)
  index.slots[0] = {ref:old, name:'Earlier', locked:false}
  write()
  const list = readSlotsV2(lock, positions)
  rmSync(file('state.bin'))
  for (const choice of [list.slots[0], list.undo])
    assert.throws(() => slotPositionV2(lock, positions, choice.target, list.revision, choice), {code:'ENOENT'})
})

test('slot choices still open a verified manual-only game without creating history', t => {
  const {lock, io, request, moment, active} = buildHistory(t)
  const index = {...emptyIndexV2(request.row.game), revision:1}
  index.slots[0] = {ref:active, name:'First', locked:false}
  rmSync(join(lock.dir, 'game.previous.json'))
  writeFileSync(join(lock.dir, 'game.json'), indexV2Codec.encode(index))
  const before = io.snapshot()
  const reader = positionReader(original, tested)
  const preview = libraryPreviewV2(inspectIndexesV2, reader)
  const view = preview.read(request)
  assert.equal(view.action, 'Saves')
  assert.equal(view.revision, index.revision)
  assert.equal(view.frame.id, active.hash)
  assert.deepEqual(view.slots, [{...index.slots[0], capturedAt:moment.capturedAt}, null, null, null])
  const list = readSlotsV2(lock, reader)
  assert.equal(list.automatic, null)
  assert.deepEqual(slotPositionV2(lock, reader, 1, list.revision, list.slots[0]).snapshot.payloads, moment.payloads)
  assert.deepEqual(io.snapshot(), before)
  writeFileSync(join(io.dir, index.game.digest + '.srm'), 'unknown')
  assert.equal(preview.read(request).action, 'Recover')
})

test('adoption offers copy or cancel on absent or damaged evidence, retaining build failures', t => {
  const positions = positionReader(original, tested)
  const expected = {verified:false, reason:'unverified-cartridge', actions:['copy','cancel']}
  const none = buildHistory(t, laterSource, {noBattery:true})
  assert.equal(inspectRecoveryV2(none.lock, positions).reason, 'ready')
  assert.deepEqual(adoptionSourceV2(none.lock, positions, none.active), expected)
  assert.throws(() => adoptionSourceV2(none.lock, positionReader(original), none.active), {code:'EINCOMPATIBLE'})
  const {lock, active, file, io} = buildHistory(t)
  rmSync(file('state.bin'))
  for (const name of ['battery.srm','manifest.json']) {
    const path = file(name)
    const bytes = readFileSync(path)
    for (const replacement of [Buffer.alloc(bytes.length + 1), bytes.subarray(1), null]) {
      if (replacement) writeFileSync(path, replacement)
      else rmSync(path)
      const before = io.snapshot()
      assert.deepEqual(adoptionSourceV2(lock, positions, active), expected)
      assert.deepEqual(io.snapshot(), before)
    }
    writeFileSync(path, bytes, {mode:0o600})
  }
  assert.equal(adoptionSourceV2(lock, positions, active).verified, true)
})

test('intact incompatible positions do not hide compatible slots or qualify for damage repair', t => {
  const {lock, index, write, old, active, io, request} = buildHistory(t)
  index.slots[0] = {ref:old, name:'Another build', locked:true}
  index.preReset = old
  write()
  const before = io.snapshot()
  const positions = positionReader(thirdBuild, () => [route(laterSource)])
  const view = libraryPreviewV2(inspectIndexesV2, positions).read(request)
  assert.equal(view.action, 'Resume')
  assert.deepEqual(view.slots[0], {...index.slots[0], incompatible:true})
  const list = readSlotsV2(lock, positions)
  assert.deepEqual(list.automatic.ref, active)
  assert.deepEqual(list.slots[3].ref, active)
  assert.equal(list.slots[0].locked, true)
  for (const entry of [list.slots[0],list.undo,list.preReset]) {
    assert.deepEqual(entry.ref, old)
    assert.equal(entry.incompatible, true)
    assert.ok(!entry.damaged && !entry.frame)
  }
  assert.deepEqual(io.snapshot(), before)
})
