// Opt-in hardware smoke test. Sends a short diagnostic tone at 1% game volume.
// Counts stereo frames pulled by the Mac output callback. No recording.
import {strict as assert} from 'node:assert'
import {setTimeout as delay} from 'node:timers/promises'
import {openDiagnosticGame} from '../../src/runtime/runner-entry.mjs'
import {audioRom} from './audio-fixture.mjs'
import {playback} from '../../src/runtime/playback.mjs'

if (process.argv.includes('--endurance')) {
  const {endurance}=await import('../../tests/fixtures/audio-endurance.mjs')
  await endurance()
} else await smoke()

async function smoke() {
  const game=await openDiagnosticGame(audioRom())
  try {
    const clock=playback({fps:game.fps,run:game.run})
    async function play(speed,ms) {
      clock.key({name:'space',source:'kitty'},speed===4)
      const start=performance.now(), before=game.audioFrames
      while(performance.now()-start<ms){
        await delay(6)
        clock.tick()
      }
      const duration=(performance.now()-start)/1000
      const frames=game.audioFrames-before
      console.log(speed+'×',frames,'stereo frames in',duration.toFixed(2),'seconds')
      // Account for startup prefill, OS scheduling and device latency.
      assert.ok(frames>duration*65536*.5 && frames<duration*65536*1.2)
    }
    assert.equal(game.setVolume(1),0)
    clock.reset()
    await play(1,450)
    await play(4,450)
    await play(1,450)
    assert.equal(game.setVolume(0),0)
    const muted=game.audioFrames
    game.run(8,0)
    await delay(120)
    assert.equal(game.audioFrames,muted)
    assert.equal(game.setVolume(1),0)
    await delay(120)
    assert.equal(game.audioFrames,muted,'unmute must wait for fresh game audio')
    clock.reset()
    await play(1,420)
  } finally {
    game.close()
  }
}
