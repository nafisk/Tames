import test from 'node:test'
import assert from 'node:assert/strict'
import {imageBytes, preflight, rendererLimit, submitPicture} from '../../src/terminal/video.mjs'
import {PassThrough} from 'node:stream'
import {NativeImagePool} from '@opentui/core'
import {startupOutput} from '../../src/terminal/view/writer.mjs'
import {measureCandidatePane} from '../../src/terminal/pane.mjs'
import {viewport} from '../../src/terminal/geometry.mjs'
import {consoleMenu} from '../../src/ui/screens/console.mjs'
import {createTestRenderer} from '@opentui/core/testing'
import {illustrations} from '../../src/terminal/view/illustrations.mjs'
import {terminalEnvironment} from '../fixtures/presentation.mjs'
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

test('Windows Fit and Sixel respect the cell grid and the smaller full submission limit', () => {
  for (const [columns, rows] of [[80,24],[120,36]]) {
    for (const aspect of [3/2,128/105]) {
      const frame = aspect === 1.5 ? {width:240,height:160,aspect} : {width:256,height:240,aspect}
      const box = viewport(columns,rows,null,'Fit',false,frame)
      assert.equal(box.width,Math.round(2*(rows-1)*aspect))
      assert.equal(box.height,rows-1)
    }
  }
  assert.equal(imageBytes('sixel',256,240),10_665_984)
  const native = {protocol:'sixel',width:256,height:240,sourceWidth:256,sourceHeight:240}
  assert.equal(plan(native).video,'Blocks')
  const small = {protocol:'sixel',width:208,height:138,columns:80,rows:24}
  const bytes = 65536 + 64*80*24 + imageBytes('sixel',208,138)
  for (const field of ['capacity','limit']) {
    assert.equal(plan({...small,[field]:bytes}).bytes,bytes)
    assert.equal(plan({...small,[field]:bytes-1}).video,'Blocks')
  }
})

test('Windows startup ends without focus mode and preserves a coalesced first frame', () => {
  const query = '\x1b_Gi=31337;AAAA\x1b\\\x1b[?1004$p'
  const frame = '\x1b[?2026h\x1b[1;1H▸ Choose\x1b[?2026l'
  for (const focus of ['', '\x1b[?1004h']) {
    const output = new PassThrough()
    const sink = startupOutput(output,true)
    sink.write(Buffer.from(query + focus + frame))
    assert.equal(output.read().toString(),focus + frame)
  }
  const output = new PassThrough()
  const sink = startupOutput(output,true)
  sink.write(Buffer.from(query))
  sink.finishStartup()
  sink.write(Buffer.from('\x1b[>11u\x1b[?u'))
  assert.equal(output.read().toString(),'\x1b[>11u\x1b[?u')
})

test('Windows graphics retry uses the controller grid even with a stale view stdout', {
  skip:process.platform === 'win32' && 'Requires the private Windows view process on PC'
}, async t => {
  terminalEnvironment(t)
  const {createView} = await import('../../src/terminal/view/view.mjs')
  const output = Object.assign(new PassThrough(),{columns:80,rows:24})
  output.resume()
  const view = await createView({width:120,height:36},output,true)
  t.after(() => view.close())
  const grid = ({columns,rows}) => [columns,rows]
  assert.deepEqual(grid(view.info()),[120,36])
  assert.deepEqual(grid(output),[80,24])
  assert.deepEqual(grid(await view.run('resize',{width:96,height:28})),[96,28])
})

