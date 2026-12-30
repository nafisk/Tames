import test from 'node:test'
import assert from 'node:assert/strict'
import {copyFileSync, openSync, closeSync, readFileSync, readdirSync, unlinkSync, writeFileSync} from 'node:fs'
import {join, relative} from 'node:path'
import {execFileSync} from 'node:child_process'
import {pictureDeadline, presentFirst} from '../../src/app/startup.mjs'
import {launchResolved} from '../../src/app/launch.mjs'
import {peekCatalog} from '../../src/data/library/catalog.mjs'
import {coldPicture} from '../../src/runtime/frame.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {paintScreen} from '../../src/ui/screen.mjs'
import {frameDelivery} from '../../src/runtime/frames.mjs'
import {openRunner} from '../fixtures/legacy-runner.mjs'
import {openView} from '../../src/app/controller.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {checksum, fingerprintId} from '../../src/contracts/records.mjs'
import {generationSnapshot} from '../../src/systems/mgba/compat.mjs'
import {captureMoment} from '../../src/runtime/snapshot.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {emptyIndex, emptyIndexV2, indexV1Codec, indexV2Codec} from '../../src/data/storage/schema.mjs'
import {prepareGeneration, readGeneration} from '../../src/data/storage/generation.mjs'
import {positionReader} from '../../src/data/storage/read.mjs'
import {inspectRecoveryV2, readResumeV2} from '../../src/data/storage/recovery.mjs'
import {fixturePosition, assertMarkerFrame} from '../fixtures/records.mjs'
import {mgba} from '../fixtures/mgba.mjs'
import {archive} from '../fixtures/archive.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {keypadLog, keypadRom} from '../fixtures/keypad.mjs'
import {simulated} from '../fixtures/console.mjs'
import {memoryPaint, presentToMemory} from '../fixtures/presentation.mjs'

const options = {pane: {epoch: 2}, video: 'Blocks'}
function heldView() {
  let start, wait
  function hold() {
    start = Promise.withResolvers()
    wait = Promise.withResolvers()
    return {sent:start.promise, finish:wait.resolve}
  }
  const view = {async request(action, data) {
    assert.equal(action, 'frame')
    assert.equal(data.kind, 'first')
    assert.equal(data.force, true)
    start.resolve(data)
    const override = await wait.promise
    return {...memoryPaint(data), ...override}
  }}
  return {view, delivery:frameDelivery(view), hold, ...hold()}
}

async function runnerFor(t, root, rest = {}, open = openRunner) {
  const runner = await open({root, rom: keypadRom(), scripted: true, audioSink: 'offline', measure: true, ...rest})
  t.after(() => runner.disconnect())
  return runner
}

test('neutral boot discards stereo and initial duplicates, with independent emulated and wall limits', async () => {
  let count = 0, resets = 0, good = 3
  const player = {describe: () => ({fps: 59.73}), resetAudio() { ++resets },
    step(keys) {
      assert.deepEqual(keys, [])
      ++count
      return {pixels: count === 1 ? null : Uint32Array.of(count), width: 1, height: 1,
        duplicate: count !== good, samples: Int16Array.of(1, -1)}
    }}
  const result = await coldPicture(player)
  assert.equal(result.steps, 3)
  assert.equal(result.frame.samples.length, 0)
  good = Infinity
  count = 0
  await assert.rejects(coldPicture(player, {now: () => 0}), {code: 'EPICTURE'})
  assert.equal(count, 119)
  count = 0
  await assert.rejects(coldPicture(player, {now: () => count * 500, timeout: 1000}), {code: 'EPICTURE'})
  assert.equal(count, 2)
  assert.equal(resets, 3)
})

test('restored bytes reach a held view with zero extra steps, no sound and no held speed or keys', async t => {
  const {dir} = storageFixture(t)
  const first = await runnerFor(t, dir)
  await presentToMemory(first)
  await first.request('key', {action:'fastForward', down:true})
  await first.request('key', {action:'a', down:true})
  const saved = await first.request('advance', {}, 50)
  assert.equal(saved.status.speed, 4)
  const old = keypadLog((await first.request('memory')).result)
  await first.close()
  const runner = await runnerFor(t, dir)
  assert.equal(runner.ready.resumed, true)
  await assert.rejects(runner.request('event', {type: 'presented'}), {type: 'failure'})
  const screen = heldView()
  const start = presentFirst(runner, screen.delivery, options)
  const sent = await screen.sent
  assert.deepEqual(sent.frame.pixels, saved.result.frame.pixels)
  assert.equal(sent.frameNumber, saved.status.frameNumber)
  await runner.request('key', {action:'fastForward', down:true}, 1)
  await runner.request('key', {action:'a', down:true}, 2)
  const paused = await runner.request('advance', {}, 5000)
  assert.equal(paused.status.frameNumber, sent.frameNumber)
  assert.equal(paused.status.activeMs, saved.status.activeMs)
  assert.equal(paused.audio.running, false)
  assert.equal(paused.audio.metrics.depth, 0)
  assert.equal((await runner.request('metrics')).result.game.steps, 0)
  screen.finish()
  const release = await start
  assert.ok(release.presented)
  assert.equal(release.status.speed, 1)
  assert.equal(release.status.paused, false)
  const next = await runner.request('advance', {}, 5018)
  assert.equal(next.status.frameNumber, sent.frameNumber + 1)
  assert.equal(next.status.speed, 1)
  assert.deepEqual(keypadLog((await runner.request('memory')).result).samples.slice(old.count), [0])
  await runner.close()
})

