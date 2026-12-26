import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {dlopen} from 'node:ffi'
import {storageFixture} from '../fixtures/storage.mjs'
import {frameStream} from '../../src/runtime/frame.mjs'
import {openGame} from '../../src/systems/mgba/mgba.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'

test('native frame converter checks pitch, format negotiation, channels, buffer reuse and overflow', t => {
  const {root} = storageFixture(t)
  const binary = join(root, 'check-video')
  execFileSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror',
    '-I' + join(import.meta.dirname, '../../native/mgba'),
    join(import.meta.dirname, '../native/frame-test.c'), '-o', binary])
  execFileSync(binary)
})

test('the bridge waits for real pixels and a restored image is available before another step', () => {
  const {lib, functions} = dlopen(join(import.meta.dirname, '../../.native/bridge.dylib'), {
    gba_frame_status: {arguments: [], return: 'int32'},
    gba_seed_frame: {arguments: ['buffer', 'uint32'], return: 'int32'}
  })
  try {
    const first = openGame(testRom())
    let saved
    try {
      assert.equal(functions.gba_frame_status(), 0)
      assert.equal(functions.gba_seed_frame(Buffer.alloc(2), 2), 0)
      assert.equal(functions.gba_frame_status(), 0)
      first.run(16, 0)
      assert.equal(functions.gba_frame_status(), 1)
      saved = first.checkpoint()
    } finally { first.close() }
    const second = openGame(testRom(), saved)
    try {
      assert.equal(functions.gba_frame_status(), 2)
      const picture = second.pixels.slice()
      second.pixels.fill(0)
      second.run(0, 0)
      assert.deepEqual(second.pixels, picture)
      second.reset()
      assert.equal(functions.gba_frame_status(), 0)
    } finally { second.close() }
  } finally { lib.close() }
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
