import {memoryPaint, presentToMemory} from '../fixtures/presentation.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {openSync, closeSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {serialize, deserialize} from 'node:v8'
import {frameStream} from '../../src/runtime/frame.mjs'
import {viewport} from '../../src/terminal/geometry.mjs'
import {frameDelivery, frameTimer} from '../../src/runtime/frames.mjs'
import {measurements} from '../../src/runtime/metrics.mjs'
import {openRunner} from '../fixtures/legacy-runner.mjs'
import {openView} from '../../src/app/controller.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'

const identity = {session: 'one', branch: 'a', geometry: 1}
function picture(n, epoch=1, color=n) {
  return {ticket: n, frameNumber: n, pane: {epoch}, frame: {width: 1, height: 1, aspect: 1, pixels: Uint32Array.of(color)}}
}
function slow() {
  const calls = [], metrics = measurements()
  const queue = frameDelivery({request(name, data) {
    assert.equal(name, 'frame')
    const ack = Promise.withResolvers()
    calls.push({data, finish: overrides => ack.resolve({...memoryPaint(data), ...overrides})})
    return ack.promise
  }}, metrics)
  return {calls, queue, metrics}
}

function clock(t, draw) {
  t.mock.timers.enable({apis:['setTimeout']})
  let now = 0
  const calls = []
  const timer = frameTimer(() => {
    calls.push(now)
    return draw()
  }, assert.fail, () => now)
  async function advance(ms) {
    now += ms
    t.mock.timers.tick(ms)
    await Promise.resolve()
  }
  return {timer, calls, advance}
}

test('graphics follow fractional core deadlines, busy uploads and Blocks run at 30 Hz', async t => {
  const fps = 16777216 / 280896
  const frame = {protocol:'kitty', fps}
  const {timer, calls, advance} = clock(t, () => frame)
  timer.start()
  await advance(0)
  for (let i = 1; i <= 120; ++i) {
    const due = Math.ceil(i * 1000 / fps)
    await advance(due - calls.at(-1) - 1)
    assert.equal(calls.length, i)
    await advance(1)
    assert.equal(calls.at(-1), due)
  }
  frame.outcome = 'busy'
  await advance(17)
  frame.protocol = 'blocks'
  frame.outcome = 'submitted'
  await advance(32)
  assert.equal(calls.length, 122)
  await advance(2)
  frame.protocol = 'sixel'
  await advance(31)
  assert.equal(calls.length, 123)
  await advance(2)
  await advance(17)
  assert.equal(calls.length, 125)
  timer.stop()
  await advance(1000)
  assert.equal(calls.length, 125)
})

test('a held draw, late timer and a stopped session never replay missed pictures', async t => {
  const frame = {protocol:'kitty', fps:60}
  const held = Promise.withResolvers(), final = Promise.withResolvers()
  let next = held.promise
  const {timer, calls, advance} = clock(t, () => next)
  timer.start()
  await advance(240)
  assert.deepEqual(calls, [0])
  next = frame
  held.resolve(frame)
  await advance(0)
  await advance(10)
  assert.deepEqual(calls, [0, 250])
  await advance(1015)
  await advance(16)
  assert.deepEqual(calls, [0, 250, 1265])
  next = final.promise
  await advance(1)
  timer.stop()
  final.resolve(frame)
  await advance(0)
  await advance(500)
  assert.deepEqual(calls, [0, 250, 1265, 1282])
})

const busy = {submitted:false, outcome:'busy', skipped:true, accepts:false, protocol:'kitty', video:'Sharp'}
test('a busy ordinary upload keeps the last confirmed picture and counts the miss only in the view', async () => {
  const {queue, calls, metrics} = slow()
  const id = queue.bind(identity)
  const first = queue.offer(id, picture(1))
  calls[0].finish()
  const confirmed = await first
  const pending = queue.offer(id, picture(2))
  calls[1].finish(busy)
  const miss = await pending
  assert.equal(miss.outcome, 'busy')
  assert.equal(queue.isCurrentPicture(miss), false)
  assert.ok(queue.isCurrentPicture(confirmed))
  assert.equal(metrics.report().video.skipped, 0)
  assert.equal((await queue.offer(id, picture(3,1,1))).outcome, 'duplicate')
  const retry = queue.offer(id, picture(4,1,2))
  calls[2].finish()
  assert.ok((await retry).submitted)
})

