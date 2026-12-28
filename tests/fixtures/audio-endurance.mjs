import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {openPlayerRunner as openRunner} from '../../src/app/controller.mjs'
import {presentToMemory} from './presentation.mjs'
import {audioRom} from '../../tools/checks/audio-fixture.mjs'
import {reference,verifyPlayer} from '../../tools/checks/timing.mjs'
import {handheld} from './handhelds.mjs'

// Let the onset markers decay. Both fixtures keep producing stereo frames.
const onsetRom=model=>model?handheld({model,sound:'onset'}):audioRom({onsetOnly:true})

const volume=()=>execFileSync('/usr/bin/osascript',['-e','get volume settings'],{encoding:'utf8'}).trim()
export async function endurance(system='gba') {
  const {model,sampleRate:hz,fps}=reference(system)
  const initialVolume=volume()
  const root=fs.mkdtempSync(join(tmpdir(),'tames-audio-'))
  let runner
  try {
    runner=await openRunner({root,system,rom:onsetRom(model),measure:true,audioSink:'device',preferences:{volume:1}})
    verifyPlayer(runner.ready.info,system)
    const sample=async()=>{
      const {status,audio,result}=await runner.request('metrics')
      if (audio.metrics.underruns || audio.metrics.drops)
        console.error(JSON.stringify({failure:audio.metrics,game:result.game}))
      assert.ok(!audio.failed && status.speed===1 && !status.paused && !status.sleeps)
      assert.equal(audio.volume,1)
      if (audio.metrics.played) assert.equal(audio.effectiveVolume,1)
      assert.equal(result.game.fastMs,0)
      assert.equal(result.saves.failed,0)
      assert.equal(audio.metrics.underruns,0,'unexpected device underrun')
      assert.equal(audio.metrics.drops,0,'dropped stereo pairs')
      return {at:performance.now(),active:result.game.activeMs,steps:result.game.steps,supplied:result.game.stereoPairs,
        autosaves:result.saves.committed.count,stream:audio.stream,maxPCMGapMs:result.game.maxPCMGapMs,...audio.metrics}
    }
    const launch=performance.now()
    await presentToMemory(runner)
    let start
    const limit=performance.now()+5000
    do {
      assert.ok(performance.now()<limit,'device never rendered the startup marker')
      await delay(5)
      start=await sample()
    } while (!start.first || !start.played)
    const firstMs=(start.first-1)*1000/hz
    const onsetBoundMs=start.at-launch
    assert.ok(onsetBoundMs<5000,'late first sound')
    console.log(JSON.stringify({system,hz,firstMs,onsetBoundMs,initialDepth:start.depth,gameVolume:1}))
    const duration=30*60*1000
    let low=Infinity,high=0,sum=0,n=0,loPPM=Infinity,hiPPM=-Infinity,mark=60000,elapsed=0,end=start
    while(elapsed<duration || end.played-start.played<hz*1800 || end.active-start.active<duration) {
      assert.ok(elapsed<duration+15000,'device clock stopped')
      await delay(100)
      const prior=end
      end=await sample()
      elapsed=end.at-start.at
      assert.equal(end.stream,start.stream,'unplanned device reset')
      assert.ok(end.played>=prior.played,'device counters reset')
      assert.ok(Math.abs(end.correction)<=250)
      const ms=end.depth*1000/hz
      low=Math.min(ms,low)
      high=Math.max(ms,high)
      sum+=ms
      n++
      loPPM=Math.min(loPPM,end.correction)
      hiPPM=Math.max(hiPPM,end.correction)
      if (elapsed>=mark) {
        console.log(JSON.stringify({system,minute:mark/60000,steps:end.steps,played:end.played,underruns:end.underruns,
          drops:end.drops,depthMs:ms,correction:end.correction,saturation:end.saturation,
          largestPull:end.largestPull,minimumDepth:end.minimumDepth,maxPCMGapMs:end.maxPCMGapMs}))
        mark+=60000
      }
    }
    const pairs=end.played-start.played,steps=end.steps-start.steps
    const observedPPM=(pairs*1000/(hz*elapsed)-1)*1e6
    const speed=steps*1000/(fps*elapsed)
    assert.ok(Math.abs(speed-1)<0.01)
    const supplied=end.supplied-start.supplied,active=end.active-start.active
    const depthChange=end.depth-start.depth
    const resampled=pairs+depthChange-supplied
    assert.ok(Math.abs(resampled)<=Math.ceil(supplied*250/1e6)+1,'unexpected stereo count')
    assert.equal((await runner.close()).code,0)
    assert.ok(runner.receipt)
    assert.equal(volume(),initialVolume,'system volume settings changed during run')
    console.log(JSON.stringify({system,hz,elapsed,active,steps,speed,pairs,supplied,firstMs,onsetBoundMs,low,high,mean:sum/n,n,
      observedPPM,loPPM,hiPPM,depthChange,resampled,correction:end.correction,
      saturation:end.saturation,underruns:end.underruns,
      largestPull:end.largestPull,minimumDepth:end.minimumDepth,maxPCMGapMs:end.maxPCMGapMs,
      drops:end.drops,autosaves:end.autosaves,systemVolumeUnchanged:true}))
  } finally {
    await runner?.disconnect()
    fs.rmSync(root,{recursive:true,force:true})
  }
}
