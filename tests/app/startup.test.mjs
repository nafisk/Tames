import test from 'node:test'
import assert from 'node:assert/strict'
import {openSync, closeSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {coldPicture, presentFirst} from '../../src/app/startup.mjs'
import {frameDelivery} from '../../src/runtime/frames.mjs'
import {openRunner, openView} from '../../src/app/controller.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {keypadLog, keypadRom} from '../fixtures/keypad.mjs'
import {simulated} from '../fixtures/console.mjs'
import {presentToMemory} from '../fixtures/presentation.mjs'

const options = {pane: {epoch: 2}, video: 'Blocks'}
function heldView() {
  const start = Promise.withResolvers(), wait = Promise.withResolvers()
  const delivery = frameDelivery({async request(action, data) {
    assert.equal(action, 'frame')
    assert.equal(data.kind, 'first')
    start.resolve(data)
    const override = await wait.promise
    const {session, branch, geometry, sequence, ticket} = data
    return {session, branch, geometry, sequence, ticket, submitted: true, ...override}
  }})
  return {delivery, sent: start.promise, finish: wait.resolve}
}

async function runnerFor(t, root, rest = {}) {
  const runner = await openRunner({root, rom: keypadRom(), scripted: true, audioSink: 'offline', measure: true, ...rest})
  t.after(() => runner.disconnect())
  return runner
}

test('neutral boot discards stereo and initial duplicates, with independent emulated and wall limits', async () => {
  let count = 0, resets = 0, good = 3
  const player = {describe: () => ({fps: 59.73}), resetAudio() { ++resets },
    step(keys) {
      assert.deepEqual(keys, [])
      ++count
      return {pixels: count === 1 ? null : Uint32Array.of(count), width: 1, height: 1,
        duplicate: count !== good, samples: Int16Array.of(1, -1)}
    }}
  const result = await coldPicture(player)
  assert.equal(result.steps, 3)
  assert.equal(result.frame.samples.length, 0)
  good = Infinity
  count = 0
  await assert.rejects(coldPicture(player, {now: () => 0}), {code: 'EPICTURE'})
  assert.equal(count, 119)
  count = 0
  await assert.rejects(coldPicture(player, {now: () => count * 500, timeout: 1000}), {code: 'EPICTURE'})
  assert.equal(count, 2)
  assert.equal(resets, 3)
})

test('restored bytes reach a held view with zero extra steps, no sound and no held speed or keys', async t => {
  const {dir} = storageFixture(t)
  const first = await runnerFor(t, dir)
  await presentToMemory(first)
  await first.request('key', {action:'fastForward', down:true})
  await first.request('key', {action:'a', down:true})
  const saved = await first.request('advance', {}, 50)
  assert.equal(saved.status.speed, 4)
  const old = keypadLog((await first.request('memory')).result)
  await first.close()
  const runner = await runnerFor(t, dir)
  assert.equal(runner.ready.resumed, true)
  await assert.rejects(runner.request('event', {type: 'presented'}), {type: 'failure'})
  const screen = heldView()
  const start = presentFirst(runner, screen.delivery, options)
  const sent = await screen.sent
  assert.deepEqual(sent.frame.pixels, saved.result.frame.pixels)
  assert.equal(sent.frameNumber, saved.status.frameNumber)
  await runner.request('key', {action:'fastForward', down:true}, 1)
  await runner.request('key', {action:'a', down:true}, 2)
  const paused = await runner.request('advance', {}, 5000)
  assert.equal(paused.status.frameNumber, sent.frameNumber)
  assert.equal(paused.status.activeMs, saved.status.activeMs)
  assert.equal(paused.audio.running, false)
  assert.equal(paused.audio.metrics.depth, 0)
  assert.equal((await runner.request('metrics')).result.game.steps, 0)
  screen.finish()
  const release = await start
  assert.ok(release.presented)
  assert.equal(release.status.speed, 1)
  assert.equal(release.status.paused, false)
  const next = await runner.request('advance', {}, 5018)
  assert.equal(next.status.frameNumber, sent.frameNumber + 1)
  assert.equal(next.status.speed, 1)
  assert.deepEqual(keypadLog((await runner.request('memory')).result).samples.slice(old.count), [0])
  await runner.close()
})

for (const scenario of ['timeout', 'stale', 'missing', 'sequence', 'ticket', 'branch', 'resize']) {
  test('first presentation stays paused after ' + scenario, async t => {
    const {dir} = storageFixture(t)
    const runner = await runnerFor(t, dir)
    const screen = heldView()
    const launch = presentFirst(runner, screen.delivery, options, {timeout: scenario === 'timeout' ? 160 : 3000})
    const failed = scenario === 'resize' ? launch : assert.rejects(launch, {code:'EPICTURE'})
    const sent = await screen.sent
    if (scenario === 'resize') {
      screen.delivery.invalidate()
      assert.deepEqual(await failed, {presented:false, stale:true})
    } else {
      if (scenario !== 'timeout') screen.finish(scenario === 'missing' ? {submitted: false} :
        scenario === 'stale' ? {geometry: 1} : {[scenario]: 'wrong'})
      await failed
    }
    screen.finish()
    const status = await runner.request('advance', {}, 500)
    assert.equal(status.status.frameNumber, sent.frameNumber)
    assert.deepEqual(status.status.reasons, ['present'])
    assert.equal(status.status.activeMs, 0)
    assert.equal(status.audio.running, false)
    await runner.close()
    assert.equal(runner.receipt, undefined)
    const retry = await runnerFor(t, dir)
    assert.equal(retry.ready.resumed, false)
    await retry.close()
  })
}

test('real OpenTUI Blocks fallback presents the first valid simulated frame and honors wake', async t => {
  const {root, dir} = storageFixture(t)
  const runner = await runnerFor(t, dir, {system:'simulated', rom:simulated.probe('fixture.sim').rom, resumePaused:true})
  const path = join(root, 'screen')
  const fd = openSync(path, 'w')
  const view = await openView({fd})
  closeSync(fd)
  t.after(() => view.disconnect())
  const result = await presentFirst(runner, frameDelivery(view), {
    pane: {epoch: 1, state: view.ready, protocol: 'blocks', reason: 'Graphics unavailable'}})
  assert.equal(result.picture.video, 'Blocks')
  assert.equal(result.status.frameNumber, 2)
  assert.deepEqual(result.status.reasons, ['wake'])
  const step = await runner.request('advance', {}, 500)
  assert.equal(step.result.stats.steps, 2)
  assert.equal(step.audio.running, false)
  assert.equal(step.result.frame.samples.length, 0)
  assert.equal((await runner.request('key', {action:'jump',down:true})).result, 'consumed')
  assert.equal((await runner.request('advance', {}, 520)).status.frameNumber, 3)
  await view.close()
  assert.match(readFileSync(path, 'utf8'), /Blocks/)
  await assert.rejects(runner.request('key',{action:'detach',down:true}),{code:'EUNSUPPORTED'})
  await assert.rejects(runner.request('event',{type:'detach'}),{code:'EUNSUPPORTED'})
  await assert.rejects(runner.close(),{code:'EUNSUPPORTED'})
  assert.deepEqual((await runner.request('status')).status.reasons,[])
  assert.equal((await runner.request('advance',{},550)).result.stats.serializationAttempts,0)
  assert.equal((await runner.close({leaveWithoutSaving:true})).code,0)
  assert.equal(runner.receipt,undefined)
})
