import {test} from 'node:test'
import assert from 'node:assert/strict'
import {lifecycle} from '../../src/runtime/lifecycle.mjs'
import {gameRunner} from '../../src/runtime/runner.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {inputTimeline} from '../../src/runtime/playback.mjs'
import {candidateSettings} from '../../src/app/graphics-settings.mjs'
import {resolveSettingsV2} from '../../src/data/settings.mjs'
import {candidatePauseMenu} from '../../src/ui/screens/pause.mjs'
import {simulated, testRegistry} from '../fixtures/console.mjs'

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

test('normal-only play ignores speed edges and hides speed settings without changing bindings', async () => {
  for (const speedMode of ['hold', 'toggle']) {
    const input = inputTimeline(simulated, {speedMode})
    const runner = gameRunner({describe:() => simulated, step:() => ({})},
      {input, now:() => 0, onSpeed:assert.fail})
    const life = lifecycle(runner)
    life.event('presented')
    for (const down of [true, false])
      assert.equal(life.key({action:'fastForward', at:1, down, source:'raw'}), 'ignored')
    assert.equal(input.nextChange(), Infinity)
    assert.equal((await runner.advance(100)).frameNumber, 6)
  }

  const {id:system, speeds} = simulated
  const pause = candidatePauseMenu({speeds, legacy:true})
  pause.handle({type:'ui', key:{name:'end'}})
  assert.match(pause.model.description, /normal speed only/)
  const settings = resolveSettingsV2({user:{reducedMotion:true}, game:{volume:30, muted:true}},
    {}, system, testRegistry)
  const report = {...settings, system, errors:[], choices:{
    user:{values:settings.requested}, game:{values:settings.requested}}}
  const page = await candidateSettings({system, registry:testRegistry, pane:{protocol:'blocks'},
    frame:simulated, play:{preferences:() => report}})
  try {
    const rows = Object.fromEntries(page.model.items.map(item => [item.id, item.action]))
    assert.equal(rows.volume, '30%')
    assert.equal(rows.muted, 'On')
    assert.equal(rows.reducedMotion, 'On')
    assert.ok(!('speedMode' in rows || 'muteFastForward' in rows))
    assert.ok(!page.model.aside.pairs.some(([label]) => label === 'Fast-forward'))
    assert.ok(!page.controls().model.items.some(item => item.id === 'fastForward'))
    assert.equal(report.actual.bindings.fastForward, 'space')
  } finally { await page.close() }
})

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
import {openRunner} from '../fixtures/legacy-runner.mjs'
import {supervise} from '../../src/app/supervisor.mjs'

import {Worker} from 'node:worker_threads'
import {gameAudio, stereoOutput} from '../../src/runtime/audio.mjs'
import {checkpointService} from '../../src/runtime/checkpoints.mjs'
import {frameDelivery} from '../../src/runtime/frames.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {loadSound, mgba} from '../fixtures/mgba.mjs'
import {memoryPaint} from '../fixtures/presentation.mjs'
import {fixturePosition} from '../fixtures/records.mjs'
import {audioRom} from '../../tools/checks/audio-fixture.mjs'

