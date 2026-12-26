import {presentToMemory} from '../fixtures/presentation.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {fork, spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {openRunner, matchesReply, openView, claimKeyboard} from '../../src/app/controller.mjs'
import {closeSync, openSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {PassThrough} from 'node:stream'
import {storageFixture} from '../fixtures/storage.mjs'
import {keypadRom, keypadLog} from '../fixtures/keypad.mjs'
import {simulated} from '../fixtures/console.mjs'
import {lockGame} from '../../src/data/lock.mjs'

async function play(t, root, settings = {}) {
  const client = await openRunner({root, rom: keypadRom(), scripted: true, audioSink: 'silent', ...settings})
  t.after(() => client.disconnect())
  return client
}

test('the controller loads without FFI and never imports the native adapter', () => {
  const check = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import '../../src/app/controller.mjs'"], {encoding: 'utf8', cwd: new URL('.', import.meta.url)})
  assert.equal(check.status, 0, check.stderr)
})

test('a writer cannot be started as a public command or selected by file path', t => {
  const {root, env, snapshot} = storageFixture(t)
  const entry = fileURLToPath(new URL('../../src/app/v1-entry.mjs', import.meta.url))
  const child = fileURLToPath(new URL('../../src/runtime/child.mjs', import.meta.url))
  for (const args of [[entry, 'runner', 'id', 'branch'], [entry, 'reconcile'], [entry, 'recovery'],
    [entry, child], [child, 'runner', 'id', 'branch']]) {
    const result = spawnSync(process.execPath, ['--experimental-ffi', ...args], {cwd:root, env})
    assert.ifError(result.error)
    assert.equal(result.status, 1)
    assert.match(result.stderr.toString(), /Private (game|player) channel required/)
    assert.deepEqual(snapshot(), [])
  }
})

test('private game process owns the lock and samples real game inputs while running', {timeout: 8000}, async t => {
  const {dir} = storageFixture(t)
  const {ready, pid, request, close} = await play(t, dir)
  assert.notEqual(pid, process.pid)
  assert.deepEqual(ready.status.reasons, ['present'])
  assert.equal(ready.info.system, 'gba')
  assert.throws(() => lockGame(ready.game, dir), {code: 'EBUSY'})
  await assert.rejects(openRunner({root: dir, rom: keypadRom()}), {code: 'EBUSY', type: 'failure'})
  await presentToMemory({request,ready})
  const start = await request('advance', {}, 40)
  assert.equal(start.status.frameNumber, 3)
  const i = keypadLog((await request('memory')).result).count
  await Promise.all([request('key', {action: 'l', down: true}, 41),
    request('key', {action: 'l', down: false}, 46)])
  const stepped = await request('advance', {}, 80)
  assert.equal(stepped.result.frame.pixels.length, 240 * 160)
  assert.deepEqual(keypadLog((await request('memory')).result).samples.slice(i), [512, 0])
  const menu = await request('event', {type: 'menu'})
  assert.equal((await request('advance', {}, 700)).status.frameNumber, menu.status.frameNumber)
  await assert.rejects(request('key', {}, 100), /monotonic/)
  await assert.rejects(request('unknown'), {type: 'failure', action: 'unknown'})
  assert.equal((await close()).code, 0)
  await close()
  await assert.rejects(request('status'), /closed/)
  const second = await play(t, dir)
  assert.equal(matchesReply(second.ready, ready), false)
  assert.equal(matchesReply(second.ready, {...second.ready, branch: ready.branch}), false)
  assert.equal(matchesReply(second.ready, {...second.ready, sequence: 10}), false)
  assert.equal(matchesReply(second.ready, second.ready), true)
})

test('a duplicate operation and stale session or branch never mutate game state', async t => {
  const {dir} = storageFixture(t)
  const child = fork(new URL('../../src/app/v1-entry.mjs', import.meta.url), ['runner', 'session', 'branch'],
    {serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc']})
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 5000).unref()
  child.once('exit', () => clearTimeout(watchdog))
  const exit = once(child, 'exit')
  t.after(async () => { if (child.connected) child.disconnect(); await exit })
  const send = (sequence, action, data, fields) =>
    child.send({session: 'session', branch: 'branch', at: 0, sequence, action, data, ...fields})
  const replies = []
  child.on('message', msg => replies.push(msg))
  const result = once(child, 'message')
  send(1, 'open', {origin: 0, purpose: 'play', rom: keypadRom(), root: dir, scripted: true})
  assert.equal((await result)[0].type, 'ready')
  const done = once(child, 'message')
  send(1, 'event', {type: 'presented'})
  send(2, 'event', {type: 'menu'}, {session: 'previous'})
  send(2, 'event', {type: 'blur'}, {branch: 'previous'})
  send(3, 'event', {type: 'presented'})
  send(2, 'status', {})
  assert.deepEqual((await done)[0].status.reasons, ['present'])
  assert.deepEqual(replies.map(r => r.action), ['open', 'status'])
  child.disconnect()
  assert.deepEqual(await exit, [0, null])
})

test('a lost parent channel stops the real-time runner and releases ownership', {timeout: 5000}, async t => {
  const {dir} = storageFixture(t)
  const client = await play(t, dir, {scripted: false})
  await presentToMemory(client)
  await assert.rejects(client.request('advance'), {type: 'failure'})
  await delay(150)
  const paused = await client.request('event', {type: 'menu'})
  assert.ok(paused.status.frameNumber > 0)
  await delay(50)
  assert.equal((await client.request('status')).status.frameNumber, paused.status.frameNumber)
  const then = performance.now()
  assert.deepEqual(await client.disconnect(), {code: 0, signal: null})
  assert.ok(performance.now() - then < 2000)
  lockGame(client.ready.game, dir).close()
})

test('scripted recovery can use a test-only console without a native core', async t => {
  const {dir} = storageFixture(t)
  const {request, ready} = await play(t, dir, {system: 'simulated', purpose: 'recovery',
    rom: simulated.probe('fixture.sim').rom})
  assert.equal(ready.info.snapshots, false)
  await presentToMemory({request,ready})
  assert.equal((await request('advance', {}, 30)).status.frameNumber, 2)
  assert.equal((await request('key', {action: 'jump', down: true})).result, 'consumed')
  const step = await request('advance', {}, 70)
  assert.equal(step.status.frameNumber, 4)
  assert.equal(step.result.frame.buttons, 0)
  assert.equal(step.result.stats.serializationAttempts, 0)
})

test('host mute, zero-frame speed taps, focus and detach invalidate old stereo', async t => {
  const {dir} = storageFixture(t)
  const {request,ready} = await play(t, dir, {audioSink: 'offline', preferences: {volume: 70, muteFastForward: true}})
  const key = (action, at, down = true, repeated = false) => request('key', {action, down, repeated}, at)
  await presentToMemory({request,ready})
  const start = await request('advance', {}, 40)
  assert.ok(start.audio.metrics.depth > 0)
  assert.equal(start.audio.effectiveVolume, 70)
  await key('fastForward', 41)
  await key('fastForward', 42, false)
  const tap = await request('advance', {}, 42)
  assert.equal(tap.status.frameNumber, start.status.frameNumber)
  assert.equal(tap.audio.stream, start.audio.stream + 2)
  assert.equal(tap.audio.metrics.depth, 0)
  await key('fastForward', 43)
  const fast = await request('advance', {}, 100)
  assert.equal(fast.status.speed, 4)
  assert.equal(fast.audio.metrics.depth, 0)
  await key('fastForward', 101, false)
  assert.ok((await request('advance', {}, 140)).audio.metrics.depth > 0)
  assert.equal((await key('mute', 141)).audio.effectiveVolume, 0)
  assert.equal((await key('mute', 142, true, true)).audio.effectiveVolume, 0)
  assert.equal((await key('mute', 143)).audio.effectiveVolume, 70)
  assert.equal((await key('quieter', 144)).audio.volume, 60)
  assert.equal((await request('event', {type: 'blur'})).audio.running, false)
  await request('event', {type: 'focus'})
  assert.equal((await key('mute', 150)).result, 'consumed')
  assert.equal((await request('advance', {}, 190)).audio.effectiveVolume, 60)
  assert.equal((await key('detach', 191)).audio.metrics.depth, 0)
})

test('scripted play checkpoints at five active seconds, on blur and at clean close', async t => {
  const {dir} = storageFixture(t)
  const first = await play(t, dir)
  await presentToMemory(first)
  await first.request('key', {action: 'fastForward', down: true})
  for (let n = 1; n <= 5; ++n) {
    const report = await first.request('advance', {}, n * 1000)
    assert.equal(report.saves.sequence, n === 5 ? 1 : 0)
    assert.equal(report.status.activeMs, n * 1000)
  }
  const blur = await first.request('event', {type: 'blur'})
  assert.equal(blur.saves.sequence, 2)
  await first.request('event', {type: 'blur'})
  assert.equal((await first.request('advance', {}, 9000)).saves.sequence, 2)
  await first.request('event', {type: 'focus'})
  await first.request('key', {action: 'a', down: true})
  const last = await first.request('advance', {}, 9200)
  assert.equal(last.status.activeMs, 5200)
  const bytes = (await first.request('memory')).result
  assert.equal((await first.close()).code, 0)
  const second = await play(t, dir)
  assert.equal(second.ready.resumed, true)
  assert.equal(second.ready.status.frameNumber, last.status.frameNumber)
  assert.equal(second.ready.status.activeMs, last.status.activeMs)
  assert.equal(second.ready.status.speed, 1)
  assert.deepEqual((await second.request('memory')).result, bytes)
  assert.deepEqual((await second.request('advance', {}, 10)).result.frame.pixels, last.result.frame.pixels)
  await second.close()
})

test('a stopped OpenTUI child cannot block controller input or a real GBA tap', {timeout: 12000}, async t => {
  const {root, dir} = storageFixture(t)
  const runner = await play(t, dir)
  const output = join(root, 'screen')
  const fd = openSync(output, 'w')
  const view = await openView({fd, width: 90, height: 27})
  closeSync(fd)
  t.after(() => view.disconnect())
  assert.equal(view.ready.direct, true)
  assert.equal(view.ready.physicalInput, false)
  assert.equal(view.ready.controlled, true)
  assert.equal(view.ready.columns, 90)
  assert.ok(view.ready.capacity > 0)
  assert.notEqual(view.pid, runner.pid)
  await presentToMemory(runner)
  await runner.request('advance', {}, 40)
  const start = keypadLog((await runner.request('memory')).result).count
  const input = new PassThrough()
  const modes = [], sent = []
  input.isTTY = true
  input.setRawMode = value => { modes.push(value); input.isRaw = value }
  const restore = claimKeyboard(input, bytes => {
    sent.push(runner.request('key', {action: 'l', down: bytes[0] === 1}, bytes[0] === 1 ? 41 : 46))
  })
  assert.throws(() => claimKeyboard(input, () => {}), /already in use/)
  assert.equal(input.listenerCount('data'), 1)
  const parentWrites = t.mock.method(process.stdout, 'write')
  let acknowledged = false, paint
  process.kill(view.pid, 'SIGSTOP')
  try {
    paint = view.request('text', 'screen054').then(() => { acknowledged = true })
    input.write(Buffer.from([1]))
    input.write(Buffer.from([0]))
    await Promise.all(sent)
    await runner.request('advance', {}, 80)
    const samples = keypadLog((await runner.request('memory')).result).samples
    assert.deepEqual(samples.slice(start), [512, 0])
    assert.equal(acknowledged, false)
  } finally {
    process.kill(view.pid, 'SIGCONT')
    restore()
    restore()
  }
  assert.deepEqual(modes, [true, false])
  assert.equal(input.listenerCount('data'), 0)
  await paint
  const info = await view.request('reply', Buffer.from('\x1b[4;432;720t'))
  assert.deepEqual(info.pixels, {width: 720, height: 432})
  await assert.rejects(view.request('reply', Buffer.from('D')))
  await view.request('control', Buffer.from('\x1b[?1004$p'))
  assert.equal((await view.close()).code, 0)
  assert.equal(parentWrites.mock.callCount(), 0)
  parentWrites.mock.restore()
  const bytes = readFileSync(output, 'utf8')
  assert.match(bytes, /screen054/)
  assert.ok(bytes.lastIndexOf('\x1b[?1004$p') > bytes.indexOf('screen054'))
  assert.ok(bytes.includes('\x1b[?1049h') && bytes.includes('\x1b[?1049l'))
  await runner.close()
})