for (const scenario of ['timeout', 'stale', 'missing', 'sequence', 'ticket', 'branch', 'resize']) {
  test('first presentation stays paused after ' + scenario, async t => {
    const {dir} = storageFixture(t)
    const runner = await runnerFor(t, dir)
    const screen = heldView()
    if (scenario === 'timeout') t.mock.timers.enable({apis:['setTimeout']})
    const launch = presentFirst(runner, screen.delivery, options, {timeout: 3000})
    const failed = scenario === 'resize' ? launch : assert.rejects(launch, {code:'EPICTURE'})
    const sent = await screen.sent
    if (scenario === 'resize') {
      screen.delivery.invalidate()
      assert.deepEqual(await failed, {presented:false, stale:true})
    } else {
      if (scenario === 'timeout') t.mock.timers.tick(3000)
      else screen.finish(scenario === 'missing' ? {submitted: false} :
        scenario === 'stale' ? {geometry: 1} : {[scenario]: 'wrong'})
      await failed
      if (scenario === 'timeout') t.mock.timers.reset()
    }
    screen.finish()
    const status = await runner.request('advance', {}, 500)
    assert.equal(status.status.frameNumber, sent.frameNumber)
    assert.deepEqual(status.status.reasons, ['present'])
    assert.equal(status.status.activeMs, 0)
    assert.equal(status.audio.running, false)
    await runner.close()
    assert.equal(runner.receipt, undefined)
    const retry = await runnerFor(t, dir)
    assert.equal(retry.ready.resumed, false)
    await retry.close()
  })
}

test('resize retires the held ticket and only its replacement can publish and start play', async t => {
  const {root, dir} = storageFixture(t)
  const path = join(root, 'held.gba'), rom = keypadRom()
  writeFileSync(path, rom)
  const runner = await runnerFor(t, dir, {rom, route:{direct:true, path}})
  const screen = heldView(), limit = {deadline:pictureDeadline()}
  const before = peekCatalog(dir)
  const launch = presentFirst(runner, screen.delivery, options, limit)
  const old = await screen.sent
  const present = receipt => runner.request('event', {type:'presented', receipt})
  screen.delivery.invalidate()
  assert.deepEqual(await launch, {presented:false, stale:true})
  await assert.rejects(present(memoryPaint(old)), {type:'failure'})
  const next = screen.hold()
  const pane = {epoch:3, state:{columns:96, rows:28}}
  const retry = presentFirst(runner, screen.delivery, {pane}, limit)
  screen.finish()
  const sent = await next.sent
  assert.equal(sent.geometry, pane.epoch)
  assert.notEqual(sent.ticket, old.ticket)
  assert.notEqual(sent.sequence, old.sequence)
  assert.deepEqual(sent.frame.pixels, old.frame.pixels)
  const receipt = memoryPaint(sent)
  for (const invalid of [memoryPaint(old), receipt, {...receipt, kind:'ordinary', skipped:true, submitted:false}])
    await assert.rejects(present(invalid), {type:'failure', action:'event'})
  assert.equal((await runner.request('key', {action:'a', down:true}, 10)).result, 'paused')
  const frozen = await runner.request('advance', {}, 500)
  assert.equal(frozen.status.frameNumber, old.frameNumber)
  assert.equal(frozen.status.activeMs, 0)
  assert.equal(frozen.audio.running, false)
  assert.equal(frozen.activity, undefined)
  assert.deepEqual(peekCatalog(dir), before)
  next.finish()
  const first = await retry
  assert.equal(first.picture.ticket, sent.ticket)
  assert.equal(first.activity.status, 'target')
  assert.equal(first.status.paused, false)
  const published = peekCatalog(dir)
  assert.equal(published.target.order, before.nextOrder - 1)
  assert.equal(published.nextOrder, before.nextOrder)
  await assert.rejects(present(receipt), {type:'failure'})
  assert.deepEqual(peekCatalog(dir), published)
  const step = await runner.request('advance', {}, 518)
  assert.equal(step.status.frameNumber, old.frameNumber + 1)
  assert.equal(keypadLog((await runner.request('memory')).result).samples.at(-1), 0)
  await runner.close()
})

