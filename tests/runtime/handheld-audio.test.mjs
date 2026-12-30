import assert from 'node:assert/strict'
import {test} from 'node:test'
import {expectedSystems} from '../../scripts/verify-release.mjs'
import {menuStream} from '../../src/app/menu-audio.mjs'
import {boundaryIdentity} from '../../src/contracts/records.mjs'
import {resolveSettingsV2} from '../../src/data/settings.mjs'
import {gameAudio, stereoOutput} from '../../src/runtime/audio.mjs'
import {lifecycle} from '../../src/runtime/lifecycle.mjs'
import {inputTimeline} from '../../src/runtime/playback.mjs'
import {gameRunner} from '../../src/runtime/runner.mjs'
import {adapterFor} from '../../src/systems/adapter.mjs'
import {systemProfile} from '../../src/systems/profile.mjs'
import {simulated, testConsole, testRegistry} from '../fixtures/console.mjs'
import {loadCandidateAudio} from '../../src/systems/audio.mjs'
import {loadCandidateAdapter} from '../../src/systems/mgba/load.mjs'
import {audioRom} from '../../tools/checks/audio-fixture.mjs'
import {reference} from '../../tools/checks/timing.mjs'
import {handheld} from '../fixtures/handhelds.mjs'

test('Windows endpoint loss keeps input and save capture live until an explicit fresh retry', async t => {
  const {adapter} = testConsole({save:true})
  const player = adapter.open(simulated.probe('memory.sim').rom)
  const starts = [], queue = []
  let lost = false, available = true, time = 0
  const output = stereoOutput('device', () => ({lib:{close() {}}, functions:{
    sound_endpoint:assert.fail, sound_menu_start:assert.fail,
    sound_start(kind, rate, level, speed) {
      starts.push([kind, rate, level, speed])
      lost = false
      return available ? 0 : -1
    },
    sound_device_changed:() => lost,
    sound_room:() => 8192,
    sound_submit(bytes) { queue.push(bytes.readInt16LE()); return 0 },
    sound_close() { queue.length = 0 }
  }}))
  output.metrics = () => null
  const now = () => time
  const audio = gameAudio(player, {output, now})
  t.after(() => { try { audio.close() } finally { player.close() } })
  const runner = gameRunner(player, {now, input:inputTimeline(simulated), canStep:audio.canStep,
    onFrame:frame => audio.write(frame.samples)})
  const life = lifecycle(runner, {resetAudio:audio.pause, control:audio.control})
  const press = action => life.key({action, down:true, at:time})
  const step = () => runner.advance(time += 17)
  const settings = resolveSettingsV2({user:{volume:40}, game:{volume:80, muteFastForward:true}})
  audio.configure(settings.actual, settings.audioLimits)
  life.event('presented')
  await step()
  assert.deepEqual(queue,[100])
  assert.deepEqual(starts,[[2,30000,12,1]])

  lost = true
  await step()
  assert.equal(audio.status().message,'Audio off · M Retry')
  assert.deepEqual(queue,[])
  assert.equal(press('jump'),'posted')
  await step()
  assert.equal(press('menu'),'menu')
  const {state,battery} = player.capture().payloads
  assert.deepEqual([state[0],battery[0]],[3,1])
  assert.deepEqual(queue,[])
  assert.equal(starts.length,1)
  audio.action('mute') // Pause's Retry audio arms the next resume.
  assert.equal(starts.length,1)
  life.event('resume')
  await step()
  assert.deepEqual(starts,[[2,30000,12,1],[2,30000,12,1]])
  assert.deepEqual(queue,[400])
  assert.equal(audio.status().failed,false)
  audio.speed(4)
  await step()
  assert.deepEqual(queue,[])
  audio.speed(1)
  await step()
  assert.deepEqual(queue,[600])
  assert.equal(press('mute'),'control')
  assert.deepEqual(queue,[])
  assert.equal(press('mute'),'control')
  await step()
  assert.deepEqual(queue,[700])
  life.event('menu')
  assert.deepEqual(queue,[])
  const quieter = resolveSettingsV2({user:{volume:40}, game:{volume:20}})
  audio.configure(quieter.actual, quieter.audioLimits)
  life.event('resume')
  await step()
  assert.deepEqual(starts.at(-1),[2,30000,6,1])
  assert.deepEqual(queue,[800])
  lost = true
  await step()
  available = false
  const attempts = starts.length
  assert.equal(press('mute'),'control')
  available = true
  await step()
  assert.equal(starts.length,attempts + 1)
  assert.equal(audio.status().failed,true)
  assert.deepEqual(queue,[])
  assert.equal(press('mute'),'control')
  await step()
  assert.deepEqual(queue,[1100])
})

