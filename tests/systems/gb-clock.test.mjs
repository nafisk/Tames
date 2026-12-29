import test from 'node:test'
import assert from 'node:assert/strict'
import {advanceGbClock, checkGbClockState, decodeGbClock, encodeGbClock,
  gbClockBytes, readGbClock, syncGbClock, writeGbClock} from '../../src/systems/mgba/gb-clock.mjs'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {crc32} from 'node:zlib'
import {checksum, filenames} from '../../src/contracts/records.mjs'
import {generationSnapshot, gbBuild} from '../../src/systems/mgba/compat.mjs'
import {checkClock} from '../../src/systems/mgba/state.mjs'
import {gb, gbc} from '../../src/systems/gb-profile.mjs'
import {describeGeneration} from '../../src/data/storage/generation.mjs'
import {decodeRecord, encodeRecord, readGenerationPart} from '../../src/data/storage/schema.mjs'
import {verifyGeneration} from '../../src/data/storage/read.mjs'
import {privateDirectory} from '../../src/data/lock.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {handheld} from '../fixtures/handhelds.mjs'
import {manifest as gbaManifest} from '../fixtures/records.mjs'

const initial = {civilMs: 10000, subMs: 900, latchHigh: true,
  live: Buffer.from([59, 59, 23, 255, 1]), latched: Buffer.from([7, 6, 5, 4, 0xc1])}
const invalid = {code: 'ECLOCK'}
const day = 86400000

