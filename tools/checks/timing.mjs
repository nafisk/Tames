// Measure real game steps against the controller's wall clock. The child
// uses its own monotonic scheduler. Never substitute redraws for game frames.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {devNull,tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {openPlayerRunner as openRunner,openView} from '../../src/app/controller.mjs'
import {candidateBuild,gbBuild} from '../../src/systems/mgba/compat.mjs'
import {frameDelivery} from '../../src/runtime/frames.mjs'
import {presentFirst} from '../../src/app/startup.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {nesTrial,v2Registry} from '../../src/systems/registry.mjs'
import {verifyAv} from '../../src/systems/adapter.mjs'
import {positionReader} from '../../src/data/storage/read.mjs'
import {indexV2Codec} from '../../src/data/storage/schema.mjs'
import {terminalInput} from '../../src/terminal/input.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {bindings} from '../../src/ui/controls/bindings.mjs'
import {handheld,handheldLog} from '../../tests/fixtures/handhelds.mjs'
import {keypadRom,keypadLog} from '../../tests/fixtures/keypad.mjs'
import {nesRom} from '../../tests/fixtures/cartridges.mjs'
import {presentToMemory} from '../../tests/fixtures/presentation.mjs'

// Hardware bit order, independent of the registry and the core under test.
const pad=['a','b','select','start','right','left','up','down']
export function reference(system) {
  if (system==='gba') return {system,build:candidateBuild,width:240,height:160,aspect:3/2,
    fps:16777216/280896,sampleRate:65536,buttons:[...pad,'r','l']}
  // NTSC master clock / 4, with one skipped PPU dot every other rendered frame.
  if (system==='nes') return {system,build:nesTrial.defaultBuild,width:256,height:240,aspect:128/105,
    fps:(236250000/11/4)/(341*262-.5),sampleRate:48000,
    buttons:['a','b','select','start','up','down','left','right']}
  if (system!=='gb' && system!=='gbc') throw Error('Expected gba, gb, gbc or nes.')
  return {system,build:gbBuild,width:160,height:144,aspect:10/9,model:system==='gb'?'dmg':'cgb',
    fps:system==='gb'?4194304/70224:8388608/140448,sampleRate:131072,buttons:pad}
}

// Read the NROM fixture's uncropped XRGB picture before terminal scaling.
export function nesMarker({width,height,pixels}) {
  assert.ok(width===256 && height===240 && pixels instanceof Uint32Array && pixels.length===width*height)
  function row(y) {
    let value=0
    for (let bit=0;bit<8;bit++) {
      const pixel=pixels[y*width+40+24*bit]
      const r=pixel>>16&255, g=pixel>>8&255, b=pixel&255
      if (Math.min(r,g,b)>=200) value|=1<<bit
      else assert.ok(b>r && b>g && b>=128,'Expected a blue or white NES marker')
    }
    return value
  }
  return {pad:row(80),count:row(120)|(row(160)<<8)}
}

// Ignore boot latency. The 16-bit NMI counter must then track every
// emulated step, including the pictures skipped between two draws.
export function nesProgress() {
  let offset
  return ({result,status})=>{
    const {count}=nesMarker(result)
    offset??=status.frameNumber-count
    assert.equal(count,(status.frameNumber-offset)&0xffff)
  }
}

export function verifyReportedTiming(info, build, system='gba') {
  const {width,height,aspect,fps,sampleRate}=reference(system)
  assert.equal(info.system,system)
  assert.deepEqual(info.build,build)
  assert.deepEqual([info.width,info.height,info.sampleRate,info.channels],[width,height,sampleRate,2])
  assert.ok(Number.isFinite(info.aspect) && Math.abs(info.aspect/aspect-1)<=.0001)
  assert.ok(Number.isFinite(info.fps) && Math.abs(info.fps/fps-1)<=.0001)
}

export function verifyPlayer(info, system, clock=false) {
  const expected=reference(system)
  verifyReportedTiming(info,expected.build,system)
  assert.deepEqual(info.buttons.toSorted(),expected.buttons.toSorted())
  assert.equal(info.clock,clock)
  return expected
}

function saved(root, {game,info}) {
  const dir=join(fs.realpathSync(root),'games',game.system,game.digest)
  const index=indexV2Codec.decode(fs.readFileSync(join(dir,'game.json')),game)
  return positionReader(info.build).read(dir,index)
}

