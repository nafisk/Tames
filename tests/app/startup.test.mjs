import test from 'node:test'
import assert from 'node:assert/strict'
import {openSync, closeSync, readFileSync, readdirSync, unlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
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
import {storageFixture} from '../fixtures/storage.mjs'
import {keypadLog, keypadRom} from '../fixtures/keypad.mjs'
import {simulated} from '../fixtures/console.mjs'
import {testRunner} from '../fixtures/runner.mjs'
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
