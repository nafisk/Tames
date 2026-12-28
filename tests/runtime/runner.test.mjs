import assert from 'node:assert/strict'
import {test} from 'node:test'
import {gameAudio, stereoOutput} from '../../src/runtime/audio.mjs'
import {gameRunner} from '../../src/runtime/runner.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {simulated, testConsole} from '../fixtures/console.mjs'
import {clockRom} from '../fixtures/cartridges.mjs'
import {mgba} from '../fixtures/mgba.mjs'

for (const profile of [gba, simulated]) {
  test(profile.id + ' carries fractional samples over 60 scripted seconds at both speeds', async () => {
    for (const speed of [1, 4]) {
      let now = 0, steps = 0
      const player = {describe: () => profile, step: () => ++steps}
      const clock = gameRunner(player, {now: () => now, frameNumber: 27, activeMs: 513, yieldStep: () => {}})
      clock.setSpeed(speed)
      for (let i = 0; now < 60000; ++i) {
        now = Math.min(60000, now + [5, 16, 19, 1, 119, 72][i % 6])
        const state = await clock.advance()
        assert.equal(state.frameNumber, 27 + Math.floor(now * profile.fps * speed / 1000 + 1e-8))
        assert.equal(state.activeMs, now + 513)
      }
      assert.equal(steps, Math.floor(60 * speed * profile.fps))
      assert.ok(Math.abs(clock.status().gameMs - 60000 * speed) < 1e-6)
    }
  })
}

test('pause, backwards samples and sleep never replay missed time or discard a fractional frame', async t => {
  let now = 0
  const {adapter, stats} = testConsole()
  const player = adapter.open(simulated.probe('fixture.sim').rom)
  t.after(() => player.close())
  const clock = gameRunner(player, {now: () => now})
  await clock.advance(now = 8)
  clock.pause()
  await clock.advance(now += 45000)
  assert.equal(stats.steps, 0)
  clock.resume()
  await clock.advance(now += 9)
  assert.equal(stats.steps, 1)
  clock.setSpeed(4)
  await clock.advance(now += 300000)
  assert.equal(clock.status().speed, 1)
  assert.equal(clock.status().sleeps, 1)
  assert.equal(clock.status().activeMs, 17)
  assert.equal(stats.steps, 1)
  await clock.advance(now - 200)
  await clock.advance(now += 17)
  assert.equal(stats.steps, 2)
  assert.equal(clock.status().activeMs, 34)
  assert.equal(stats.serializationAttempts, 0)
})

test('pausing while yielding stops the catch-up batch even if immediately resumed', async () => {
  let now = 0, steps = 0
  const clock = gameRunner({describe: () => simulated, step: () => ++steps}, {now: () => now,
    yieldStep() { clock.pause(); clock.resume() }})
  await clock.advance(now = 100)
  assert.equal(steps, 1)
  assert.equal(clock.status().activeMs, 17)
  assert.equal(clock.status().time, now)
  await assert.rejects(clock.advance(NaN), /monotonic/)
})

test('mGBA follows civil time across accelerated frames and a long sleep', async t => {
  let now = 0
  const start = 1798200000000
  const player = mgba.open(clockRom(), {civilTime: () => start + now})
  t.after(() => player.close())
  const clock = gameRunner(player, {now: () => now})
  clock.setSpeed(4)
  await clock.advance(now = 500)
  assert.equal(clock.status().frameNumber, Math.floor(player.describe().fps * 2))
  const latch = () => player.capture().payloads.clock.readBigInt64LE(12)
  assert.equal(latch(), BigInt(Math.floor((start + now) / 1000)))
  await clock.advance(now += 7200000)
  const old = clock.status().frameNumber
  await clock.advance(now += 100)
  assert.ok(clock.status().frameNumber - old <= 6)
  assert.equal(latch(), BigInt(Math.floor((start + now) / 1000)))
  assert.equal(clock.status().activeMs, 600)
})

test('GB and GBC reserve a full native stereo batch while GBA keeps its frame limit', () => {
  for (const system of ['gb', 'gbc', 'gba']) {
    const limit = system === 'gba' ? 1130 : 4096
    const sampleRate = system === 'gba' ? 65536 : 131072
    const player = {describe: () => ({system, sampleRate, fps: gba.fps}), resetAudio() {}}
    let room = limit - 1
    const submitted = []
    const output = stereoOutput('offline', () => ({lib: {close() {}}, functions: {
      sound_capacity: () => 16384, sound_start: () => 0, sound_close() {},
      sound_device_changed: () => false, sound_room: () => room,
      sound_submit(bytes, length) { submitted.push(length / 4); return 0 }
    }}))
    output.metrics = () => null
    const audio = gameAudio(player, {output})
    audio.pause(false)
    assert.equal(audio.canStep(), false)
    room++
    assert.ok(audio.canStep())
    const frames = system === 'gba' ? [limit] : [2048, 2560, 3072, 2560 - 7, limit]
    for (const count of frames) audio.write(new Int16Array(count * 2))
    assert.throws(() => audio.write(new Int16Array(3)), /stereo/)
    assert.throws(() => audio.write(new Uint16Array(2)), /stereo/)
    assert.throws(() => audio.write(new Int16Array(new SharedArrayBuffer(4))), /stereo/)
    assert.ok(audio.status().running)
    audio.write(new Int16Array((limit + 1) * 2))
    assert.ok(audio.status().failed)
    assert.deepEqual(submitted, frames)
    audio.close()
  }
})

test('audio capacity limits each burst without changing the outstanding game interval', async () => {
  for (const rate of [1, 4]) {
    let space = 3
    const player = {describe: () => gba, step: () => { assert.ok(space > 0); --space }}
    const clock = gameRunner(player, {now: () => 0, canStep: speed => speed === rate && space > 0})
    clock.setSpeed(rate)
    const partial = await clock.advance(150)
    assert.equal(partial.frameNumber, 3)
    assert.deepEqual(await clock.advance(150), partial)
    space = 50
    const complete = await clock.advance(150)
    assert.equal(complete.activeMs, 150)
    assert.equal(complete.frameNumber, Math.floor(.15 * gba.fps * rate))
    assert.ok(Math.abs(complete.gameMs - 150 * rate) < 1e-8)
  }
})
