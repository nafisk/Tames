import {test} from 'node:test'
import assert from 'node:assert/strict'
import {lifecycle} from '../../src/runtime/lifecycle.mjs'
import {gameRunner} from '../../src/runtime/runner.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {inputTimeline} from '../../src/runtime/playback.mjs'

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

import {spawnSync} from 'node:child_process'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {storageFixture} from '../fixtures/storage.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'
import {openRunner} from '../../src/app/controller.mjs'
import {supervise} from '../../src/app/supervisor.mjs'

function terminalCase(f, scenario) {
  const fixture = name => join(import.meta.dirname, '../fixtures', name)
  const result = spawnSync('python3', [fixture('shutdown-pty.py'), process.execPath,
    fixture('supervised.mjs'), f.dir, scenario],
    {encoding: 'utf8', env: f.env, cwd: f.root, timeout: 25000})
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  const state = JSON.parse(result.stdout)
  assert.equal(state.closed, true)
  if (!scenario.endsWith('hangup')) assert.equal(state.raw, false)
  return state
}

for (const scenario of ['detach', 'retry', 'signal', 'term', 'double-term', 'view', 'runner', 'hangup', 'view-hangup']) {
  test('foreground PTY leaves no orphan or duplicate mode changes on ' + scenario, async t => {
    const f = storageFixture(t)
    const state = terminalCase(f, scenario)
    assert.equal(state.saved, scenario !== 'runner')
    if (!scenario.endsWith('hangup')) assert.equal(state.clean, !['runner', 'view'].includes(scenario))
    if (scenario === 'double-term') assert.equal(existsSync(join(f.dir, 'interrupt-final-checkpoint')), false)
    const resumed = await openRunner({root: f.dir, rom: keypadRom(), scripted: true})
    t.after(() => resumed.disconnect())
    assert.equal(resumed.ready.resumed, state.saved)
    // One neutral boot frame plus four frames of active play.
    assert.equal(resumed.ready.status.frameNumber, state.saved ? 5 : 0)
    if (scenario === 'retry') assert.equal(resumed.ready.saves.revision, 1)
    await resumed.close()
  })
}

test('killing the writer during final sync never claims success or loses the previous save', async t => {
  const f = storageFixture(t)
  assert.equal(terminalCase(f, 'detach').saved, true)
  const interrupted = terminalCase(f, 'interrupt')
  assert.equal(interrupted.saved, false)
  assert.equal(interrupted.clean, false)
  assert.equal(existsSync(join(f.dir, 'interrupt-final-checkpoint')), false)
  const next = await openRunner({root: f.dir, rom: keypadRom(), scripted: true})
  t.after(() => next.disconnect())
  assert.equal(next.ready.status.frameNumber, 5)
  assert.equal(next.ready.status.activeMs, 75)
  await next.close()
})

test('a refused detach retains raw input and the session until retry or bounded hangup', async () => {
  const input = new PassThrough(), events = new EventEmitter()
  input.isTTY = true
  input.setRawMode = raw => { input.isRaw = raw }
  const stopped = Promise.withResolvers(), exited = Promise.withResolvers()
  let attempts = 0, stops = 0, received = 0
  const runner = {closed: stopped.promise, async close() {
    if (!attempts++) throw Object.assign(Error(), {type: 'failure', action: 'close'})
    return stopped.promise
  }, disconnect() { stops++; stopped.resolve({code: 1}) }}
  const view = {closed: exited.promise, async close() { exited.resolve({code: 0}); return exited.promise }}
  const owner = supervise({input, events, runner, view, graceMs: 20, onBytes() { received++ }})
  assert.deepEqual(await owner.close(), {closed: false, saved: false, reason: 'storage'})
  assert.equal(input.isRaw, true)
  input.write('x')
  assert.equal(received, 1)
  const retry = owner.close()
  events.emit('SIGHUP', 'SIGHUP')
  events.emit('SIGINT', 'SIGINT')
  assert.equal(await retry, await owner.closed)
  assert.equal((await retry).saved, false)
  assert.equal(stops, 1)
  assert.equal(attempts, 2)
  assert.equal(input.isRaw, false)
  assert.equal(events.listenerCount('SIGINT'), 0)
})
