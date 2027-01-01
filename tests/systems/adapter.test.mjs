import assert from 'node:assert/strict'
import {test} from 'node:test'
import {execFileSync} from 'node:child_process'
import {gba, systemProfile} from '../../src/systems/profile.mjs'
import {adapterFor} from '../../src/systems/adapter.mjs'
import {build} from '../fixtures/records.mjs'
import {mgba, openGame} from '../fixtures/mgba.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {retroPad} from '../../src/systems/mgba/mgba-input.mjs'
import {testConsole, simulated} from '../fixtures/console.mjs'
import fs from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {boundaryIdentity, checkBoundary, checkBuildId, checkSystem, checksum,
  fingerprintId} from '../../src/contracts/records.mjs'
import {expectedBuild} from '../../src/systems/mgba/compat.mjs'
import {gbaLimits, gbaMaxBytes, gbaMinBytes, identifyGba, readGba,
  validateGba} from '../../src/systems/identity.mjs'
import {checkBridgeName, createRegistry, systemDescriptor} from '../../src/systems/registry.mjs'
import {descriptors, descriptorForExtension, gbaDescriptor,
  hasSystem, prepareBoundary, profileFor, profileForExtension, registry, resolveSystem,
  systems, verifyBoundary, verifyBuildFor,
  verifyProbeRequest} from '../fixtures/mgba.mjs'
import {bridgePathFor, loadAdapter, openAdapter, probeBuild} from '../fixtures/mgba.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const profile = systemProfile({...gba, id: 'test', extension: '.test', name: 'Test system',
  width: 320, height: 240, aspect: 4 / 3, fps: 60, sampleRate: 30000, clock: 'none',
  memory: ['none', 'sram'], bindings: {jump: 'j', duck: 'k'}, probe: path => path === 'ok.test'})