for (const stage of ['pane', 'view', 'presented']) {
  test('resize keeps the launch deadline while waiting for the replacement ' + stage, async t => {
    const screen = heldView()
    screen.view.paneRevision = 1
    const event = Promise.withResolvers(), reply = Promise.withResolvers()
    let ticket = 0, panes = 0, disconnected = false
    const ready = {session:'launch', branch:'runner'}
    const runner = {ready, disconnect() { disconnected = true }, async request(action, data) {
      if (action === 'picture') return {...ready, action, type:'result', geometry:data.geometry,
        sequence:++ticket, status:{frameNumber:1}, result:{width:1, height:1, aspect:1, pixels:Uint32Array.of(1)}}
      event.resolve(data)
      return reply.promise
    }}
    t.mock.timers.enable({apis:['setTimeout']})
    let clock = process.hrtime.bigint()
    t.mock.method(process.hrtime, 'bigint', () => clock)
    function tick(ms) {
      clock += BigInt(ms) * 1000000n
      t.mock.timers.tick(ms)
    }
    const launch = launchResolved(async () => runner, {screen:'ready',
      settings:{requested:{video:'blocks', layout:'fit'}}}, {view:screen.view,
      beforePresent(owner, signal) {
        if (++panes === 2 && stage === 'pane') {
          event.resolve(signal)
          return reply.promise
        }
        return {epoch:screen.view.paneRevision}
      }})
    await screen.sent
    tick(4000)
    const next = screen.hold()
    screen.view.paneRevision = 2
    screen.finish()
    if (stage === 'pane') await event.promise
    else {
      const replacement = await next.sent
      assert.equal(replacement.ticket, 2)
      if (stage === 'presented') {
        next.finish()
        assert.equal((await event.promise).receipt.ticket, replacement.ticket)
      }
    }
    screen.view.paneRevision = 3
    tick(500)
    const result = await launch
    assert.equal(result.screen, 'setup')
    assert.equal(panes, 2)
    assert.equal(disconnected, true)
    if (stage === 'pane') assert.equal((await event.promise).aborted, true)
    next.finish()
    reply.resolve({epoch:3})
    assert.equal(ticket, stage === 'pane' ? 1 : 2)
  })
}

test('real OpenTUI Blocks fallback presents the first valid simulated frame and honors wake', async t => {
  const {testRunner} = await import('../fixtures/runner.mjs')
  const {root, dir} = storageFixture(t)
  const runner = await runnerFor(t, dir, {system:'simulated', rom:simulated.probe('fixture.sim').rom, resumePaused:true}, testRunner)
  const path = join(root, 'screen')
  const fd = openSync(path, 'w')
  let pane = {epoch: 1}
  const view = await openView({fd, currentPane: () => pane})
  closeSync(fd)
  t.after(() => view.disconnect())
  const delivery = frameDelivery(view)
  const result = await presentFirst(runner, delivery, {
    pane: {epoch: 1, state: view.ready, protocol: 'blocks', reason: 'Graphics unavailable'}})
  assert.equal(result.picture.video, 'Blocks')
  assert.equal(delivery.isCurrentPicture(result.picture), true)
  pane = {epoch: 2}
  assert.equal(delivery.isCurrentPicture(result.picture), false)
  assert.equal(result.status.frameNumber, 2)
  assert.deepEqual(result.status.reasons, ['wake'])
  const step = await runner.request('advance', {}, 500)
  assert.equal(step.result.stats.steps, 2)
  assert.equal(step.audio.running, false)
  assert.equal(step.result.frame.samples.length, 0)
  assert.equal((await runner.request('key', {action:'jump',down:true})).result, 'consumed')
  assert.equal((await runner.request('advance', {}, 520)).status.frameNumber, 3)
  await view.close()
  assert.match(readFileSync(path, 'utf8'), /Blocks/)
  await assert.rejects(runner.request('key',{action:'detach',down:true}),{code:'EUNSUPPORTED'})
  await assert.rejects(runner.request('event',{type:'detach'}),{code:'EUNSUPPORTED'})
  await assert.rejects(runner.close(),{code:'EUNSUPPORTED'})
  assert.deepEqual((await runner.request('status')).status.reasons,[])
  assert.equal((await runner.request('advance',{},550)).result.stats.serializationAttempts,0)
  assert.equal((await runner.close({leaveWithoutSaving:true})).code,0)
  assert.equal(runner.receipt,undefined)
})

for (const destination of ['home', 'detach']) {
  test('snapshot-free ' + destination + ' flushes only after confirmation and keeps ownership on failure', async t => {
    const {testRunner} = await import('../fixtures/runner.mjs')
    const {dir} = storageFixture(t)
    const {rom} = simulated.probe('memory.sim')
    const runner = await runnerFor(t, dir, {system:simulated.id, rom}, testRunner)
    const {game, info} = runner.ready
    assert.equal(info.snapshots, false)
    await presentToMemory(runner)
    await runner.request('advance', {}, 100)
    const frozen = await runner.request('event', {type:'menu'})
    const memory = (await runner.request('memory')).result
    const folder = join(dir, 'games', game.system, game.digest)
    const path = join(folder, 'memory.srm')
    await assert.rejects(runner.close({destination}), {code:'EUNSUPPORTED'})
    assert.deepEqual(readdirSync(folder), ['session.lock'])

    // Block exclusive publication without touching the live cartridge.
    writeFileSync(path, 'prior', {flag:'wx', mode:0o600})
    const confirm = () => runner.close({leaveWithoutSaving:true, destination})
    await assert.rejects(confirm(), {code:'EMEMORY', action:'close', durable:false})
    assert.equal(readFileSync(path, 'utf8'), 'prior')
    assert.equal(runner.receipt, undefined)
    assert.throws(() => lockGame(game, dir), {code:'EBUSY'})
    const held = await runner.request('advance', {}, 500)
    assert.deepEqual(held.status.reasons, ['menu'])
    assert.equal(held.status.frameNumber, frozen.status.frameNumber)
    assert.equal(held.result.stats.serializationAttempts, 0)
    assert.deepEqual((await runner.request('memory')).result, memory)

    unlinkSync(path)
    assert.equal((await confirm()).code, 0)
    assert.equal(runner.receipt, undefined)
    lockGame(game, dir).close()
    assert.deepEqual(readdirSync(folder).sort(), ['memory.srm', 'session.lock'])
    assert.deepEqual(readFileSync(path), Buffer.from(memory))
  })
}

