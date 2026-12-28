import assert from 'node:assert/strict'
import {dlopen} from 'node:ffi'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {checksum} from '../../src/contracts/records.mjs'
import {generationSnapshot, sealSnapshot, timedCapture} from '../../src/contracts/snapshot.mjs'
import {describeGeneration} from '../../src/data/storage/generation.mjs'
import {decodeRecord, encodeRecord} from '../../src/data/storage/schema.mjs'
import {adapterFor} from '../../src/systems/adapter.mjs'
import {gb, gbc, inspectGbCartridge} from '../../src/systems/gb-profile.mjs'
import {gbBridgeHash} from '../../src/systems/mgba/compat.mjs'
import {openGb} from '../../src/systems/mgba/gb.mjs'
import {gbSymbols} from '../../src/systems/mgba/load.mjs'
import {handheld, handheldLog} from '../fixtures/handhelds.mjs'

const library = join(import.meta.dirname, '../../.native/gb-bridge.dylib')
const bank = 8192
const id = '1'.repeat(32)
const rom = handheld({type: 0x1b, ramSize: 3})

function open(profile, game, override) {
  function bind() {
    assert.equal(checksum(readFileSync(library)), gbBridgeHash)
    const {functions, lib} = dlopen(library, gbSymbols)
    return {lib, functions: {...functions, ...override?.(functions)}}
  }
  return adapterFor(profile, {open: bytes => openGb(bind, profile, bytes)}).open(game)
}

function run(player, count, held = []) {
  for (let i = 0; i < count; ++i) player.step(held)
  return player.capture()
}

function manifestOf(snapshot) {
  const capture = timedCapture(snapshot, {frameNumber: 10, activeMs: 167, capturedAt: 1000})
  const data = describeGeneration(snapshot.game, id, null, capture)
  const manifest = decodeRecord(data, 'manifest', snapshot.game, id)
  assert.deepEqual(encodeRecord(manifest), data)
  return manifest
}

function checkBanks(player, snapshot, expected) {
  const log = handheldLog(snapshot.payloads.state.subarray(0x4400, 0x6400))
  assert.equal(log.banks.length, expected.length / bank)
  if (!expected.length) return
  assert.deepEqual(player.readMemory(), expected)
  for (const [i, pair] of log.banks.entries())
    assert.deepEqual(pair, [expected[i * bank], expected[(i + 1) * bank - 1]], 'bus bank ' + i)
}

