import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {openSync, closeSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {openView} from '../../src/app/view-channel.mjs'
import {supervise} from '../../src/app/supervisor.mjs'
import {terminalProbes, graphicsProbe, directAppleTerminal} from '../../src/terminal/probes.mjs'
import {execFileSync} from 'node:child_process'
import {storageFixture} from '../fixtures/storage.mjs'
import {inspectAudio} from '../../src/app/probe.mjs'
import {measurePane, measureCandidatePane} from '../../src/terminal/pane.mjs'
import {openMeasuredTerminal} from '../../src/terminal/session.mjs'
import {launchPreview} from '../../src/diagnostics/preview.mjs'
import {playback} from '../../src/runtime/playback.mjs'

function terminalEnvironment(t, program) {
  for (const key of ['TERM_PROGRAM', 'TERM', 'TMUX', 'STY', 'ZELLIJ', 'OPENTUI_GRAPHICS']) {
    const old = process.env[key]
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
    delete process.env[key]
  }
  Object.assign(process.env, {TERM_PROGRAM:program, TERM:'xterm-256color'})
}

test('only direct Apple Terminal skips mode and Kitty queries, including passive probes', async t => {
  terminalEnvironment(t, 'Apple_Terminal')
  for (const extra of [{TMUX:'1'}, {STY:'1'}, {ZELLIJ:'1'}, {TERM:'screen-256color'}, {TERM:'tmux'}])
    assert.equal(directAppleTerminal({...process.env, ...extra}), false)

  const probes = terminalProbes({passive:true}), graphics = graphicsProbe()
  assert.equal(probes.begin(0).toString(), '\x1b[>11u\x1b[?u\x1b[14t')
  assert.deepEqual(probes.result(1).pending, ['keyboard','pixels'])
  probes.observe('\x1b[?1004;1$y', 2)
  probes.observe('\x1b[?11u', 2)
  probes.observe('\x1b[4;480;640t', 2)
  assert.deepEqual(probes.result(3).pending, [])
  assert.equal(probes.result(3).focus, 'untested')
  assert.equal(graphics.query.toString(), '\x1b[c')
  graphics.observe('\x1b_Gi=42001;OK\x1b\\')
  assert.equal(graphics.result(), 'untested')
  graphics.observe('\x1b[?64;4c')
  assert.equal(graphics.result(), 'sixel')

  const input = Object.assign(new PassThrough(), {isTTY:true, setRawMode() {}})
  const closed = Promise.resolve({code:1})
  let rescue
  const owner = supervise({input, events:new EventEmitter(), probes,
    view:{closed, close:() => closed}, emergency(bytes) { rescue = bytes.toString() }})
  await owner.close()
  assert.ok(rescue.startsWith('\x1b[<u') && rescue.includes('\x1b[?1049l'))
  assert.ok(!rescue.includes('\x1b_G'))
})

for (const program of ['Apple_Terminal','xterm']) {
  test(program + ' view startup, resize, reattach, retry and shutdown preserve terminal modes', async t => {
    terminalEnvironment(t, program)
    const path = join(storageFixture(t).root,'output')
    const fd = openSync(path,'w')
    const view = await openView({fd, deferred:true}).finally(() => closeSync(fd))
    t.after(() => view.disconnect())
    const pane = measureCandidatePane({view, startup:{}, events:new EventEmitter(),
      size:() => ({width:80, height:24}), waitMs:1})
    t.after(pane.stop)
    for (const reason of ['attach','resize','reconnect','retry']) await pane.refresh(reason)
    assert.equal((await view.close()).code, 0)
    const output = readFileSync(path,'latin1')
    for (const mode of ['?1049h','?1049l','?1004h','?1004l','?u','>11u','<u','14t','18t','c'])
      assert.ok(output.includes('\x1b[' + mode), mode)
    const ordinary = program !== 'Apple_Terminal'
    assert.equal(/\x1b\[\?\d+\$p/.test(output), ordinary)
    for (const sequence of ['\x1b_G','i=31337','\x1b_Ga=q,i=42','\x1b[?1004$p'])
      assert.equal(output.includes(sequence), ordinary, sequence)
  })
}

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


async function candidatePaneFixture(t) {
  const screen = {columns:80, pixels:640}, calls = [], reports = [], invalidated = []
  let held, columns = screen.columns, pixels = screen.pixels
  function hold(action) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    held = {action, entered, release}
    return {entered:entered.promise, release:release.resolve}
  }
  const view = {async request(action, data) {
    calls.push(action)
    if (action === 'resize' || action === 'recreate') columns = data.width
    if (action === 'recreate' || (action === 'resize' && screen.livePixels)) pixels = screen.pixels
    const state = {columns, rows:24, pixels:{width:pixels, height:384}}
    const width = screen.pixels
    if (held?.action === action) {
      const {entered, release} = held
      held = undefined
      entered.resolve()
      await release.promise
    }
    if (action === 'control') pane.observe('\x1b[4;384;' + width + 't')
    if (action === 'info') return state
  }}
  const pane = measureCandidatePane({view, events:new EventEmitter(), waitMs:1,
    size:() => ({width:screen.columns, height:24}), invalidate:n => invalidated.push(n),
    report:result => reports.push(result)})
  t.after(() => pane.stop())
  const first = await pane.refresh()
  calls.length = reports.length = invalidated.length = 0
  return {pane, screen, calls, reports, invalidated, first, hold}
}

test('candidate focus reacknowledges unchanged geometry without probing or invalidating', async t => {
  const {pane, calls, reports, invalidated, first} = await candidatePaneFixture(t)
  for (let i = 0; i < 2; ++i) assert.equal(await pane.refresh('focus'), first)
  assert.equal(pane.current, first)
  assert.deepEqual(reports, [first, first])
  assert.deepEqual(invalidated, [])
  assert.deepEqual(calls, ['info', 'info'])
})

test('late candidate focus info cannot republish or invalidate a newer resize', async t => {
  const {pane, screen, hold, reports, invalidated} = await candidatePaneFixture(t)
  const info = hold('info'), focus = pane.refresh('focus')
  await info.entered
  screen.columns = 90
  const resized = await pane.refresh('resize')
  info.release()
  await focus
  assert.equal(pane.current, resized)
  assert.equal(resized.state.columns, 90)
  assert.deepEqual(reports, [resized])
  assert.deepEqual(invalidated, [2])
})

test('candidate drops a superseded pixel reply before it reaches the view', async t => {
  const {pane, screen, hold, calls, reports} = await candidatePaneFixture(t)
  screen.pixels = 960
  const query = hold('control'), pending = pane.refresh('resize')
  await query.entered
  screen.pixels = 640
  screen.columns = 90
  const latest = pane.refresh('resize')
  assert.equal(pane.current, undefined)
  query.release()
  const result = await latest
  assert.equal(await pending, result)
  assert.equal(result.epoch, 3)
  assert.equal(result.pixels.width, 640)
  assert.equal(result.state.columns, 90)
  assert.deepEqual(reports, [result])
  assert.equal(calls.filter(action => action === 'reply').length, 1)
  assert.equal(calls.filter(action => action === 'info').length, 1)
  assert.ok(!calls.includes('recreate'))
})

test('candidate resizes the grid in place and rebuilds once for a pixel-only change', async t => {
  const {pane, screen, calls} = await candidatePaneFixture(t)
  screen.columns = 90
  const resized = await pane.refresh('resize')
  assert.equal(resized.state.columns, 90)
  assert.deepEqual(calls, ['resize', 'control', 'reply', 'info'])
  calls.length = 0
  screen.pixels = 720
  const changed = await pane.refresh('resize')
  assert.equal(changed.pixels.width, 720)
  assert.deepEqual(changed.state.pixels, changed.pixels)
  assert.deepEqual(calls, ['control', 'reply', 'info', 'recreate', 'control', 'reply', 'info'])
})

test('a matching grid and pixel resize keeps the live renderer', async t => {
  const {pane, screen, calls} = await candidatePaneFixture(t)
  Object.assign(screen,{columns:100,pixels:800,livePixels:true})
  const resized = await pane.refresh('resize')
  assert.equal(resized.state.columns,100)
  assert.equal(resized.state.pixels.width,800)
  assert.deepEqual(calls,['resize','control','reply','info'])
})

test('candidate restores the last published grid after an interrupted resize reverses', async t => {
  const {pane, screen, hold, reports} = await candidatePaneFixture(t)
  const resize = hold('resize')
  screen.columns = 90
  const pending = pane.refresh('resize')
  await resize.entered
  screen.columns = 80
  const restored = pane.refresh('resize')
  resize.release()
  const result = await restored
  assert.equal(await pending, result)
  assert.equal(result.state.columns, 80)
  assert.deepEqual(reports, [result])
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

import {expectedAudioBuild} from '../../src/systems/audio-compat.mjs'

test('an unavailable audio device does not prevent a pane report, and no probe means untested', async () => {
  let calls = 0
  for (const supplied of [false, true]) {
    const {options, restored} = terminalFixture(async type => type === 'info' ? {columns:120,rows:41} : undefined)
    delete options.pane.audio
    if (supplied) options.pane.audio = () => inspectAudio({run:async command => {
      if (command === process.execPath) return {status:'ok',output:JSON.stringify(expectedAudioBuild)}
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