for (const system of ['gb', 'gbc']) {
  const encode = change => encodeGbClock(system, {...initial, ...change})
  const read = bytes => decodeGbClock(system, bytes)
  const tick = (bytes, now) => advanceGbClock(system, bytes, now)

  test(system + ' M3C1 round trips live registers, held latch, edge and civil phase', () => {
    const bytes = encode()
    assert.equal(bytes.length, 26)
    assert.equal(bytes.toString('hex'),
      '4d334331' + (system === 'gb' ? '00' : '80') + '01840310270000000000003b3b17ff0107060504c1')
    const copy = read(structuredClone(bytes))
    assert.deepEqual(copy, initial)
    copy.live.fill(0)
    copy.latched.fill(0)
    assert.deepEqual(read(bytes), initial)
    assert.equal(read(encode({latchHigh: false})).latchHigh, false)
  })

  test(system + ' subsecond wrap, sleep, sticky carry and backwards time', () => {
    const source = encode()
    const almost = tick(source, 10099)
    assert.equal(read(almost).subMs, 999)
    assert.deepEqual(tick(almost, 9900), almost)
    assert.deepEqual(tick(almost, 10099), almost)
    const wrap = tick(almost, 10100)
    assert.deepEqual(read(wrap), {...initial, civilMs: 10100, subMs: 0,
      live: Buffer.from([0, 0, 0, 0, 128])})
    const after = tick(wrap, 10100 + 257 * day + 3723004)
    assert.deepEqual(read(after).live, Buffer.from([3, 2, 1, 1, 129]))
    assert.equal(read(after).subMs, 4)
    const zero = encode({live: Buffer.alloc(5)})
    assert.deepEqual(read(tick(zero, 10000 + 1024 * day)).live, Buffer.from([0, 0, 0, 0, 128]))
    assert.deepEqual(tick(source, 10100 + 257 * day + 3723004), after)
    assert.deepEqual(source, encode())
  })

  test(system + ' halt preserves phase and discards halted time, including across detach', () => {
    const held = encode({live: Buffer.from([23, 9, 2, 8, 0xc1])})
    const stamp = 10000 + 4 * day + 800
    const after = read(tick(held, stamp))
    assert.deepEqual(after, {...read(held), civilMs: stamp})
    after.live[4] = 1 // game clears halt and carry
    const resumed = encode(after)
    assert.equal(read(tick(resumed, stamp + 99)).live[0], 23)
    assert.deepEqual(read(tick(resumed, stamp + 100)).live, Buffer.from([24, 9, 2, 8, 1]))
  })

  test(system + ' 4x, repeated restore and recapture consume each millisecond once', () => {
    const saved = encode()
    let native
    const core = {
      gb_set_clock(bytes) { native = Buffer.from(bytes); return 1 },
      gb_get_clock(out) { native.copy(out); return 1 }
    }
    for (let restore = 0; restore < 2; restore++) {
      writeGbClock(core, system, saved)
      for (let ms = 10000; ms <= 11000; ms += 10)
        for (let frame = 0; frame < 4; frame++) syncGbClock(core, system, ms)
      assert.deepEqual(native, tick(saved, 11000))
      const captured = readGbClock(core, system, true)
      writeGbClock(core, system, captured)
      assert.deepEqual(syncGbClock(core, system, 11600), tick(saved, 11600))
    }
    assert.deepEqual(saved, encode())
    assert.throws(() => writeGbClock({...core, gb_set_clock: () => 1}, system, saved), invalid)
    assert.throws(() => readGbClock({...core, gb_get_clock: () => 1}, system, true), invalid)
    assert.throws(() => readGbClock({...core, gb_get_clock: () => 0}, system, true), invalid)
    assert.throws(() => readGbClock(core, system, false), invalid)
    assert.equal(readGbClock({gb_get_clock: () => 0}, system, false), null)
  })

  test(system + ' reject missing, malformed, shared, swapped and conflicting records', () => {
    const bytes = encode()
    const other = encodeGbClock(system === 'gb' ? 'gbc' : 'gb', initial)
    for (const bad of [undefined, null, [], other, bytes.subarray(1), Buffer.concat([bytes, Buffer.of(0)]),
      new Uint8Array(new SharedArrayBuffer(gbClockBytes)), Buffer.from('RTC1'.padEnd(20, '\0')),
      Buffer.from('RTC1'.padEnd(gbClockBytes, '\0'))])
      assert.throws(() => read(bad), invalid)
    for (const [i, value] of [[3, 50], [4, 1], [5, 2], [7, 4], [15, 1],
      [16, 60], [17, 60], [18, 24], [20, 2], [21, 60], [22, 60], [23, 24], [25, 32]]) {
      const bad = Buffer.from(bytes)
      bad[i] = value
      assert.throws(() => read(bad), invalid)
    }
    for (const bad of [NaN, 1.5, -1, Infinity, 8640000000000001]) {
      assert.throws(() => tick(bytes, bad), invalid)
      assert.throws(() => encode({civilMs: bad}), invalid)
    }
    for (const bad of [{live: Buffer.alloc(4)}, {latched: Buffer.alloc(6)}, {latchHigh: 1},
      {subMs: 1000}, {subMs: -1}, {subMs: 0.5}]) assert.throws(() => encode(bad), invalid)
    assert.throws(() => decodeGbClock('gba', bytes), invalid)
    const state = Buffer.alloc(0x11800)
    state.writeUInt32LE(0x00400003)
    state[8] = bytes[4]
    state.set(initial.latched, 0x17f)
    state[0x194] = 4
    checkGbClockState(system, state, bytes)
    for (const [at, bit] of [[0, 1], [8, 1], [0x17f, 1], [0x184, 1], [0x194, 4], [0x194, 5 << 5]]) {
      const bad = Buffer.from(state)
      bad[at] ^= bit
      assert.throws(() => checkGbClockState(system, bad, bytes), invalid)
    }
  })
}

test('GBA manifests reject both the GB timer format and its length', () => {
  for (const change of [
    m => { m.clock = 'mbc3-v1' },
    m => { m.payloads.clock.stored = m.payloads.clock.decoded = gbClockBytes }
  ]) {
    const record = gbaManifest()
    change(record)
    assert.throws(() => encodeRecord(record))
    const envelope = Buffer.from(JSON.stringify({record, checksum: checksum(JSON.stringify(record))}))
    assert.throws(() => decodeRecord(envelope, 'manifest', record.game, record.id))
  }
})