test('offline stereo stays continuous across resize and fps changes, then primes only new-rate samples', t => {
  const initial = {width:2, height:2, aspect:1, sampleRate:30000, fps:60, channels:2}
  const resized = {...initial, width:3, aspect:1.5}
  const slower = {...resized, fps:50}
  const changed = {...slower, sampleRate:48000}
  const modes = [initial, resized, slower, changed]
  let next, now = 0, resets = 0
  const player = adapterFor(simulated, {modes, open:() => ({
    describe:() => ({...initial, memory:'none', clock:false, maxStateBytes:0,
      build:testRegistry.resolve(simulated.id).defaultBuild}),
    step:() => next, resetAudio() { ++resets }, reset() {}, close() {}
  })}).open()
  const output = stereoOutput('offline', loadCandidateAudio)
  const audio = gameAudio(player, {output, now:() => now, preferences:{volume:100}})
  t.after(() => { try { audio.close() } finally { player.close() } })
  function step(mode, count, value) {
    next = {...mode, duplicate:false, pixels:new Uint32Array(mode.width * mode.height),
      samples:new Int16Array(count * 2).fill(value * 50)}
    const {samples, fps, sampleRate, channels} = player.step()
    audio.write(samples, {fps, sampleRate, channels})
  }
  audio.pause(false)
  const before = resets
  step(initial, 500, 1)
  step(resized, 500, 2)
  assert.equal(output.read(1).frames, 0)
  step(resized, 500, 3)
  // The next step can switch to 50 fps. Its tolerated lower edge needs
  // 633 frames, even though the current 60 fps batch fits in 532.
  let room = 532
  output.room = () => room
  assert.equal(audio.canStep(), false)
  room = 632
  assert.equal(audio.canStep(), false)
  ++room
  assert.ok(audio.canStep())
  assert.throws(() => step(resized, 533, 5), {code:'EAUDIO'})
  step(slower, 600, 4)
  assert.equal(resets, before)
  for (const value of [1, 2, 3])
    assert.deepEqual(output.read(500), {frames:500, pcm:new Int16Array(1000).fill(value * 50 * 841 / 10000)})
  assert.equal(output.metrics().depth, 600)
  assert.ok(audio.canStep())
  assert.throws(() => step(slower, 633, 5), {code:'EAUDIO'})
  assert.throws(() => step({...changed, sampleRate:44100}, 1, 5), {code:'EAV'})

  step(changed, 960, -100)
  assert.equal(resets, before + 1)
  assert.equal(output.metrics().depth, 960)
  room = 992
  assert.equal(audio.canStep(), false)
  ++room
  assert.ok(audio.canStep())
  step(changed, 960, -200)
  step(changed, 479, -300)
  assert.equal(output.read(1).frames, 0)
  audio.write(Int16Array.of(-20000, -20000))
  audio.action('quieter')
  const {frames, pcm} = output.read(2400)
  assert.equal(frames, 2400)
  const expected = new Int16Array(4800).fill(-338).fill(-676, 1920).fill(-1014, 3840).fill(-1352, 4798)
  assert.deepEqual(pcm, expected)
  assert.equal(resets, before + 1)
  room = 0
  assert.equal(audio.canStep(), false)
  now = 341
  assert.equal(audio.canStep(), false)
  now++
  assert.ok(audio.canStep() && audio.status().failed)
  assert.equal(audio.action('mute').effectiveVolume, 90)
})

test('a declared stereo batch limit must fit every mode and the active output', () => {
  for (const maxAudioFrames of [0, 1.5, 16384])
    assert.throws(() => systemProfile({...simulated, maxAudioFrames}), /batch limit/)
  const high = {...simulated, sampleRate:131072}
  assert.throws(() => systemProfile({...simulated, modes:[simulated, high], maxAudioFrames:7000}), /batch limit/)
  const profile = systemProfile({...simulated, maxAudioFrames:7000})
  assert.throws(() => gameAudio({describe:() => profile}, {output:{capacity:8192}}), /batch limit/)
})