for (const profile of [gb, gbc]) {
  for (const [type, ramSize, romSize = 0] of [
    [0, 0], [1, 0], [3, 2], [3, 3, 6], [0x11, 0], [0x13, 3], [0x13, 5],
    [0x19, 0], [0x1b, 4], [0x1e, 5]
  ]) test(profile.id + ' restores type ' + type + ' and RAM code ' + ramSize + ' on a fresh core', () => {
    const game = handheld({model: 'dual', type, ramSize, romSize})
    const cart = inspectGbCartridge(game, profile.id)
    const initial = Buffer.alloc(cart.ramBytes)
    for (let i = 0; i < initial.length; ++i) initial[i] = (i * 31 + (i >> 13)) & 255
    function written(tag) {
      const bytes = Buffer.from(initial)
      for (let i = 0; i < cart.ramBanks; ++i) {
        bytes[i * bank] = tag | i
        bytes[(i + 1) * bank - 1] = (tag | i) ^ 255
      }
      return bytes
    }

    let player = open(profile, game)
    try {
      const info = player.describe()
      assert.equal(info.memory, cart.ramBytes ? cart.controller : 'none')
      assert.equal(info.seedMemory, cart.battery)
      assert.equal(info.readMemory, !!cart.ramBytes)
      if (cart.battery) {
        player.seedMemory(initial)
        assert.deepEqual(player.readMemory(), initial)
      } else assert.throws(() => player.seedMemory(initial), {code: 'EUNSUPPORTED'})
      checkBanks(player, run(player, 6), initial)
      const saved = run(player, 4, ['a'])
      checkBanks(player, saved, written(0x40))
      const manifest = manifestOf(saved)
      assert.equal(manifest.payloads.battery?.decoded ?? 0, initial.length)
      assert.equal(manifest.payloads.state.decoded, 0x11800)
      const source = generationSnapshot({manifest, payloads: saved.payloads},
        {id, hash: checksum(encodeRecord(manifest))})
      player.resetAudio()
      const next = player.step()
      checkBanks(player, run(player, 4, ['b']), written(0x80))
      player.close()

      player = open(profile, game)
      const frame = player.restore(structuredClone(source))
      assert.equal(frame.samples.length, 0)
      assert.equal(checksum(frame.pixels), saved.hashes.frame)
      assert.deepEqual(player.capture(), saved)
      assert.deepEqual(player.step(), next)
      checkBanks(player, run(player, 3), written(0x40))
      checkBanks(player, run(player, 4, ['b']), written(0x80))
      player.close()

      player = open(profile, game)
      assert.deepEqual(player.seedCartridge(structuredClone(source)),
        cart.battery ? {battery: written(0x40)} : {})
      assert.throws(() => player.seedCartridge(source), {code: 'EBUSY'})
      assert.throws(() => player.capture(), {code: 'ENOFRAME'})
      checkBanks(player, run(player, 6), written(0x40))
      player.reset()
      checkBanks(player, run(player, 6), written(0x40))
    } finally { player.close() }
  })
}

test('volatile RAM resumes with the machine and never becomes a battery seed', () => {
  for (const [type, ramSize] of [[2, 3], [0x12, 5], [0x1a, 4], [0x1d, 5]]) {
    const game = handheld({type, ramSize})
    let player = open(gb, game)
    try {
      const saved = run(player, 10, ['a'])
      const bytes = player.readMemory()
      const manifest = manifestOf(saved)
      assert.equal(manifest.payloads.battery, undefined)
      assert.equal(manifest.payloads.state.decoded, 0x11800 + bytes.length)
      assert.equal(player.capability('import-memory').enabled, false)
      assert.equal(player.capability('seed-memory').enabled, false)
      run(player, 4, ['b'])
      player.restore(saved)
      checkBanks(player, run(player, 3), bytes)
      player.close()
      player = open(gb, game)
      assert.deepEqual(player.seedCartridge(saved), {})
      checkBanks(player, run(player, 6), Buffer.alloc(bytes.length, 255))
    } finally { player.close() }
  }
})

function capture() {
  const player = open(gb, rom)
  try { return run(player, 10, ['a']) }
  finally { player.close() }
}

test('manifest bounds reject truncated banks, appended RTC data and impossible controller sizes', () => {
  const manifest = manifestOf(capture())
  for (const length of [0, 1, 32767, 32769, 32768 + 48, 131073]) {
    const bad = structuredClone(manifest)
    bad.payloads.battery.stored = bad.payloads.battery.decoded = length
    assert.throws(() => encodeRecord(bad))
    const bytes = Buffer.from(JSON.stringify({record: bad, checksum: checksum(JSON.stringify(bad))}))
    assert.throws(() => decodeRecord(bytes, 'manifest', bad.game, id))
  }
  for (const [cartridge, length] of [['none', 8192], ['mbc1', 65536], ['mbc3', 131072]]) {
    const bad = structuredClone(manifest)
    bad.cartridge = cartridge
    bad.payloads.battery.stored = bad.payloads.battery.decoded = length
    assert.throws(() => encodeRecord(bad))
  }
})

