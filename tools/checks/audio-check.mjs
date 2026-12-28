// Opt-in hardware smoke test. Sends a short diagnostic tone at 1% game volume.
// Counts stereo frames pulled by the Mac output callback. No recording.
import {strict as assert} from 'node:assert'
import {setTimeout as delay} from 'node:timers/promises'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openPlayerRunner as openRunner} from '../../src/app/controller.mjs'
import {presentToMemory} from '../../tests/fixtures/presentation.mjs'
import {audioRom} from './audio-fixture.mjs'
import {reference,verifyPlayer} from './timing.mjs'
import {handheld} from '../../tests/fixtures/handhelds.mjs'

const args=process.argv.slice(2)
const long=args[0]==='--endurance'
if (long) args.shift()
if (args.length>1) throw Error('Expected [--endurance] [gba|gb|gbc].')
const [system='gba']=args
const {model,sampleRate}=reference(system)
if (long) {
  const {endurance}=await import('../../tests/fixtures/audio-endurance.mjs')
  await endurance(system)
} else await smoke()

async function smoke() {
  const root = mkdtempSync(join(tmpdir(),'tames-audio-'))
  let runner
  try {
    const rom=model?handheld({model}):audioRom()
    runner = await openRunner({root,system,rom,audioSink:'device',
      preferences:{volume:1,muteFastForward:false}})
    verifyPlayer(runner.ready.info,system)
    const key = (action,down) => runner.request('key',{action,down,source:'kitty'})
    const status = () => runner.request('status')
    await presentToMemory(runner)
    // The device can take longer to open than the first sample window.
    const deadline = performance.now()+5000
    while (!(await status()).audio.metrics.first) {
      assert.ok(performance.now()<deadline,'No sound reached the device.')
      await delay(10)
    }
    async function play(speed) {
      const {audio:before} = await status()
      const start = performance.now()
      await delay(450)
      const {audio,status:game} = await status()
      const duration = (performance.now()-start)/1000
      const frames = audio.metrics.played-before.metrics.played
      assert.equal(game.speed,speed)
      assert.equal(audio.effectiveVolume,1)
      assert.equal(audio.failed,false)
      console.log(system,sampleRate+' Hz',speed+'×',frames,'stereo frames in',duration.toFixed(2),'seconds')
      // Allow for startup prefill, OS scheduling and device latency.
      assert.ok(frames>duration*sampleRate*.5 && frames<duration*sampleRate*1.2)
    }
    await play(1)
    await key('fastForward',true)
    await play(4)
    await key('fastForward',false)
    await play(1)
    const {audio:muted} = await key('mute',true)
    assert.equal(muted.effectiveVolume,0)
    await key('mute',false)
    await delay(120)
    assert.equal((await status()).audio.metrics.played,muted.metrics.played)
    const {audio:unmuted} = await key('mute',true)
    assert.equal(unmuted.metrics.depth,0)
    assert.equal(unmuted.metrics.played,muted.metrics.played)
    await play(1)
    assert.equal((await runner.close()).code,0)
  } finally {
    await runner?.disconnect()
    rmSync(root,{recursive:true,force:true})
  }
}
