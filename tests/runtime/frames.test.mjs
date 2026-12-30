import {memoryPaint, presentToMemory} from '../fixtures/presentation.mjs'
import test, {mock} from 'node:test'
import {fork} from 'node:child_process'
import {EventEmitter, once} from 'node:events'
import {simulated, testRegistry} from '../fixtures/console.mjs'
import {adapterFor} from '../../src/systems/adapter.mjs'
import {playSession} from '../../src/app/routes.mjs'
import {resolveSettings} from '../../src/data/settings.mjs'
import assert from 'node:assert/strict'
import {openSync, closeSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {serialize, deserialize} from 'node:v8'
import {frameStream} from '../../src/runtime/frame.mjs'
import {viewport} from '../../src/terminal/geometry.mjs'
import {frameDelivery, frameTimer} from '../../src/runtime/frames.mjs'
import {measurements} from '../../src/runtime/metrics.mjs'
import {openRunner} from '../fixtures/legacy-runner.mjs'
import {openView, runnerFactory} from '../../src/app/controller.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'
import {nesRom} from '../fixtures/cartridges.mjs'
import {nes} from '../../src/systems/nes.mjs'
import {gameRunner} from '../../src/runtime/runner.mjs'
import {inputTimeline} from '../../src/runtime/playback.mjs'
import {lifecycle} from '../../src/runtime/lifecycle.mjs'
import {checkpointService} from '../../src/runtime/checkpoints.mjs'
import {presentFirst} from '../../src/app/startup.mjs'
import {nesMarker, nesProgress, reference, verifyPlayer} from '../../tools/checks/timing.mjs'

const changed = {width:2, height:2, aspect:16/9, fps:50, sampleRate:48000, channels:2}

// Run the real child dispatch with a scripted driver. Observe the audio
// call before T220's device policy, without loading any sound library.
if (process.send && process.argv[2] === 'runner') {
  const audio = await import('../../src/runtime/audio.mjs')
  let written, step = 0
  mock.module('../../src/runtime/audio.mjs', {exports:{...audio, gameAudio(...args) {
    return {...audio.gameAudio(...args), write(samples, rates) { written = {samples, rates} }}
  }}})
  const {runChild} = await import('../../src/runtime/child.mjs')
  const driver = adapterFor(simulated, {modes:[simulated, changed], open: () => ({
    describe: () => ({...(step < 2 ? simulated : changed), memory:'none', clock:false, maxStateBytes:0,
      build:testRegistry.resolve(simulated.id).defaultBuild}),
    step() {
      const {width,height,aspect,fps,sampleRate,channels} = ++step === 1 ? simulated : changed
      return {width,height,aspect,fps,sampleRate,channels,duplicate:false,
        pixels:new Uint32Array(width*height).fill(step), samples:Int16Array.of(step,-step)}
    },
    close() {}, resetAudio() {}, reset() {}
  })})
  runChild(testRegistry, () => driver, assert.fail, () => written)
  await once(process,'disconnect')
  process.exit()
}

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

// Only the three marker rows are needed from the WIN03 cartridge.
function nromPicture(count, pad) {
  const pixels = new Uint32Array(256*240)
  for (const [y, byte] of [[80,pad], [120,count], [160,count >> 8]]) {
    for (let i=0; i<8; i++) pixels[y*256+40+i*24] = byte & (1 << i) ? 0xfffcfcfc : 0xff0055bb
  }
  return {...nes.modes[0], pixels}
}

test('NTSC NES timing and WIN03 input and frame markers are independent of core reports', () => {
  const {build, fps} = reference('nes')
  assert.ok(Math.abs(fps-60.098814)<1e-6)
  const info = {...nes, system:'nes', build, clock:false}
  verifyPlayer(info, 'nes')
  assert.throws(() => verifyPlayer({...info, fps:60}, 'nes'))
  const frame = nromPicture(0x93b4, 0x21)
  assert.deepEqual(nesMarker(frame), {count:0x93b4, pad:0x21})
  const observe = nesProgress()
  observe({result:nromPicture(65535,0), status:{frameNumber:65539}})
  observe({result:nromPicture(3,0), status:{frameNumber:65543}})
  assert.throws(() => observe({result:nromPicture(3,0), status:{frameNumber:65544}}))
  frame.pixels[120*256+40] = 0
  assert.throws(() => nesMarker(frame), /blue or white/)
})

test('NTSC NES keeps input, pacing and save receipts live behind a slow view', async t => {
  const {queue, calls, metrics} = slow()
  const {fps, build} = reference('nes')
  const game = nes.identify(nesRom())
  const start = 1800000000000
  t.mock.timers.enable({apis:['Date'], now:start})
  let now = 0, steps = 0, ticket = 0, frame = nromPicture(0,0)
  const pressed = []
  const player = {
    describe: () => ({...nes, snapshots:true, build}),
    step(keys) {
      ++steps
      if (keys.includes('a')) pressed.push(steps)
      return {samples:[]}
    },
    capture: () => ({game, build, width:256, height:240, format:'xrgb8888-le', cartridge:'none',
      clock:'none', payloads:{state:Buffer.alloc(25272), frame:Buffer.from(frame.pixels.buffer)}})
  }
  const runner = gameRunner(player, {now:() => now, input:inputTimeline(nes), metrics, yieldStep:() => {}})
  const life = lifecycle(runner)
  const source = {ready:identity, request(action, data) {
    if (action === 'picture') return {...identity, action, type:'result', sequence:++ticket,
      result:frame, status:life.status()}
    assert.equal(action, 'event')
    assert.ok(queue.isCurrentPicture(data.receipt))
    return {status:life.event(data.type)}
  }}
  const options = {pane:{epoch:1}}
  const first = presentFirst(source, queue, options)
  async function advance(ms) {
    now += ms
    t.mock.timers.tick(ms)
    const status = await runner.advance()
    frame = nromPicture(steps,0)
    return status
  }
  assert.equal((await advance(500)).paused, true)
  assert.equal(steps, 0)
  assert.equal(life.key({action:'a', down:true, at:now}), 'paused')
  calls[0].finish()
  assert.equal((await first).status.paused, false)

  // Hold the storage reply independently of the ordinary picture.
  const worker = new EventEmitter()
  let job
  worker.postMessage = message => {
    if (message.op === 'release') worker.emit('exit',0)
    else job = message
  }
  const saves = await checkpointService(player, {game, session:identity.session, metrics,
    lookup:() => nes.save, launch({identity, session}) {
      queueMicrotask(() => worker.emit('message', {ready:true, identity, status:{session, branch:1, revision:0}}))
      return worker
    }})
  options.observe = nesProgress()
  await advance(1000)
  const held = queue.pull(source,options)
  async function blocked(speed, seconds) {
    const state = await advance(1000)
    assert.equal(state.speed, speed)
    assert.equal(state.frameNumber, steps)
    assert.equal(steps, Math.floor(seconds*fps))
    assert.equal((await queue.pull(source,options)).outcome, 'busy')
    assert.equal(queue.depth, 1)
    assert.equal(calls.length, 2)
    return state
  }
  for (let second=2; second<=60; second++) await blocked(1,second)
  life.key({action:'fastForward', down:true, at:now})
  life.key({action:'a', down:true, at:now})
  life.key({action:'a', down:false, at:now+1})
  const saving = saves.save('manual',await blocked(4,64))
  assert.deepEqual(pressed, [3606])
  life.key({action:'fastForward', down:false, at:now})
  await blocked(1,65)
  assert.equal(saves.status().active, 'manual')
  const {snapshot, session, branch, sequence} = job.request
  assert.deepEqual([snapshot.frameNumber,snapshot.activeMs,snapshot.capturedAt], [3846,61000,start+61500])
  const status = {session, branch, sequence, revision:1}
  worker.emit('message', {id:job.id, status, result:{...status, outcome:'committed'}})
  assert.equal((await saving).outcome, 'committed')
  assert.equal(metrics.report().saves.committed.count, 1)
  await saves.close()
  calls[1].finish()
  assert.ok((await held).submitted)
  const latest = queue.pull(source,options)
  await Promise.resolve()
  calls[2].finish()
  assert.ok((await latest).submitted)
  assert.deepEqual(calls.map(({data}) => nesMarker(data.frame).count), [0,60,3906])
  assert.equal(metrics.report().game.steps, 3906)
  assert.equal(queue.depth, 0)
})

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
  for (const invalid of [{pitch:5}, {fps:NaN}, {format:'rgb565'}, {width:2}, {width:-1,height:-1}, {aspect:NaN}, {aspect:0},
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
    const savedFrame = deserialize(saved)
    assert.throws(() => stream.push(savedFrame), /repeat/)
    const restored = stream.push({...savedFrame, duplicate:false})
    assert.deepEqual(restored.pixels,frame.pixels)
    assert.equal(restored.aspect,16/9)
    await send(restored,'first')
  }
  assert.equal((await view.close()).code,0)
})

