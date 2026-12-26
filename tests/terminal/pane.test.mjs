import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {execFileSync} from 'node:child_process'
import {storageFixture} from '../fixtures/storage.mjs'
import {inspectAudio} from '../../src/app/probe.mjs'
import {measurePane} from '../../src/terminal/pane.mjs'
import {openMeasuredTerminal} from '../../src/terminal/session.mjs'
import {launchPreview} from '../../src/diagnostics/preview.mjs'
import {playback} from '../../src/runtime/playback.mjs'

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

function importTrace(t) {
  const {root, env, snapshot} = storageFixture(t)
  // Fresh graphs keep module caching in one path from hiding edges in the other.
  function trace(...entries) {
    const source = new URL('../../src/', import.meta.url).href
    return JSON.parse(execFileSync(process.execPath, ['--experimental-ffi', '--input-type=module', '-e', `
      import {registerHooks} from 'node:module'
      const [source, ...entries] = process.argv.slice(1)
      const seen = new Set()
      registerHooks({resolve(specifier, context, next) {
        if (context.parentURL?.startsWith(source + 'diagnostics/') && specifier.startsWith('@opentui/'))
          throw Error('Diagnostics must send output through the view.')
        const result = next(specifier, context)
        if (result.url.startsWith(source)) seen.add(result.url.slice(source.length))
        else if (context.parentURL?.startsWith(source)) seen.add(specifier)
        return result
      }})
      for (const entry of entries) await import(source + entry)
      process.stdout.write(JSON.stringify([...seen]))
    `, source, ...entries], {cwd:root, env, encoding:'utf8', timeout:10000}))
  }
  return {trace, snapshot}
}

test('opening the byte-only session module does not initialize keyboard or renderer bindings', t => {
  const {trace, snapshot} = importTrace(t)
  const imports = trace('terminal/session.mjs')
  assert.ok(imports.includes('app/supervisor.mjs'))
  for (const path of ['terminal/input.mjs', 'terminal/view/view.mjs', '@opentui/core', 'node:ffi'])
    assert.ok(!imports.includes(path), path)
  assert.deepEqual(snapshot(), [])
})