test('busy cannot excuse protected pictures or malformed replies', async () => {
  const {queue, calls} = slow()
  for (const invalid of [{kind:'first'}, {kind:'error'}, {sequence:0}, {ticket:0}, {geometry:2},
    {branch:'other'}, {epoch:2}, {columns:81}, {tiny:true}, {failed:true}, {accepts:true},
    {submitted:true}, {skipped:false}, {protocol:undefined}, {video:undefined}]) {
    const id = queue.bind(identity)
    const data = picture(1)
    data.pane.state = {columns:80, rows:24}
    const pending = queue.offer(id, data, invalid.kind)
    calls.at(-1).finish({...busy,...invalid})
    await assert.rejects(pending, /Incomplete/)
  }
})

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
  await submit({...wide, label: 'Paused', shortLabel: 'Hold'})
  token = queue.bind({...identity, geometry: 2})
  await submit({...wide, label: 'Paused', pane: {epoch: 2}})
  assert.equal(calls.length, 5)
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

test('malformed pictures cannot advance the queue or reach a preview observer', async () => {
  const {queue, calls} = slow()
  const id = queue.bind(identity)
  const good = picture(1)
  for (const invalid of [{width:2}, {width:-1,height:-1}, {aspect:NaN}, {aspect:0},
    {stride:2}, {pixels:new Uint32Array(new SharedArrayBuffer(4))}]) {
    const frame = {...good.frame,...invalid}
    assert.equal((await queue.offer(id,{...good,frame,frameNumber:99})).submitted,false)
    const runner = {ready:identity, request:async () => ({...identity,action:'picture',type:'result',result:frame})}
    await assert.rejects(queue.pull(runner,{pane:good.pane,observe:assert.fail}), /Invalid runner picture/)
  }
  const pending = queue.offer(id,good)
  assert.equal(calls.length,1)
  calls[0].finish()
  assert.ok((await pending).submitted)
})

test('padded adapter rows, aspect-only repeats and restored pictures cross real view IPC', async t => {
  const {root} = storageFixture(t)
  const fd = openSync(join(root,'frames'),'w')
  const view = await openView({fd})
  closeSync(fd)
  t.after(() => view.disconnect())
  const stream = frameStream(), queue = frameDelivery(view)
  const token = queue.bind(identity)
  const pane = {epoch:1, protocol:'blocks', state:view.ready}
  let n = 0
  async function send(frame, kind) {
    const result = await queue.offer(token,{ticket:++n, frameNumber:n, pane, frame, video:'Blocks'},kind)
    assert.ok(result.submitted)
    const box = viewport(view.ready.columns,view.ready.rows,undefined,'Fit',false,frame)
    assert.deepEqual([result.box.width,result.box.height],[box.width,box.height])
  }
  for (const [width,height] of [[240,160],[160,144],[320,240]]) {
    const shape = {width,height,aspect:width/height}
    assert.equal(stream.push({...shape,pixels:null}).pixels,null)
    const stride = width+3, raw = new Uint32Array(stride*height).fill(0xdeadbeef)
    for (let y=0;y<height;y++) raw.fill(y+1,y*stride,y*stride+width)
    const frame = stream.push({...shape,stride,pixels:raw})
    raw.fill(0)
    assert.equal(frame.pixels.length,width*height)
    for (let y=0;y<height;y++) assert.equal(frame.pixels[y*width+width-1],0xff000001+y)
    await send(frame)
    const repeat = stream.push({...shape,pixels:null})
    assert.equal((await queue.offer(token,{ticket:++n,frameNumber:n,pane,frame:repeat,video:'Blocks'})).outcome,'duplicate')
    const wide = stream.push({...shape,pixels:null,aspect:16/9})
    assert.ok(wide.duplicate && wide.geometryChanged)
    await send(wide)
    // Capture the simulated picture in memory, without enabling a save format for a new system.
    const saved = serialize(wide)
    wide.pixels.fill(0)
    stream.reset()
    const restored = stream.push(deserialize(saved))
    assert.deepEqual(restored.pixels,frame.pixels)
    assert.equal(restored.aspect,16/9)
    await send(restored,'first')
  }
  assert.equal((await view.close()).code,0)
})
