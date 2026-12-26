import assert from 'node:assert/strict'
import {test} from 'node:test'
import {execFileSync} from 'node:child_process'
import {gba, systemProfile} from '../../src/systems/profile.mjs'
import {adapterFor} from '../../src/systems/adapter.mjs'
import {build} from '../fixtures/records.mjs'
import {mgba, openGame} from '../../src/systems/mgba/mgba.mjs'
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
import {checkBridgeName, createRegistry, descriptors, descriptorForExtension, gbaDescriptor,
  hasSystem, prepareBoundary, profileFor, profileForExtension, registry, resolveSystem,
  systems, systemDescriptor, verifyBoundary, verifyBuildFor,
  verifyProbeRequest} from '../../src/systems/registry.mjs'
import {bridgePathFor, loadAdapter, openAdapter, probeBuild} from '../../src/systems/mgba/load.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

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
  const expectedPath = fileURLToPath(new URL('../../.native/bridge.dylib', import.meta.url))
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
    import {verifyBoundary, verifyProbeRequest} from '../../src/systems/registry.mjs'
    import {openAdapter, probeBuild} from '../../src/systems/mgba/load.mjs'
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
