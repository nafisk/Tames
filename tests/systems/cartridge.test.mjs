import assert from 'node:assert/strict'
import {test} from 'node:test'
import {unlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {deflateRawSync, inflateRawSync} from 'node:zlib'
import {cartridges, cartridgeRom, clockRom, nesRom} from '../fixtures/cartridges.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {captureMoment} from '../../src/runtime/snapshot.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {stageGeneration} from '../../src/data/storage/generation.mjs'
import {checksum} from '../../src/contracts/records.mjs'
import {encodeRecord} from '../../src/data/storage/schema.mjs'
import {cartridgeEvidence, inspectCartridge} from '../../src/data/storage/portable.mjs'
import {keypadLog, keypadRom} from '../fixtures/keypad.mjs'
import {mgba, openGame, restoreCheckpoint} from '../fixtures/mgba.mjs'
import {openCandidateAdapter} from '../../src/systems/mgba/load.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {openRunner} from '../fixtures/legacy-runner.mjs'
import {presentToMemory} from '../fixtures/presentation.mjs'
import {initializeIndex} from '../../src/data/storage/index.mjs'
import {readGeneration} from '../../src/data/storage/read.mjs'
import {bridgeRecord, createRegistry, nesTrial, registry} from '../../src/systems/registry.mjs'
import {confirmSelection, inspectSelection} from '../../src/data/library/selection.mjs'

test('NES requires the private registration and pins the pair, controls and exact state sizes', () => {
  assert.equal(registry.has('nes'), false)
  assert.deepEqual(registry.candidates('.nes'), [])
  assert.throws(() => bridgeRecord(nesTrial), /Unsupported/)
  const trial = createRegistry([...registry.descriptors, nesTrial])
  const {profile, libretro, defaultBuild} = trial.resolve('nes')
  assert.equal(trial.forExtension('probe.NES'), nesTrial)
  assert.equal(defaultBuild.patch, checksum(JSON.stringify([libretro.hostDigest, libretro.coreDigest])))
  assert.deepEqual(libretro.options, {fceumm_region:'NTSC'})
  assert.deepEqual(profile.bindings, {up:'up', down:'down', left:'left', right:'right',
    a:'z', b:'x', start:'return', select:'backspace'})
  assert.deepEqual(profile.speeds, [1, 4])
  assert.deepEqual(profile.modes, [{width:256, height:240, aspect:128 / 105,
    fps:1008307711 / 16777215, sampleRate:48000, channels:2}])
  const save = trial.saveProfile('nes', defaultBuild)
  assert.equal(save.portable('none'), false)
  assert.deepEqual(save.maxima, {state:33472, frame:245760, battery:0, clock:0})
  for (const size of [25272, 25351, 33472]) assert.equal(save.layout('none', 'none', 0, size), size)
  for (const size of [25271, 25273, 25350, 25352, 33471, 33473])
    assert.throws(() => save.layout('none', 'none', 0, size), /state length/)
  assert.throws(() => save.layout('none', 'none', 1, 25272), /cartridge/)
  assert.throws(() => save.layout('none', 'rtc', 0, 25272), /cartridge/)
})

test('NES accepts exact NROM sizes and rejects trainers and variants before import', async t => {
  const {root, snapshot} = storageFixture(t)
  const file = join(root, 'probe.NES')
  const registry = createRegistry([nesTrial])
  const {profile} = nesTrial
  const rom = nesRom()
  const game = {system:'nes', digest:checksum(rom)}
  writeFileSync(file, rom)
  assert.deepEqual(profile.probe(file).identity, game)
  const selection = await inspectSelection(file, {registry})
  assert.deepEqual(selection.game, game)
  assert.deepEqual((await confirmSelection(selection)).rom, rom)
  for (const prg of [1, 2]) for (const chr of [0, 1]) {
    const bytes = Buffer.alloc(16 + prg * 16384 + chr * 8192)
    bytes.set(rom.subarray(0, 16))
    bytes.set([prg, chr, 1], 4)
    assert.equal(profile.identify(bytes).digest, checksum(bytes))
  }
  for (const [offset, value] of [[0,0], [4,0], [4,3], [5,2], [6,2], [6,4], [6,8], [6,16],
    [7,1], [7,2], [7,8], [7,16], [8,1], [9,1], [10,2], [15,1]]) {
    const invalid = Buffer.from(rom)
    invalid[offset] = value
    assert.throws(() => profile.identify(invalid), /mapper 0/)
  }
  const trained = Buffer.concat([rom.subarray(0, 16), Buffer.alloc(512), rom.subarray(16)])
  trained[6] = 4
  const other = Buffer.from(rom)
  other[6] = 16
  for (const invalid of [trained, other, rom.subarray(0, -1), Buffer.concat([rom, Buffer.alloc(1)])]) {
    writeFileSync(file, invalid)
    await assert.rejects(inspectSelection(file, {registry}), {code:'EIO'})
    assert.deepEqual(snapshot(), [])
  }
})

test('playable NROM fixtures require their own CHR ROM or RAM state layout', () => {
  const {profile} = nesTrial
  const layout = (rom, size) => profile.save.layout('none', 'none', 0, size, rom)
  for (const [chrRam, size, wrong, digest] of [
    [false, 25272, 33472, '1e2fecc8ece24917f997dc007d796e58dfcf0ed412b6eb93027c8a66052b112b'],
    [true, 33472, 25272, 'c4045c9f0cda5803e72ffeadafacaba985fbf743bbaf70d17872e69eb9ec6388']
  ]) {
    const rom = nesRom({chrRam})
    assert.equal(rom.length, chrRam ? 16400 : 24592)
    assert.deepEqual([...rom.subarray(4, 7)], [1, chrRam ? 0 : 1, 0])
    assert.equal(profile.identify(rom).digest, digest)
    assert.equal(layout(rom, size), size)
    assert.throws(() => layout(rom, wrong), /state length/)
  }
  assert.throws(() => nesRom({mmc3:true, chrRam:true}), /requires CHR ROM/)
})

test('NES bounds MMC3 banks, board options and state size independently of NROM', () => {
  const {profile} = nesTrial
  const layout = (rom, size) => profile.save.layout('none','none',0,size,rom)
  const make = (prg, chr, flags = 0x40) => {
    const bytes = Buffer.alloc(16 + prg * 16384 + chr * 8192)
    bytes.set([0x4e,0x45,0x53,0x1a,prg,chr,flags])
    return bytes
  }
  for (const rom of [make(2,1), nesRom({mmc3:true}), make(32,32,0x41)]) {
    profile.validate(rom)
    assert.equal(layout(rom, 25351), 25351)
  }
  for (const [prg, chr] of [[1,1],[3,1],[64,1],[2,0],[2,3],[2,64]])
    assert.throws(() => profile.validate(make(prg,chr)))
  for (const [offset, value] of [[6,0x42],[6,0x48],[7,1],[7,8],[7,16],[8,1],[9,1],[15,1]]) {
    const invalid = make(2,1)
    invalid[offset] = value
    assert.throws(() => profile.validate(invalid))
  }
  assert.throws(() => layout(nesRom(), 25351), /state length/)
  for (const size of [25272,33472]) assert.throws(() => layout(make(2,1), size), /state length/)
})

for (const {id, type, size} of cartridges) {
  test(id + ' detects the actual device and separates restart from exact resume', () => {
    const rom = cartridgeRom(id)
    const game = openGame(rom)
    let saved, position, memory, next, nextMemory
    const flash = id.startsWith('flash')
    try {
      game.run(14, 0)
      position = game.pixels.slice()
      saved = game.checkpoint()
      // The pinned version 11 state records the detected device at 0x2e0.
      // This distinguishes 128 KiB flash from an undetected maximum buffer.
      const raw = inflateRawSync(Buffer.from(saved.state, 'base64'), {maxOutputLength: 4 << 20})
      assert.equal(raw.readUInt32LE(0), 0x0100000b)
      assert.equal(raw.readInt8(0x2e0), type)
      memory = game.ram()
      assert.equal(memory.length, size)
      if (size) {
        assert.equal(memory[0], flash ? 0xfe : 1)
        assert.equal(memory[1], 0xff)
        assert.equal(memory.at(-1), size === 131072 ? 0x93 : 0x6d)
      }
      if (size === 131072) {
        assert.equal(memory[65535], 0x6d)
        assert.equal(memory[65536], 0xa5)
      }
      if (id.startsWith('eeprom'))
        assert.deepEqual([...memory.subarray(-8)], [8, 9, 10, 11, 12, 13, 14, 0x6d])

      game.run(2, 1 << 8)
      next = game.pixels.slice()
      nextMemory = game.ram()
      if (size) assert.equal(nextMemory[1], 0x3c)
      else assert.notEqual(next[3], position[3])
      game.reset()
      game.run(7, 0)
      assert.notEqual(game.pixels[1], position[1])
      if (size) {
        assert.equal(game.ram()[0], flash ? 0xfc : 2)
        assert.equal(game.ram()[1], 0x3c)
      }
    } finally { game.close() }

    const resumed = openGame(rom, saved)
    try {
      assert.deepEqual(resumed.pixels, position)
      assert.deepEqual(resumed.ram(), memory)
      resumed.run(2, 1 << 8)
      assert.deepEqual(resumed.pixels, next)
      assert.deepEqual(resumed.ram(), nextMemory)
    } finally { resumed.close() }
  })
}

test('clockless SRAM distinguishes the next input, game frame and a battery-only boot', () => {
  const rom = cartridgeRom('sram')
  const {identity} = registry.prepareBoundary({system:'gba', rom})
  // mGBA v11 stores the first three Mode 3 VRAM halfwords at $1000.
  const markers = ({payloads:{state}}) => [0x1000, 0x1002, 0x1004].map(at => state.readUInt16LE(at))
  const game = openCandidateAdapter(identity, rom)
  let battery
  try {
    for (let i = 0; i < 12; i++) game.step()
    assert.equal(game.describe().clock, false)
    game.step(['a'])
    battery = game.readMemory()
    assert.deepEqual([battery.length, battery[0], battery[1], battery.at(-1)], [32768, 1, 0x3c, 0x6d])
    const saved = game.capture()
    assert.deepEqual(saved.payloads.battery, battery)
    assert.deepEqual(markers(saved), [1, 12, 1])
    game.step(['b', 'right'])
    assert.deepEqual(markers(game.capture()), [1, 13, 0x12])
  } finally { game.close() }
  const cold = openCandidateAdapter(identity, rom)
  try {
    cold.seedMemory(battery)
    for (let i = 0; i < 12; i++) cold.step()
    assert.deepEqual(markers(cold.capture()), [2, 11, 0])
    assert.equal(cold.readMemory()[1], 0x3c)
  } finally { cold.close() }
})

test('each VBlank logs one complete ten-bit KEYINPUT value, including separate shoulders', () => {
  const player = mgba.open(keypadRom())
  try {
    player.step()
    player.step()
    const initial = keypadLog(player.readMemory())
    const buttons = ['a', 'b', 'select', 'start', 'right', 'left', 'up', 'down', 'r', 'l']
    const trace = []
    for (const [bit, button] of buttons.entries()) {
      player.step([button])
      player.step()
      trace.push(1 << bit, 0)
    }
    player.step(['r', 'l'])
    player.step(buttons)
    trace.push(768, 1023)
    const {samples, count} = keypadLog(player.readMemory())
    assert.equal(count, initial.count + trace.length)
    assert.deepEqual(samples.slice(initial.count), trace)
  } finally { player.close() }
})

test('new fixture generation is deterministic and leaves the original v1 cartridge untouched', () => {
  const original = testRom()
  assert.deepEqual(cartridgeRom('flash128'), cartridgeRom('flash128'))
  assert.deepEqual(keypadRom(), keypadRom())
  assert.deepEqual(testRom(), original)
  assert.throws(() => cartridgeRom('unknown'), /Unknown test/)
})

test('restore of a small flash save erases the entire later second bank', () => {
  const rom = cartridgeRom('flash64')
  const game = openGame(rom)
  let small, initial, lower
  try {
    initial = game.checkpoint()
    assert.equal(game.describe().memory, 'undetected')
    assert.equal(game.ram().length, 131072)
    game.run(12, 0)
    small = game.checkpoint()
    lower = game.ram()
    assert.equal(lower.length, 65536)
    game.run(3, 1 | 4) // B + Select writes both ends of bank one.
    assert.equal(game.ram()[65536], 0xa5)
    assert.equal(game.ram()[131071], 0x93)
  } finally { game.close() }

  for (const saved of [small, initial]) {
    const restored = openGame(rom, saved)
    try {
      assert.equal(restored.describe().memory, saved === initial ? 'undetected' : 'flash')
      restored.run(12, 1) // B expands, without writing.
      const actual = restored.ram()
      assert.equal(actual.length, 131072)
      assert.deepEqual(actual.subarray(0, 65536), lower)
      assert.ok(actual.subarray(65536).every(byte => byte === 0xff))
      assert.equal(restored.describe().memory, 'flash')
    } finally { restored.close() }
  }
})

test('apparent native success with wrong bytes, type or length never permits play or saving', () => {
  const rom = cartridgeRom('flash128')
  const game = openGame(rom)
  let saved, ram
  try {
    game.run(10, 0)
    saved = game.checkpoint()
    ram = game.ram()
  } finally { game.close() }
  const screen = Buffer.alloc(240 * 160 * 4)
  for (const fault of ['bytes', 'length', 'type', 'read']) {
    const calls = []
    const core = {
      gba_write_ram(bytes) { calls.push('seed'); assert.deepEqual(bytes, ram); return 1 },
      gba_restore() { calls.push('restore'); return 1 },
      gba_get_clock: () => 0,
      gba_ram_size: () => fault === 'length' ? 65536 : 131072,
      gba_ram_type: () => fault === 'type' ? -1 : 3,
      gba_read_ram(dst) {
        ram.copy(dst)
        if (fault === 'bytes') dst[65536] ^= 1
        return fault !== 'read'
      },
      gba_seed_frame() { calls.push('publish'); return 1 },
      gba_step() { calls.push('step') }, gba_save() { calls.push('autosave') }
    }
    assert.throws(() => restoreCheckpoint(core, saved, saved.fingerprint, screen), /cartridge memory/)
    assert.deepEqual(calls, ['seed', 'restore'])
    assert.ok(screen.every(byte => byte === 0))
  }

  // The native state also embeds save bytes. Even a syntactically valid
  // compressed peer must agree before the first write to the new core.
  const wrong = Buffer.from(ram)
  wrong[65536] ^= 1
  const changed = {...saved, ram: deflateRawSync(wrong).toString('base64')}
  assert.throws(() => restoreCheckpoint({}, changed, saved.fingerprint, screen), /disagree/)
  assert.throws(() => openGame(rom, changed), /disagree/)
  const clean = openGame(rom, saved)
  try { assert.deepEqual(clean.ram(), ram) } finally { clean.close() }
})

function orphan(t, rom, later) {
  const {dir, snapshot} = storageFixture(t)
  const lock = lockGame({system: 'gba', digest: checksum(rom)}, dir)
  let player
  try {
    player = mgba.open(rom)
    if (later) player.restore(later)
    else {
      for (let i = 0; i < 15; ++i) player.step()
      player.step(['a'])
    }
    if (later) player.step(['start'])
    for (let i = 0; i < 4; ++i) player.step()
    const moment = captureMoment(player, {frameNumber: 20, activeMs: 335, capturedAt: 1800000000000})
    const ref = stageGeneration(lock, moment)
    unlinkSync(join(lock.dir, 'generations', ref.id, 'state.bin'))
    return {evidence: cartridgeEvidence(lock, ref), snapshot}
  } finally { player?.close(); lock.close() }
}

for (const {id, size} of cartridges.filter(device => device.size)) {
  test(id + ' verifies an isolated cartridge boot, then writes and reopens without the checkpoint', t => {
    const rom = cartridgeRom(id)
    const {evidence, snapshot} = orphan(t, rom)
    const before = snapshot()
    const flash = id.startsWith('flash')
    assert.equal(evidence.battery[0], flash ? 0xfe : 1)
    assert.equal(evidence.battery[1], 0x3c)
    const trial = inspectCartridge(mgba, rom, evidence)
    assert.equal(trial.verified, true, trial.reason)
    assert.match(trial.explanation, /last in-game save/)
    assert.ok(trial.actions.includes('confirm-adoption'))
    assert.equal(trial.size, size)
    assert.equal(trial.snapshot.payloads.battery[0], flash ? 0xfc : 2)
    assert.equal(trial.snapshot.payloads.battery[1], 0x3c)
    assert.deepEqual(snapshot(), before)
    const changed = orphan(t, rom, trial.snapshot)
    const reopened = inspectCartridge(mgba, rom, changed.evidence)
    assert.equal(reopened.verified, true)
    assert.equal(reopened.snapshot.payloads.battery[0], flash ? 0xf8 : 3)
    assert.equal(reopened.snapshot.payloads.battery[1], 0x18)
    assert.deepEqual(snapshot(), before)
  })
}

test('unknown, ambiguous, mismatched or clock-incomplete saves allow backup or cancel only', t => {
  const rom = cartridgeRom('flash128')
  const {evidence, snapshot} = orphan(t, rom)
  const before = snapshot()
  function reject(input, game = rom, reason = 'unverified-cartridge') {
    const result = inspectCartridge(mgba, game, input)
    assert.equal(result.verified, false)
    assert.equal(result.reason, reason)
    assert.deepEqual(result.actions, ['copy', 'cancel'])
    assert.equal(result.snapshot, undefined)
  }
  reject(evidence.battery)
  reject({battery: evidence.battery})
  reject({...evidence, battery: evidence.battery.subarray(0, 65536)})
  reject({...evidence, battery: Buffer.alloc(131072)})
  const other = Buffer.from(rom)
  other[30000] ^= 1
  reject(evidence, other, 'wrong-game')
  const unknown = structuredClone(evidence)
  unknown.manifest.cartridge = 'undetected'
  unknown.ref.hash = checksum(encodeRecord(unknown.manifest))
  reject(unknown)
  const rtc = clockRom()
  const withClock = orphan(t, rtc)
  reject(withClock.evidence, rtc, 'clock-required')
  // Even a self-consistent but incorrect non-RTC claim cannot override
  // the hardware actually detected by the new cold boot.
  const falseClaim = structuredClone(withClock.evidence)
  falseClaim.manifest.clock = 'none'
  delete falseClaim.manifest.payloads.clock
  falseClaim.ref.hash = checksum(encodeRecord(falseClaim.manifest))
  reject(falseClaim, rtc, 'clock-required')
  assert.deepEqual(snapshot(), before)
})

test('pre-boot readback failure cannot start a trial or touch a live owner', t => {
  const rom = cartridgeRom('sram')
  const {evidence} = orphan(t, rom)
  const step = t.mock.fn()
  const close = t.mock.fn()
  const adapter = {profile: mgba.profile, open: () => ({
    describe: () => ({snapshots: true, readMemory: true, seedMemory: true}),
    seedMemory: () => {}, readMemory: () => Buffer.alloc(32768), step, close
  })}
  assert.equal(inspectCartridge(adapter, rom, evidence).reason, 'memory-mismatch')
  assert.equal(step.mock.callCount(), 0)
  assert.equal(close.mock.callCount(), 1)
  const active = mgba.open(rom)
  try {
    assert.equal(active.capability('export-memory').enabled, false)
    for (let i = 0; i < 8; ++i) active.step()
    assert.equal(active.capability('export-memory').enabled, true)
    const bytes = active.readMemory()
    assert.throws(() => active.seedMemory(bytes), /initialize/)
    assert.equal(inspectCartridge(mgba, rom, evidence).reason, 'busy')
    assert.deepEqual(active.readMemory(), bytes)
  } finally { active.close() }
})

// Drive the historical IPC runner, compare it with a separate uninterrupted
// mGBA instance and check the bytes written by the checkpoint worker.
for (const {id,type,size} of cartridges) test(id+' · detached and uninterrupted runs agree at 1× and 4×',async t=>{
  const rom=cartridgeRom(id)
  const {dir:root}=storageFixture(t)
  const reference=mgba.open(rom)
  t.after(()=>reference.close())
  let frames=0
  const game={system:'gba',digest:checksum(rom)}
  async function check(client,status,buttons=[]) {
    while (frames<status.frameNumber) {reference.step(buttons);frames++}
    assert.equal(frames,status.frameNumber)
    if (size) {
      const memory=(await client.request('memory')).result
      assert.equal(memory.length,size)
      assert.deepEqual(memory,reference.readMemory())
    } else {
      assert.equal(reference.describe().memory,'none')
      await assert.rejects(client.request('memory'),{code:'EUNSUPPORTED'})
    }
    const picture=(await client.request('picture',{geometry:1})).result
    const bytes=Buffer.from(picture.pixels.buffer,picture.pixels.byteOffset,picture.pixels.byteLength)
    for (let i=3;i<bytes.length;i+=4) bytes[i]=255
    assert.equal(checksum(bytes),checksum(reference.capture().payloads.frame))
  }
  async function launch() {
    const client=await openRunner({root,rom,scripted:true,audioSink:'silent'})
    t.after(()=>client.disconnect())
    assert.deepEqual(client.ready.game,game)
    assert.equal(client.ready.resumed,frames>0)
    const first=await presentToMemory(client)
    if (frames) {
      assert.equal(first.status.frameNumber,frames)
      await check(client,first.status)
    }
    return client
  }
  async function detach(client,status) {
    assert.equal((await client.close()).code,0)
    assert.ok(client.receipt)
    const lock=lockGame(game,root)
    try {
      const data=readGeneration(lock,initializeIndex(lock).histories[0].current)
      assert.equal(data.manifest.frameNumber,frames)
      assert.equal(data.manifest.activeMs,status.activeMs)
      assert.equal(data.payloads.state.readInt8(0x2e0),type)
      assert.deepEqual(data.payloads.battery,reference.capture().payloads.battery)
      assert.equal(checksum(data.payloads.frame),checksum(reference.capture().payloads.frame))
    } finally {lock.close()}
  }
  let client=await launch()
  const normal=await client.request('advance',{},250)
  assert.equal(normal.status.speed,1)
  await check(client,normal.status)
  await detach(client,normal.status)
  client=await launch()
  await client.request('key',{action:'a',down:true})
  await client.request('key',{action:'fastForward',down:true})
  const fast=await client.request('advance',{},80)
  assert.equal(fast.status.speed,4)
  assert.equal(fast.status.frameNumber-frames,Math.floor(0.32*reference.describe().fps))
  await check(client,fast.status,['a'])
  if (size) assert.equal(reference.readMemory()[1],0x3c)
  const slept=await client.request('advance',{},10080)
  assert.equal(slept.status.sleeps,1)
  assert.equal(slept.status.speed,1)
  assert.equal(slept.status.activeMs,fast.status.activeMs)
  assert.equal(slept.status.frameNumber,frames)
  await check(client,slept.status)
  await detach(client,slept.status)
  client=await launch()
  await client.request('key',{action:'start',down:true})
  const last=await client.request('advance',{},90)
  assert.equal(last.status.speed,1)
  await check(client,last.status,['start'])
  if (size) assert.equal(reference.readMemory()[1],0x18)
  if (size===131072) {
    assert.equal(reference.readMemory()[65535],0x6d)
    assert.equal(reference.readMemory()[65536],0xa5)
    assert.equal(reference.readMemory()[131071],0x93)
  }
  await detach(client,last.status)
})
