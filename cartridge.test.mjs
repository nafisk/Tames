import assert from 'node:assert/strict'
import {test} from 'node:test'
import {unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {deflateRawSync, inflateRawSync} from 'node:zlib'
import {cartridges, cartridgeRom, clockRom} from './fixtures/cartridges.mjs'
import {storageFixture} from './fixtures/storage.mjs'
import {captureMoment} from './host/snapshot.mjs'
import {lockGame} from './storage/lock.mjs'
import {stageGeneration} from './storage/generation.mjs'
import {checksum, encodeRecord} from './storage/schema.mjs'
import {cartridgeEvidence, inspectCartridge} from './storage/portable.mjs'
import {keypadLog, keypadRom} from './fixtures/keypad.mjs'
import {mgba, openGame, restoreCheckpoint} from './mgba.mjs'
import {testRom} from './test-rom.mjs'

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
