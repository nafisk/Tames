// Test-only side channel. Neither the view's fd 1 nor the physical input
// passes through the observer. Never preload this in a normal session.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {checksum} from '../../src/contracts/records.mjs'
import {keypadLog,keypadRom} from './keypad.mjs'
import {handheld,handheldLog} from './handhelds.mjs'

const root=process.env.TAMES_HOME
const dir=process.env.TAMES_TRACE
const now=()=>Number(process.hrtime.bigint())/1e6
const log=(type,fields)=>fs.appendFileSync(join(dir,'trace'),JSON.stringify({type,t:now(),...fields})+'\n')
const pixels=frame=>checksum(Buffer.from(frame.pixels.buffer,frame.pixels.byteOffset,frame.pixels.byteLength))

function observeIPC(view) {
  let offset
  const track=new Map(),send=process.send
  const wait=new Int32Array(new SharedArrayBuffer(4))
  if (view) log('fd',{device:fs.fstatSync(1).rdev,tty:process.stdout.isTTY})
  process.on('message',m=>{
    const {sequence:id,data}=m
    if (view && m.type==='frame') {
      track.set(id,true)
      log('draw',{id,frame:data.frameNumber,geometry:data.geometry,hash:pixels(data.frame)})
      if (process.env.TAMES_DELAY && data.kind==='ordinary') Atomics.wait(wait,0,0,25)
    } else if (!view && m.action==='key') track.set(id,{action:data.action,down:data.down,at:m.at})
  })
  process.send=function(m,...args) {
    if (m.type==='ready') offset=m.clockOffset
    const id=m.sequence,edge=track.get(id)
    if (edge) {
      track.delete(id)
      if (view) log('paint',{id,ok:m.ok})
      else log('key',{...edge,frame:m.status.frameNumber,next:m.status.nextSample+offset,posted:m.result})
    }
    return send.call(this,m,...args)
  }
}

async function run() {
  const {runApplicationV2}=await import('../../src/app/application.mjs')
  const {playerServices}=await import('../../src/app/app.mjs')
  const {fixturePosition}=await import('./records.mjs')
  const {openCurrentWriter}=await import('../../src/data/upgrade/replay.mjs')
  const {reference,verifyPlayer}=await import('../../tools/checks/timing.mjs')
  const system=process.argv.slice(2).find(arg=>!arg.startsWith('--')) ?? 'gba'
  const {model,width,height}=reference(system)
  const path=join(dir,'Motion.'+system)
  const reopen=process.argv.includes('--reopen')
  if (!reopen) fs.writeFileSync(path,model?handheld({model}):keypadRom({animate:true}),{flag:'wx'})
  process.env.NODE_OPTIONS='--import='+import.meta.url
  let view,runner,delivery,timer,reading=false
  const result=await runApplicationV2({kind:'open',path,paused:reopen,flags:{video:'blocks',volume:1}},
    {...await playerServices(),root,measure:true,audioSink:process.env.TAMES_DEVICE?'device':'silent',
      observe({owner,game,play}) {
        view=owner.view
        runner=game.runner
        verifyPlayer(runner.ready.info,system)
        delivery=game.delivery
        const draw=play.draw
        play.draw=async()=>{
          const value=await draw()
          if (value?.outcome==='busy') log('busy',{depth:delivery.depth})
          return value
        }
        log('start',{system,frame:game.first.status.frameNumber,resumed:runner.ready.resumed})
        timer=setInterval(async()=>{
          if (reading) return
          reading=true
          try {
            const {status:s,audio,result:r}=await runner.request('metrics')
            log('sample',{frame:s.frameNumber,cursor:s.time+runner.ready.clockOffset,
              paused:s.paused,speed:s.speed,active:r.game.activeMs,
              fast:r.game.fastMs,pairs:r.game.stereoPairs,played:audio.metrics?.played,
              saves:r.saves.committed.count,depth:delivery.depth,failed:audio.failed})
          } catch { clearInterval(timer) }
          finally { reading=false }
        },20)
        runner.closed.then(exit=>{
          clearInterval(timer)
          log('released',{code:exit.code,committed:!!runner.receipt})
        })
      }})
  if (!result.saved || !runner.receipt) throw Error('Unconfirmed detach')
  if (!result.clean && !process.argv.includes('--no-reader')) throw Error('Unclean terminal shutdown')
  const lease=await openCurrentWriter(root)
  try {
    const [lock]=lease.claim({games:[runner.ready.game],existing:true}).sessions.values()
    const {manifest,payloads}=fixturePosition(lock)
    assert.equal(manifest.game.system,system)
    assert.deepEqual([manifest.width,manifest.height],[width,height])
    const resultLog=model?handheldLog(payloads.state.subarray(0x4400)):keypadLog(payloads.battery)
    if (model) assert.equal(resultLog.model,model)
    assert.equal(resultLog.count,manifest.frameNumber-(system==='gb'?2:1))
    log('saved',{system,clean:result.clean,frame:manifest.frameNumber,hash:checksum(payloads.frame),
      keys:resultLog.samples,video:view.measurements,metrics:runner.measurements})
  } finally { lease.close() }
}

if (import.meta.main) await run()
else if (process.send && process.argv[1]?.endsWith('/src/terminal/view/view.mjs')) observeIPC(true)
else if (process.send && process.argv[1]?.endsWith('/src/runtime/runner-entry.mjs') && process.argv[2]==='runner')
  observeIPC(false)
