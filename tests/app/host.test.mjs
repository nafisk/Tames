import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {keypadRom,keypadLog} from '../fixtures/keypad.mjs'
import {simulated} from '../fixtures/console.mjs'
import {testRunner} from '../fixtures/runner.mjs'
import {memoryPaint} from '../fixtures/presentation.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {systems} from '../../src/systems/registry.mjs'
import {openVerified,openView} from '../../src/app/controller.mjs'
import {switchGame} from '../../src/app/switch.mjs'
import {capability} from '../../src/systems/adapter.mjs'
import {peekCatalog} from '../../src/data/library/catalog.mjs'
import {resolveSettings} from '../../src/data/settings.mjs'
import {playSession} from '../../src/app/routes.mjs'
import {leaveDecision} from '../../src/ui/screens/pause.mjs'
import {paintScreen} from '../../src/ui/screen.mjs'
import {checksum} from '../../src/contracts/records.mjs'

const key=(name,down=true)=>({type:'key',key:{name,eventType:down?'press':'release'}})
const bytes=data=>Buffer.from(data.buffer,data.byteOffset,data.byteLength)
const hash=values=>checksum(bytes(values))

// This reference is independent of the simulated adapter and its stride
// conversion. Frame two is the initial image, before controls are enabled.
function compareTiming({fps,sampleRate},steps,pairs,ms) {
  assert.equal(fps,60)
  assert.equal(sampleRate,30000)
  assert.equal(steps,Math.floor(ms*60/1000))
  assert.equal(pairs,steps*500)
}
async function simulation(game,play) {
  const {runner}=game
  const {info}=runner.ready
  assert.deepEqual(game.game,simulated.probe('fixture.sim').identity)
  assert.equal(game.first.status.frameNumber,2)
  const pcm=createHash('sha256')
  let bits=0,last=2,previous=0,pairs=0,at=0
  const pixels=new Uint32Array(320*240)
  for (let n=3;n<=308;n++) {
    const mask=[0,1,2,6,5,0][(n-1)%6]
    for(const [k,flag] of [['j',1],['k',2],['l',4]])
      if ((bits^mask)&flag) await play.input(key(k,!!(mask&flag)),at)
    bits=mask
    at=Math.ceil((n-2)*1000/60)
    const step=await runner.request('advance',{},at)
    const {frame,stats}=step.result
    assert.equal(step.status.frameNumber,n)
    assert.equal(stats.serializationAttempts,0)
    assert.equal(frame.buttons,mask)
    assert.deepEqual([frame.width,frame.height,frame.pixels.length],[320,240,76800])
    const phase=(n-1)%6
    assert.equal(frame.duplicate,[0,2,3].includes(phase))
    assert.equal(frame.aspect,phase<3?4/3:16/9)
    if (!frame.duplicate) { last=n; previous=mask }
    if (last===n || n===3) {
      for(let i=0;i<pixels.length;i++)
        pixels[i]=0xff000000 | ((last%256)<<16) | (((i%320+previous)%256)<<8) | Math.floor(i/320)
    }
    assert.equal(hash(frame.pixels),hash(pixels))
    const stereo=new Int16Array(1000)
    for(let i=0;i<500;i++) {
      stereo[i*2]=(n%256)*100+i
      stereo[i*2+1]=-1000*(1+mask)-i
    }
    assert.deepEqual(frame.samples,stereo)
    pcm.update(bytes(frame.samples))
    pairs+=frame.samples.length/2
    if(n<=7 || n===308) {
      const rendered=await play.draw()
      if (n===4) assert.equal(rendered.submitted,true,'aspect changed on a duplicate')
    }
  }
  compareTiming(info,306,pairs,at)
  assert.throws(()=>compareTiming(gba,306,pairs,at),assert.AssertionError)
  assert.throws(()=>compareTiming({...info,sampleRate:gba.sampleRate},306,pairs,at),assert.AssertionError)
  return {at,pcm:pcm.digest('hex'),pairs}
}