test('the runtime loads the cold boot and receipt contract without app startup', t => {
  const {root, env, snapshot} = storageFixture(t)
  const source = new URL('../../src/', import.meta.url).href
  execFileSync(process.execPath, ['--experimental-ffi', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import {registerHooks} from 'node:module'
    const source = process.argv[1], seen = new Set()
    registerHooks({resolve(specifier, context, next) {
      const result = next(specifier, context)
      if (context.parentURL === source + 'contracts/receipt.mjs') throw Error('Impure receipt contract')
      seen.add(result.url)
      return result
    }})
    await import(source + 'runtime/runner.mjs')
    await assert.rejects(import(source + 'runtime/child.mjs'), /Private game channel required/)
    assert.ok(seen.has(source + 'runtime/frame.mjs'))
    assert.ok(seen.has(source + 'contracts/receipt.mjs'))
    assert.ok(!seen.has(source + 'app/startup.mjs'))
  `, source], {cwd:root, env, timeout:10000})
  assert.deepEqual(snapshot(), [])
})

const rejected = [
  {action:'screen'}, {kind:'ordinary'}, {epoch:2}, {paneRevision:1}, {geometry:1},
  {session:'old'}, {branch:'old'}, {ticket:1}, {sequence:2}, {ticket:undefined},
  {submitted:false}, {submitted:1}, {tiny:true}, {tiny:undefined}, {columns:11}, {rows:4},
  {accepts:false}, {skipped:true}, {failed:true}
]

test('a bad view reply never reaches the presented event, including a failed or tiny write', async t => {
  const {dir} = storageFixture(t)
  const runner = await runnerFor(t, dir)
  const requests = []
  const client = {ready:runner.ready, request(action, data) {
    requests.push(action)
    return runner.request(action, data)
  }}
  for (const override of rejected) {
    const screen = heldView()
    const failed = assert.rejects(presentFirst(client, screen.delivery, options), {code:'EPICTURE'})
    await screen.sent
    screen.finish(override)
    await failed
  }
  assert.deepEqual(requests, rejected.map(() => 'picture'))
  const frozen = await runner.request('advance', {}, 500)
  assert.deepEqual(frozen.status.reasons, ['present'])
  assert.equal(frozen.status.activeMs, 0)
  assert.equal(frozen.audio.running, false)
  await runner.close()
  assert.equal(runner.receipt, undefined)
})

test('the runner checks the reserved sequence, ticket and paint independently and consumes once', async t => {
  const {dir} = storageFixture(t)
  const runner = await runnerFor(t, dir)
  const screen = heldView()
  const pane = {epoch:2, state:{columns:80, rows:24}}
  const present = fields => runner.request('event', {type:'presented', receipt:{...receipt, ...fields}})
  // Exercise the child after the view has submitted, while the controller
  // permits delivery of the receipt and before it sends the valid one.
  const client = {ready:runner.ready, async request(action, data) {
    if (action === 'event') {
      for (const fields of [...rejected, {columns:79}, {rows:23}])
        await assert.rejects(present(fields), {type:'failure', action:'event', code:'ERUNNER'})
      const frozen = await runner.request('advance', {}, 100)
      assert.deepEqual(frozen.status.reasons, ['present'])
    }
    return runner.request(action, data)
  }}
  const launch = presentFirst(client, screen.delivery, {pane})
  const receipt = memoryPaint(await screen.sent)
  screen.finish({redraw:false})
  assert.equal((await launch).presented, true)
  assert.equal(screen.delivery.isCurrentPicture(receipt), true)
  assert.equal(screen.delivery.isCurrentPicture({...receipt, ticket:receipt.ticket + 1}), false)
  await assert.rejects(present({}), {type:'failure', action:'event', code:'ERUNNER'})
  await runner.close()
})

test('a pane change during the first write invalidates a launch before runner adoption', async t => {
  const {dir} = storageFixture(t)
  const runner = await runnerFor(t, dir)
  const view = {paneRevision:2, async request(type, data) {
    assert.equal(type, 'frame')
    ++view.paneRevision
    return memoryPaint(data)
  }}
  const delivery = frameDelivery(view)
  assert.deepEqual(await presentFirst(runner, delivery, options), {presented:false, stale:true})
  assert.deepEqual((await runner.request('status')).status.reasons, ['present'])
  await runner.request('event', {type:'resize', columns:11, rows:5})
  await assert.rejects(presentFirst(runner, delivery, {pane:{epoch:3}}), {code:'EPICTURE'})
  assert.deepEqual((await runner.request('status')).status.reasons, ['present', 'tiny', 'wake'])
  await runner.close()
  assert.equal(runner.receipt, undefined)
})

function confirmation() {
  const focus = inputFocus({owner:'confirm', source:'kitty', resolve:() => undefined})
  const enter = () => {
    const command = focus.route({type:'key', key:{name:'return', eventType:'press'}}, 1)
    focus.route({type:'key', key:{name:'return', eventType:'release'}}, 2)
    return command
  }
  const model = {title:'Confirm', items:[{label:'Cancel'}, {label:'Continue'}], selected:0}
  return {focus, enter, model}
}

test('an old, incomplete or tiny screen cannot accept a confirmation', async () => {
  const {focus, enter, model} = confirmation()
  let override
  const view = {paneRevision:7, paneState:{columns:80, rows:24}, async request(type, data) {
    assert.equal(type, 'screen')
    assert.equal(data.paneRevision, 7)
    return {...memoryPaint(data), ...override}
  }}
  for (override of [{action:'frame'}, {epoch:1}, {paneRevision:6}, {sequence:0}, {submitted:false},
    {tiny:true}, {columns:11}, {rows:4}, {actual:undefined}, {actual:{columns:79,rows:24}},
    {columns:79,actual:{columns:79,rows:24}}, {accepts:undefined}, {failed:true}]) {
    assert.equal((await paintScreen(view, focus, model)).visible, false)
    assert.equal(enter(), undefined)
  }
  view.paneState.pixels = {width:640,height:384}
  override = {actual:{columns:80,rows:24,pixels:{width:641,height:384}}}
  assert.equal((await paintScreen(view, focus, model)).visible, false)
  assert.equal(enter(), undefined)
  override = {redraw:false, actual:view.paneState}
  const valid = await paintScreen(view, focus, model)
  assert.equal(valid.visible, true)
  assert.equal(focus.presented(valid.epoch, false), false)
  assert.equal(enter().owner, 'confirm')
  override = valid
  assert.equal((await paintScreen(view, focus, model)).visible, false)
  assert.equal(enter(), undefined)
})

test('real unchanged screen receipts bind input only to the live pane and focus', async t => {
  const {root, dir} = storageFixture(t)
  const {focus, enter, model} = confirmation()
  let pane = {epoch:3}
  const fd = openSync(join(root, 'receipt'), 'wx')
  const view = await openView({fd, currentPane:() => pane})
  closeSync(fd)
  t.after(() => view.disconnect())
  const stale = paintScreen(view, focus, model)
  pane = {epoch:4}
  assert.equal((await stale).visible, false)
  assert.equal(enter(), undefined)
  const first = await paintScreen(view, focus, model)
  const same = await paintScreen(view, focus, model)
  assert.equal(first.visible, true)
  assert.equal(same.visible, true)
  assert.equal(same.paneRevision, 4)
  assert.ok(same.sequence > first.sequence && same.epoch > first.epoch)
  assert.equal(focus.presented(same.epoch, false), false)
  assert.equal(enter().owner, 'confirm')
  await view.request('resize', {width:11, height:5})
  const tiny = await paintScreen(view, focus, model)
  assert.equal(tiny.tiny, true)
  assert.equal(tiny.visible, false)
  assert.equal(enter(), undefined)
  const runner = await runnerFor(t, dir)
  await assert.rejects(presentFirst(runner, frameDelivery(view), {pane, video:'Blocks'}), {code:'EPICTURE'})
  assert.deepEqual((await runner.request('status')).status.reasons, ['present'])
  await runner.close()
  assert.equal(runner.receipt, undefined)
  await view.close()
})

function terminalRecord(folder) {
  // Exercise the Python reader used by the PTYs with its own decoder and
  // checksums. Keep bytecode and generated files out of the checkout.
  const check = 'import sys, json\nfrom pathlib import Path\nfrom candidate import record\nprint(json.dumps(record(Path(sys.argv[1]))))'
  return JSON.parse(execFileSync('python3', ['-B', '-c', check, folder], {
    cwd:join(import.meta.dirname, '../fixtures'), encoding:'utf8', stdio:'pipe'
  }))
}

test('resume evidence rejects a valid but superseded first history in both reader implementations', async t => {
  const {dir} = storageFixture(t)
  const rom = testRom()
  const game = {system:'gba', digest:checksum(rom)}
  const lock = lockGame(game, dir)
  t.after(() => lock.close())
  const before = 7, step = 29
  const source = mgba.open(rom)
  let earlier, saved
  try {
    for (let n = 1; n <= step; n++) {
      source.step()
      if (n === before || n === step) {
        const snapshot = captureMoment(source, {frameNumber:n, activeMs:n * 16, capturedAt:1700000000000 + n})
        if (n === before) earlier = snapshot
        else saved = snapshot
      }
    }
  } finally { source.close() }
  // Give the older fixture its own full fingerprint. Only the actual
  // pinned build above is restored by the live adapter.
  earlier.build = {...earlier.build, options:checksum('earlier fixture build')}
  const oldRef = prepareGeneration(earlier, false)(lock)
  const activeRef = prepareGeneration(saved, true)(lock)
  const old = {fingerprint:fingerprintId(earlier.build), current:oldRef, previous:null}
  const current = {fingerprint:fingerprintId(saved.build), current:activeRef, previous:null}
  const file = join(lock.dir, 'game.json')
  const legacy = {...emptyIndex(game), revision:1, histories:[old]}
  const first = indexV1Codec.encode(legacy)
  writeFileSync(file, first)
  const oldSave = fixturePosition(lock)
  assert.equal(terminalRecord(lock.dir).frameNumber, before)
  assert.deepEqual(oldSave.ref, oldRef)
  const prior = {...emptyIndexV2(game), revision:1, histories:[old],
    automatic:{fingerprint:old.fingerprint, ref:oldRef}}
  writeFileSync(join(lock.dir, 'game.previous.json'), indexV2Codec.encode(prior), {mode:0o600})
  const index = {...prior, revision:2, automatic:{fingerprint:current.fingerprint, ref:activeRef}}
  const positions = positionReader(saved.build)

  for (const histories of [[old, current], [current, old]]) {
    writeFileSync(file, indexV2Codec.encode({...index, histories}))
    const evidence = fixturePosition(lock)
    assert.deepEqual(evidence.ref, activeRef)
    assert.equal(evidence.manifest.payloads.frame.encoding, 'deflate')
    assert.deepEqual(terminalRecord(lock.dir), evidence.manifest)
    const selection = readResumeV2(lock, positions, inspectRecoveryV2(lock, positions))
    assert.deepEqual(selection.ref, evidence.ref)
    const player = mgba.open(rom)
    let restored
    try {
      restored = player.restore(generationSnapshot(selection, selection.ref))
      assert.equal(player.capture().payloads.battery[0], step - 2)
    } finally { player.close() }
    const screen = heldView()
    const target = screen.delivery.bind({session:'fixture', branch:'resume', geometry:options.pane.epoch})
    const result = screen.delivery.offer(target, {...options, ticket:1,
      frameNumber:selection.manifest.frameNumber, frame:restored}, 'first')
    const shown = await screen.sent
    screen.finish()
    assert.equal((await result).outcome, 'submitted')
    assertMarkerFrame(step, evidence, shown)
    if (histories[0] === old) {
      // Negative control. Simulate a reader that always uses row zero.
      // Even if the claimed frame number is correct, the pixels must fail.
      const wrong = readGeneration(lock, histories[0].current)
      assert.throws(() => assertMarkerFrame(step, wrong, shown), /Wrong saved step/)
      const pixels = new Uint32Array(wrong.payloads.frame.buffer, wrong.payloads.frame.byteOffset,
        wrong.payloads.frame.length / 4)
      assert.throws(() => assertMarkerFrame(step, evidence, {...shown, frame:{pixels}}), /Wrong first picture/)
    }
  }
  const corrupt = {...index, histories:[old,current],
    automatic:{fingerprint:current.fingerprint, ref:{...activeRef, hash:oldRef.hash}}}
  writeFileSync(file, JSON.stringify({record:corrupt, checksum:checksum(JSON.stringify(corrupt))}))
  assert.throws(() => fixturePosition(lock))
  assert.throws(() => terminalRecord(lock.dir))
  writeFileSync(file, indexV2Codec.encode({...index, histories:[old,current]}))
  const frameFile = join(lock.dir, 'generations', activeRef.id, 'frame.bin')
  const bytes = readFileSync(frameFile)
  bytes[0] ^= 1
  writeFileSync(frameFile, bytes)
  assert.throws(() => fixturePosition(lock))
  assert.throws(() => terminalRecord(lock.dir))
})

test('a resize cannot replace the frozen launch picture with different pixels', async () => {
  const ready = {session:'launch',branch:'one'}
  let writes = 0, stopped = false
  const view = {paneRevision:1, request(_,picture) {
    ++writes
    ++view.paneRevision
    return memoryPaint(picture)
  }}
  const result = await launchResolved(async () => ({ready,disconnect() { stopped = true },
    request(action,{geometry}) {
      return {...ready,action,type:'result',sequence:geometry,geometry,status:{frameNumber:4},
        result:{width:1,height:1,aspect:1,pixels:Uint32Array.of(geometry)}}
    }}), {screen:'ready',settings:{requested:{video:'blocks',layout:'fit'}}},
    {view,beforePresent:() => ({epoch:view.paneRevision})})
  assert.equal(result.screen,'setup')
  assert.equal(writes,1)
  assert.ok(stopped)
})

// Seal just this controller in a disposable copy. The deployed runner, worker,
// restricted probe, storage and first-picture path use their real entry points.
function keyboardController() {
  return `
    import assert from 'node:assert/strict'
    import {symlinkSync,unlinkSync} from 'node:fs'
    import {menuSettings} from './src/app/settings-owner.mjs'
    import {join} from 'node:path'
    import {setTimeout as delay} from 'node:timers/promises'
    import {playerServices,windowsController} from './src/app/app.mjs'
    import {openVerified} from './src/app/controller.mjs'
    import {shortcutWarning} from './src/app/supervisor.mjs'
    import {previewImports} from './src/app/reconcile.mjs'
    import {inspectSelection} from './src/data/library/selection.mjs'
    import {peekCatalogV2} from './src/data/library/catalog.mjs'
    import {previewServiceV2} from './src/data/preview.mjs'
    import {sessionBusy} from './src/data/lock.mjs'
    import {openWindowsFile} from './src/systems/identity.mjs'
    import {checksum} from './src/contracts/records.mjs'
    import {registry,windowsAudio,windowsView} from './src/systems/registry.mjs'
    ${memoryPaint}
    await windowsController()
    assert.deepEqual(registry.ids,['gba'])
    assert.equal(windowsAudio,null)
    assert.equal(windowsView.gamepad,undefined)
    const {pages,openRunner,pad,openFeedback} = await playerServices()
    assert.equal(pad,false)
    assert.equal(openFeedback,undefined)
    const root = join(import.meta.dirname,'inputs','store')
    const path = join(import.meta.dirname,'inputs','Generated game.gba')
    const catalog = () => peekCatalogV2(root)
    const previews = previewServiceV2(root)
    async function preview(action) {
      const [row] = catalog().entries
      const result = await previews.read(row,previews.tagFor(row),AbortSignal.timeout(3000))
      assert.equal(result.action,action)
      return result
    }
    const [previous] = process.argv.slice(2)
    const painted = []
    const settings = menuSettings({root,system:'gba'},report => painted.push(report.actual.volume))
    try {
      if (previous) assert.equal((await settings.command({op:'read'})).actual.volume,20)
      else {
        const volume = value => settings.command({op:'edit',scope:'user',field:'volume',value})
        const first = volume(10), second = volume(20)
        assert.equal((await first).current,false)
        assert.equal((await second).current,true)
        assert.deepEqual(painted,[20])
      }
    } finally { await settings.close() }
    if (!previous) {
      const token = await inspectSelection(path,{system:'gba'})
      const review = await previewImports(root,[{token,label:token.name}])
      assert.equal((await review.confirm()).status,'added')
      await preview('Play')
    }
    const {game} = catalog().entries[0]
    const id = 'gba:'+game.digest
    async function open(request, expected, resize = false, store = root) {
      const paints = []
      const view = {paneRevision:1, request(type,data) {
        assert.equal(type,'frame')
        paints.push(data)
        if (resize && paints.length === 1) ++view.paneRevision
        return memoryPaint(data)
      }}
      const result = await openVerified(request,{root:store,resolve:pages.resolve,openRunner,view,
        async beforePresent(owner) {
          const epoch = view.paneRevision
          if (epoch === 2) {
            await assert.rejects(owner.request('event',{type:'presented',receipt:memoryPaint(paints[0])}),
              {code:'EPICTURE'})
            const frozen = await owner.request('status')
            assert.deepEqual(frozen.status.reasons,['present'])
            assert.equal(frozen.status.frameNumber,paints[0].frameNumber)
            assert.equal(frozen.activity,undefined)
          }
          return {epoch,state:epoch === 1 ? {columns:80,rows:24} : {columns:120,rows:36}}
        }})
      assert.equal(result.screen,'game',result.message)
      const {first,runner} = result
      assert.equal(first.status.paused,false)
      assert.equal(first.audio.running,false)
      assert.equal(first.audio.metrics,null)
      assert.match(result.warning,/Playing silently/)
      assert.equal(first.activity.status,'target')
      assert.equal(runner.ready.resumed,!!expected)
      assert.equal(paints.length,resize ? 2 : 1)
      if (resize) {
        assert.notEqual(paints[0].ticket,paints[1].ticket)
        assert.equal(first.picture.columns,120)
        assert.equal(first.picture.rows,36)
        assert.deepEqual(paints[0].frame.pixels,paints[1].frame.pixels)
      }
      if (expected) assert.deepEqual([first.status.frameNumber,checksum(paints[0].frame.pixels)],expected)
      if (store === root) await preview('Busy')
      assert.equal((await runner.request('key',{action:'a',down:true})).result,'posted')
      const until = performance.now()+2000
      while ((await runner.request('status')).status.frameNumber < first.status.frameNumber+5) {
        assert.ok(performance.now() < until,'No real-time progress')
        await delay(20)
      }
      assert.equal((await runner.request('key',{action:'menu',down:true})).result,'menu')
      const held = await runner.request('picture',{geometry:view.paneRevision})
      assert.equal(held.audio.running,false)
      assert.ok(held.status.paused)
      return {runner,exact:[held.status.frameNumber,checksum(held.result.pixels)]}
    }
    async function finish({runner,exact},destination,status) {
      assert.equal((await runner.close({destination})).code,0)
      assert.equal(runner.receipt.outcome,'committed')
      assert.equal(runner.receipt.shortcut.status,status)
      assert.equal(sessionBusy(game,root),false)
      const saved = await preview('Resume')
      assert.equal(checksum(saved.frame.pixels),exact[1])
      return saved
    }
    if (!previous) {
      const first = await open({kind:'play',id},null,true)
      const {ref,revision} = await finish(first,'home','cleared')
      const entry = catalog().entries[0]
      const link = root+'-junction'
      symlinkSync(root,link,'junction')
      try {
        assert.match(previewServiceV2(link).tagFor(entry),/:unreadable:/)
        assert.equal(pages.recoveredPlay(link,{entry,ref},true).kind,'library')
      } finally { unlinkSync(link) }
      assert.equal(catalog().target,null)
      assert.equal((await pages.resolve({kind:'auto'},{root})).screen,'home')
      const next = await open({kind:'play',id,ref,revision},first.exact)
      const {runner,exact} = next
      // A write-capable handle conflicts with the replacement's sharing mode.
      const blocker = openWindowsFile(join(root,'games','gba',game.digest,'game.previous.json'),'sync')
      try {
        await assert.rejects(runner.close(),{action:'close',code:'EBUSY'})
        assert.equal(runner.receipt,undefined)
        const held = await runner.request('status')
        assert.equal(held.saves.failed,true)
        assert.equal(held.status.frameNumber,exact[0])
        assert.equal(sessionBusy(game,root),true)
      } finally { blocker.close() }
      const retry = await runner.request('recover',{action:'retry'})
      await finish(next,'detach','kept')
      assert.deepEqual(runner.receipt,retry.result)
      assert.equal(catalog().target.key,'gba/'+game.digest)
      process.stdout.write(JSON.stringify(exact))
    } else {
      const resumed = await open({kind:'auto'},JSON.parse(previous),true)
      const guard = openWindowsFile(join(root,'catalog.lock'),'exclusive')
      try {
        assert.equal((await resumed.runner.close()).code,0)
        assert.equal(resumed.runner.receipt.shortcut.status,'library-failed')
        assert.match(shortcutWarning(resumed.runner.receipt),/Game saved.*path or ID/)
      } finally { guard.close() }
      await finish(await open({kind:'resume',id},resumed.exact),'home','cleared')
      const zipped = await open({kind:'open',path:path+'.zip'},null,false,root+'-archive')
      assert.equal((await zipped.runner.close({destination:'home'})).code,0)
      assert.equal(zipped.runner.receipt.outcome,'committed')
      assert.equal(peekCatalogV2(root+'-archive').entries[0].game.digest,game.digest)
      process.stdout.write('resumed')
    }
  `
}

test('private keyboard GBA staging rejects other devices and console inputs', async t => {
  const {dir} = storageFixture(t)
  const {stageWindows} = await import('../../scripts/inputs.mjs')
  const inputs = {Core:'gba',Gba:'1',KeyboardGba:'1'}
  for (const change of [{Core:'all'},{Gba:undefined},{Audio:'1'},{Nes:'1'},{FceummTar:'nes.tar'},{KeyboardGba:'0'}])
    assert.throws(() => stageWindows(dir,{...inputs,...change},process.execPath),/only the private keyboard/)
  assert.deepEqual(readdirSync(dir),[])
  execFileSync(process.execPath,['--input-type=module','--check'],{input:keyboardController(),timeout:5000})
})

if (process.platform === 'win32') test('Windows registered keyboard GBA launch and resume', async () => {
  const {stageWindows,bootstrapHeader,launcherFlags} = await import('../../scripts/inputs.mjs')
  const {Stage:stage,UcrtBin:bin,SystemRoot} = process.env
  const pin = stageWindows(stage,{...process.env,Core:'gba',Gba:'1',KeyboardGba:'1'},process.execPath)
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
  assert.deepEqual(readdirSync(join(stage,'images')).sort(),['bridge.dll','files.dll','images.dll','restrict.dll'])
  const entry = join(stage,'terminal.mjs')
  assert.deepEqual(readFileSync(entry),readFileSync(new URL('../../terminal.mjs',import.meta.url)))
  writeFileSync(entry,keyboardController())
  writeFileSync(join(cwd,'Generated game.gba'),testRom(),{flag:'wx'})
  const zip = archive([{name:'Game.gba',data:testRom(),method:8}])
  writeFileSync(join(cwd,'Generated game.gba.zip'),zip.bytes,{flag:'wx'})
  const files = {}
  for (const file of readdirSync(stage,{recursive:true,withFileTypes:true})) {
    if (!file.isFile()) continue
    const path = join(file.parentPath,file.name)
    const name = relative(stage,path).replaceAll('\\','/')
    if (name !== 'tames.exe' && !/^(inputs|images)\//.test(name)) files[name] = checksum(readFileSync(path))
  }
  assert.equal(files['registration.json'],pin)
  writeFileSync(join(cwd,'bootstrap.h'),bootstrapHeader(files),{flag:'wx'})
  execFileSync(join(bin,'gcc.exe'),launcherFlags,{cwd,timeout:30000,
    env:{...env,PATH:bin+';'+env.PATH,TMP:cwd,TEMP:cwd}})
  copyFileSync(join(cwd,'tames.exe'),exe)
  const run = (...args) => execFileSync(exe,args,{cwd,env,encoding:'utf8',timeout:30000})
  const exact = run()
  assert.match(exact,/^\[\d+,"[a-f0-9]{64}"\]$/)
  assert.equal(run(exact),'resumed')
})
