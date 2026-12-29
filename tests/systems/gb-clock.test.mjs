import test from 'node:test'
import assert from 'node:assert/strict'
import {advanceGbClock, checkGbClockState, decodeGbClock, encodeGbClock,
  gbClockBytes, readGbClock, syncGbClock, writeGbClock} from '../../src/systems/mgba/gb-clock.mjs'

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

// The repository's suite runner enables FFI. Plain Node can run the codec
// checks independently while the GB-only image is being built.
if (process.execArgv.includes('--experimental-ffi')) {
  const {dlopen} = await import('node:ffi')
  const {readFileSync, writeFileSync} = await import('node:fs')
  const {join} = await import('node:path')
  const {checksum, filenames} = await import('../../src/contracts/records.mjs')
  const {gbBridgeHash} = await import('../../src/systems/mgba/compat.mjs')
  const {gbSymbols} = await import('../../src/systems/mgba/load.mjs')
  const {checkClock} = await import('../../src/systems/mgba/state.mjs')
  const {handheld, handheldLog} = await import('../fixtures/handhelds.mjs')
  const {gb, gbc} = await import('../../src/systems/gb-profile.mjs')
  const {adapterFor} = await import('../../src/systems/adapter.mjs')
  const {openGb} = await import('../../src/systems/mgba/gb.mjs')
  const {gameRunner} = await import('../../src/runtime/runner.mjs')
  const {generationSnapshot, sealSnapshot, timedCapture} = await import('../../src/systems/mgba/compat.mjs')
  const {describeGeneration} = await import('../../src/data/storage/generation.mjs')
  const {decodeRecord, encodeRecord, readGenerationPart} = await import('../../src/data/storage/schema.mjs')
  const {verifyGeneration} = await import('../../src/data/storage/read.mjs')
  const {privateDirectory} = await import('../../src/data/lock.mjs')
  const {storageFixture} = await import('../fixtures/storage.mjs')
  const {manifest: gbaManifest} = await import('../fixtures/records.mjs')
  const library = join(import.meta.dirname, '../../.native/gb-bridge.dylib')

  for (const system of ['gb', 'gbc']) {
    test(system + ' cartridge bus holds the old latch across sleep, restore and reset', () => {
      assert.equal(checksum(readFileSync(library)), gbBridgeHash)
      const {functions: core, lib} = dlopen(library, gbSymbols)
      const frame = Buffer.alloc(160 * 144 * 4), pcm = Buffer.alloc(4096 * 4)
      const state = Buffer.alloc(0x11800)
      const read = () => readGbClock(core, system, true)
      const step = (now, select, frames = 4) => {
        for (let i = 0; i < frames; i++) {
          syncGbClock(core, system, now)
          assert.ok(core.gb_step(select ? 4 : 0, frame, frame.length, pcm, pcm.length) >= 0)
        }
        assert.equal(core.gb_save(state, state.length), 1)
        checkGbClockState(system, state, read())
        return handheldLog(state.subarray(0x4400)).clock
      }
      try {
        for (const [type, ramSize] of [[0x0f, 0], [0x10, 3]]) {
          const rom = handheld({model: 'dual', type, ramSize})
          const ram = Buffer.alloc(ramSize ? 32768 : 0)
          const open = () => assert.equal(core.gb_open(rom, rom.length, system === 'gb' ? 0 : 128), 1)
          open()
          const source = encodeGbClock(system, initial)
          assert.throws(() => checkClock(source), /clock/)
          assert.throws(() => checkClock(source.subarray(0, 20)), /clock/)
          writeGbClock(core, system, source)
          const held = {seconds: 7, minutes: 6, hours: 5, days: 260, halt: true, carry: true}
          assert.deepEqual(step(10100, true, 12), held)
          assert.equal(core.gb_read_ram(0x103, ram, ram.length), 1)
          const saved = {clock: read(), state: Buffer.from(state), frame: Buffer.from(frame)}
          const after = {seconds: 3, minutes: 2, hours: 1, days: 1, halt: false, carry: true}
          const now = 10100 + day + 3723000
          assert.deepEqual(step(now, false, 240), after)
          assert.deepEqual(step(now - 5000, false), after)
          assert.equal(core.gb_reset(), 1)
          assert.deepEqual(step(now, false, 12), after)
          for (let i = 0; i < 2; i++) {
            core.gb_close()
            open()
            writeGbClock(core, system, saved.clock)
            assert.equal(core.gb_restore(saved.state, state.length, 0x103, ram, ram.length,
              saved.frame, frame.length), 1)
            assert.deepEqual(read(), saved.clock)
            assert.deepEqual(step(now, true), held)
            assert.deepEqual(step(now, false), after)
          }
          core.gb_close()
          open()
          writeGbClock(core, system, saved.clock)
          const changed = Buffer.from(saved.state)
          changed[0x17f] ^= 1
          assert.equal(core.gb_restore(changed, state.length, 0x103, ram, ram.length,
            saved.frame, frame.length), 0)
          core.gb_close()
          open()
          const halted = Buffer.from(source)
          halted[20] |= 0x40
          writeGbClock(core, system, halted)
          assert.deepEqual(step(now, false, 12),
            {seconds: 59, minutes: 59, hours: 23, days: 511, halt: true, carry: false})
          core.gb_close()
        }
      } finally { core.gb_close(); lib.close() }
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

  function player(profile, rom, civilTime, override) {
    const bind = () => {
      assert.equal(checksum(readFileSync(library)), gbBridgeHash)
      const {functions, lib} = dlopen(library, gbSymbols)
      return {lib, functions: {...functions, ...override?.(functions)}}
    }
    return adapterFor(profile, {open: bytes => openGb(bind, profile, bytes, {civilTime})}).open(rom)
  }

  function sample(core, frames = 4, buttons = []) {
    for (let i = 0; i < frames; i++) core.step(buttons)
    return handheldLog(core.capture().payloads.state.subarray(0x4400)).clock
  }

  for (const profile of [gb, gbc]) for (const [type, ramSize] of [[0x0f, 0], [0x10, 5]]) {
    test(profile.id + ' timer type ' + type + ' survives 4x, sleep, detach, repeat restore and cold seed', async t => {
      const rom = handheld({model: 'dual', type, ramSize})
      const start = 1700000000000
      let now = start
      const open = () => player(profile, rom, () => now)
      let core = open()
      t.after(() => core.close())
      const zero = {seconds: 0, minutes: 0, hours: 0, days: 0, halt: false, carry: false}
      assert.deepEqual(sample(core, 12, ['a']), zero)
      const runner = gameRunner(core, {now: () => 0})
      runner.setSpeed(4)
      now += 1000
      const fast = await runner.advance(1000)
      assert.equal(fast.speed, 4)
      assert.equal(fast.frameNumber, Math.floor(4 * profile.fps))
      now += day + 250
      const slept = await runner.advance(day + 1250)
      assert.equal(slept.sleeps, 1)
      assert.equal(slept.frameNumber, fast.frameNumber)
      const saved = core.capture()
      const {game, payloads: {battery, clock}} = saved
      assert.equal(saved.clock, 'mbc3-v1')
      assert.equal(saved.cartridge, ramSize ? 'mbc3-rtc' : 'mbc3-rtc-only')
      assert.equal(battery?.length ?? 0, ramSize ? 65536 : 0)
      assert.deepEqual(decodeGbClock(profile.id, clock), {civilMs: now, subMs: 250, latchHigh: true,
        live: Buffer.of(1, 0, 0, 1, 0), latched: Buffer.of(1, 0, 0, 0, 0)})
      core.close()

      const dir = privateDirectory(storageFixture(t).root, 'save')
      const id = 'c'.repeat(32)
      const folder = privateDirectory(dir, 'generations', id)
      const capture = timedCapture(saved, {...slept, capturedAt: now})
      const data = describeGeneration(game, id, null, capture)
      const manifest = decodeRecord(data, 'manifest', game, id)
      const ref = {id, hash: checksum(data)}
      const write = (name, bytes) => writeFileSync(join(folder, name), bytes, {mode: 0o600})
      write('manifest.json', data)
      for (const [part, bytes] of Object.entries(saved.payloads)) write(filenames[part], bytes)
      assert.deepEqual(readGenerationPart(dir, id, 'clock', manifest), clock)
      const detached = generationSnapshot(verifyGeneration(folder, game, ref), ref)
      assert.deepEqual(detached, saved)
      now += 3750
      core = open()
      const elapsed = {...zero, days: 1, seconds: 5}
      for (let i = 0; i < 2; i++) {
        assert.equal(checksum(core.restore(structuredClone(detached)).pixels), saved.hashes.frame)
        const captured = core.capture()
        assert.deepEqual(captured.payloads.clock, advanceGbClock(profile.id, clock, now))
        assert.deepEqual(captured.payloads.battery, battery)
        assert.deepEqual(sample(core, 4, ['select']), {...zero, seconds: 1})
        assert.deepEqual(sample(core), elapsed)
      }
      now -= 1000
      assert.deepEqual(sample(core), elapsed)
      now += 2500
      core.reset()
      assert.deepEqual(sample(core, 12), {...elapsed, seconds: 6})
      core.close()
      core = open()
      assert.deepEqual(core.seedCartridge(structuredClone(detached)), battery ? {battery, clock} : {clock})
      assert.deepEqual(sample(core, 12), {...elapsed, seconds: 6})
      assert.deepEqual(core.capture().payloads.battery, battery)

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

  test('guest writes set halt and carry, reset fractional seconds and leave RAM alone', () => {
    const rom = handheld({type: 0x10, ramSize: 2})
    // Jump to a short SM83 prelude before the unmodified observation loop.
    rom.set([0, 0x30], 0x102)
    rom.set([0xf5,                           // PUSH AF, preserve the model
      0x3e, 10, 0xea, 0, 0,                 // enable RAM and clock
      0x3e, 8, 0xea, 0, 0x40, 0x3e, 37, 0xea, 0, 0xa0,
      0x3e, 12, 0xea, 0, 0x40, 0x3e, 0xc1, 0xea, 0, 0xa0,
      0xf1, 0xc3, 0x50, 1], 0x3000)         // POP AF, JP $0150
    let now = 10000
    const core = player(gb, rom, () => now)
    try {
      now += 900
      const held = {seconds: 37, minutes: 0, hours: 0, days: 256, halt: true, carry: true}
      assert.deepEqual(sample(core, 12), held)
      now += day
      assert.deepEqual(sample(core), held)
      const {clock, battery} = core.capture().payloads
      assert.equal(decodeGbClock('gb', clock).subMs, 0)
      assert.ok(battery.every(byte => byte === 255))
    } finally { core.close() }
  })

  test('timer seeds and restores reject damaged sources before copying and verify final native readback', () => {
    const rom = handheld({type: 0x10, ramSize: 3})
    const fresh = player(gb, rom, () => 1000)
    let saved
    try { sample(fresh, 12); saved = fresh.capture() }
    finally { fresh.close() }
    for (const action of ['restore', 'seedCartridge']) {
      for (const change of [
        s => { s.payloads.clock[0] ^= 1 },
        s => { s.payloads.clock[21] ^= 1 },
        s => { s.payloads.state[0x194] ^= 4 },
        s => { s.clock = 'none'; delete s.payloads.clock; s.cartridge = 'mbc3' }
      ]) {
        const source = structuredClone(saved)
        change(source)
        let writes = 0
        const core = player(gb, rom, () => 2000, c => ({
          gb_set_clock(...args) { writes++; return c.gb_set_clock(...args) }
        }))
        try {
          assert.throws(() => core[action](sealSnapshot(source)))
          assert.equal(writes, 1) // Only the initial anchor.
          assert.throws(() => core.step(), {code: 'ECLOSED'})
        } finally { core.close() }
      }
      const operation = action === 'restore' ? 'gb_restore' : 'gb_write_ram'
      let changed = false
      const core = player(gb, rom, () => 2000, c => ({
        [operation](...args) { changed = true; return c[operation](...args) },
        gb_get_clock(bytes, n) {
          const result = c.gb_get_clock(bytes, n)
          if (changed) bytes[16] ^= 1
          return result
        }
      }))
      try {
        assert.throws(() => core[action](saved), invalid)
        assert.ok(changed)
        assert.throws(() => core.step(), {code: 'ECLOSED'})
      } finally { core.close() }
    }
  })
}