for (const system of expectedSystems) test(system + ' offline stereo survives speed, mute and Pause', () => {
  const {build, model, sampleRate} = reference(system)
  const rom = model ? handheld({model}) : audioRom({onsetOnly:true})
  const adapter = loadCandidateAdapter(system)
  const boundary = boundaryIdentity(adapter.profile.identify(rom), build)
  const player = adapter.open(rom, {boundary})
  let audio, output
  try {
    output = stereoOutput('offline', loadCandidateAudio)
    audio = gameAudio(player, {output, preferences:{volume:100}})
    const fill = Math.floor(sampleRate * .05)
    const target = fill + Math.floor(fill / 2)

    function silent() {
      assert.equal(audio.status().failed, false)
      assert.equal(audio.status().effectiveVolume, 0)
      assert.equal(output.metrics().depth, 0)
      assert.deepEqual(output.read(16), {frames:0, pcm:new Int16Array(32)})
    }

    // Compare the real batches across callback boundaries. Offline drift is disabled.
    function play(speed) {
      assert.equal(output.metrics().depth, 0)
      const raw = []
      for (let n = 0; raw.length < target * 2 * speed; n++) {
        assert.ok(n < 32 && audio.canStep(), 'stalled before reaching target')
        const {samples} = player.step()
        raw.push(...samples)
        audio.write(samples)
        const depth = Math.floor(raw.length / (2 * speed))
        const {failed, metrics} = audio.status()
        assert.equal(failed, false)
        assert.equal(metrics.depth, depth)
        if (depth < fill) assert.equal(output.read(1).frames, 0)
      }
      const {frames, pcm} = output.read(fill)
      assert.equal(frames, fill)
      const expected = new Int16Array(pcm.length)
      for (let i = 0; i < expected.length; i++) {
        const j = (i & ~1) * speed + (i & 1)
        const sample = speed === 1 ? raw[i] : Math.trunc((raw[j] + raw[j+2] + raw[j+4] + raw[j+6]) / 4)
        expected[i] = sample * 841 / 10000
      }
      assert.deepEqual(pcm, expected)
      assert.ok(pcm.some((v, i) => !(i % 2) && v && pcm[i+1] && v !== pcm[i+1]), 'missing stereo')
      assert.equal(output.read(512).frames, 512)
      // Leave three pairs in the unfinished 4× group as well as queued output.
      if (speed === 4) {
        const partial = (raw.length / 2) % 4
        audio.write(Int16Array.from(raw.slice(0, 2 * (3 - partial))))
      }
      const {depth, drops, underruns} = output.metrics()
      assert.ok(depth > 0)
      assert.equal(drops + underruns, 0)
      return pcm
    }

    for (let i = 0; i < 3; i++) player.step()
    const start = player.capture()
    // Compare two restores. The core can discard pending samples on load.
    player.restore(start)
    audio.pause(false)
    const normal = play(1)
    audio.speed(4)
    player.restore(start) // Replay the short GBA stereo onset at both speeds.
    play(4)
    assert.ok(audio.action('mute').muted)
    silent()
    player.reset()
    for (let i = 0; i < 3; i++) audio.write(player.step().samples)
    const muted = player.step().samples
    assert.ok(muted.some(Boolean), 'mute needs a live source')
    audio.write(muted)
    silent()
    assert.equal(audio.action('mute').muted, false)
    play(4)
    audio.pause(true)
    silent()

    // One native stream per process. Hand off only while the game is stopped.
    const frozen = player.capture()
    const handle = loadCandidateAudio()
    const menu = menuStream(handle, {offline:true})
    assert.ok(menu)
    try {
      assert.ok(menu.play('move', audio.status().volume))
      // A late timed write must not reset the stream now owned by the menu.
      audio.write(muted, {sampleRate:48000, fps:60, channels:2})
      const cue = new Int16Array(2 * 2880)
      assert.ok(handle.functions.sound_read(Buffer.from(cue.buffer), 2880) > 0, 'lost Pause cue')
      assert.ok(cue.some(Boolean) && cue.every((v, i) => v === cue[i ^ 1]))
    } finally { menu.close() }
    silent()
    assert.deepEqual(player.capture().hashes, frozen.hashes)
    audio.speed(1)
    player.restore(start)
    audio.pause(false)
    assert.deepEqual(play(1), normal)
  } finally {
    try { (audio ?? output)?.close() } finally { player.close() }
  }
})

// Blank the channels after boot on terminal tests and fade the short marker
// used for device endurance. Both paths must keep producing stereo pairs.
for (const system of expectedSystems) {
  if (system === 'gba') continue
  test(system + ' terminal and endurance cartridges settle to silence', () => {
    const adapter = loadCandidateAdapter(system)
    const {model, build} = reference(system)
    for (const sound of ['silent','onset']) {
      const rom = handheld({model, sound})
      const boundary = boundaryIdentity(adapter.profile.identify(rom), build)
      const player = adapter.open(rom, {boundary})
      try {
        let heard = false
        for (let frame = 0; frame < 60; frame++) {
          const {samples} = player.step()
          assert.ok(samples.length && samples.length % 2 === 0)
          if (frame < 3) continue
          const signal = samples.some(Boolean)
          if (frame >= 16 || sound === 'silent') assert.equal(signal, false)
          heard ||= signal
        }
        assert.equal(heard, sound === 'onset')
      } finally { player.close() }
    }
  })
}