// Scripted Kitty reports exercise the parser and bindings. Check every frame
// against what the test cartridge actually read from KEYINPUT or JOYP.
export async function sweepInputs(system='gba') {
  if (system==='nes') throw Error('The keypad log sweep requires a handheld.')
  const {model,buttons,build,fps}=reference(system)
  const profile=v2Registry.profile(system)
  const root=fs.mkdtempSync(join(tmpdir(),'tames-input-'))
  let runner
  try {
    const rom=model?handheld({model}):keypadRom()
    runner=await openRunner({system,rom,root,scripted:true,measure:true,audioSink:'silent'})
    const {info}=runner.ready
    verifyPlayer(info,system)
    for (const fault of [{fps:50},{width:info.width-1},{height:info.height-1},{aspect:4/3},
      {sampleRate:48000},{channels:1}]) {
      assert.throws(()=>verifyAv(profile,{...info,...fault}))
      assert.throws(()=>verifyPlayer({...info,...fault},system))
    }
    assert.throws(()=>verifyPlayer({...info,buttons:info.buttons.slice(1)},system))
    assert.equal((await presentToMemory(runner)).presented,true)
    const {resolve}=bindings({actual:{bindings:profile.bindings}})
    const focus=inputFocus({source:'kitty',profile,resolve})
    focus.presented(focus.status().epoch)
    const codes=[122,120,127,13,'C','D','A','B',115,97]
    let event
    const parser=terminalInput(value=>{event=value})
    async function report(bit,at,type) {
      event=undefined
      const code=codes[bit]
      parser.push(Buffer.from(typeof code==='number'?
        '\x1b['+code+';1:'+type+'u':'\x1b[1;1:'+type+code))
      const command=focus.route(event,at)
      if (type===2) return assert.equal(command,undefined)
      assert.equal(command?.type,'key')
      assert.equal(command.data.action,buttons[bit])
      await runner.request('key',command.data,at)
    }
    const expected=[], warmup=12, dt=1000/fps
    const advance=()=>runner.request('advance',{},(warmup+expected.length)*dt)
    await advance()
    for (const paired of [false,true]) for (const bit of buttons.keys()) {
      for (let ms=0;ms<=16;++ms) {
        const start=(warmup+expected.length)*dt, at=start+ms
        const held=bit===0?1:0
        if (paired) await report(held,start,1)
        await report(bit,at,1)
        if (paired) await report(bit,at+2,2)
        await report(bit,at+5,3)
        if (paired) {
          await report(bit,at+6,1)
          await report(bit,at+11,3)
          await report(held,start+52,3)
          const chord=(1<<bit)|(1<<held)
          expected.push(chord,1<<held,chord,0)
        } else expected.push(1<<bit,0)
        await advance()
      }
    }
    parser.reset()
    assert.equal((await runner.close()).code,0)
    assert.ok(runner.receipt)
    const {manifest,payloads}=saved(root,runner.ready)
    const log=model?handheldLog(payloads.state.subarray(0x4400)):keypadLog(payloads.battery)
    if (model) assert.equal(log.model,model)
    assert.equal(log.count,manifest.frameNumber-(system==='gb'?2:1))
    assert.deepEqual(log.samples.slice(-expected.length),expected)
    console.log(JSON.stringify({system,abi:build.abi,buttons:buttons.length,offsets:17,tapMs:5,
      single:buttons.length*34,paired:buttons.length*68,matched:expected.length,late:runner.measurements.input.late}))
  } finally {
    await runner?.disconnect()
    fs.rmSync(root,{recursive:true,force:true})
  }
}

// MBC3 starts at zero. Read the game's latch from WRAM in each window's
// most recent autosave, never the host's own clock record.
function checkClock(root,ready,active) {
  const {manifest,payloads}=saved(root,ready)
  const {clock,model,count}=handheldLog(payloads.state.subarray(0x4400))
  assert.equal(model,reference(ready.game.system).model)
  assert.equal(manifest.clock,'mbc3-v1')
  assert.equal(clock.halt,false)
  assert.equal(clock.carry,false)
  const seconds=((clock.days*24+clock.hours)*60+clock.minutes)*60+clock.seconds
  assert.ok(Math.abs(manifest.activeMs-active)<6000,'Missing recent clock sample')
  assert.ok(Math.abs(seconds-manifest.activeMs/1000)<1.1,'Game clock diverged from elapsed time')
  return {rtcSeconds:seconds,rtcActiveMs:manifest.activeMs,cartridgeFrames:count}
}

