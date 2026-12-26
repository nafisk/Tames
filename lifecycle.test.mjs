import {test} from 'node:test'
import assert from 'node:assert/strict'
import {lifecycle} from './host/lifecycle.mjs'
import {gameRunner} from './host/runner.mjs'
import {gba} from './host/profile.mjs'
import {inputTimeline} from './playback.mjs'

const tiny = {columns: 11, rows: 12}, normal = {columns: 12, rows: 5}

function session(speedMode, resumePaused = false) {
  const frames = [], muted = []
  let at = 0
  const now = () => at
  const runner = gameRunner({describe: () => gba, step: keys => frames.push(keys)}, {
    now, input: inputTimeline(gba, {speedMode})})
  const {event, key, status} = lifecycle(runner, {resumePaused, resetAudio: flag => muted.push(flag)})
  const send = (action, down = true, repeated = false) => key({action, at, down, repeated})
  const tick = (ms = 20) => runner.advance(at += ms)
  return {event, send, status, tick, frames, muted}
}

for (const mode of ['hold', 'toggle']) {
  for (const order of [['focus', 'back', 'resize', 'resolved'], ['resolved', 'resize', 'back', 'focus'],
    ['back', 'focus', 'resolved', 'resize']]) {
    test(mode + ' stays silent through overlapping pauses ending in ' + order.at(-1), async () => {
      const {event, send, status, tick, frames, muted} = session(mode)
      await tick()
      assert.equal(frames.length, 0)
      event('presented')
      send('a')
      send('fastForward')
      assert.equal((await tick()).speed, 4)
      const count = frames.length
      send('menu')
      event('blur')
      event('resize', tiny)
      event('saveFailed')
      assert.equal(status().speed, 1)
      for (const reason of order) {
        assert.equal(send('a'), 'paused')
        event(reason, normal)
        await tick(400)
        assert.equal(frames.length, count)
        assert.equal(muted.at(-1), true)
        assert.equal(status().activeMs, 20)
      }
      assert.deepEqual(status().reasons, ['wake'])
      assert.equal(send('a', false), 'paused')
      assert.equal(send('fastForward', true, true), 'paused')
      assert.equal(send('a'), 'consumed')
      await tick()
      assert.equal(muted.at(-1), false)
      assert.deepEqual(frames.at(-1), [])
      assert.equal(status().speed, 1)
    })
  }

  test(mode + ' clears pressed and queued keys on resize, restore, switch and detach', async () => {
    const {event, send, status, tick, frames} = session(mode)
    event('presented')
    for (const [stop, resume] of [['resize'], ['restore', 'restored'], ['switch', 'cancelSwitch'],
      ['detach', 'cancelDetach']]) {
      send('l')
      send('fastForward')
      assert.equal((await tick()).speed, 4)
      send('b')
      send('b', false)
      event(stop, normal)
      assert.equal(status().speed, 1)
      if (resume) {
        const count = frames.length
        event('menu')
        event('resume')
        await tick()
        assert.equal(frames.length, count)
        event(resume)
      }
      assert.equal(status().paused, false)
      send('fastForward', true, true)
      assert.equal((await tick()).speed, 1)
      assert.deepEqual(frames.at(-1), [])
    }
  })
}

test('Resume must be deliberate and cannot satisfy wake during another pause', async () => {
  const {event, send, status, tick, frames} = session('hold', true)
  send('menu')
  event('resume')
  event('presented')
  event('resize', {columns: 24, rows: 4})
  send('menu')
  event('resume')
  event('resize', normal)
  send('menu')
  event('back')
  assert.deepEqual(status().reasons, ['wake'])
  send('menu')
  event('resume', {repeated: true})
  await tick()
  assert.equal(frames.length, 0)
  assert.deepEqual(status().reasons, ['wake', 'menu'])
  event('resume')
  await tick()
  assert.equal(frames.length, 1)
  assert.throws(() => event('resize', {rows: -1}), /size/)
})

test('detach during wake does not advance even when a different operation completes', async () => {
  const {event, send, status, tick, frames} = session('hold', true)
  event('presented')
  assert.equal(send('detach'), 'detach')
  event('saveFailed')
  event('resolved')
  event('focus')
  send('a')
  await tick()
  assert.equal(frames.length, 0)
  assert.deepEqual(status().reasons, ['wake', 'shutdown'])
})

test('a fresh tap after wake survives one delayed IPC batch with different clock origins', async () => {
  const frames = []
  let now = 90
  const input = inputTimeline(gba, {controllerOrigin: 0, runnerOrigin: 1000})
  const runner = gameRunner({describe: () => gba, step: held => frames.push(held)},
    {input, now: () => now})
  const session = lifecycle(runner, {resumePaused: true})
  session.event('presented')
  now = 110
  assert.equal(session.key({at: 1100, action: 'a', down: true}), 'consumed')
  assert.equal(session.key({at: 1099, action: 'l', down: true}), 'ignored')
  session.key({at: 1101, action: 'b', down: true})
  session.key({at: 1106, action: 'b', down: false})
  await runner.advance(150)
  assert.deepEqual(frames, [['b'], []])
})

test('late pre-presentation or pre-recovery keys cannot wake, detach or open a menu', async () => {
  let now = 0
  const input = inputTimeline(gba, {controllerOrigin: 1000, runnerOrigin: 6000})
  const runner = gameRunner({describe: () => gba, step: () => assert.fail('unexpected step')},
    {input, now: () => now})
  const session = lifecycle(runner, {resumePaused: true})
  for (const reason of ['presented', 'resolved']) {
    if (reason === 'resolved') {
      session.event('blur')
      session.event('saveFailed')
      session.event('focus')
    }
    now += 20
    session.event(reason)
    for (const action of ['a', 'menu', 'detach'])
      assert.equal(session.key({at: 5000 + now - 10, action, down: true}), 'ignored')
    assert.deepEqual(session.status().reasons, ['wake'])
    now += 5
    assert.equal(session.key({at: 5000 + now, action: 'fastForward', down: true}), 'consumed')
    await runner.advance(now += 5)
    assert.equal(session.status().speed, 1)
    assert.equal(session.status().frameNumber, 0)
  }
})
