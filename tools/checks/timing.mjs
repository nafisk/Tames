// Measure real game steps against the controller's wall clock. The child
// uses its own monotonic scheduler. Never substitute redraws for game frames.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {openRunner as installedRunner,openView} from '../../src/app/controller.mjs'
import {candidateBuild,expectedBuild} from '../../src/systems/mgba/compat.mjs'
import {frameDelivery} from '../../src/runtime/frames.mjs'
import {presentFirst} from '../../src/app/startup.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'

// Keep the reference independent of the registry and the core under test.
export function verifyReportedTiming(info, build) {
  assert.equal(info.system,'gba')
  assert.deepEqual(info.build,build)
  assert.deepEqual([info.width,info.height,info.sampleRate,info.channels],[240,160,65536,2])
  assert.ok(Math.abs(info.aspect/(3/2)-1)<=.0001)
  assert.ok(Math.abs(info.fps/(16777216/280896)-1)<=.0001)
}

export async function measurePlay({candidate=false}={}) {
  const openRunner=candidate ? (await import('../../tests/fixtures/candidate-runner.mjs')).openRunner : installedRunner
  const build=candidate ? candidateBuild : expectedBuild
  const root=fs.mkdtempSync(join(tmpdir(),'tames-timing-'))
  let view,runner,delivery
  try {
    const fd=fs.openSync('/dev/null','w')
    try { view=await openView({fd,width:100,height:32,measure:true}) }
    finally {fs.closeSync(fd)}
    runner=await openRunner({rom:testRom(),root,measure:true,audioSink:'silent'})
    verifyReportedTiming(runner.ready.info,build)
    const options={pane:{epoch:1,protocol:'blocks',state:view.ready},video:'Blocks',label:'Timing'}
    delivery=frameDelivery(view)
    assert.equal((await presentFirst(runner,delivery,options)).presented,true)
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
      const expected=elapsed*speed*16777216/280896000
      const error=100*(frames/expected-1)
      const input=end.input.sample.count-first.input.sample.count
      console.log(JSON.stringify({abi:build.abi,speed,elapsed,active,fast,frames,expected,error,draws,input,
        late:end.input.late-first.input.late,saveFailures:end.saves.failed,
        autosaves:end.saves.committed.count-first.saves.committed.count}))
      assert.equal(end.status.speed,speed)
      assert.equal(end.status.sleeps,0)
      assert.equal(end.saves.failed,0)
      assert.equal(frames,end.status.frameNumber-first.status.frameNumber)
      assert.ok(active>=60000 && Math.abs(elapsed-active)<elapsed*0.01)
      assert.ok(Math.abs(error)<=1)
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
    console.log(JSON.stringify({video,peakSaves:saves.peakPending,
      inputMaxMs:input.elapsed.maxMs,saveMaxMs:saves.committed.maxMs}))
  } finally {
    delivery?.close()
    await runner?.disconnect()
    await view?.disconnect()
    fs.rmSync(root,{recursive:true,force:true})
  }
}
