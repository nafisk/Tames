import assert from 'node:assert/strict'
import {test} from 'node:test'
import {execFileSync} from 'node:child_process'
import {gba, systemProfile, systems} from '../../src/systems/profile.mjs'
import {adapterFor} from '../../src/systems/adapter.mjs'
import {build} from '../fixtures/records.mjs'
import {mgba, openGame} from '../../src/systems/mgba/mgba.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {retroPad} from '../../src/systems/mgba/mgba-input.mjs'
import {testConsole, simulated} from '../fixtures/console.mjs'

const profile = systemProfile({...gba, id: 'test', extension: '.test', name: 'Test system',
  width: 320, height: 240, aspect: 4 / 3, fps: 60, sampleRate: 30000, clock: 'none',
  memory: ['none', 'sram'], bindings: {jump: 'j', duck: 'k'}, probe: path => path === 'ok.test'})

function example(t, details = {}, methods = {}) {
  const close = t.mock.fn()
  const core = {close, describe: () => ({...profile, build, memory: 'none', clock: false,
    maxStateBytes: 0, ...details}),
    step: buttons => [...buttons], reset() {}, resetAudio() {}, ...methods}
  return {close, core, adapter: adapterFor(profile, {open: () => core})}
}

test('the GBA registry and action checks load without opening the emulator or native libraries', () => {
  assert.deepEqual(systems, [gba])
  assert.deepEqual(gba.bindings, {up: 'up', down: 'down', left: 'left', right: 'right',
    a: 'z', b: 'x', l: 'a', r: 's', start: 'return', select: 'backspace'})
  assert.deepEqual([gba.width, gba.height, gba.aspect, gba.sampleRate], [240, 160, 1.5, 65536])
  assert.throws(() => { gba.bindings.a = 'bad' })
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    const load = process.getBuiltinModule
    process.getBuiltinModule = name => {
      if (name === 'node:ffi') throw Error('unexpected native load')
      return load(name)
    }
    await import('../../src/systems/profile.mjs')
    await import('../../src/systems/adapter.mjs')
  `], {cwd: import.meta.dirname})
})

test('a different console accepts only its own logical buttons and reports actual rates', t => {
  const {adapter, close} = example(t)
  assert.ok(adapter.probe('ok.test'))
  const instance = adapter.open()
  const {width, height, fps, sampleRate} = instance.describe()
  assert.deepEqual([width, height, fps, sampleRate], [320, 240, 60, 30000])
  assert.deepEqual(instance.step(['jump', 'duck', 'jump']), ['jump', 'duck'])
  assert.throws(() => instance.step(['a']), /logical button/)
  instance.close()
  instance.close()
  assert.equal(close.mock.callCount(), 1)
  assert.throws(() => instance.step(), {code: 'ECLOSED'})
})

test('reject broken declarations before use and close an invalid opened driver once', t => {
  for (const change of [{fps: 0}, {fps: NaN}, {fps: Infinity}, {sampleRate: -1}, {sampleRate: 48000.5},
    {width: 0}, {height: 65536}, {aspect: 0}, {channels: 1}]) {
    assert.throws(() => systemProfile({...profile, ...change}))
    const {adapter, close} = example(t, change)
    assert.throws(() => adapter.open())
    assert.equal(close.mock.callCount(), 1)
  }
  for (const change of [{memory: 'unknown'}, {clock: true}, {maxStateBytes: 1 << 29}]) {
    const {adapter, close} = example(t, change)
    assert.throws(() => adapter.open())
    assert.equal(close.mock.callCount(), 1)
  }
  assert.throws(() => systemProfile({...profile, bindings: {left: 'k', right: 'k'}}))
  assert.throws(() => systemProfile({...profile, id: '../test'}))
})

test('commands and visible actions use the same save capability and never invoke unavailable operations', t => {
  const called = t.mock.fn()
  const {adapter} = example(t, {maxStateBytes: 128}, {capture: called})
  const session = adapter.open()
  for (const action of ['autosave', 'detach', 'slots', 'save-slot', 'load-slot', 'undo', 'switch-rollback']) {
    const check = session.capability(action)
    assert.equal(check.enabled, false)
    assert.match(check.reason, /exact positions/)
    assert.throws(() => session.perform(action, called), {code: 'EUNSUPPORTED', message: check.reason})
  }
  assert.throws(() => session.capture(), {code: 'EUNSUPPORTED'})
  assert.throws(() => session.restore({}), {code: 'EUNSUPPORTED'})
  assert.throws(() => session.perform('unsupported', called), {code: 'EUNSUPPORTED'})
  assert.equal(called.mock.callCount(), 0)
  for (const action of ['play', 'pause', 'reset', 'leave-without-saving'])
    assert.equal(session.perform(action, () => 'OK'), 'OK')
  session.close()
})

test('checkpoint support does not imply memory import or export', t => {
  const {adapter} = example(t, {memory: 'sram', maxStateBytes: 512},
    {capture: () => 'captured', restore: value => value, readMemory: () => Buffer.from([3])})
  const session = adapter.open()
  assert.equal(session.capture(), 'captured')
  assert.equal(session.restore('test'), 'test')
  assert.deepEqual(session.readMemory(), Buffer.from([3]))
  assert.equal(session.capability('detach').enabled, true)
  assert.equal(session.capability('export-memory').enabled, false)
  assert.equal(session.capability('import-memory').enabled, false)
  assert.throws(() => session.seedMemory(Buffer.from([3])), {code: 'EUNSUPPORTED'})
  session.close()
})

test('all ten logical buttons use the libretro bit order, including both shoulders', () => {
  const ids = {b: 0, select: 2, start: 3, up: 4, down: 5, left: 6, right: 7, a: 8, l: 10, r: 11}
  for (const key of gba.buttons) assert.equal(retroPad([key]), 1 << ids[key])
  assert.equal(retroPad(['a', 'r', 'l', 'right']), 0xd80)
  assert.throws(() => retroPad(['missing']))
})

test('another native open cannot close or reset the running player', () => {
  const rom = testRom()
  const first = mgba.open(rom)
  try {
    const info = first.describe()
    assert.equal(info.sampleRate, gba.sampleRate)
    assert.ok(Math.abs(info.fps - gba.fps) < 0.0001)
    for (let frame = 0; frame < 6; frame++) first.step()
    const before = first.readMemory()
    assert.equal(before[1], 1)
    assert.throws(() => mgba.open(rom), {code: 'EBUSY'})
    assert.throws(() => openGame(rom), {code: 'EBUSY'})
    assert.throws(() => mgba.open(Buffer.alloc(256)), /header/)
    assert.deepEqual(first.readMemory(), before)
    const press = first.step(['a', 'left'])
    assert.equal(first.readMemory()[0], before[0] + 1)
    assert.equal(press.pixels[(before[0] + 1) * 240], 0xffffba18)
    assert.ok(press.samples instanceof Int16Array && press.samples.length > 0 && !(press.samples.length % 2))
    const release = first.step()
    assert.equal(release.pixels[(before[0] + 2) * 240], 0xff4afbbd)
    assert.equal(press.pixels[(before[0] + 1) * 240], 0xffffba18)
    first.resetAudio()
    first.reset()
    for (let frame = 0; frame < 6; frame++) first.step()
    assert.equal(first.readMemory()[1], 2)
  } finally { first.close(); first.close() }
  const next = mgba.open(rom)
  try {
    first.close()
    assert.throws(() => first.step(), {code: 'ECLOSED'})
    for (let frame = 0; frame < 6; frame++) next.step()
    assert.equal(next.readMemory()[1], 1)
  } finally { next.close() }
})

test('invalid ROMs, partial restore failures and repeated close leave no native owner', () => {
  const rom = testRom()
  assert.throws(() => openGame(Buffer.alloc(191)), /uncompressed/)
  assert.throws(() => openGame(Buffer.alloc(512)), /header/)
  for (let n = 0; n < 3; ++n) assert.throws(() => openGame(rom, {build: 'unknown'}), /different/)
  const game = openGame(rom)
  game.close()
  game.close()
  for (const action of [() => game.run(1, 0), () => game.setVolume(60), () => game.ram(),
    () => game.checkpoint(), () => game.audioFrames]) assert.throws(action, {code: 'ECLOSED'})
  const reopened = openGame(rom)
  try {
    reopened.run(10, 0)
    assert.equal(reopened.ram()[1], 1)
  } finally { reopened.close() }
})

test('scripted console trace handles the first repeat, row padding, aspect changes and stereo timing', () => {
  const {adapter, stats} = testConsole()
  assert.ok(!systems.includes(simulated))
  const {rom, identity} = adapter.probe('fixture.sim')
  assert.equal(identity.system, 'simulated')
  assert.throws(() => adapter.probe('fixture.gba'))
  const session = adapter.open(rom)
  try {
    const trace = [[], ['jump'], ['duck'], ['duck', 'dash'], ['jump', 'dash'], []]
    const steps = trace.map(keys => session.step(keys))
    assert.deepEqual(steps.map(s => s.buttons), [0, 1, 2, 6, 5, 0])
    assert.deepEqual(steps.map(s => s.duplicate), [false, false, true, true, false, false])
    assert.equal(steps[0].pixels, null)
    assert.equal(steps[1].pixels.length, 320 * 240)
    assert.equal(steps[1].pixels[0], 0xff020100)
    assert.equal(steps[1].pixels[320], 0xff020101)
    assert.equal(steps[1].pixels.at(-1), 0xff0240ef)
    assert.deepEqual(steps[2].pixels, steps[1].pixels)
    assert.deepEqual(steps[3].pixels, steps[1].pixels)
    assert.equal(steps[2].geometryChanged, false)
    assert.equal(steps[3].geometryChanged, true)
    assert.equal(steps[3].aspect, 16 / 9)
    assert.equal(steps[4].pixels[0], 0xff050500)
    assert.equal(steps[5].pixels.at(-1), 0xff063fef)
    assert.equal(session.describe().aspect, 16 / 9)
    assert.deepEqual([...steps[3].samples.slice(0, 4)], [400, -7000, 401, -7001])
    assert.deepEqual([...steps[3].samples.slice(-2)], [899, -7499])
    let pairs = steps.reduce((total, s) => total + s.samples.length / 2, 0)
    while (stats.steps < 60) pairs += session.step().samples.length / 2
    assert.equal(pairs, 30000)
    assert.equal(session.describe().fps, 60)
    session.resetAudio()
    assert.equal(stats.audioResets, 1)
    session.reset()
    assert.equal(session.step().pixels, null)
    assert.deepEqual(session.step(['jump']).pixels, steps[1].pixels)
  } finally { session.close() }
  assert.equal(stats.closes, 1)
  assert.equal(stats.serializationAttempts, 0)
})

test('switching from GBA to simulated and back preserves the GBA trace and never serializes the test console', () => {
  function runGba() {
    const player = mgba.open(testRom())
    try {
      const trace = []
      for (let i = 0; i < 12; ++i) {
        const {pixels, samples} = player.step(i % 2 ? ['a'] : [])
        trace.push({pixels, samples, pos: player.readMemory()[0]})
      }
      return trace
    } finally { player.close() }
  }
  const first = runGba()
  const {adapter, stats} = testConsole()
  const session = adapter.open(adapter.probe('fixture.sim').rom)
  try {
    assert.equal(session.describe().snapshots, false)
    for (const action of ['autosave', 'detach', 'slots', 'undo', 'switch-rollback']) {
      const check = session.capability(action)
      assert.equal(check.enabled, false)
      assert.match(check.reason, /exact positions/)
      assert.throws(() => session.perform(action, session.capture), {code: 'EUNSUPPORTED'})
    }
    assert.throws(() => session.restore({}), {code: 'EUNSUPPORTED'})
    assert.equal(session.step(['dash']).buttons, 4)
    assert.ok(session.capability('leave-without-saving').enabled)
  } finally { session.close() }
  assert.deepEqual(runGba(), first)
  assert.equal(stats.serializationAttempts, 0)
})