async function replay(t,terminal) {
  const {root,dir}=storageFixture(t)
  const path=join(root,'Input.gba'),output=join(root,'terminal')
  const rom=keypadRom()
  fs.writeFileSync(path,rom)
  let real
  if (terminal) {
    const fd=process.stdout.isTTY ? 1 : fs.openSync(output,'wx')
    try { real=await openView({fd,width:100,height:32}) }
    finally { if (fd!==1) fs.closeSync(fd) }
    t.after(()=>real.disconnect())
  }
  const frames=[]
  const view={async request(type,message) {
    if (type!=='screen') {
      assert.equal(type,'frame')
      const {frame}=message
      frames.push([frame.width,frame.height,frame.aspect,hash(frame.pixels)])
    }
    return real?real.request(type,message):memoryPaint(message)
  }}
  const pane={epoch:1,protocol:'blocks',source:'kitty',state:real?.ready ?? {columns:100,rows:32}}
  const opened=[]
  const opts={root:dir,pane,view,audioSink:'silent',scripted:true,openRunner:async options=>{
    const runner=await testRunner(options)
    opened.push(runner.ready.identity)
    return runner
  }}
  const request={kind:'open',path,flags:{video:'blocks'}}
  const track=result=>{
    if (result.runner) t.after(()=>result.runner.disconnect())
    assert.equal(result.screen,'game',result.message)
    return result
  }
  const first=track(await openVerified(request,opts))
  assert.deepEqual(first.game,{system:'gba',digest:checksum(rom)})
  const target=()=>peekCatalog(dir).target
  const original=target()
  async function sample(game,name,mask) {
    const {runner}=game
    const play=playSession(game,{pane})
    await play.input(key(name),0)
    await play.input(key(name,false),5)
    const tick=await runner.request('advance',{},60)
    const memory=(await runner.request('memory')).result
    assert.deepEqual(keypadLog(memory).samples.slice(-3),[mask,0,0])
    assert.ok((await play.draw()).submitted)
    return {id:game.game,frame:hash(tick.result.frame.pixels),audio:hash(tick.result.frame.samples),
      memory:checksum(memory),number:tick.status.frameNumber}
  }
  const a=await sample(first,'z',1)
  const destination={screen:'ready',root:dir,system:simulated.id,rom:simulated.probe('fixture.sim').rom,
    settings:resolveSettings({flags:{video:'blocks'}},{},simulated)}
  const other=track(await switchGame(first,{}, {...opts,resolve:async()=>destination}))
  assert.equal(other.switched,true)
  assert.deepEqual(target(),original)
  const play=playSession(other,{pane})
  const trace=await simulation(other,play)
  const {runner}=other
  await play.input({type:'focus',focused:false},trace.at)
  await play.input({type:'focus',focused:true},trace.at)
  await play.draw()
  const status=await runner.request('status')
  assert.ok(status.status.reasons.includes('wake'))
  assert.equal(status.saves,undefined)
  const menu=await play.input({type:'key',key:{name:'d',ctrl:true,eventType:'press'}},trace.at)
  assert.equal(menu.owner,'confirm')
  async function choose(page,name) {
    play.focus.show(page.owner)
    const result=await paintScreen(view,play.focus,page.model)
    assert.ok(result.visible && result.accepts)
    const press=play.focus.route(key(name),trace.at)
    play.focus.route(key(name,false),trace.at)
    return page.handle(press)
  }
  const paused=await choose(menu,'return')
  assert.match(paused.model.description,/checkpoints.*slots.*undo/)
  assert.ok(!paused.model.items.some(item=>['slots','detach'].includes(item.id)))
  assert.ok((await paintScreen(view,play.focus,paused.model)).visible)
  for(const action of ['autosave','slots','detach','save-slot','load-slot','undo','capture','restore',
    'switch-rollback','import-memory','export-memory','read-memory','seed-memory']) {
    const result=capability(play.info,action)
    assert.ok(!result.enabled && result.reason)
  }
  for(const action of ['read','save','load','undo','export','trial'])
    await assert.rejects(runner.request('slots',{action}),{code:'EUNSUPPORTED'})
  await assert.rejects(runner.request('key',{action:'detach',down:true}),{code:'EUNSUPPORTED'})
  await assert.rejects(runner.request('memory'),{code:'EUNSUPPORTED'})
  await assert.rejects(runner.close(),{code:'EUNSUPPORTED'})
  const confirmLeave=async accept=>{
    const dialog=leaveDecision(()=>true,()=>false)
    if (accept) await choose(dialog,'down')
    return choose(dialog,'return')
  }
  const kept=await switchGame(other,request,{...opts,confirmLeave:()=>confirmLeave(false)})
  assert.equal(kept.cancelled,true)
  // Cancelling closes a reserved GBA runner. Confirmation opens a new one.
  assert.deepEqual(opened,[first.runner.ready.identity,other.runner.ready.identity,first.runner.ready.identity])
  const still=await runner.request('advance',{},trace.at+100)
  assert.equal(still.result.stats.serializationAttempts,0)
  assert.equal(still.status.frameNumber,308)
  assert.deepEqual(target(),original)
  const resumed=track(await switchGame(other,request,{...opts,confirmLeave:()=>confirmLeave(true)}))
  assert.ok(resumed.switched && resumed.runner.ready.resumed)
  assert.equal(resumed.first.status.frameNumber,a.number)
  assert.equal(checksum((await resumed.runner.request('memory')).result),a.memory)
  const b=await sample(resumed,'a',512)
  assert.deepEqual(a.id,b.id)
  assert.deepEqual(opened.map(({system})=>system),['gba','simulated','gba','gba'])
  assert.deepEqual(opened[3],resumed.runner.ready.identity)
  assert.deepEqual(opened[3],opened[0])
  assert.equal(target().key,original.key)
  assert.equal((await resumed.runner.close()).code,0)
  assert.ok(!fs.existsSync(join(dir,'games','simulated',other.game.digest,'game.json')))
  if(real) {
    assert.equal((await real.close()).code,0)
    if (!process.stdout.isTTY) {
      const text=fs.readFileSync(output,'utf8').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'')
      assert.match(text,/Leave without saving/)
      assert.match(text,/checkpoints/)
    }
  }
  return {frames,a,b,trace}
}

test('OpenTUI and memory replay the same GBA, snapshot-free console and resumed GBA',async t=>{
  assert.ok(!systems.includes(simulated))
  const headless=await replay(t,false)
  const terminal=await replay(t,true)
  assert.deepEqual(terminal,headless)
  t.diagnostic(JSON.stringify({pictures:terminal.frames.length,...terminal.trace}))
})