export async function measurePlay(system='gba') {
  const {model,build,fps}=reference(system)
  if (system!=='nes') await sweepInputs(system)
  const root=fs.mkdtempSync(join(tmpdir(),'tames-timing-'))
  let view,runner,delivery
  try {
    const fd=fs.openSync(devNull,'w')
    try { view=await openView({fd,width:100,height:32,measure:true}) }
    finally {fs.closeSync(fd)}
    const rom=system==='nes'?nesRom():model?handheld({model,type:0x0f}):testRom()
    runner=await openRunner({system,rom,root,measure:true,audioSink:'silent'})
    verifyPlayer(runner.ready.info,system,!!model)
    const options={pane:{epoch:1,protocol:'blocks',state:view.ready},video:'Blocks',label:'Timing'}
    delivery=frameDelivery(view)
    assert.equal((await presentFirst(runner,delivery,options)).presented,true)
    if (system==='nes') options.observe=nesProgress()
    const edge=(action,down)=>runner.request('key',{action,down,source:'kitty'})
    const sample=async()=>{
      const start=performance.now()
      const {status,result}=await runner.request('metrics')
      return {at:(start+performance.now())/2,status,...result}
    }
    for (const speed of [1,4]) {
      if (speed===4) await edge('fastForward',true)
      await delay(200)
      const first=await sample()
      assert.equal(first.status.speed,speed)
      let draws=0,presses=0,next=performance.now(),tap=next+500
      while(performance.now()-first.at<60100) {
        if (presses<10 && performance.now()>=tap) {
          await edge('a',true)
          await delay(5)
          await edge('a',false)
          tap+=5000
          presses++
        }
        if ((await delivery.pull(runner,options)).submitted) draws++
        next=Math.max(next+1000/30,performance.now())
        await delay(Math.max(0,next-performance.now()))
      }
      const end=await sample()
      if (speed===4) await edge('fastForward',false)
      const elapsed=end.at-first.at
      const active=end.game.activeMs-first.game.activeMs
      const fast=end.game.fastMs-first.game.fastMs
      const frames=end.game.steps-first.game.steps
      const expected=elapsed*speed*fps/1000
      const error=100*(frames/expected-1)
      const input=end.input.sample.count-first.input.sample.count
      const clock=model?checkClock(root,runner.ready,end.game.activeMs):{}
      console.log(JSON.stringify({system,abi:build.abi,...clock,speed,elapsed,active,fast,frames,expected,error,draws,input,
        late:end.input.late-first.input.late,saveFailures:end.saves.failed,
        autosaves:end.saves.committed.count-first.saves.committed.count}))
      assert.equal(end.status.speed,speed)
      assert.equal(end.status.sleeps,0)
      assert.equal(end.saves.failed,0)
      assert.equal(frames,end.status.frameNumber-first.status.frameNumber)
      assert.ok(active>=60000 && Math.abs(elapsed-active)<elapsed*0.01)
      assert.ok(Math.abs(error)<=1 && Math.abs(frames/(active*speed*fps/1000)-1)<=.01)
      assert.ok(Math.abs(fast-(speed===4?active:0))<0.01)
      assert.equal(input,20)
      assert.ok(draws>0 && draws<frames)
    }
    await delay(75)
    assert.equal((await sample()).status.speed,1)
    assert.equal((await runner.close()).code,0)
    assert.ok(runner.receipt)
    assert.equal((await view.close()).code,0)
    const {input,saves}=runner.measurements
    const video=view.measurements
    assert.ok(video.bytes>0 && video.submitted>0 && video.peakPending<=1)
    assert.ok(saves.peakPending<=1 && saves.failed===0 && saves.committed.count>0)
    console.log(JSON.stringify({system,video,peakSaves:saves.peakPending,
      inputMaxMs:input.elapsed.maxMs,saveMaxMs:saves.committed.maxMs}))
  } finally {
    delivery?.close()
    await runner?.disconnect()
    await view?.disconnect()
    fs.rmSync(root,{recursive:true,force:true})
  }
}
