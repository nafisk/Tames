import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {measurePane} from '../../src/terminal/pane.mjs'

test('resize storms cannot publish stale measurements and stale views get only one retry', async () => {
  const start = Promise.withResolvers(), busy = Promise.withResolvers()
  const events = new EventEmitter(), published = [], invalidated = []
  let count = 0, reset = 0, pending = 0, peak = 0, sound = 0
  const view = {async request(action, bytes) {
    if (action === 'recreate') ++reset
    if (action === 'control') {
      peak = Math.max(++pending, peak)
      if (++count === 1) { start.resolve(); await busy.promise }
      pane.observe('\x1b[?11u')
      pane.observe('\x1b[4;500;900t')
      pane.observe('\x1b_Gi=' + bytes.toString().match(/i=(\d+)/)[1] + ';OK\x1b\\')
      --pending
    }
    if (action === 'info') return {
      columns: 80, rows: 24, pixels: {width: 640, height: 384}, protocol: 'kitty'
    }
  }}
  const pane = measurePane({view, events, waitMs: 1, size: () => ({width: 80, height: 24}),
    audio: () => { ++sound; throw Error() }, invalidate: epoch => invalidated.push(epoch),
    report: result => published.push(result)})
  const done = pane.refresh()
  await start.promise
  for (let i = 0; i < 100; ++i) events.emit('SIGWINCH')
  assert.equal(pane.current, undefined)
  busy.resolve()
  const result = await done
  assert.deepEqual(published, [result])
  assert.equal(result.epoch, 101)
  assert.equal(invalidated.length, 101)
  assert.equal(result.protocol, 'blocks')
  assert.match(result.reason, /retry/)
  assert.equal(result.source, 'kitty')
  assert.equal(result.audio.status, 'failed')
  assert.equal(count, 3)
  assert.equal(peak, 1)
  assert.equal(reset, 1)
  assert.equal(sound, 2)
  pane.stop()
  assert.equal(events.listenerCount('SIGCONT') + events.listenerCount('SIGWINCH'), 0)
})

test('resize invalidates at once and only probes the latest size after a stalled ordinary frame',async()=>{
  const events=new EventEmitter(),writer=Promise.withResolvers()
  const invalidated=[],probes=[]
  let width=80
  const view={waitForFrame:()=>writer.promise,async request(kind,args) {
    if (kind==='resize') probes.push(args.width)
    if (kind==='info') return {columns:width,rows:24}
  }}
  const pane=measurePane({view,events,waitMs:1,size:()=>({width,height:24}),
    audio:()=>({status:'untested'}),invalidate:n=>invalidated.push(n)})
  try {
    const done=pane.refresh('resize')
    await Promise.resolve()
    width=100
    events.emit('SIGWINCH')
    assert.deepEqual(invalidated,[1,2])
    assert.deepEqual(probes,[])
    writer.resolve()
    assert.equal((await done).epoch,2)
    assert.deepEqual(probes,[100])
  } finally {pane.stop()}
})