test('new hashes cannot authorize another map, active bank or game for restore or startup', () => {
  const saved = capture()
  for (const change of [
    s => { s.cartridge = 'mbc1' },
    s => { s.payloads.battery = Buffer.alloc(bank) },
    s => { s.payloads.battery = Buffer.alloc(16 * bank) },
    s => { s.cartridge = 'none'; delete s.payloads.battery },
    s => { s.payloads.state[0x16b] = 4 },
    s => { s.payloads.state[4] ^= 1 },
    s => { s.payloads.state[0x1dc] = 32 },
    s => { s.payloads.frame[3] = 0 }
  ]) {
    const changed = structuredClone(saved)
    change(changed)
    const sealed = sealSnapshot(changed)
    for (const operation of ['restore', 'seedCartridge']) {
      let copies = 0
      const player = open(gb, rom, () => ({gb_restore() { ++copies }, gb_write_ram() { ++copies }}))
      try {
        assert.throws(() => player[operation](sealed))
        assert.equal(copies, 0)
        assert.throws(() => player.step(), {code: 'ECLOSED'})
      } finally { player.close() }
    }
  }
})

test('mapped capacity and controller are read from the live core, including after native success', () => {
  const saved = capture()
  for (const [name, wrong] of [['gb_ram_controller', 1], ['gb_ram_size', 32767], ['gb_ram_size', 8192]]) {
    assert.throws(() => open(gb, rom, () => ({[name]: () => wrong})), {code: 'EMEMORY'})
    let changed = false
    const player = open(gb, rom, c => ({
      gb_restore(...args) { changed = true; return c.gb_restore(...args) },
      [name]() { return changed ? wrong : c[name]() }
    }))
    try {
      assert.throws(() => player.restore(saved), {code: 'EMEMORY'})
      assert.ok(changed)
      assert.throws(() => player.capture(), {code: 'ECLOSED'})
    } finally { player.close() }
  }
})

test('false success or a one-byte readback error aborts before publishing or running', () => {
  const saved = capture()
  for (const [operation, name] of [
    ['restore', 'gb_save'], ['restore', 'gb_read_ram'], ['restore', 'gb_read_frame'],
    ['seedCartridge', 'gb_read_ram'], ['seedMemory', 'gb_write_ram']
  ]) {
    let calls = 0
    const player = open(gb, rom, c => ({[name](...args) {
      ++calls
      if (name === 'gb_write_ram') return 1
      const status = c[name](...args)
      const dst = name === 'gb_read_ram' ? args[1] : args[0]
      dst[dst.length - 1] ^= 1
      return status
    }}))
    try {
      assert.throws(() => player[operation](operation === 'seedMemory' ? saved.payloads.battery : saved))
      assert.equal(calls, 1)
      assert.throws(() => player.step(), {code: 'ECLOSED'})
    } finally { player.close() }
  }
})

test('raw seeds require a single exact private mapping before any step and no clock', () => {
  for (const bad of [Buffer.alloc(32767), Buffer.alloc(32768 + 48), new Uint8Array(new SharedArrayBuffer(32768))]) {
    let writes = 0
    const player = open(gb, rom, () => ({gb_write_ram() { ++writes }}))
    try {
      assert.throws(() => player.seedMemory(bad), {code: 'EMEMORY'})
      assert.equal(writes, 0)
    } finally { player.close() }
  }
  const player = open(gb, rom)
  try {
    player.step()
    assert.throws(() => player.seedMemory(Buffer.alloc(32768)), {code: 'EBUSY'})
    player.step()
  } finally { player.close() }
  for (const [type, ramSize] of [[0x0f, 0], [0x10, 3]]) {
    const timed = handheld({type, ramSize, model: 'dual'})
    for (const profile of [gb, gbc]) {
      const timer = open(profile, timed)
      try {
        assert.equal(timer.describe().clock, true)
        for (const action of ['seed-memory', 'import-memory', 'export-memory'])
          assert.equal(timer.capability(action).enabled, false)
        assert.throws(() => timer.seedMemory(Buffer.alloc(ramSize ? 32768 : 0)), {code: 'EUNSUPPORTED'})
      } finally { timer.close() }
    }
  }
})
