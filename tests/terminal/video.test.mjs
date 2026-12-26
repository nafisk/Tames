import test from 'node:test'
import assert from 'node:assert/strict'
import {imageBytes, preflight, rendererLimit, submitPicture} from '../../src/terminal/video.mjs'
import {graphicsProbe} from '../../src/terminal/probes.mjs'

const base = Object.freeze({columns: 209, rows: 56, width: 1320, height: 880,
  sourceWidth: 240, sourceHeight: 160, capacity: 8323072, protocol: 'kitty', video: 'Sharp'})
const plan = options => preflight({...base, ...options})

test('both limits bind, including header, uncompressed, full repaint and status allowances', () => {
  const sharp = plan({})
  assert.equal(rendererLimit, 8323072)
  assert.equal(sharp.video, 'Sharp')
  assert.ok(sharp.bytes > 1320*880*4 + 209*56*64)
  for (const field of ['limit','capacity']) {
    assert.equal(plan({[field]: sharp.bytes}).video, 'Sharp')
    assert.equal(plan({[field]: sharp.bytes-1}).video, 'Fast')
    for (const bound of [null, 0, NaN, Infinity, 256])
      assert.equal(plan({[field]: bound}).video, 'Blocks')
  }
  const big = {width: 1920, height: 1280}
  assert.equal(plan(big).video, 'Fast')
  assert.equal(plan({...big, protocol: 'sixel'}).video, 'Blocks')
  assert.equal(plan({protocol: 'sixel', video: 'Fast'}).video, 'Blocks')
  assert.equal(plan({protocol: 'sixel', width: 240, height: 160}).video, 'Sharp')
  assert.equal(plan({...big, video: 'Blocks'}).bytes, 0)
  assert.equal(imageBytes('new', 1, 1), Infinity)
  assert.equal(plan({width: 5, height: 5, capacity: 100000}).video, 'Blocks')
  assert.equal(base.video, 'Sharp')
})

test('Kitty requires success for this probe, and Sixel requires explicit DA1 evidence', () => {
  const p = graphicsProbe()
  const id = p.query.toString().match(/i=(\d+)/)[1]
  p.observe('\x1b_Gi=31337;OK\x1b\\')
  p.observe('\x1b[?4;2c')
  assert.equal(p.result(), 'untested')
  p.observe('\x1b_Gi=' + id + ';ERROR\x1b\\')
  p.observe('\x1b_Gi=' + id + ';OK\x1b\\')
  assert.equal(p.result(), 'unsupported')
  const other = graphicsProbe()
  other.observe('\x1b[?64;1;4;22c')
  assert.equal(other.result(), 'sixel')
})

test('presentation waits for uploads and fails closed on drops, errors, no progress and a stalled writer', async () => {
  const before = {frameCount: 0n, framePending: false, imageUploadsPending: 0, droppedFrames: 0, droppedFrameBytes: 0}
  let attempts = 0
  const renderer = {requestRender() { ++attempts }, async idle() {}}
  const submit = (state, override) => submitPicture({renderer, state, before, failed: () => false, ...override})
  const complete = {...before, frameCount: 1n}
  assert.equal(await submit(() => ({...complete, imageUploadsPending: attempts < 3 ? 1 : 0})), true)
  assert.equal(attempts, 3)
  for (const change of [before, {framePending: true}, {droppedFrames: 1}, {droppedFrameBytes: 4}])
    assert.equal(await submit(() => ({...complete, ...change})), false)
  assert.equal(await submit(() => complete, {failed: () => true}), false)
  const block = Promise.withResolvers()
  renderer.idle = () => block.promise
  const live = submit(() => complete, {timeout: null})
  assert.equal(await submit(() => complete, {timeout: 20}), false)
  const calls = attempts
  block.resolve()
  assert.equal(await live, true)
  await Promise.resolve()
  assert.equal(attempts, calls)
})
