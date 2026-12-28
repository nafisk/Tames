import assert from 'node:assert/strict'
import {test} from 'node:test'
import {expectedSystems} from '../../scripts/verify-release.mjs'
import {menuStream} from '../../src/app/menu-audio.mjs'
import {boundaryIdentity} from '../../src/contracts/records.mjs'
import {gameAudio, stereoOutput} from '../../src/runtime/audio.mjs'
import {loadCandidateAudio} from '../../src/systems/audio.mjs'
import {loadCandidateAdapter} from '../../src/systems/mgba/load.mjs'
import {audioRom} from '../../tools/checks/audio-fixture.mjs'
import {reference} from '../../tools/checks/timing.mjs'
import {handheld} from '../fixtures/handhelds.mjs'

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
        expected[i] = speed === 1 ? raw[i] : (raw[j] + raw[j+2] + raw[j+4] + raw[j+6]) / 4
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
      audio.write(muted) // Late game PCM must leave the pending cue alone.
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