test('a delayed view drops the old mode while the child changes pacing and both outputs together', async t => {
  const {dir} = storageFixture(t)
  const open = runnerFactory(testRegistry, (args, options) => fork(new URL(import.meta.url), args,
    {...options, execArgv:[...options.execArgv, '--experimental-test-module-mocks']}))
  const runner = await open({system:simulated.id, rom:simulated.probe('fixture.sim').rom,
    root:dir, scripted:true, audioSink:'silent'})
  t.after(() => runner.disconnect())
  const first = await presentToMemory(runner)
  assert.equal(first.picture.fps, simulated.fps)
  const {queue, calls} = slow()
  const token = queue.bind({...runner.ready, geometry:1})
  const pane = {epoch:1, source:'kitty'}
  const old = await runner.request('picture',{geometry:1})
  const offer = reply => queue.offer(token, {pane, ticket:reply.sequence,
    frameNumber:reply.status.frameNumber, frame:reply.result})
  const held = offer(old), pending = offer(old)
  const advance = await runner.request('advance',{}, 18)
  assert.equal(advance.status.frameNumber, 2)
  assert.equal(advance.status.nextSample, 1000 / 60 + 20)
  const current = await runner.request('picture',{geometry:1})
  const {fps, sampleRate, channels, modeEpoch} = current.result
  assert.deepEqual({fps,sampleRate,channels}, {fps:50,sampleRate:48000,channels:2})
  assert.equal(modeEpoch, old.result.modeEpoch + 1)
  assert.deepEqual(advance.result.stats, {rates:{fps,sampleRate,channels},samples:Int16Array.of(2,-2)})
  const replaced = offer(current)
  assert.equal((await held).outcome, 'stale')
  assert.equal((await pending).outcome, 'stale')
  const later = await runner.request('advance',{}, 76.5)
  assert.equal(later.status.frameNumber, 4)
  assert.ok(Math.abs(later.status.nextSample - (1000 / 60 + 60)) < 1e-8)
  const latest = offer(await runner.request('picture',{geometry:1}))
  assert.equal((await replaced).outcome, 'replaced')
  assert.equal((await offer({...old,status:{frameNumber:99}})).outcome, 'stale')
  calls[0].finish()
  await Promise.resolve()
  assert.equal(calls[1].data.deliveryEpoch, calls[0].data.deliveryEpoch + 1)
  assert.equal(calls[1].data.frame.pixels[0], 0xff000004)
  assert.equal(calls[1].data.force, true)
  calls[1].finish()
  assert.ok(queue.isCurrentPicture(await latest))

  const delivery = frameDelivery({request: async (_,data) => memoryPaint(data)})
  delivery.bind({...runner.ready,geometry:1})
  const play = playSession({runner, delivery, first, settings:resolveSettings({})}, {pane})
  assert.equal((await play.draw()).fps, 50)
  const repeat = await play.draw()
  assert.equal(repeat.outcome, 'duplicate')
  assert.equal(repeat.fps, 50)
  assert.equal((await runner.close({leaveWithoutSaving:true})).code, 0)
})

test('Integer falls back to the same Fit aspect and remains requested for a larger pane', () => {
  const frame = {width:160, height:144, aspect:20/9}
  const preference = 'Integer', pixels = {width:800,height:480}
  const fit = viewport(80,24,pixels,'Fit',false,frame)
  const blocks = viewport(80,24,pixels,preference,false,frame,false)
  assert.equal(blocks.layout, 'Fit')
  assert.match(blocks.reason, /Fit.*Integer/)
  assert.deepEqual([blocks.width,blocks.height], [fit.width,fit.height])
  assert.equal(viewport(80,24,pixels,preference,false,frame).layout, 'Integer')
})