test('a stalled redraw and autosave keep taps, stereo and frame timing live across resize',
  {timeout: 15000}, async t => {
    const rom = audioRom(), game = gba.identify(rom), player = mgba.open(rom)
    const gate = new Int32Array(new SharedArrayBuffer(8)), paint = Promise.withResolvers()
    function releaseSave() {
      Atomics.store(gate, 1, 2)
      Atomics.notify(gate, 1)
    }
    let now = 0, audio, saves, token, latest
    t.after(async () => {
      paint.resolve()
      releaseSave()
      audio?.close()
      player.close()
      await saves?.close({abandon: true})
    })
    const {dir} = storageFixture(t)
    saves = await checkpointService(player, {session: 'stall', root: dir, game,
      launch: data => new Worker(new URL('../fixtures/slow-checkpoint.mjs', import.meta.url),
        {workerData: {...data, gate: gate.buffer}})})
    const writes = [], applied = [], autosaves = []
    const delivery = frameDelivery({async request(type, message) {
      writes.push(message)
      await paint.promise
      return memoryPaint(message)
    }})
    const bind = geometry => delivery.bind({session: 'stall', branch: 'play', geometry})
    const input = inputTimeline(gba, {onApplied: edge => applied.push([edge.down, edge.frameNumber])})
    const output = stereoOutput('offline', loadSound)
    audio = gameAudio(player, {output, now: () => now})
    const {fps} = player.describe()
    const runner = gameRunner(player, {now: () => now, input, canStep: audio.canStep,
      onFrame(frame, {frameNumber}) {
        audio.write(frame.samples)
        // Leave four bursts in the recorder to cover its 50 ms prefill.
        if (frameNumber <= 4) return
        const pairs = frame.samples.length / 2
        const {frames, pcm} = output.read(pairs)
        assert.equal(frames, pairs)
        if (!token) return
        assert.ok(pcm.some(sample => sample !== 0))
        latest = delivery.offer(token, {frame, frameNumber, ticket: frameNumber, pane: {epoch: token.geometry}})
        assert.ok(delivery.depth <= 2)
      }})
    const life = lifecycle(runner, {resetAudio: audio.pause})
    await runner.advance(now = 6000)
    life.event('presented')
    async function play(ms) {
      const timing = await runner.advance(now = 6000 + ms)
      assert.equal(timing.activeMs, ms)
      assert.equal(timing.frameNumber, Math.floor(ms * fps / 1000))
      const save = saves.automatic(timing)
      if (save) autosaves.push(save)
      return timing.frameNumber
    }

    for (const ms of [1000, 2000, 3000, 4000, 4999]) await play(ms)
    assert.equal(autosaves.length, 0)
    const stream = audio.status().stream
    await play(5000)
    assert.equal(saves.status().active, 'autosave')
    await Atomics.waitAsync(gate, 0, 0, 5000).value
    assert.equal(Atomics.load(gate, 0), 1)
    token = bind(1)
    const blocked = await play(5020)
    life.event('resize', normal)
    token = bind(2)
    assert.equal((await latest).outcome, 'stale')
    assert.equal(audio.status().stream, stream)
    life.key({action: 'a', down: true, at: now})
    life.key({action: 'a', down: false, at: now + 5})
    await play(5060)
    assert.deepEqual(applied, [[true, blocked + 1], [false, blocked + 2]])
    for (const ms of [6000, 7000, 8000, 9000, 9999]) await play(ms)
    assert.equal(autosaves.length, 1)
    await play(10000)
    assert.equal(saves.status().pending, 'autosave')
    const last = await play(10050)
    assert.equal(autosaves.length, 2)
    assert.equal(audio.status().stream, stream)
    assert.equal(delivery.depth, 2)
    assert.equal(writes.length, 1)

    const blur = saves.automatic(life.event('blur'), true)
    assert.equal((await autosaves[1]).outcome, 'superseded')
    assert.equal(saves.status().nextSave, 15000)
    assert.equal(saves.status().active, 'autosave')
    assert.equal(saves.status().pending, 'autosave')
    assert.equal(audio.status().running, false)
    assert.equal((await runner.advance(now += 6000)).frameNumber, last)
    assert.equal(life.status().activeMs, 10050)
    paint.resolve()
    assert.ok((await latest).submitted)
    assert.deepEqual(writes.map(m => [m.geometry, m.frameNumber]), [[1, blocked], [2, last]])
    assert.equal(delivery.depth, 0)
    releaseSave()
    assert.equal((await autosaves[0]).revision, 1)
    assert.equal((await blur).revision, 2)
    assert.equal(await saves.close(), 0)
    const lock = lockGame(game, dir)
    try {
      const {manifest, payloads} = fixturePosition(lock)
      assert.equal(manifest.activeMs, 10050)
      assert.equal(manifest.frameNumber, last)
      assert.deepEqual(payloads.frame, Buffer.from(writes[1].frame.pixels.buffer))
    } finally { lock.close() }
  })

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