test('pane and presenter imports do not start an app, emulator or runtime session', t => {
  const {trace, snapshot} = importTrace(t)
  const imports = trace('terminal/pane.mjs', 'terminal/view/view.mjs')
  assert.ok(imports.includes('contracts/metrics.mjs'))
  assert.ok(imports.includes('terminal/view/writer.mjs'))
  assert.deepEqual(imports.filter(name => /^(app|runtime|data|systems|diagnostics)\//.test(name)), [])
  assert.deepEqual(trace('contracts/metrics.mjs'), ['contracts/metrics.mjs'])
  assert.deepEqual(snapshot(), [])
})

test('only the preview controller loads scene data, and the preview screen is a pure model', t => {
  const {trace, snapshot} = importTrace(t)
  const play = trace('app/application.mjs', 'terminal/view/view.mjs')
  const preview = trace('diagnostics/preview.mjs')
  for (const path of ['terminal/session.mjs', 'app/view-channel.mjs']) {
    assert.ok(play.includes(path), path)
    assert.ok(preview.includes(path), path)
  }
  for (const path of ['terminal/view/view.mjs', 'terminal/display.mjs', 'terminal/cells.mjs']) {
    assert.ok(play.includes(path), path)
    assert.ok(!preview.includes(path), path)
  }
  for (const path of ['diagnostics/preview.mjs', 'diagnostics/scenes.mjs', 'diagnostics/field.mjs',
    'diagnostics/battle.js', 'ui/screens/preview.mjs', 'runtime/playback.mjs']) {
    assert.ok(preview.includes(path), path)
    assert.ok(!play.includes(path), path)
  }
  assert.deepEqual(trace('ui/screens/preview.mjs'), ['ui/screens/preview.mjs'])
  assert.deepEqual(snapshot(), [])
})

test('stopping during the second sample never reads a cancelled measurement', async () => {
  let calls = 0
  const view = {async request(type) {
    if (type === 'control') {
      if (++calls === 1) pane.observe('\x1b[4;500;900t')
      else pane.stop()
    }
    if (type === 'info') return {columns:80, rows:24, pixels:{width:640, height:384}}
  }}
  const pane = measurePane({view, events:new EventEmitter(), waitMs:1,
    size:() => ({width:80, height:24}), audio:() => ({status:'untested'}),
    report:() => assert.fail('Cancelled measurement reached a screen')})
  try {
    assert.equal(await pane.refresh(), undefined)
    assert.equal(calls, 2)
    assert.equal(pane.current, undefined)
  } finally { pane.stop() }
})

function terminalFixture(request, raw = false) {
  const events = new EventEmitter(), exit = Promise.withResolvers(), modes = []
  const input = Object.assign(new EventEmitter(), {
    isTTY:true, isRaw:raw, readableFlowing:false,
    setRawMode(value) { modes.push(value); this.isRaw = value },
    resume() { this.readableFlowing = true },
    pause() { this.readableFlowing = false }
  })
  function close() { exit.resolve({code:0}); return exit.promise }
  const view = {request, closed:exit.promise, close, disconnect:close}
  const options = {input, events, onInput() {}, createView({deferred}) {
    assert.equal(deferred, true)
    return view
  }, pane:{events, waitMs:1, size:() => ({width:120, height:41}), audio:() => ({status:'untested'})}}
  function restored() {
    assert.deepEqual(modes, [true, raw])
    assert.equal(input.isRaw, raw)
    assert.equal(input.readableFlowing, false)
    assert.deepEqual(input.eventNames(), [])
    assert.deepEqual(events.eventNames(), [])
  }
  return {options, input, restored}
}

test('an unavailable audio device does not prevent a pane report, and no probe means untested', async () => {
  let calls = 0
  for (const supplied of [false, true]) {
    const {options, restored} = terminalFixture(async type => type === 'info' ? {columns:120,rows:41} : undefined)
    delete options.pane.audio
    if (supplied) options.pane.audio = () => inspectAudio({run:async () => {
      ++calls
      return {status:'ok', output:'no-output\n'}
    }})
    const owner = await openMeasuredTerminal(options)
    try {
      const report = await owner.measured
      assert.equal(report.audio.status, supplied ? 'no-output' : 'untested')
      assert.equal(report.state.columns, 120)
      assert.equal(report.state.rows, 41)
      assert.equal(calls, Number(supplied))
    } finally { await owner.close() }
    restored()
  }
})

test('measurement failures release the keyboard, raw mode, pane and signal listeners', async () => {
  for (const raw of [false, true]) {
    const opening = terminalFixture(() => assert.fail('Unexpected view request'), raw)
    opening.options.pane.size = () => {
      assert.equal(opening.input.isRaw, true)
      throw Error('No size')
    }
    await assert.rejects(openMeasuredTerminal(opening.options), /No size/)
    opening.restored()

    const probe = terminalFixture(async type => {
      assert.equal(probe.input.isRaw, true)
      if (type === 'control') throw Error('No output')
    }, raw)
    const owner = await openMeasuredTerminal(probe.options)
    await assert.rejects(owner.measured, /No output/)
    assert.equal((await owner.closed).reason, 'measurement')
    probe.restored()
  }

  const resize = terminalFixture(async type => type === 'info' ? {columns:120, rows:41} : undefined)
  let available = true
  resize.options.pane.size = () => {
    if (!available) throw Error('Pane lost')
    return {width:120, height:41}
  }
  const owner = await openMeasuredTerminal(resize.options)
  await owner.measured
  available = false
  resize.options.events.emit('SIGWINCH')
  assert.equal((await owner.closed).reason, 'measurement')
  resize.restored()
})

test('preview can detach while the view is clearing for a new measurement', async t => {
  const first = Promise.withResolvers(), requests = []
  const {options, input, restored} = terminalFixture(async type => {
    requests.push(type)
    if (type === 'info') return {columns:120, rows:41}
    if (type === 'cells') first.resolve()
    if (type === 'clear') input.emit('data', Buffer.from('d'))
  })
  const player = {ui:{scene:0}, clock:playback({now:() => 0})}
  let owner
  const running = launchPreview(player, async ({onInput, pane}) => {
    owner = await openMeasuredTerminal({...options, onInput, pane:{...options.pane, ...pane}})
    return owner
  })
  t.after(() => owner?.force('cleanup'))
  await Promise.race([first.promise, running])
  options.events.emit('SIGWINCH')
  await running
  assert.equal(requests.at(-1), 'clear')
  restored()
})

test('preview sends only the latest pending scene through the supervised view and retries detach', async t => {
  const first = Promise.withResolvers(), release = Promise.withResolvers()
  const writes = [], ui = {scene:0}
  let saved = 0, closed = 0, owner
  const {options, input, restored} = terminalFixture(async (type, data) => {
    if (type === 'info') return {columns:120, rows:41}
    if (type !== 'cells') return
    writes.push(structuredClone(data))
    if (writes.length === 1) { first.resolve(); await release.promise }
  })
  const player = {ui, clock:playback({now:() => 0}), close() { ++closed },
    save() { if (++saved === 1) throw Error('Disk full') }}
  const running = launchPreview(player, async ({onInput, pane}) => {
    owner = await openMeasuredTerminal({...options, onInput, pane:{...options.pane, ...pane}})
    return owner
  })
  t.after(async () => { release.resolve(); await owner?.force('cleanup') })
  await Promise.race([first.promise, running])
  assert.equal(input.isRaw, true)
  assert.match(writes[0].footer.text, /Field/)
  const keys = text => input.emit('data', Buffer.from(text))
  keys('\x1b[?11u\x1b[200~d\x1b[201~vfhh')
  assert.equal(writes.length, 1)
  assert.equal(ui.scene, 1)
  assert.equal(ui.layout, 'Fill')
  release.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(writes.length, 2)
  assert.match(writes[1].footer.text, /Battle.*Fill/)
  assert.notDeepEqual(writes[0].cells[0], writes[1].cells[0])
  keys('d')
  assert.match(writes.at(-1).footer.text, /Save failed/)
  assert.equal(closed, 0)
  assert.equal(input.isRaw, true)
  const atDetach = writes.length
  keys('vhd')
  await running
  assert.equal(writes.length, atDetach, 'a pending edit cannot be sent after detach')
  assert.equal(saved, 2)
  assert.equal(closed, 1)
  restored()
})
