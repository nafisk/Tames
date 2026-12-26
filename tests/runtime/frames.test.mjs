import {presentToMemory} from '../fixtures/presentation.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {openSync, closeSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {frameDelivery} from '../../src/runtime/frames.mjs'
import {measurements} from '../../src/runtime/metrics.mjs'
import {openRunner, openView} from '../../src/app/controller.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'

const identity = {session: 'one', branch: 'a', geometry: 1}
function picture(n, epoch=1, color=n) {
  return {frameNumber: n, pane: {epoch}, frame: {width: 1, height: 1, aspect: 1, pixels: Uint32Array.of(color)}}
}
function slow() {
  const calls = [], metrics = measurements()
  const queue = frameDelivery({request(name, data) {
    assert.equal(name, 'frame')
    const {session, branch, geometry, sequence} = data
    const ack = Promise.withResolvers()
    calls.push({data, finish: overrides => ack.resolve({session, branch, geometry, sequence, submitted: true, ...overrides})})
    return ack.promise
  }}, metrics)
  return {calls, queue, metrics}
}

test('one held submission, 10,000 updates, new geometry and out-of-order acknowledgments', async () => {
  const {queue, calls, metrics} = slow()
  const old = queue.bind(identity)
  const blocked = queue.offer(old, picture(1))
  const dropped = queue.offer(old, picture(2))
  const now = queue.bind({...identity, geometry: 2})
  assert.equal((await blocked).outcome, 'stale')
  assert.equal((await dropped).outcome, 'stale')
  let latest
  for (let n=3; n<=10002; ++n) {
    const value = picture(n, 2)
    latest = queue.offer(now, value)
    value.frame.pixels.fill(0)
    assert.equal(queue.depth, 2)
  }
  assert.equal((await queue.offer(old, picture(10003))).outcome, 'stale')
  assert.equal((await queue.offer(now, picture(2, 2))).outcome, 'stale')
  assert.equal(calls.length, 1)
  calls[0].finish()
  await Promise.resolve()
  assert.equal(calls[1].data.frame.pixels[0], 10002)
  assert.equal(calls[1].data.force, true)
  calls[1].finish()
  assert.equal((await latest).geometry, 2)
  assert.equal(queue.depth, 0)
  assert.equal(metrics.report().video.peakPending, 1)
  const stale = queue.offer(now, picture(10003, 2))
  calls[2].finish({branch: 'old'})
  await assert.rejects(stale, /Incomplete/)
})

test('first and error pictures survive replacement, incomplete startup cannot release ordinary pictures', async () => {
  const {queue, calls} = slow()
  const id = queue.bind(identity)
  const first = queue.offer(id, picture(1), 'first')
  const ordinary = queue.offer(id, picture(2))
  const error = queue.offer(id, {...picture(2), label: 'Save failed'}, 'error')
  assert.equal((await ordinary).outcome, 'replaced')
  assert.equal((await queue.offer(id, picture(3))).outcome, 'protected')
  calls[0].finish()
  assert.equal((await first).submitted, true)
  assert.equal(calls[1].data.label, 'Save failed')
  calls[1].finish()
  assert.equal((await error).submitted, true)
  const next = queue.bind({...identity, branch: 'changed'})
  const failed = queue.offer(next, picture(1), 'first')
  const wait = queue.offer(next, picture(2))
  calls[2].finish({submitted: false})
  await assert.rejects(failed, /Incomplete/)
  assert.equal((await wait).submitted, false)
  assert.equal(calls.length, 3)
})

test('compare actual pixels, aspect, overlays and geometry before suppressing duplicates', async () => {
  const {queue, calls} = slow()
  let token = queue.bind(identity)
  const submit = async value => {
    const result = queue.offer(token, value)
    calls.at(-1).finish()
    assert.ok((await result).submitted)
  }
  await submit(picture(1))
  assert.equal((await queue.offer(token, picture(2,1,1))).outcome, 'duplicate')
  const wide = picture(3,1,1)
  wide.frame.aspect = 1.5
  await submit(wide)
  await submit({...wide, label: 'Paused'})
  token = queue.bind({...identity, geometry: 2})
  await submit({...wide, label: 'Paused', pane: {epoch: 2}})
  assert.equal(calls.length, 4)
  queue.close()
  assert.equal((await queue.offer(token, picture(5,2))).outcome, 'stale')
})

test('real runner and view exchange only the current picture after a blocked write', async t => {
  const {root, dir} = storageFixture(t)
  // No audio consumer is running in this scripted clock. Isolate video
  // backpressure from the intentionally finite offline stereo recorder.
  const runner = await openRunner({root: dir, rom: keypadRom(), scripted: true, audioSink: 'silent'})
  t.after(() => runner.disconnect())
  const path = join(root, 'screen')
  const fd = openSync(path, 'w')
  const view = await openView({fd, measure: true})
  closeSync(fd)
  t.after(() => view.disconnect())
  const frames = frameDelivery(view)
  frames.bind({...runner.ready, geometry: 1})
  const options = {pane: {epoch: 1, protocol: 'blocks', state: view.ready}, video: 'Blocks', label: 'One'}
  await presentToMemory(runner)
  await runner.request('advance', {}, 40)
  process.kill(view.pid, 'SIGSTOP')
  let waiting
  try {
    waiting = frames.pull(runner, options)
    await runner.request('advance', {}, 300)
    for (let i=0; i<100; ++i) assert.equal((await frames.pull(runner, options)).outcome, 'busy')
    frames.bind({...runner.ready, geometry: 2})
    assert.equal((await waiting).outcome, 'stale')
    assert.ok((await runner.request('status')).status.frameNumber > 10)
  } finally { process.kill(view.pid, 'SIGCONT') }
  const final = await frames.pull(runner, {...options, pane: {...options.pane, epoch: 2}, label: 'Latest'}, 'error')
  assert.equal(final.submitted, true)
  assert.equal(final.geometry, 2)
  assert.equal((await view.close()).code, 0)
  assert.match(readFileSync(path,'utf8'), /Latest/)
  await runner.close()
})

test('a failed first write still submits a queued save error', async () => {
  const {queue, calls} = slow()
  const id = queue.bind(identity)
  const first = queue.offer(id, picture(1), 'first')
  const error = queue.offer(id, {...picture(1), label:'Save failed'}, 'error')
  calls[0].finish({submitted:false})
  await assert.rejects(first, /Incomplete/)
  assert.equal(calls[1].data.label, 'Save failed')
  calls[1].finish()
  assert.equal((await error).submitted, true)
})