for (const profile of [gb, gbc]) for (const [type, ramSize] of [[0x0f, 0], [0x10, 5]]) {
  test(profile.id + ' validates saved timer type ' + type + ' and rejects conflicting latches offline', t => {
    const rom = handheld({model:'dual', type, ramSize, sound:'silent'})
    const game = profile.identify(rom)
    const clock = encodeGbClock(profile.id, initial)
    assert.throws(() => checkClock(clock), /clock/)
    assert.throws(() => checkClock(clock.subarray(0, 20)), /clock/)
    const state = Buffer.alloc(0x11800)
    state.writeUInt32LE(0x00400003)
    state.writeUInt32LE(crc32(rom), 4)
    state[8] = clock[4]
    state[0x194] = 4
    state.set(initial.latched, 0x17f)
    const payloads = {state, frame:Buffer.alloc(160 * 144 * 4, 255), clock}
    if (ramSize) payloads.battery = Buffer.alloc(65536, 0xa5)
    const capture = {game, build:gbBuild, width:160, height:144, format:'xrgb8888-le',
      clock:'mbc3-v1', cartridge:ramSize ? 'mbc3-rtc' : 'mbc3-rtc-only', payloads,
      frameNumber:12, activeMs:200, capturedAt:initial.civilMs}
    const dir = privateDirectory(storageFixture(t).root, 'save')
    const id = 'c'.repeat(32)
    const folder = privateDirectory(dir, 'generations', id)
    const data = describeGeneration(game, id, null, capture)
    const manifest = decodeRecord(data, 'manifest', game, id)
    const ref = {id, hash:checksum(data)}
    const write = (name, bytes) => writeFileSync(join(folder, name), bytes, {mode:0o600})
    write('manifest.json', data)
    for (const [part, bytes] of Object.entries(payloads)) write(filenames[part], bytes)
    assert.deepEqual(readGenerationPart(dir, id, 'clock', manifest), clock)
    assert.deepEqual(generationSnapshot(verifyGeneration(folder, game, ref), ref).payloads, payloads)
    for (const [part, bytes] of Object.entries(payloads)) {
      const corrupt = Buffer.from(bytes)
      corrupt[corrupt.length - 1] ^= 1
      for (const bad of [corrupt, Buffer.concat([bytes, Buffer.of(0)])]) {
        write(filenames[part], bad)
        assert.throws(() => verifyGeneration(folder, game, ref), /generation payload|oversized/)
      }
      write(filenames[part], bytes)
    }
    for (const mutate of [
      m => { m.clock = 'none'; delete m.payloads.clock },
      m => { m.clock = 'cartridge-v1' },
      m => { m.cartridge = ramSize ? 'mbc3' : 'none' },
      m => { m.payloads.clock.stored = m.payloads.clock.decoded = 20 },
      m => { m.payloads.clock.stored = m.payloads.clock.decoded = 27 },
      m => { m.payloads.clock.encoding = 'deflate' },
      m => { m.cartridge = ramSize ? 'mbc3-rtc-only' : 'mbc3-rtc' }
    ]) {
      const bad = structuredClone(manifest)
      mutate(bad)
      assert.throws(() => encodeRecord(bad))
      const envelope = Buffer.from(JSON.stringify({record: bad, checksum: checksum(JSON.stringify(bad))}))
      assert.throws(() => decodeRecord(envelope, 'manifest', game, id))
    }
    for (const index of [0, 4, 21]) {
      const bad = Buffer.from(clock)
      bad[index] ^= 1
      manifest.payloads.clock.hash = checksum(bad)
      const record = encodeRecord(manifest)
      write('manifest.json', record)
      write(filenames.clock, bad)
      if (index !== 21) assert.throws(() => readGenerationPart(dir, id, 'clock', manifest), invalid)
      assert.throws(() => verifyGeneration(folder, game, {id, hash: checksum(record)}), invalid)
    }
  })
}
