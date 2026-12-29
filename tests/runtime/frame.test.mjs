import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {syncBuiltinESMExports} from 'node:module'
import {storageFixture} from '../fixtures/storage.mjs'
import {frameStream} from '../../src/runtime/frame.mjs'
import {adapterFor} from '../../src/systems/adapter.mjs'
import {simulated, testRegistry} from '../fixtures/console.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'

test('native frame converter checks pitch, format negotiation, channels, buffer reuse and overflow', t => {
  const {root} = storageFixture(t)
  const binary = join(root, 'check-video')
  execFileSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror',
    '-I' + join(import.meta.dirname, '../../native/mgba'),
    join(import.meta.dirname, '../native/frame-test.c'), '-o', binary])
  execFileSync(binary)
})

test('the bridge waits for real pixels and a restored image is available before another step', async t => {
  // The loader stages a private image for each open. Observe that exact
  // handle, since opening the build output would inspect a different core.
  const open = t.mock.method(process.getBuiltinModule('node:ffi'), 'dlopen')
  syncBuiltinESMExports()
  try {
    const {openGame} = await import('../fixtures/mgba.mjs')
    const first = openGame(testRom())
    let saved
    try {
      const {functions} = open.mock.calls.at(-1).result
      assert.equal(functions.gba_frame_status(), 0)
      assert.equal(functions.gba_seed_frame(Buffer.alloc(2), 2), 0)
      assert.equal(functions.gba_frame_status(), 0)
      first.run(16, 0)
      assert.equal(functions.gba_frame_status(), 1)
      saved = first.checkpoint()
    } finally { first.close() }
    const second = openGame(testRom(), saved)
    try {
      const {functions} = open.mock.calls.at(-1).result
      assert.equal(functions.gba_frame_status(), 2)
      const picture = second.pixels.slice()
      second.pixels.fill(0)
      second.run(0, 0)
      assert.deepEqual(second.pixels, picture)
      second.reset()
      assert.equal(functions.gba_frame_status(), 0)
    } finally { second.close() }
  } finally {
    open.mock.restore()
    syncBuiltinESMExports()
  }
})

test('repeats keep owned rows, invalidate aspect changes and wait on a different shape', () => {
  const stream = frameStream()
  const shape = {width: 2, height: 2, aspect: 1}
  const repeat = () => stream.push({...shape, pixels: null})
  assert.equal(repeat().pixels, null)
  const pixels = Uint32Array.of(1, 2, 999, 3, 4)
  const first = stream.push({...shape, stride: 3, pixels})
  assert.equal(first.geometryChanged, true)
  pixels.fill(0)
  const expected = Uint32Array.of(0xff000001, 0xff000002, 0xff000003, 0xff000004)
  assert.deepEqual(first.pixels, expected)
  first.pixels.fill(0)
  assert.deepEqual(repeat().pixels, expected)
  assert.equal(repeat().geometryChanged, false)
  shape.aspect = 4 / 3
  assert.equal(repeat().geometryChanged, true)
  assert.equal(repeat().duplicate, true)
  assert.throws(() => stream.push({...shape, stride: 1, pixels}), /stride/)
  assert.throws(() => stream.push({...shape, stride: Number.MAX_SAFE_INTEGER, pixels}), /stride/)
  assert.throws(() => stream.push({...shape, width: Infinity, pixels}), /geometry/)
  assert.deepEqual(repeat().pixels, expected)
  shape.width = 3
  assert.equal(repeat().pixels, null)
  assert.equal(stream.push({...shape, pixels: new Uint32Array(6)}).pixels.length, 6)
  stream.reset()
  assert.equal(repeat().pixels, null)
})

test('a declared step owns packed rows and stereo, and rejects mixed modes and invalid repeats', t => {
  const mode = {width:2, height:2, aspect:4/3, fps:50, sampleRate:48000, channels:2}
  const alternate = {...mode, fps:60, sampleRate:32000}
  const pixels = Uint32Array.of(1, 2, 999, 3, 4), samples = Int16Array.of(1, -1)
  let next
  const adapter = adapterFor(simulated, {modes:[mode, alternate], open: () => ({
    describe: () => ({...mode, build:testRegistry.resolve(simulated.id).defaultBuild,
      memory:'none', clock:false, maxStateBytes:0}),
    step: () => next, close() {}, reset() {}, resetAudio() {}
  })})
  const player = adapter.open()
  t.after(player.close)
  function step(change) {
    next = {...mode, pixels, pitch:12, samples, duplicate:false, ...change}
    return player.step()
  }
  assert.equal(step({pixels:null}).pixels, null)
  for (const bad of [{pitch:10}, {pitch:4}, {pitch:12,stride:2}, {pitch:262145*4},
    {pixels:pixels.subarray(0,4)}, {pixels:new Uint32Array(new SharedArrayBuffer(20))},
    {format:'rgb565'}, {fps:50.01}, {fps:undefined}, {channels:1}, {sampleRate:32000},
    {aspect:1}, {samples:new Int16Array(3)}, {samples:new Int16Array(65536)}])
    assert.throws(() => step(bad))
  assert.throws(() => step({duplicate:true}), {code:'EFIRSTREPEAT'})
  const packed = step()
  assert.equal(packed.pitch, undefined)
  assert.deepEqual(step({duplicate:true}).pixels, packed.pixels)
  assert.throws(() => step({...alternate,duplicate:true}), {code:'EFIRSTREPEAT'})
  pixels.fill(0)
  samples.fill(0)
  assert.deepEqual(packed.pixels, Uint32Array.of(0xff000001,0xff000002,0xff000003,0xff000004))
  assert.deepEqual(packed.samples, Int16Array.of(1,-1))
  player.reset()
  assert.throws(() => step({duplicate:true}), {code:'EFIRSTREPEAT'})

  const stream = frameStream()
  const repeat = {...mode, duplicate:true, pixels:null}
  assert.throws(() => stream.push(repeat), {code:'EFIRSTREPEAT'})
  stream.push(packed)
  assert.throws(() => stream.push({...repeat, ...alternate}), {code:'EFIRSTREPEAT'})
  assert.deepEqual(stream.push(repeat).pixels, packed.pixels)
})