function example(t, details = {}, methods = {}, system = profile) {
  const close = t.mock.fn()
  const core = {close, describe: () => ({...system, build, memory: 'none', clock: false,
    maxStateBytes: 0, ...details}),
    step: buttons => ({buttons:[...buttons], width:system.width, height:system.height, aspect:system.aspect,
      pixels:null, duplicate:false, samples:new Int16Array()}), reset() {}, resetAudio() {}, ...methods}
  return {close, core, adapter: adapterFor(system, {open: () => core})}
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
  assert.deepEqual(instance.step(['jump', 'duck', 'jump']).buttons, ['jump', 'duck'])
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

test('a save profile requires exact checkpoints and access to declared memory before play', t => {
  const maxStateBytes = gba.save.stateBytes(32768)
  const details = {build: candidateBuild, memory: 'sram', portableMemory: true, maxStateBytes}
  const oversized = {payloads: {state: Buffer.alloc(maxStateBytes + 1)}}
  const methods = {capture: () => oversized, restore: t.mock.fn(), readMemory: () => Buffer.alloc(1), seedMemory() {}}
  for (const [change, missing, error] of [
    [{build: gbBuild}, {}, {code: 'EINCOMPATIBLE'}],
    [{maxStateBytes: gba.save.maxima.state + 1}, {}, RangeError],
    [{maxStateBytes: maxStateBytes - 1}, {}, RangeError],
    [{maxStateBytes: 0}, {}, {code: 'EUNSUPPORTED'}],
    [{}, {capture: undefined}, {code: 'EUNSUPPORTED'}],
    [{}, {restore: undefined}, {code: 'EUNSUPPORTED'}],
    [{}, {readMemory: undefined}, {code: 'EUNSUPPORTED'}],
    [{}, {seedMemory: undefined}, {code: 'EUNSUPPORTED'}]
  ]) {
    const {adapter, close} = example(t, {...details, ...change}, {...methods, ...missing}, gba)
    assert.throws(() => adapter.open(), error)
    assert.equal(close.mock.callCount(), 1)
  }
  const {adapter, close} = example(t, details, methods, gba)
  const session = adapter.open()
  try {
    assert.throws(() => session.readMemory(), {code: 'EMEMORY'})
    assert.throws(() => session.capture(), {code: 'ECHECKPOINT'})
    assert.throws(() => session.restore(oversized), {code: 'ECHECKPOINT'})
    assert.equal(methods.restore.mock.callCount(), 0)
    assert.equal(close.mock.callCount(), 0)
  } finally { session.close() }
  assert.equal(close.mock.callCount(), 1)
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

test('closed GBA-only registry exposes pure descriptors without loading a core', () => {
  assert.deepEqual(registry.systems, [gba])
  assert.equal(registry.systems[0], gba)
  assert.deepEqual(descriptors, [gbaDescriptor])
  assert.deepEqual(registry.ids, ['gba'])
  assert.equal(hasSystem('gba'), true)
  assert.equal(resolveSystem('gba'), gbaDescriptor)
  assert.equal(profileFor('gba'), gba)
  assert.equal(gbaDescriptor.system, 'gba')
  assert.equal(gbaDescriptor.model, 'gba')
  assert.equal(gbaDescriptor.factory, 'mgba-gba')
  assert.equal(gbaDescriptor.bridge, 'bridge.dylib')
  assert.deepEqual(gbaDescriptor.defaultBuild, expectedBuild)
  assert.equal(gbaDescriptor.defaultBuildId, fingerprintId(expectedBuild))
  assert.deepEqual(gbaDescriptor.buildIds, [fingerprintId(expectedBuild)])
  assert.equal(gbaDescriptor.acceptsBuild(expectedBuild), true)
  assert.equal(gbaDescriptor.acceptsBuild(fingerprintId(expectedBuild)), true)
  assert.equal(gbaDescriptor.acceptsBuild({...expectedBuild, abi: expectedBuild.abi + 1}), false)
  assert.equal(gbaDescriptor.acceptsBuild('0'.repeat(64)), false)
  assert.deepEqual(verifyBuildFor('gba', expectedBuild), {
    system: 'gba', build: expectedBuild, buildId: fingerprintId(expectedBuild)
  })
  assert.throws(() => verifyBuildFor('gba', {...expectedBuild, abi: expectedBuild.abi + 1}),
    {code: 'EINCOMPATIBLE'})

  assert.throws(() => { registry.systems = [] })
  assert.throws(() => { registry.descriptors.push(gbaDescriptor) })
  assert.throws(() => { gbaDescriptor.bridge = '../evil.dylib' })
  assert.throws(() => { gbaDescriptor.builds.push(build) })
  assert.throws(() => { gbaDescriptor.buildIds.push('0'.repeat(64)) })
  assert.throws(() => { gbaDescriptor.defaultBuild.abi = 99 })
  assert.throws(() => { gbaDescriptor.memorySizes.flash.push(1) })

  for (const bad of ['gb', 'gbc', 'snes', 'simulated', 'GBA', '', null, undefined,
    'constructor', 'prototype', '__proto__', '../gba', 'gba/..', './gba',
    'gba/bridge.dylib', '/tmp/bridge.dylib', 'bridge.dylib', 'gba\0']) {
    assert.equal(hasSystem(bad), false)
    assert.throws(() => resolveSystem(bad), {code: 'EUNSUPPORTED'})
    assert.throws(() => profileFor(bad), {code: 'EUNSUPPORTED'})
  }

  assert.equal(descriptorForExtension('game.gba'), gbaDescriptor)
  assert.equal(descriptorForExtension('/tmp/GAME.GBA'), gbaDescriptor)
  assert.equal(descriptorForExtension('.gba'), gbaDescriptor)
  assert.equal(profileForExtension('game.gba'), gba)
  assert.equal(profileForExtension('.hidden.GBA'), gba)
  for (const ext of ['.gb', '.gbc', '.zip', '.sim', 'game.gb', 'game.gbc',
    '../.gba', 'dir/.gba', '', 'game.gba\0', null]) {
    assert.equal(descriptorForExtension(ext), null)
    assert.equal(profileForExtension(ext), null)
  }

  for (const badBridge of ['../bridge.dylib', '/tmp/bridge.dylib', 'sub/bridge.dylib',
    'bridge.so', '.bridge.dylib', 'bridge..dylib', 'bridge.dylib\0', '']) {
    assert.throws(() => checkBridgeName(badBridge))
    assert.throws(() => systemDescriptor({profile, factory: 'test', bridge: badBridge, builds: [build]}))
  }
  assert.throws(() => systemDescriptor({profile, factory: 'test', bridge: 'test.dylib', builds: []}))
  assert.throws(() => systemDescriptor({profile, factory: 'test', bridge: 'test.dylib', builds: [build, {...build}]}))
  assert.throws(() => systemDescriptor({profile, factory: 'test', bridge: 'test.dylib', builds: [build], extra: true}))
  const forged = Object.freeze({system: 'gba', bridge: '/tmp/evil.dylib', profile: gba, acceptsBuild: () => true})
  assert.throws(() => createRegistry([forged]))

  const customDesc = systemDescriptor({profile: simulated, factory: 'simulated', bridge: null, builds: [build]})
  const localReg = createRegistry([gbaDescriptor, customDesc])
  assert.equal(localReg.has('simulated'), true)
  assert.equal(hasSystem('simulated'), false)
  assert.deepEqual(registry.ids, ['gba'])

  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import {registerHooks} from 'node:module'
    const load = process.getBuiltinModule
    process.getBuiltinModule = name => {
      if (name === 'node:ffi') throw Error('unexpected native load')
      return load(name)
    }
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === 'node:ffi') throw Error('unexpected native load')
        const result = next(specifier, context)
        if (result.url === 'node:ffi' || result.url.endsWith('/src/systems/mgba/load.mjs') ||
            result.url.endsWith('/src/systems/mgba/mgba.mjs'))
          throw Error('unexpected core dependency: ' + specifier)
        return result
      }
    })
    await import('../../src/contracts/records.mjs')
    await import('../../src/systems/identity.mjs')
    const {gba} = await import('../../src/systems/profile.mjs')
    await import('../../src/systems/adapter.mjs')
    const reg = await import('../../src/systems/registry.mjs')
    const rom = Buffer.alloc(192)
    rom[3] = 0xea
    rom[0xb2] = 0x96
    const desc = reg.resolveSystem('gba')
    if (desc.bridge !== 'bridge.dylib') throw Error('unexpected bridge')
    const sent = reg.prepareBoundary({system: 'gba', rom})
    const received = reg.verifyBoundary(structuredClone(sent.identity),
      {rom: new Uint8Array(rom), build: desc.defaultBuild})
    if (received.game.digest !== gba.identify(rom).digest) throw Error('digest mismatch')
    reg.verifyProbeRequest({system: 'gba'})
  `], {cwd: import.meta.dirname})
})

test('GBA header checks and 192 bytes through 32 MiB bounds reject adjacent failures', t => {
  assert.equal(gbaMinBytes, 192)
  assert.equal(gbaMaxBytes, 32 * 1024 * 1024)
  assert.deepEqual(gbaLimits, {minBytes: 192, maxBytes: 32 * 1024 * 1024})
  assert.equal(gba.minBytes, 192)
  assert.equal(gba.maxBytes, 32 * 1024 * 1024)
  for (const change of [{minBytes: 0}, {minBytes: -1}, {minBytes: 512, maxBytes: 256},
    {maxBytes: 64 * 1024 * 1024 + 1}, {model: '../gba'}, {validate: 'bad'}])
    assert.throws(() => systemProfile({...profile, ...change}))

  const minRom = Buffer.from(testRom().subarray(0, 192))
  assert.doesNotThrow(() => validateGba(minRom))
  assert.deepEqual(identifyGba(minRom), {system: 'gba', digest: checksum(minRom)})
  assert.deepEqual(gba.identify(minRom), {system: 'gba', digest: checksum(minRom)})

  const maxRom = Buffer.alloc(gbaMaxBytes)
  minRom.copy(maxRom)
  assert.doesNotThrow(() => validateGba(maxRom))
  assert.equal(identifyGba(maxRom).digest, checksum(maxRom))

  const belowMin = minRom.subarray(0, 191)
  const aboveMax = Buffer.alloc(gbaMaxBytes + 1)
  minRom.copy(aboveMax)
  for (const bad of [Buffer.alloc(0), belowMin, aboveMax]) {
    assert.throws(() => validateGba(bad), /uncompressed/)
    assert.throws(() => identifyGba(bad), /uncompressed/)
    assert.throws(() => prepareBoundary({system: 'gba', rom: bad}), /uncompressed/)
  }

  for (const opcode of [0x00, 0xe9, 0xeb]) {
    const bad = Buffer.from(minRom)
    bad[3] = opcode
    assert.throws(() => validateGba(bad), /header/)
  }
  for (const fixed of [0x00, 0x95, 0x97]) {
    for (const at of [4, 0x9f]) {
      const bad = Buffer.from(minRom)
      bad.fill(0, 4, 0xa0)
      bad[at] = 1
      bad[0xb2] = fixed
      assert.throws(() => validateGba(bad), /header/)
    }
  }
  const homebrew = Buffer.from(minRom)
  homebrew.fill(0, 4, 0xa0)
  homebrew[0xa0] = 0x41
  homebrew[0xb2] = 0x00
  assert.doesNotThrow(() => validateGba(homebrew))

  const bios = Buffer.alloc(192)
  for (let offset = 2; offset < 28; offset += 4) bios.writeUInt16LE(0xea00, offset)
  bios[0xb2] = 0x96
  assert.throws(() => validateGba(bios), /firmware/)
  for (const seventh of [0xea01, 0xe900]) {
    const nonBios = Buffer.from(bios)
    nonBios.writeUInt16LE(seventh, 26)
    assert.doesNotThrow(() => validateGba(nonBios))
  }

  const backing = Buffer.alloc(256, 0x55)
  minRom.copy(backing, 32)
  const view = new Uint8Array(backing.buffer, backing.byteOffset + 32, 192)
  assert.deepEqual(identifyGba(view), {system: 'gba', digest: checksum(minRom)})

  const shared = new Uint8Array(new SharedArrayBuffer(192))
  minRom.copy(shared)
  assert.throws(() => validateGba(shared), /uncompressed/)
  assert.throws(() => identifyGba(shared), /uncompressed/)
  for (const bad of [null, undefined, 'gba', new ArrayBuffer(192), new Uint16Array(96), [...minRom]])
    assert.throws(() => validateGba(bad), /uncompressed/)

  const {root} = storageFixture(t)
  const file = join(root, 'bounds.gba')
  fs.writeFileSync(file, minRom)
  assert.equal(gba.probe(file).rom.length, 192)
  fs.truncateSync(file, 191)
  assert.throws(() => readGba(file), /regular/)
  fs.writeFileSync(file, minRom)
  fs.truncateSync(file, gbaMaxBytes)
  assert.equal(readGba(file).rom.length, gbaMaxBytes)
  fs.truncateSync(file, gbaMaxBytes + 1)
  assert.throws(() => readGba(file), /regular/)

  const target = join(root, 'target.gba')
  const link = join(root, 'link.gba')
  fs.writeFileSync(target, minRom)
  fs.symlinkSync(target, link)
  assert.throws(() => readGba(link, {noFollow: true}))
  assert.throws(() => readGba(join(root, 'game.gb')), /uncompressed/)
  assert.throws(() => readGba(join(root, 'game.gba\0')), /uncompressed/)
})

test('both ends of IPC verify system, digest and build locally and reject path injection', () => {
  const rom = testRom()
  const expectedDigest = checksum(rom)
  const expectedBuildId = fingerprintId(expectedBuild)
  const prepared = prepareBoundary({system: 'gba', rom})
  assert.deepEqual(prepared.identity, {system: 'gba', digest: expectedDigest, buildId: expectedBuildId})
  assert.equal(Object.isFrozen(prepared.identity), true)
  assert.deepEqual(boundaryIdentity({system: 'gba', digest: expectedDigest}, expectedBuild), prepared.identity)
  assert.deepEqual(boundaryIdentity({system: 'gba', digest: expectedDigest}, expectedBuildId), prepared.identity)
  assert.equal(checkSystem('gba'), 'gba')
  assert.equal(checkBuildId(expectedBuildId), expectedBuildId)
  assert.throws(() => checkSystem('../gba'))
  assert.throws(() => checkBuildId('not-a-hash'))

  for (const bad of [
    {system: 'gb', rom},
    {system: 'simulated', rom},
    {system: '../gba', rom},
    {rom},
    {system: 'gba', rom, bridge: '/tmp/evil.dylib'},
    {system: 'gba', rom, bridgePath: '/tmp/evil.dylib'},
    {system: 'gba', rom, path: '/tmp/evil.dylib'},
    {system: 'gba', rom, module: '../../tests/fixtures/console.mjs'},
    {system: 'gba', rom, factory: 'simulated'}
  ]) assert.throws(() => prepareBoundary(bad))

  assert.throws(() => prepareBoundary({system: 'gba', rom, digest: '0'.repeat(64)}), {code: 'EIDENTITY'})
  assert.throws(() => prepareBoundary({system: 'gba', rom, build: {...expectedBuild, abi: 99}}),
    {code: 'EINCOMPATIBLE'})
  assert.throws(() => prepareBoundary({system: 'gba', rom, buildId: '0'.repeat(64)}),
    {code: 'EINCOMPATIBLE'})
  assert.throws(() => prepareBoundary({system: 'gba', rom, build: expectedBuild, buildId: '0'.repeat(64)}),
    {code: 'EINCOMPATIBLE'})

  for (const wire of [structuredClone(prepared.identity), JSON.parse(JSON.stringify(prepared.identity))]) {
    const clonedRom = new Uint8Array(structuredClone(rom))
    const verified = verifyBoundary(wire, {rom: clonedRom, build: expectedBuild})
    assert.equal(verified.descriptor, gbaDescriptor)
    assert.equal(verified.profile, gba)
    assert.deepEqual(verified.game, {system: 'gba', digest: expectedDigest})
    assert.deepEqual(verified.identity, prepared.identity)
  }

  const badProto = JSON.parse(
    JSON.stringify(prepared.identity).replace(/\}$/, ',"__proto__":{"bridge":"/tmp/evil.dylib"}}'))
  for (const bad of [
    {...prepared.identity, system: 'gb'},
    {...prepared.identity, system: 'simulated'},
    {...prepared.identity, system: 'constructor'},
    {...prepared.identity, system: '../gba'},
    {...prepared.identity, bridge: '/tmp/evil.dylib'},
    {...prepared.identity, bridgePath: '/tmp/evil.dylib'},
    {...prepared.identity, path: '/tmp/evil.dylib'},
    {...prepared.identity, module: '../../tests/fixtures/console.mjs'},
    {system: 'gba', digest: expectedDigest},
    Object.assign(Object.create(null), prepared.identity),
    badProto
  ]) assert.throws(() => verifyBoundary(bad, {rom}))

  assert.throws(() => verifyBoundary(prepared.identity, {rom, bridge: '/tmp/evil.dylib'}))

  const flipped = Buffer.from(rom)
  flipped[flipped.length - 1] ^= 1
  assert.throws(() => verifyBoundary(prepared.identity, {rom: flipped}), {code: 'EIDENTITY'})

  const badRom = Buffer.alloc(192)
  const forgedForBadRom = {system: 'gba', digest: checksum(badRom), buildId: expectedBuildId}
  assert.throws(() => verifyBoundary(forgedForBadRom, {rom: badRom}), /header/)

  assert.throws(() => verifyBoundary({...prepared.identity, buildId: '0'.repeat(64)}, {rom}),
    {code: 'EINCOMPATIBLE'})
  assert.throws(() => verifyBoundary(prepared.identity, {rom, build: {...expectedBuild, abi: 99}}),
    {code: 'EINCOMPATIBLE'})

  assert.throws(() => checkBoundary({...prepared.identity, digest: '0'.repeat(64)}, prepared.identity),
    {code: 'EIDENTITY'})
  assert.throws(() => checkBoundary({...prepared.identity, system: 'other'}, prepared.identity),
    {code: 'EIDENTITY'})
  assert.throws(() => checkBoundary({...prepared.identity, buildId: '0'.repeat(64)}, prepared.identity),
    {code: 'EINCOMPATIBLE'})

  assert.equal(verifyProbeRequest('gba'), gbaDescriptor)
  assert.equal(verifyProbeRequest({system: 'gba'}), gbaDescriptor)
  for (const bad of ['gb', 'simulated', '../gba', '/tmp/bridge.dylib', {},
    {system: 'gba', bridge: '/tmp/evil.dylib'}, {system: 'gba', path: '/tmp/evil.dylib'}, null])
    assert.throws(() => verifyProbeRequest(bad))
})

test('native loader resolves bridges locally, verifies build and ROM identity and refuses path selection', () => {
  const expectedPath = fileURLToPath(new URL('../../.native/legacy/bridge.dylib', import.meta.url))
  assert.equal(bridgePathFor('gba'), expectedPath)
  assert.equal(bridgePathFor({system: 'gba'}), expectedPath)
  for (const bad of ['gb', 'simulated', '../bridge.dylib', '/tmp/bridge.dylib', 'bridge.dylib',
    {system: 'gba', bridge: '/tmp/evil.dylib'}, {system: 'gba', path: '/tmp/evil.dylib'}]) {
    assert.throws(() => bridgePathFor(bad))
    assert.throws(() => probeBuild(bad))
    assert.throws(() => loadAdapter(bad))
  }

  const probed = probeBuild('gba')
  assert.equal(probed.system, 'gba')
  assert.deepEqual(probed.build, expectedBuild)
  assert.equal(probed.buildId, fingerprintId(expectedBuild))
  assert.equal(Object.isFrozen(probed), true)
  assert.deepEqual(probeBuild({system: 'gba'}), probed)

  const rom = testRom()
  const {identity} = prepareBoundary({system: 'gba', rom, build: probed.build})
  const session = openAdapter(structuredClone(identity), new Uint8Array(structuredClone(rom)))
  try {
    const info = session.describe()
    assert.equal(info.system, 'gba')
    assert.equal(fingerprintId(info.build), identity.buildId)
    for (let frame = 0; frame < 4; frame++) session.step()
    const before = session.readMemory()
    assert.throws(() => openAdapter({...identity, system: 'gb'}, rom), {code: 'EUNSUPPORTED'})
    assert.throws(() => openAdapter({...identity, system: 'simulated'}, rom), {code: 'EUNSUPPORTED'})
    assert.throws(() => openAdapter({...identity, system: '../gba'}, rom))
    assert.throws(() => openAdapter({...identity, bridge: '/tmp/evil.dylib'}, rom))
    assert.throws(() => openAdapter(identity, rom, {bridge: '/tmp/evil.dylib'}))
    assert.throws(() => openAdapter(identity, rom, {path: '/tmp/evil.dylib'}))
    assert.throws(() => openAdapter(identity, rom, {module: '../../tests/fixtures/console.mjs'}))
    const altered = Buffer.from(rom)
    altered[altered.length - 1] ^= 1
    assert.throws(() => openAdapter(identity, altered), {code: 'EIDENTITY'})
    assert.throws(() => openAdapter(identity, Buffer.alloc(191)), /uncompressed/)
    assert.throws(() => openAdapter(identity, Buffer.alloc(gbaMaxBytes + 1)), /uncompressed/)
    assert.throws(() => openAdapter({...identity, buildId: '0'.repeat(64)}, rom), {code: 'EINCOMPATIBLE'})
    assert.deepEqual(session.readMemory(), before)
  } finally { session.close() }

  const bound = loadAdapter('gba')
  assert.equal(bound.system, 'gba')
  assert.equal(bound.descriptor, gbaDescriptor)
  assert.equal(bound.profile, gba)
  assert.equal(Object.hasOwn(bound, 'bridgePath'), false)
  assert.deepEqual(bound.probeBuild(), probed)
  const reopened = bound.open(rom, {boundary: identity})
  try { assert.equal(reopened.describe().system, 'gba') }
  finally { reopened.close() }
  assert.throws(() => bound.open(rom))
  assert.throws(() => bound.open(rom, {boundary:identity, bridge:'/tmp/evil.dylib'}))
  assert.throws(() => bound.open(rom, {boundary: {...identity, system: 'other'}}), {code: 'EIDENTITY'})

  execFileSync(process.execPath, ['--experimental-ffi', '--input-type=module', '-e', `
    import fs from 'node:fs'
    import assert from 'node:assert/strict'
    import {testRom} from '../../src/diagnostics/test-rom.mjs'
    import {verifyBoundary, verifyProbeRequest} from '../fixtures/mgba.mjs'
    import {openAdapter, probeBuild} from '../fixtures/mgba.mjs'
    const received = JSON.parse(fs.readFileSync(0, 'utf8'))
    const rom = testRom()
    const desc = verifyProbeRequest({system: received.system})
    const probed = probeBuild({system: desc.system})
    verifyBoundary(received, {rom, build: probed.build})
    const session = openAdapter(received, rom)
    try {
      assert.equal(session.describe().system, 'gba')
      assert.ok(session.step().samples instanceof Int16Array)
    } finally { session.close() }
    assert.throws(() => openAdapter({...received, bridge: '/tmp/evil.dylib'}, rom))
    assert.throws(() => openAdapter({...received, system: 'gb'}, rom), {code: 'EUNSUPPORTED'})
  `], {cwd: import.meta.dirname, input: JSON.stringify(identity)})
})
import {homedir} from 'node:os'
import {avTolerance, verifyAv} from '../../src/systems/adapter.mjs'
import {candidateBuild, gbBuild} from '../../src/systems/mgba/compat.mjs'
import {expectedSystems} from '../../scripts/verify-release.mjs'
import {loadedCandidateBuild, openCandidateGba} from '../../src/systems/mgba/candidate.mjs'
import {candidateBridgePath, loadCandidateAdapter, openCandidateAdapter,
  probeCandidateBuild} from '../../src/systems/mgba/load.mjs'
import {inspectCandidateBuild} from '../../src/app/probe.mjs'
import {coldPicture} from '../../src/runtime/frame.mjs'
import {gbaSave} from '../../src/systems/mgba/compat.mjs'

function ensureCandidateStaged() {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
  const path = candidateBridgePath('gba')
  let ready = false
  if (fs.existsSync(path)) {
    try {
      for (const id of expectedSystems) probeCandidateBuild(id)
      ready = true
    } catch { ready = false }
  }
  if (!ready) execFileSync('sh', ['build-core.sh'], {cwd: repoRoot, stdio: 'pipe'})
  return repoRoot
}

function minimalV11NoneState() {
  const size = gbaSave.stateBytes(0)
  const buf = Buffer.alloc(size)
  buf.writeUInt32LE(0x0100000b, 0)
  buf.writeInt8(0, 0x2e0)
  const end = size - 16
  buf.writeUInt32LE(4, end - 32)
  buf.writeUInt32LE(16, end - 28)
  buf.writeBigUInt64LE(BigInt(end), end - 24)
  return buf
}

function mockCandidateBind(overrides = {}) {
  const stats = {
    openCalls: 0, closeCalls: 0, stepCalls: 0, libCloseCalls: 0,
    saveCalls: 0, restoreCalls: 0, ramWriteCalls: 0, clockSetCalls: 0
  }
  const stateBytes = minimalV11NoneState()
  const buildJson = Buffer.from(JSON.stringify(overrides.build ?? candidateBuild) + '\0')
  let frameStatus = 0
  let lastError = 0
  const functions = {
    gba_build(dst, cap) {
      if (cap < buildJson.length) return 0
      buildJson.copy(dst)
      return buildJson.length - 1
    },
    gba_open() { stats.openCalls++; return 1 },
    gba_close() { stats.closeCalls++ },
    gba_width: () => gba.width,
    gba_height: () => gba.height,
    gba_aspect: () => gba.aspect,
    gba_fps: () => gba.fps,
    gba_sample_rate: () => gba.sampleRate,
    gba_last_error: () => lastError,
    gba_frame_status: () => frameStatus,
    gba_seed_frame(src, len) {
      if (len !== gbaSave.maxima.frame) return 0
      frameStatus = 2
      return 1
    },
    gba_step(_buttons, out, outBytes, samples, sampleBytes) {
      stats.stepCalls++
      if (outBytes !== gbaSave.maxima.frame) { lastError = 8; return -8 }
      if (!sampleBytes || sampleBytes % 4) { lastError = 10; return -10 }
      for (let i = 0; i < outBytes; i += 4) {
        out[i] = 0x11; out[i + 1] = 0x22; out[i + 2] = 0x33; out[i + 3] = 0xff
      }
      samples.fill(0, 0, 1024 * 4)
      frameStatus = 1
      return 1024
    },
    gba_reset() { frameStatus = 0 },
    gba_reset_audio() {},
    gba_state_size: () => stateBytes.length,
    gba_save(dst, len) { stats.saveCalls++; stateBytes.copy(dst, 0, 0, len); return 1 },
    gba_restore() { stats.restoreCalls++; return 1 },
    gba_ram_type: () => 0,
    gba_ram_size: () => 0,
    gba_read_ram: () => 1,
    gba_write_ram() { stats.ramWriteCalls++; return 1 },
    gba_get_clock: () => 0,
    gba_set_clock() { stats.clockSetCalls++; return 1 },
    gba_civil_time() {},
    ...overrides.functions
  }
  const setLastError = value => { lastError = value }
  const setFrameStatus = value => { frameStatus = value }
  const bind = () => ({functions, lib: {close() { stats.libCloseCalls++ }}})
  return {bind, functions, stats, setLastError, setFrameStatus}
}

function writeLibretroHeader(inc) {
  const mgbaSrc = join(homedir(), 'Developer', 'termgba-mgba')
  const libretroHeader = execFileSync('git', ['-C', mgbaSrc, 'show',
    candidateBuild.revision + ':src/platform/libretro/libretro.h'], {
    encoding: 'utf8',
    env: {...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1'}
  })
  fs.writeFileSync(join(inc, 'libretro.h'), libretroHeader)
}

test('libretro owns one software step and restores exact state, live memory and repeat timing',
  {skip: process.platform !== 'darwin' || process.arch !== 'arm64'}, async t => {
    const {root, snapshot} = storageFixture(t)
    const repo = join(import.meta.dirname, '../..')
    const native = join(root, '.native')
    fs.mkdirSync(native, {mode:0o700})
    writeLibretroHeader(root)
    function compile(source, name) {
      const file = join(native, name)
      execFileSync('cc', ['-std=c11', '-dynamiclib', '-O2', '-Wall', '-Wextra', '-Werror',
        '-I' + root, join(repo, source), '-o', file])
      return checksum(fs.readFileSync(file))
    }
    const bridge = 'libretro-host.dylib', core = 'callback.dylib'
    const libretro = {platform:'darwin', arch:'arm64', core, library:'Callback fixture', version:'1',
      options:{}, hostDigest:compile('native/libretro/host.c', bridge),
      coreDigest:compile('tests/native/libretro-test.c', core)}

    // Only the private copy registers the two freshly built images. Exercise the
    // production stage, child rechecks and loader with no optional core installed.
    fs.cpSync(join(repo, 'src'), join(root, 'src'), {recursive:true})
    const systems = join(root, 'src/systems')
    const file = join(systems, 'registry.mjs')
    const entry = {factory:'libretro', bridge, builds:[build], libretro}
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('export const registry = createRegistry([', `
      import {systemProfile} from './profile.mjs'
      const initial = {width:2,height:2,aspect:1,fps:60,sampleRate:48000,channels:2}
      const fixture = systemProfile({...initial,id:'callback',name:'Callback',extension:'.bin',
        firmware:'none',probe(){},memory:['none','sram'],clock:'optional',bindings:{a:'z'},
        modes:[initial,{...initial,width:1,aspect:0.5},
          {...initial,height:1,aspect:2,fps:50,sampleRate:32000}],
        save:{stateBase:1,stateBytes:() => 1,clockFormat:'rtc',maxima:{state:2,battery:1,clock:1},
          memorySizes:{none:[0],sram:[1]},portable:() => false,accepts:b => b.adapter === 'fixture',
          layout(kind,clock,size,length) {
            if (!this.memorySizes[kind]?.includes(size) || clock !== (size ? 'rtc' : 'none'))
              throw Error('Invalid fixture memory.')
            return length
          }}})
      export const registry = createRegistry([{profile:fixture,...${JSON.stringify(entry)}},
    `))
    const {registry} = await import(file)
    const {stageBridge, bridgeEnvironment} = await import(join(systems, 'adapter.mjs'))
    const stage = stageBridge(registry.resolve('callback'))
    t.after(stage.close)
    const script = join(root, 'check.mjs')
    fs.writeFileSync(script, `
      import assert from 'node:assert/strict'
      import {sealSnapshot} from './src/contracts/snapshot.mjs'
      import {resetTrial} from './src/runtime/trial.mjs'
      import {registry} from './src/systems/registry.mjs'
      import {loadCandidateAdapter} from './src/systems/libretro.mjs'
      const adapter = loadCandidateAdapter('callback')
      const boundary = rom => registry.prepareBoundary({system:'callback',rom}).identity
      const open = (identity,rom) => adapter.open(rom,{boundary:identity})
      function load(id) {
        const rom = Buffer.of(id)
        return open(boundary(rom),rom)
      }
      async function reset(id,input,seeded) {
        const rom = Buffer.of(id)
        const ticket = {kind:'reset',identity:boundary(rom)}
        const {result} = await resetTrial(open,{ticket,rom,input})
        assert.deepEqual(result.seeded,seeded)
        assert.equal(result.frames,1)
      }
      let plain, saved
      const session = load(0)
      try {
        const first = session.step(['a'])
        const colors = [0xffff0000,0xff00ff00,0xff0000ff,0xffffffff]
        assert.deepEqual([...first.pixels],colors)
        assert.deepEqual([...first.samples],[101,-101,201,-200])
        plain = session.capture()
        first.pixels.fill(0)
        const repeat = session.step()
        assert.equal(repeat.duplicate,true)
        assert.deepEqual([...repeat.pixels],colors)
        assert.deepEqual([...repeat.samples],[100,-100,202,-200])
        assert.deepEqual([...first.samples],[101,-101,201,-200])
        const narrow = session.step()
        assert.deepEqual([narrow.width,narrow.height,narrow.aspect,narrow.fps],[1,2,0.5,60])
        assert.deepEqual([...narrow.pixels],[colors[0],colors[2]])
        assert.throws(() => session.step(),/Invalid libretro output/)
      } finally { session.close() }
      await reset(0,plain,{})
      const other = load(1)
      try {
        const wide = other.step()
        assert.deepEqual([wide.width,wide.height,wide.aspect,wide.fps,wide.sampleRate],[2,1,2,50,32000])
        assert.deepEqual([...wide.pixels],[0xff123456,0xff789abc])
        assert.deepEqual([...wide.samples],[-1,1])
        saved = other.capture()
        assert.deepEqual(saved.payloads.battery,Buffer.of(0xa5))
        assert.deepEqual(saved.payloads.clock,Buffer.of(0x5a))
        assert.throws(() => other.seedCartridge(saved),{code:'EBUSY'})
        assert.throws(() => other.step(['a']),/Invalid libretro output/)
      } finally { other.close() }
      const mixed = load(1)
      try { assert.throws(() => mixed.step(['a']),/Invalid libretro output/) }
      finally { mixed.close() }

      const resumed = load(1)
      try {
        const restored = resumed.restore(saved)
        assert.deepEqual(resumed.capture(),saved)
        assert.deepEqual(resumed.readMemory(),saved.payloads.battery)
        const next = resumed.step()
        assert.deepEqual([next.duplicate,next.fps,next.sampleRate],[true,50,32000])
        assert.deepEqual(next.pixels,restored.pixels)
        assert.deepEqual([...next.samples],[-2,2])
      } finally { resumed.close() }
      await reset(1,saved,{battery:saved.hashes.battery,clock:saved.hashes.clock})

      // These are sealed, profile-valid inputs. The loaded core must agree.
      for (const [state,error] of [[Buffer.of(1),/cartridge layout/],
        [Buffer.of(2,2),/Restored cartridge/],[Buffer.of(3,3),/memory or clock/],
        [Buffer.of(4,4),/Restored state/]]) {
        const input = sealSnapshot({...saved,payloads:{...saved.payloads,state}},() => adapter.profile.save)
        const bad = load(1)
        assert.throws(() => bad.restore(input),error)
        assert.throws(() => bad.step(),{code:'ECLOSED'})
      }
      assert.throws(() => load(2),/state size/)
      for (const id of [3,4]) assert.throws(() => load(id),/memory size/)
    `)
    execFileSync(process.execPath, ['--experimental-ffi', script],
      {...bridgeEnvironment(stage), argv0:'tames-core-probe', timeout:5000})
    assert.deepEqual(snapshot(), [])
  })

test('C injection harness verifies exact AV, 0.01% tolerance, stride, first repeat, overflow and callbacks', t => {
  const {root, env, snapshot} = storageFixture(t)
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
  const inc = join(root, 'inc')
  fs.mkdirSync(inc)
  writeLibretroHeader(inc)
  fs.writeFileSync(join(inc, 'build-info.h'),
    '#define TAMES_BUILD_JSON ' + JSON.stringify(JSON.stringify(candidateBuild)) + '\n' +
    '#define TAMES_STATE_VERSION ' + candidateBuild.serialization + 'u\n')
  const binary = join(root, 'check-bridge-v4')
  execFileSync('cc', ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror',
    '-I' + inc, '-I' + join(repoRoot, 'native', 'mgba'),
    join(repoRoot, 'native', 'mgba', 'bridge-v4.c'),
    join(repoRoot, 'tests', 'native', 'bridge-v4-test.c'),
    '-o', binary])
  execFileSync(binary, [], {cwd: root, env})
  assert.deepEqual(snapshot(), [])
})

test('verifyAv and adapterFor enforce exact geometry/rate and 0.01% aspect/fps before first use', t => {
  assert.equal(avTolerance, 0.0001)
  assert.doesNotThrow(() => verifyAv(gba, {
    width: 240, height: 160, sampleRate: 65536, channels: 2,
    fps: gba.fps * (1 + 0.00009), aspect: gba.aspect * (1 - 0.00009)
  }))
  assert.doesNotThrow(() => verifyAv(gba, {
    width: 240, height: 160, sampleRate: 65536, channels: 2,
    fps: gba.fps * (1 - 0.00009), aspect: gba.aspect * (1 + 0.00009)
  }))

  const failures = [
    {fps: 50},
    {fps: gba.fps},
    {fps: profile.fps * 1.00011},
    {fps: profile.fps * 0.99989},
    {fps: NaN},
    {fps: Infinity},
    {fps: -Infinity},
    {width: 240},
    {height: 160},
    {aspect: 16 / 9},
    {aspect: profile.aspect * 1.00011},
    {aspect: profile.aspect * 0.99989},
    {aspect: NaN},
    {aspect: Infinity},
    {aspect: -Infinity},
    {sampleRate: 48000},
    {sampleRate: profile.sampleRate - 1},
    {sampleRate: profile.sampleRate + 1},
    {sampleRate: NaN},
    {sampleRate: Infinity}
  ]
  for (const change of failures) {
    const step = t.mock.fn()
    const {adapter, close} = example(t, change, {step})
    assert.throws(() => adapter.open())
    assert.equal(close.mock.callCount(), 1)
    assert.equal(step.mock.callCount(), 0)
  }

  for (const badFrame of [null, [], false,
    {width:320,height:240,aspect:4/3,duplicate:true,pixels:new Uint32Array(320*240),samples:new Int16Array()},
    {width: 319, height: 240, aspect: 4 / 3, duplicate: false, pixels: new Uint32Array(320 * 240), samples: new Int16Array(4)},
    {width: 320, height: 240, aspect: NaN, duplicate: false, pixels: new Uint32Array(320 * 240), samples: new Int16Array(4)},
    {width: 320, height: 240, aspect: 4 / 3, duplicate: true, pixels: null, samples: new Int16Array(4)},
    {width: 320, height: 240, aspect: 4 / 3, duplicate: false, pixels: new Uint32Array(10), samples: new Int16Array(4)},
    {width: 320, height: 240, aspect: 4 / 3, duplicate: false, pixels: new Uint32Array(320 * 240), samples: new Int16Array(3)}
  ]) {
    const {adapter} = example(t, {}, {step: () => badFrame})
    const session = adapter.open()
    try { assert.throws(() => session.step([])) }
    finally { session.close() }
  }
})

test('candidate failure injections fail independently before presentation with zero writes', async t => {
  const rom = testRom()
  const {dir, snapshot} = storageFixture(t)
  const sentinelPath = join(dir, 'existing.bin')
  fs.writeFileSync(sentinelPath, Buffer.from('unchanged-save-bytes'))
  const beforeDisk = snapshot()

  async function launchAndPersist(mock) {
    let writes = 0
    const adapter = adapterFor(gba, {open: (bytes, options) => openCandidateGba(mock.bind, bytes, options)})
    const player = adapter.open(rom)
    try {
      const booted = await coldPicture(player)
      const cap = player.capture()
      fs.writeFileSync(join(dir, 'committed.bin'), cap.payloads.frame)
      writes++
      return {booted, cap, writes}
    } finally { player.close() }
  }

  const cases = [
    ['50 Hz fps', () => mockCandidateBind({functions: {gba_fps: () => 50}}), {code: 'EAV'}],
    ['50 Hz bridge reject', () => mockCandidateBind({functions: {gba_open: () => -5}}), {code: 'EAV'}],
    ['wrong geometry width', () => mockCandidateBind({functions: {gba_width: () => 160, gba_height: () => 144}}), {code: 'EAV'}],
    ['wrong geometry bridge reject', () => mockCandidateBind({functions: {gba_open: () => -3}}), {code: 'EAV'}],
    ['wrong aspect', () => mockCandidateBind({functions: {gba_aspect: () => 4 / 3}}), {code: 'EAV'}],
    ['aspect out of 0.01% tolerance', () => mockCandidateBind({functions: {gba_aspect: () => gba.aspect * 1.0002}}), {code: 'EAV'}],
    ['wrong sample rate', () => mockCandidateBind({functions: {gba_sample_rate: () => 48000}}), {code: 'EAV'}],
    ['off-by-one sample rate', () => mockCandidateBind({functions: {gba_sample_rate: () => 65537}}), {code: 'EAV'}],
    ['nonfinite fps', () => mockCandidateBind({functions: {gba_fps: () => NaN}}), TypeError],
    ['nonfinite aspect', () => mockCandidateBind({functions: {gba_aspect: () => Infinity}}), TypeError],
    ['nonfinite sample rate', () => mockCandidateBind({functions: {gba_sample_rate: () => Infinity}}), TypeError],
    ['bad stride / frame format', () => mockCandidateBind({functions: {gba_step: () => -8}}), {code: 'EFRAME'}],
    ['first repeat from bridge', () => mockCandidateBind({functions: {gba_step: () => -9}}), {code: 'EFIRSTREPEAT'}],
    ['first repeat status check', () => {
      const m = mockCandidateBind({functions: {gba_step: () => { m.setFrameStatus(2); return 64 }}})
      return m
    }, {code: 'EFIRSTREPEAT'}],
    ['audio overflow from bridge', () => mockCandidateBind({functions: {gba_step: () => -10}}), {code: 'EAUDIO'}],
    ['audio overflow sample count', () => mockCandidateBind({functions: {gba_step: () => 4097}}), {code: 'EAUDIO'}],
    ['invalid open callback', () => mockCandidateBind({functions: {gba_open: () => -7}}), {code: 'ECALLBACK'}],
    ['invalid step callback', () => mockCandidateBind({functions: {gba_step: () => -7}}), {code: 'ECALLBACK'}],
    ['missing first picture', () => mockCandidateBind({functions: {gba_step: () => -11}}), {code: 'ENOFRAME'}],
    ['swapped ABI 3 build', () => mockCandidateBind({build: expectedBuild}), /incompatible/]
  ]

  for (const [label, makeMock, expected] of cases) {
    const mock = makeMock()
    await assert.rejects(() => launchAndPersist(mock), expected, label)
    assert.equal(mock.stats.libCloseCalls, 1, label + ' must close native library')
    assert.equal(mock.stats.closeCalls, mock.stats.openCalls, label + ' must match close to open')
    assert.equal(mock.stats.saveCalls, 0, label + ' must not serialize state')
    assert.equal(mock.stats.ramWriteCalls, 0, label + ' must not write RAM')
    assert.equal(mock.stats.clockSetCalls, 0, label + ' must not write clock')
    assert.deepEqual(snapshot(), beforeDisk, label + ' must leave disk untouched')
  }

  // Positive control: a healthy candidate boots, captures and writes only after verified first picture.
  const healthy = mockCandidateBind()
  const ok = await launchAndPersist(healthy)
  assert.equal(ok.writes, 1)
  assert.equal(ok.booted.frame.width, 240)
  assert.equal(ok.booted.frame.height, 160)
  assert.equal(healthy.stats.libCloseCalls, 1)
  assert.equal(healthy.stats.closeCalls, 1)
  assert.equal(loadedCandidateBuild(healthy.functions).abi, 4)
})

test('staged ABI 4 candidate opens, boots and stays isolated from ABI 3 activation', async () => {
  ensureCandidateStaged()
  const rom = testRom()
  const probed = probeCandidateBuild('gba')
  assert.deepEqual(probed.build, candidateBuild)
  assert.equal(probed.buildId, fingerprintId(candidateBuild))
  assert.notEqual(probed.buildId, fingerprintId(expectedBuild))
  assert.equal((await inspectCandidateBuild()).abi, 4)

  const candidateIdentity = boundaryIdentity(gba.identify(rom), candidateBuild)
  const abi3Identity = boundaryIdentity(gba.identify(rom), expectedBuild)

  // Regression ABI 3 boundary rejects ABI 4; candidate boundary rejects ABI 3.
  assert.throws(() => openAdapter(candidateIdentity, rom), {code: 'EINCOMPATIBLE'})
  assert.throws(() => openCandidateAdapter(abi3Identity, rom), {code: 'EINCOMPATIBLE'})
  assert.throws(() => probeCandidateBuild('nes'), {code: 'EUNSUPPORTED'})
  for (const id of ['gbc', 'gb']) {
    if (expectedSystems.includes(id)) {
      const gbProbed = probeCandidateBuild(id)
      assert.equal(gbProbed.system, id)
      assert.deepEqual(gbProbed.build, gbBuild)
      assert.equal(gbProbed.buildId, fingerprintId(gbBuild))
    } else assert.throws(() => probeCandidateBuild(id), {code: 'EUNSUPPORTED'})
  }
  assert.throws(() => probeCandidateBuild({system: 'gba', bridge: '/tmp/evil.dylib'}))

  const bound = loadCandidateAdapter('gba')
  assert.equal(bound.system, 'gba')
  assert.deepEqual(bound.probeBuild(), probed)
  const session = bound.open(rom, {boundary: candidateIdentity})
  try {
    const info = session.describe()
    assert.equal(info.system, 'gba')
    assert.deepEqual(info.build, candidateBuild)
    assert.equal(info.width, 240)
    assert.equal(info.height, 160)
    assert.equal(info.sampleRate, 65536)
    assert.ok(Math.abs(info.aspect - gba.aspect) <= gba.aspect * avTolerance)
    assert.ok(Math.abs(info.fps - gba.fps) <= gba.fps * avTolerance)

    const booted = await coldPicture(session)
    assert.equal(booted.frame.width, 240)
    assert.equal(booted.frame.height, 160)
    assert.equal(booted.frame.pixels.length, 240 * 160)

    for (let i = 0; i < 6; ++i) session.step()
    const snap = session.capture()
    assert.deepEqual(snap.build, candidateBuild)
    const beforeRam = session.readMemory()
    assert.equal(beforeRam[1], 1)

    // Restore on the same ABI 4 candidate succeeds and preserves the picture.
    const restored = session.restore(snap)
    assert.deepEqual(Buffer.from(restored.pixels.buffer, restored.pixels.byteOffset, restored.pixels.byteLength),
      snap.payloads.frame)
    session.resetAudio()
    session.reset()
  } finally {
    session.close()
  }

  // Regression ABI 3 probe and adapter remain live and unchanged.
  assert.deepEqual(probeBuild('gba').build, expectedBuild)
})

test('closed adapters reject calls without disturbing a new owner on either ABI', async () => {
  ensureCandidateStaged()
  const rom = testRom()
  for (const [build,open] of [[expectedBuild,openAdapter],[candidateBuild,openCandidateAdapter]]) {
    const identity = boundaryIdentity(gba.identify(rom),build)
    const closed = open(identity,rom)
    try { assert.deepEqual(closed.describe().build,build) }
    finally { closed.close() }
    const next = open(identity,rom)
    try {
      next.step()
      const before = next.capture()
      closed.close()
      // Even invalid arguments must be rejected before any native access.
      const {close,flushMemory,modes,...methods} = closed
      assert.equal(modes,undefined)
      for (const [name,call] of Object.entries(methods))
        assert.throws(call,{code:'ECLOSED'},'ABI '+build.abi+' '+name)
      await assert.rejects(flushMemory({}),{code:'ECLOSED'})
      assert.deepEqual(next.capture(),before)
    } finally { next.close() }
  }
})

if (process.platform === 'win32') test('Windows private view pins images and rejects substitutions before attach', async () => {
  const {fork} = await import('node:child_process')
  const {once} = await import('node:events')
  const {text} = await import('node:stream/consumers')
  const {stageWindows} = await import('../../scripts/inputs.mjs')
  // WIN05 supplies a new, disposable protected directory and trusted receipts.
  const {Stage:stage,UcrtBin:bin,SystemRoot} = process.env
  const pin = stageWindows(stage,process.env,process.execPath)
  const entry = join(stage,'src/terminal/view/view.mjs')
  const dll = join(stage,'inputs/opentui.dll'), reader = join(stage,'images/images.dll')
  const cwd = join(stage,'cwd'), game = join(stage,'game'), path = join(stage,'path')
  for (const dir of [cwd,game,path]) fs.mkdirSync(dir)
  const marker = join(cwd,'attached')
  fs.writeFileSync(join(cwd,'marker.c'),`
    #include <windows.h>
    __declspec(dllexport) int marker_id(void) { return 6; }
    BOOL WINAPI DllMain(HINSTANCE self, DWORD reason, LPVOID reserved) {
      if (reason == DLL_PROCESS_ATTACH) {
        HANDLE file = CreateFileW(L"attached", GENERIC_WRITE, 0, NULL, CREATE_NEW, 0, NULL);
        if (file == INVALID_HANDLE_VALUE) return FALSE;
        CloseHandle(file);
      }
      return TRUE;
    }
  `)
  execFileSync(join(bin,'gcc.exe'),['-m64','-nostdlib','-shared','-Wl,--entry,DllMain',
    'marker.c','-o','marker.dll','-lkernel32'],{cwd,timeout:30000,
    env:{SystemRoot,PATH:bin+';'+join(SystemRoot,'System32'),TMP:cwd,TEMP:cwd}})
  const inert = fs.readFileSync(join(cwd,'marker.dll'))
  for (const dir of [cwd,game,path]) for (const name of ['opentui.dll','images.dll','bcrypt.dll'])
    fs.writeFileSync(join(dir,name),inert)

  async function run() {
    const child = fork(entry,[],{execPath:join(stage,'node.exe'),cwd,
      env:{SystemRoot,PATH:path+';'+game,OPENTUI_LIB_PATH:join(game,'opentui.dll')},
      execArgv:['--experimental-ffi','--no-global-search-paths'],signal:AbortSignal.timeout(15000),
      stdio:['ignore','ignore','pipe','ipc'],serialization:'advanced'})
    // A fork can exit after IPC disconnect without emitting close on Node 26.
    const done = Promise.all([once(child,'exit'),text(child.stderr)])
    let reply
    child.once('message',message => {
      reply = message
      child.disconnect()
    })
    child.send({sequence:1,type:'close'})
    const [[code,signal],error] = await done
    assert.equal(signal,null,error)
    return {code,error,reply}
  }
  const clean = await run()
  assert.equal(clean.code,0,clean.error)
  assert.equal(clean.reply?.ok,true)
  assert.equal(fs.existsSync(marker),false)
  for (const file of [reader,dll]) {
    const original = fs.readFileSync(file)
    fs.writeFileSync(file,inert)
    const refused = await run()
    assert.notEqual(refused.code,0)
    assert.match(refused.error,/registered digest/)
    assert.equal(fs.existsSync(marker),false)
    fs.writeFileSync(file,original)
  }

  // Make a fixture-only registration in this isolated copy. No runtime
  // argument or environment variable can select a replacement digest.
  const registration = join(stage,'registration.json'), registry = join(stage,'src/systems/registry.mjs')
  const record = JSON.parse(fs.readFileSync(registration))
  record.common.dll = checksum(inert)
  const bytes = JSON.stringify(record)
  fs.writeFileSync(dll,inert)
  fs.writeFileSync(registration,bytes)
  fs.writeFileSync(registry,fs.readFileSync(registry,'utf8').replace(pin,checksum(bytes)))
  const control = await run()
  assert.equal(fs.existsSync(marker),true,control.error)
  assert.notEqual(control.code,0,'marker has no OpenTUI interface')
  fs.unlinkSync(marker)

  // Seed an actual conflicting mapping before entering the unmodified
  // loader. Remove its own marker so only a second attach can recreate it.
  fs.writeFileSync(entry,`
    const {dlopen} = await import('node:ffi')
    const conflict = dlopen(${JSON.stringify(join(game,'bcrypt.dll'))},{marker_id:{arguments:[],return:'int32'}})
    if (conflict.functions.marker_id() !== 6) throw Error('Expected inert conflict.')
    const {unlinkSync} = await import('node:fs')
    unlinkSync('attached')
  `+fs.readFileSync(entry,'utf8'))
  const conflict = await run()
  assert.notEqual(conflict.code,0)
  assert.match(conflict.error,/loaded module/)
  assert.equal(fs.existsSync(marker),false)
})

test('Windows image verification has only guarded view, controller, storage, audio and core callers', async () => {
  const {checkProject,verifyBoundaries} = await import('../../scripts/verify-boundaries.mjs')
  const windows = 'src/systems/windows.mjs', view = 'src/terminal/view/view.mjs'
  const callers = [...checkProject()].filter(([,edges]) => edges.some(e => e.to === windows))
  assert.deepEqual(callers.map(([file]) => file).sort(),['src/app/app.mjs','src/data/player-worker.mjs','src/systems/audio.mjs',
    'src/systems/libretro.mjs','src/systems/mgba/load.mjs',view])
  const check = files => verifyBoundaries(new Map(Object.entries({[windows]:'',...files})))
  for (const file of ['src/app/probe.mjs','src/app/view-channel.mjs','src/runtime/trial.mjs','src/terminal/session.mjs'])
    assert.throws(() => check({[file]:"await import('../systems/windows.mjs')"}),/Windows loader/)
  assert.throws(() => check({[view]:"import '../../systems/windows.mjs'"}),/Windows loader/)
  for (const code of ["dlopen('audio.dll',symbols)",'dlopen(localAudio(dir),symbols)',
    "import {dlopen as other} from 'node:ffi'",'const load = dlopen'])
    assert.throws(() => check({'src/systems/audio.mjs':code}),/Windows|audio load/)
  assert.throws(() => check({[view]:"import './picture.mjs'; await import('../../systems/windows.mjs')",
    'src/terminal/view/picture.mjs':"import '@opentui/core'"}),/Static OpenTUI/)
  for (const code of ["dlopen(gamepad,{other:{}})","dlopen(restriction,{other:{}})","dlopen('other.dll',{})","import {dlopen as other} from 'node:ffi'",
    "k.LoadLibraryExW(wide(path),0n,0)",'const load = dlopen'])
    assert.throws(() => check({[windows]:code}),/Windows/)
})

// One file-backed section, with room for ordinary and delayed descriptors.
function peFixture() {
  const bytes = Buffer.alloc(2048), pe = 64, dirs = pe+136, section = pe+264
  const set = (offset,value) => bytes.writeUInt32LE(value,offset)
  set(0,0x5a4d)
  set(60,pe)
  set(pe,0x4550)
  set(pe+4,0x18664)
  set(pe+20,0x200200f0)
  set(pe+24,0x20b)
  set(pe+132,16)
  set(section+8,1536)
  set(section+12,4096)
  set(section+16,1536)
  set(section+20,512)
  set(dirs+8,4096)
  set(dirs+12,24)
  return {bytes,pe,dirs,set}
}

test('Windows gamepad requires three direct exports and five system imports without delay loading', async () => {
  const {checkGamepadImage} = await import('../../src/systems/adapter.mjs')
  const {bytes,pe,dirs,set} = peFixture()
  const imports = ['ADVAPI32.dll','KERNEL32.dll','USER32.dll','WTSAPI32.dll','XINPUT1_4.dll']
  const check = (list=imports) => {
    const names = Buffer.alloc(8192)
    list.forEach((name,i) => names.write(name,i*128))
    checkGamepadImage(names,list.length,bytes)
  }
  const rva = at => at-512+4096
  const table = 640
  set(pe+264+36,0x20000000)
  set(dirs,rva(table))
  set(dirs+4,256)
  set(table+20,3)
  set(table+24,3)
  set(table+28,rva(680))
  set(table+32,rva(692))
  set(table+36,rva(704))
  const labels = ['tames_gamepad_abi','tames_gamepad_close','tames_gamepad_sample']
  labels.forEach((name,i) => {
    set(680+4*i,rva(1024+i*32))
    set(692+4*i,rva(720+i*32))
    bytes.writeUInt16LE(i,704+2*i)
    bytes.write(name,720+i*32)
  })
  check()
  for (const list of [imports.slice(1),[...imports,'other.dll'],[...imports.slice(1),'user32.dll'],
    [...imports.slice(0,4),'xinput1_3.dll']]) assert.throws(() => check(list),/incompatible/)
  for (const [at,value] of [[dirs+13*8,4224],[dirs+13*8+4,64],[pe+40,4096],[pe+264+36,0],
    [table+20,4],[table+24,2],[table+28,0xffffffff],[680,rva(750)],[684,0],[704,0],[720,0]]) {
    const original = bytes.readUInt32LE(at)
    set(at,value)
    assert.throws(() => check(),/incompatible/)
    set(at,original)
  }
})

test('Windows restriction requires the three pinned system imports with no delay table',async () => {
  const {checkWindowsImports} = await import('../../src/systems/adapter.mjs')
  const {bytes,dirs,set} = peFixture()
  const names = Buffer.alloc(8192)
  ;['ADVAPI32.dll','KERNEL32.dll','ntdll.dll'].forEach((name,i) => names.write(name,i*128))
  checkWindowsImports(names,3,bytes)
  assert.throws(() => checkWindowsImports(names,2,bytes))
  assert.throws(() => checkWindowsImports(names,3,bytes,['kernel32.dll']))
  set(dirs+13*8,4224)
  assert.throws(() => checkWindowsImports(names,3,bytes))
})

test('Windows audio accepts exactly seven system imports and no delay table', async () => {
  const {checkAudioImports} = await import('../../src/systems/adapter.mjs')
  const {bytes,dirs,set} = peFixture()
  const expected = ['KERNEL32.dll','ole32.dll',...['math','private','runtime','stdio','string']
    .map(name => 'api-ms-win-crt-'+name+'-l1-1-0.dll')]
  function check(imports) {
    const names = Buffer.alloc(8192)
    imports.forEach((name,i) => names.write(name,i*128))
    checkAudioImports(names,imports.length,bytes)
  }
  check(expected)
  for (const altered of [expected.slice(1), [...expected,'winmm.dll'],
    ['ole32.dll',...expected.slice(1)], ['other/kernel32.dll',...expected.slice(1)]])
    assert.throws(() => check(altered),/incompatible/)
  set(dirs+13*8,4224)
  assert.throws(() => check(expected),/incompatible/)
  set(dirs+13*8,0)
  set(dirs+13*8+4,64)
  assert.throws(() => check(expected),/incompatible/)
})

test('Windows image bootstrap requires x64 and an empty import table before binding', async () => {
  const {checkImageReader} = await import('../../src/systems/adapter.mjs')
  const {bytes,pe,dirs} = peFixture()
  checkImageReader(bytes)
  for (const offset of [0,pe+4,pe+20,pe+24,pe+40,dirs+12,dirs+9*8,dirs+11*8,dirs+12*8,dirs+13*8,512,535]) {
    const changed = Buffer.from(bytes)
    changed[offset] ^= 1
    assert.throws(() => checkImageReader(changed),/incompatible/)
  }
  assert.throws(() => checkImageReader(bytes.subarray(0,520)))
})

if (process.platform !== 'win32') test('Windows image reader bounds both import tables and rejects unknown names', async t => {
  const {root,env} = storageFixture(t)
  const {dlopen} = await import('node:ffi')
  const {checkViewImports} = await import('../../src/systems/adapter.mjs')
  const path = join(root,'reader.so')
  execFileSync('cc',['-std=c11','-Wall','-Wextra','-Werror','-O2','-ffreestanding','-fPIC',
    process.platform === 'darwin' ? '-dynamiclib' : '-shared','native/windows/images.c','-o',path],{env})
  const {functions,lib} = dlopen(path,{
    tames_images_abi:{arguments:[],return:'int32'},
    tames_image_imports:{arguments:['buffer','uint32','buffer','uint32'],return:'int32'}
  })
  t.after(() => lib.close())
  assert.equal(functions.tames_images_abi(),1)
  const {bytes,pe,dirs,set} = peFixture()
  const names = Buffer.alloc(8192)
  const read = () => functions.tames_image_imports(bytes,bytes.length,names,names.length)
  set(dirs+12,40)
  set(512+12,4352)
  set(512+16,4608)
  bytes.write('KERNEL32.dll\0',768)
  set(dirs+13*8,4224)
  set(dirs+13*8+4,64)
  set(640,1)
  set(644,4480)
  bytes.write('user32.dll\0',896)
  assert.equal(read(),2)
  checkViewImports(names,2)
  for (const offset of [768,896]) {
    bytes[offset] ^= 1
    assert.throws(() => checkViewImports(names,read()),/incompatible/)
    bytes[offset] ^= 1
  }
  for (const [offset,value] of [[pe+4,0x1aa64],[dirs+12,20],[dirs+13*8+4,32],
    [640,0],[644,0xffffffff],[524,0],[dirs+8,0xfffffff0],[dirs+13*8,5630]]) {
    const saved = bytes.readUInt32LE(offset)
    set(offset,value)
    assert.equal(read(),-1)
    set(offset,saved)
  }
})