test('Windows paused grid events, polling and focus each repaint a new grid once', {
  skip:process.platform === 'win32' && 'Requires the private Windows view process on PC'
}, async t => {
  terminalEnvironment(t)
  // Exercise the pinned driver in memory. Windows loads it only in the sealed view child.
  const {createView} = await import('../../src/terminal/view/view.mjs')
  const output = new PassThrough()
  let bytes = '', next, pixels, da
  output.on('data', chunk => {
    bytes += chunk.toString()
    if (pixels && chunk.includes('\x1b[14t')) pane.observe(pixels)
  })
  const view = await createView({width:80,height:24}, output, true)
  t.after(() => view.close())
  const model = {mode:'pause', title:'Generated', elapsed:'01:23', selected:1,
    items:[{label:'Resume'},{label:'Save'}], footer:[{key:'Esc',label:'Resume'}]}
  const paints = []
  const events = Object.assign(output, {columns:80, rows:24, _refreshSize() {
    if (!next) return
    Object.assign(events,next)
    next = undefined
    events.emit('resize')
  }})
  t.mock.timers.enable({apis:['setInterval']})
  const pane = measureCandidatePane({windows:true, events, waitMs:30,
    view:{async request(type,data) {
      const result = await view.run(type,data)
      if (type === 'control') {
        pane.observe('\x1b[?11u')
        pane.observe('\x1b_Gi=31337;OK\x1b\\')
        if (da) pane.observe(da)
      }
      return result
    }},
    async report(reading) {
      const result = await view.run('screen',{model:{...model,graphics:reading.protocol !== 'blocks'}})
      assert.ok(result.accepts && result.submitted)
      paints.push([result.columns,result.rows])
    }})
  t.after(pane.stop)
  const checkPaint = () => {
    assert.equal(bytes.match(/\x1b\[\?2026h/g)?.length,1)
    assert.match(bytes,/▸ Save/)
    assert.match(bytes,/Esc.*Resume/s)
    assert.doesNotMatch(bytes,/\x1b_G|31337|\$p|\x1b\[(?:6n|18t|>0q)|\x1bP\+q|\x1b\](?:10;|11;|66;|99;|1337;|7501;)|\?11u/)
    bytes = ''
  }
  const initial = await pane.refresh()
  assert.equal(initial.source,'kitty')
  assert.equal(initial.protocol,'blocks')
  assert.match(bytes,/\x1b\[\?1004h/)
  assert.match(bytes,/\x1b\[>11u\x1b\[\?u\x1b\[14t\x1b\[c/)
  checkPaint()
  next = {columns:120, rows:36}
  da = '\x1b[?64;1;4;22c'
  t.mock.timers.tick(250)
  events.emit('resize')
  assert.equal((await pane.refresh('resize')).protocol,'blocks')
  checkPaint()
  pixels = '\x1b[4;144;320t'
  next = {columns:80, rows:24}
  const reading = await pane.refresh('focus')
  assert.equal(reading.protocol,'sixel')
  checkPaint()
  t.mock.timers.tick(500)
  await pane.refresh('resize')
  assert.deepEqual(paints,[[80,24],[120,36],[80,24]])
  assert.equal(bytes,'')
  const frame = {width:240,height:160,aspect:1.5,pixels:new Uint32Array(240*160).fill(0xff334422)}
  const draw = video => view.run('frame',{kind:'first',force:true,pane:reading,video,frame,label:'Esc Pause'})
  const sharp = await draw('Sharp')
  assert.equal(sharp.protocol,'sixel')
  assert.match(bytes,/\x1bP[0-9;]*q/)
  assert.ok(Buffer.byteLength(bytes) <= sharp.bytes && sharp.bytes <= Math.min(rendererLimit,reading.state.capacity))
  bytes = ''
  assert.equal((await draw('Blocks')).reason,'')
  assert.doesNotMatch(bytes,/\x1bP[0-9;]*q/)
  assert.match(bytes,/48;2;51;68;34m/)
  await draw('Sharp')
  bytes = ''
  const upload = t.mock.method(NativeImagePool.prototype,'publishPixels',() => { throw Error('Failed transfer') })
  const failed = await draw('Sharp')
  assert.deepEqual([failed.submitted,failed.requested,failed.video],[true,'Sharp','Blocks'])
  assert.equal(failed.reason,'Image failed')
  assert.match(bytes,/Blocks.*failed.*retry G.*Esc Pause/s)
  assert.doesNotMatch(bytes,/\x1bP[0-9;]*q/)
  const deck = consoleMenu({profiles:new Map([['gba',{count:1}],['nes',{count:0}]])})
  bytes = ''
  const menu = await view.run('screen',{model:deck.model})
  assert.ok(menu.art && menu.accepts && menu.submitted)
  assert.match(bytes,/▀/)
  assert.match(bytes,/Enter/)
  assert.doesNotMatch(bytes,/\x1b_G|\x1bP[0-9;]*q/)
  upload.mock.restore()
  bytes = ''
  pixels = '\x1b[4;576;960t'
  next = {columns:120,rows:36}
  const large = await pane.refresh('focus')
  assert.equal(large.protocol,'sixel')
  checkPaint()
  const nes = {width:256,height:240,aspect:128/105,pixels:new Uint32Array(256*240)}
  const oversized = await view.run('frame',{kind:'first',pane:large,frame:nes,video:'Sharp',hideHud:true,label:'Esc Pause'})
  assert.deepEqual([oversized.requested,oversized.video,oversized.box.width],['Sharp','Blocks',85])
  assert.match(bytes,/Blocks.*size limit.*retry G.*Esc Pause/s)
  assert.doesNotMatch(bytes,/\x1bP[0-9;]*q/)
  pane.stop()
  assert.equal(events.listenerCount('resize'),0)
})

test('Kitty requires success for this probe, and Sixel requires explicit DA1 evidence', t => {
  terminalEnvironment(t)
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
  renderer.idle = async () => { throw Error('Write failed') }
  assert.equal(await submit(() => complete, {windows:true}), false)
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

test('the entire group must fit before the first image allocation', async () => {
  const page = {art:{first:{image:'frame', x:0, y:0, width:10, height:5},
    second:{image:'frame', x:10, y:0, width:10, height:5}}}
  const pane = {columns:40, rows:20, pixels:{width:320, height:320}}
  const frame = {width:2, height:2, get pixels() { assert.fail('Rasterized before budget check') }}
  const art = illustrations({get nativeScene() { assert.fail('Allocated before budget check') }})
  for (const protocol of ['kitty','sixel']) {
    const capacity = 65536 + 64 * 40 * 20 + 2 * imageBytes(protocol, 80, 80) - 1
    assert.equal(await art.place(page, {...pane, protocol, capacity}, frame), false)
    assert.equal(await art.place(page, {...pane, protocol, capacity:NaN}, frame), false)
  }
})

test('a failed placement restores the submitted group and releases the pending surfaces', async t => {
  const view = await createTestRenderer({width:40, height:20})
  t.after(() => view.dispose())
  const {renderer} = view
  const pane = {columns:40, rows:20, pixels:{width:320, height:320}, capacity:rendererLimit, protocol:'kitty'}
  const card = x => ({image:'frame', x, y:0, width:10, height:5})
  const frame = {id:'one', width:2, height:2, pixels:new Uint32Array(4).fill(0xff117733)}
  const art = illustrations(renderer)
  const page = {art:{first:card(0), second:card(10)}}
  assert.ok(await art.place(page, pane, frame))
  await view.renderOnce()
  art.finish(true)
  const children = () => renderer.root.getChildren()
  const [first, second] = children()
  for (let i=0; i<4; i++) {
    const target = {art:{a:card(20), b:card(10), c:{...card(30), smooth:true}}}
    assert.ok(await art.place(target, pane, frame))
    await assert.rejects(art.place(target, pane, frame), /previous image/)
    assert.equal(children().length, 3)
    assert.equal(first.left, 20)
    assert.equal(second.left, 10)
    art.finish(false)
    assert.equal(children().length, 2)
    assert.equal(first.left, 0)
    assert.equal(second.left, 10)
  }
  assert.ok(await art.place({}, pane))
  assert.ok(!first.visible && !second.visible)
  art.finish(false)
  assert.ok(first.visible && second.visible)
  art.clear()
  assert.equal(children().length, 0)
})

test('console illustrations reuse surfaces by image identity across kitty and sixel', async () => {
  const pixels = {width: 640, height: 384}
  const slot = (image, x, y) => ({image, x, y, width: 11, height: 4})
  const pos = list => list.flatMap(s => [s.left, s.top, s.x, s.y])
  for (const protocol of ['kitty', 'sixel']) {
    const view = await createTestRenderer({width: 80, height: 24})
    const {renderer} = view
    const caps = protocol === 'kitty'
      ? {kitty_graphics: true, multiplexer: 'none', terminal: {name: 'rex'}}
      : {kitty_graphics: false, sixel: true, multiplexer: 'none', terminal: {name: 'rex'}}
    Object.defineProperty(renderer, 'resolution', {get: () => pixels})
    Object.defineProperty(renderer, 'capabilities', {get: () => caps})
    const pane = {columns: 80, rows: 24, pixels, protocol, capacity: rendererLimit}
    const art = illustrations(renderer)
    const children = () => renderer.root.getChildren()
    try {
      const first = {art: {'console-0': slot('gba', 2, 2), 'console-1': slot('gbc', 20, 2),
        'console-2': slot('gb', 38, 2)}}
      assert.equal(await art.place(first, pane), true)
      await view.renderOnce()
      art.finish(true)
      const [gba, gbc, gb] = children()
      assert.equal(children().length, 3)
      const images = [gba.image, gbc.image, gb.image]
      assert.ok(images.every(Boolean) && new Set(images).size === 3)
      assert.ok([gba, gbc, gb].every(s => s.visible && !s.isDestroyed && s.effectiveProtocol === protocol))
      assert.deepEqual(pos([gba, gbc, gb]), [2, 2, 2, 2, 20, 2, 20, 2, 38, 2, 38, 2])

      const second = {art: {fixed: slot('gba', 2, 2), shifted: slot('gbc', 26, 8),
        'console-2': slot('cartGBA', 44, 4)}}
      assert.equal(await art.place(second, pane), true)
      const staged = children()
      const added = staged.find(s => s !== gba && s !== gbc && s !== gb)
      assert.equal(staged.length, 4)
      assert.ok(added && [gba, gbc, added].every(s => s.visible && !s.isDestroyed))
      assert.ok(!gb.visible && !gb.isDestroyed)
      assert.deepEqual([gba.left, gba.top, gbc.left, gbc.top, added.left, added.top], [2, 2, 26, 8, 44, 4])

      await view.renderOnce()
      assert.ok(!gb.visible && !gb.isDestroyed)
      assert.equal(gba.image, images[0])
      assert.equal(gbc.image, images[1])
      assert.ok(added.image && !images.includes(added.image) && added.effectiveProtocol === protocol)
      assert.equal(art.failed, false)

      art.finish(true)
      assert.equal(gb.isDestroyed, true)
      assert.equal(children().length, 3)
      assert.deepEqual(new Set(children()), new Set([gba, gbc, added]))
      assert.equal(gba.image, images[0])
      assert.equal(gbc.image, images[1])
      assert.deepEqual(pos([gba, gbc, added]), [2, 2, 2, 2, 26, 8, 26, 8, 44, 4, 44, 4])
      assert.ok([gba, gbc, added].every(s => s.visible && !s.isDestroyed))
    } finally {
      art.clear()
      await view.dispose()
    }
  }
})
