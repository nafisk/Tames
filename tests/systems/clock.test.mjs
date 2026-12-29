import assert from 'node:assert/strict'
import {test} from 'node:test'
import {crc32, deflateRawSync, inflateRawSync} from 'node:zlib'
import {clockRom, cartridgeRom, cartridges} from '../fixtures/cartridges.mjs'
import {assembleRom} from '../fixtures/arm.mjs'
import {launchWorker, runTrial} from '../fixtures/legacy-runner.mjs'
import {mgba, openGame, restoreCheckpoint} from '../fixtures/mgba.mjs'
import {randomUUID} from 'node:crypto'
import {storageFixture} from '../fixtures/storage.mjs'
import {gameRunner} from '../../src/runtime/runner.mjs'
import {inputTimeline} from '../../src/runtime/playback.mjs'
import {checkpointService} from '../../src/runtime/checkpoints.mjs'
import {sealSnapshot} from '../../src/systems/mgba/compat.mjs'
import {captureMoment} from '../../src/runtime/snapshot.mjs'
import {boundaryIdentity, checksum} from '../../src/contracts/records.mjs'
import {openSeededTrial as seedTrial, trialOwner} from '../../src/runtime/trial.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {candidateBuild, expectedBuild} from '../../src/systems/mgba/compat.mjs'
import {openCandidateGba} from '../../src/systems/mgba/candidate.mjs'
import {openCandidateAdapter} from '../../src/systems/mgba/load.mjs'

const unpack = value => inflateRawSync(Buffer.from(value, 'base64'))
const pack = bytes => deflateRawSync(bytes).toString('base64')
const start = new Date(2026, 11, 25, 14, 32, 57).getTime()
const rom = clockRom()
function snapshot() {
  const player = openGame(rom, null, {civilTime: () => start})
  try {
    assert.equal(player.describe().clock, true)
    player.run(5, 0)
    player.run(2, 1 << 8)
    player.run(30, 0) // exceed mGBA's 15-frame dirty age before expansion
    assert.equal(player.ram()[1], 0x3c)
    assert.equal(player.ram().length, 65536)
    return player.checkpoint()
  } finally { player.close() }
}

function registers(saved, now, offset) {
  const date = new Date(now - offset * 1000)
  const bcd = [date.getFullYear() % 100, date.getMonth() + 1, date.getDate(), date.getDay(),
    date.getHours(), date.getMinutes(), date.getSeconds()].map(x => 16 * Math.floor(x / 10) + x % 10)
  const state = unpack(saved.state)
  // Check the bytes sampled by the running ARM program, independent of
  // the serialized hardware structure and the host extension.
  assert.deepEqual([...state.subarray(0x21000, 0x21007)], bcd)
  const clock = unpack(saved.clock)
  assert.equal(clock.toString('ascii', 0, 4), 'RTC1')
  assert.equal(clock.readBigInt64LE(4), BigInt(offset))
  assert.equal(clock.readBigInt64LE(12), BigInt(Math.floor(now / 1000)))
  assert.ok(state.subarray(-16).every(byte => byte === 0))
}

test('civil time is sampled once at each hardware latch, including sleep, 4× and reset', () => {
  const saved = snapshot()
  registers(saved, start, 0)
  const offset = 3797
  const clock = unpack(saved.clock)
  clock.writeBigInt64LE(BigInt(offset), 4)
  const adjusted = {...saved, clock: pack(clock)}
  let now = start + 13 * 3600000
  const player = openGame(rom, adjusted, {civilTime: () => now})
  try {
    // Before the next emulated command there has been no new latch.
    assert.deepEqual(unpack(player.checkpoint().clock), clock)
    for (const seconds of [13 * 3600, -3609, 0, 1, 2, 90]) {
      now = start + seconds * 1000
      player.run(32, 0, 4)
      registers(player.checkpoint(), now, offset)
    }
    player.reset()
    player.run(10, 0)
    registers(player.checkpoint(), now, offset)
  } finally { player.close() }
  const undo = openGame(rom, adjusted, {civilTime: () => now})
  try {
    assert.deepEqual(unpack(undo.checkpoint().clock), clock)
    undo.run(3, 0)
    registers(undo.checkpoint(), now, offset)
  } finally { undo.close() }
})

test('native sync cannot leave clock bytes in future flash bank on either timeline', () => {
  const options = {civilTime: () => start}
  const game = openGame(rom, null, options)
  let small, large, expanded
  try {
    game.run(5, 0)
    game.run(2, 256)
    game.run(32, 0)
    small = game.checkpoint()
    assert.equal(game.ram().length, 65536)
    game.run(3, 1)
    expanded = game.ram()
    large = game.checkpoint()
    assert.equal(expanded.length, 131072)
    assert.ok(expanded.subarray(65536).every(byte => byte === 0xff))
  } finally { game.close() }
  for (const saved of [small, large]) {
    const restored = openGame(rom, saved, options)
    try {
      if (saved === small) restored.run(3, 1)
      assert.deepEqual(restored.ram(), expanded)
      registers(restored.checkpoint(), start, 0)
    } finally { restored.close() }
  }
})

test('missing, malformed and conflicting clock coverage stop before restoring', () => {
  const saved = snapshot()
  const legacy = {...saved}
  delete legacy.clock
  delete legacy.fingerprint
  const state = unpack(saved.state)
  state[state.length - 16] = 3 // mGBA wall clock override
  for (const bad of [legacy, {...saved, clock: pack(Buffer.alloc(20))},
    {...saved, state: pack(state)}, {...saved, clock: null}]) {
    assert.throws(() => restoreCheckpoint({}, bad, saved.fingerprint, Buffer.alloc(153600)), /clock/)
  }
  assert.throws(() => openGame(cartridgeRom('flash64'), saved), /clock/)
  const other = openGame(cartridgeRom('sram'))
  try {
    other.run(5, 0)
    assert.equal(other.describe().clock, false)
    assert.equal(other.checkpoint().clock, undefined)
  } finally { other.close() }
})

test('clock write reporting success must round trip before a frame is published', () => {
  const saved = snapshot()
  const ram = unpack(saved.ram)
  let writes = 0
  const core = {
    gba_write_ram: () => 1, gba_restore: () => 1, gba_ram_type: () => 2,
    gba_ram_size: () => ram.length, gba_read_ram: dst => ram.copy(dst),
    gba_get_clock(dst) { dst.write('RTC1'); return 1 },
    gba_set_clock() { writes++; return 1 }
  }
  assert.throws(() => restoreCheckpoint(core, saved, saved.fingerprint, Buffer.alloc(153600)),
    /verify restored cartridge clock/)
  assert.equal(writes, 1)
})

test('4× and sleep advance only civil RTC time through worker Load, detach and Undo',async t=>{
  const {dir:root}=storageFixture(t)
  const offset=3797
  let now=start,at=0,player,worker,runner
  const open=()=>mgba.open(rom,{civilTime:()=>now})
  t.after(async()=>{ player?.close(); await worker?.close({abandon:true}) })
  const timing=()=>{
    const {frameNumber,activeMs}=runner.status()
    return {frameNumber,activeMs,capturedAt:now}
  }
  const bind=position=>{
    if (position) player.restore(position.snapshot)
    runner=gameRunner(player,{now:()=>at,input:inputTimeline(mgba.profile),
      frameNumber:position?.frameNumber,activeMs:position?.activeMs})
  }
  const check=()=>{
    const {state,clock}=player.capture().payloads
    registers({state:pack(state),clock:pack(clock)},now,offset)
  }
  const buttons=(...actions)=>{
    for(const action of actions) runner.post({at,action,down:true})
  }
  const play=async ms=>runner.advance(at+=ms)
  const slot=async action=>{
    const time=timing(),snapshot=sealSnapshot(captureMoment(player,time))
    const request={action,revision:worker.status().revision,number:1,snapshot,timing:time,rom,confirmed:action}
    if (action==='save') {
      assert.equal((await worker.slots(request)).status,'committed')
      return
    }
    worker.releaseCore()
    player.close()
    const result=await worker.slots(request)
    assert.equal(result.status,'completed')
    player=open()
    worker.attach(player)
    bind(result.position)
  }
  player=open()
  bind()
  await play(100)
  const initial=player.capture()
  initial.payloads.clock.writeBigInt64LE(BigInt(offset),4)
  player.restore(sealSnapshot(initial))
  const opts=()=>({game:initial.game,root,launch:launchWorker,trials:trialOwner(runTrial),session:randomUUID()})
  worker=await checkpointService(player,opts())
  buttons('a')
  await play(650)
  check()
  const small=player.capture()
  assert.equal(small.payloads.battery[1],0x3c)
  assert.equal(small.payloads.battery.length,65536)
  await slot('save')
  buttons('fastForward','b')
  now+=1000
  assert.equal((await play(1000)).speed,4)
  check()
  const expanded=player.readMemory()
  assert.equal(expanded.length,131072)
  assert.ok(expanded.subarray(65536).every(byte=>byte===0xff))
  const before=timing()
  now+=13*3600000
  const slept=await play(13*3600000)
  assert.equal(slept.sleeps,1)
  assert.equal(slept.speed,1)
  assert.equal(slept.frameNumber,before.frameNumber)
  assert.equal(slept.activeMs,before.activeMs)
  buttons('b','select')
  await play(90)
  check()
  const large=player.capture()
  assert.equal(large.payloads.battery[65536],0xa5)
  assert.equal(large.payloads.battery[131071],0x93)
  await slot('load')
  assert.deepEqual(player.capture().hashes,small.hashes)
  assert.equal((await worker.save('detach',timing())).outcome,'committed')
  await worker.close()
  player.close()

  now-=3609000
  player=open()
  worker=await checkpointService(player,opts())
  const restored=worker.takeResume()
  assert.deepEqual(restored.snapshot.hashes,small.hashes)
  bind(restored)
  buttons('b')
  await play(100)
  check()
  assert.deepEqual(player.readMemory(),expanded)
  await slot('undo')
  assert.deepEqual(player.capture().hashes,large.hashes)
  now+=2000
  buttons('fastForward','a')
  await play(90)
  check()
  assert.deepEqual(player.readMemory(),large.payloads.battery)
})

const candidateIdentity = bytes => boundaryIdentity(gba.identify(bytes), candidateBuild)
const openSeededTrial = async (...args) => seedTrial(openCandidateAdapter, ...args)
function candidateSave(bytes, buttons = ['a']) {
  const player = openCandidateAdapter(candidateIdentity(bytes), bytes, {civilTime: () => start})
  try {
    for (let i = 0; i < 14; i++) player.step()
    for (let i = 0; i < 3; i++) player.step(buttons)
    return player.capture()
  } finally { player.close() }
}

for (const {id, type, size} of cartridges) test(id + ' cold seed verifies before one new boot', async () => {
  const bytes = cartridgeRom(id)
  const source = candidateSave(bytes)
  const {player, readback} = await openSeededTrial(candidateIdentity(bytes), bytes, structuredClone(source))
  try {
    assert.equal(source.payloads.state.readInt8(0x2e0), type)
    assert.deepEqual(readback, size ? {battery: source.payloads.battery} : {})
    assert.equal(player.describe().memory, source.cartridge)
    assert.throws(() => player.capture(), {code: 'ENOFRAME'})
    assert.throws(() => player.seedCartridge(source), {code: 'EBUSY'})
    if (size) {
      assert.equal(readback.battery.length, size)
      readback.battery.fill(0)
      assert.deepEqual(player.readMemory(), source.payloads.battery)
    }
    for (let i = 0; i < 14; i++) player.step()
    const fresh = player.capture()
    assert.equal(fresh.cartridge, source.cartridge)
    if (size) {
      const expected = Buffer.from(source.payloads.battery)
      assert.equal(expected[1], 0x3c)
      expected[0] = id.startsWith('flash') ? 0xfc : 2
      assert.deepEqual(fresh.payloads.battery, expected)
      player.step(['start'])
      player.step(['start'])
      assert.equal(player.readMemory()[1], 0x18)
    } else assert.equal(fresh.payloads.battery, undefined)
  } finally { player.close() }
})

test('cold RTC1 and both flash banks survive the first picture, sleep and 4×', async () => {
  const source = candidateSave(rom, ['a', 'b', 'select'])
  const {battery, clock} = source.payloads
  assert.equal(battery.length, 131072)
  assert.deepEqual([battery[1], battery[65535], battery[65536], battery[131071]], [0x3c, 0x6d, 0xa5, 0x93])
  const offset = 3797
  clock.writeBigInt64LE(BigInt(offset), 4)
  const seed = sealSnapshot(source)
  let now = start + 13000, at = 0
  const {player, readback} = await openSeededTrial(candidateIdentity(rom), rom, seed, {civilTime: () => now})
  try {
    assert.deepEqual(readback, {battery, clock})
    assert.deepEqual(player.readMemory(), battery)
    assert.throws(() => player.capture(), {code: 'ENOFRAME'})
    const runner = gameRunner(player, {now: () => at, paused: true})
    await runner.boot()
    assert.deepEqual(player.capture().payloads.battery.subarray(65536), battery.subarray(65536))
    runner.resume()
    const check = () => {
      const actual = player.capture().payloads
      registers({state: pack(actual.state), clock: pack(actual.clock)}, now, offset)
      assert.equal(actual.battery[0], 0xfc)
      assert.deepEqual(actual.battery.subarray(1), battery.subarray(1))
    }
    await runner.advance(at += 100)
    check()
    runner.setSpeed(4)
    now += 1000
    const fast = await runner.advance(at += 1000)
    assert.equal(fast.speed, 4)
    assert.ok(fast.frameNumber > 230)
    check()
    now += 13 * 3600000
    const slept = await runner.advance(at += 13 * 3600000)
    assert.equal(slept.sleeps, 1)
    assert.equal(slept.frameNumber, fast.frameNumber)
    await runner.advance(at += 100)
    check()
    assert.equal(checksum(clock), seed.hashes.clock)
    assert.equal(checksum(battery), seed.hashes.battery)
  } finally { player.close() }
})

test('cold boot rejects a state relabeled for a different non-clock game', async () => {
  const source = candidateSave(cartridgeRom('sram'))
  const other = cartridgeRom('flash64')
  const relabeled = {...source, game: gba.identify(other)}
  await assert.rejects(openSeededTrial(candidateIdentity(other), other, relabeled)
    .then(({player}) => player.close()), {code:'EIDENTITY'})
})

test('an untouched autodetect buffer stays undetected across cold boot', async () => {
  const bytes = assembleRom('b .')
  const identity = candidateIdentity(bytes)
  const source = candidateSave(bytes)
  assert.equal(source.cartridge, 'undetected')
  const {battery, state} = source.payloads
  assert.ok(battery.every(byte => byte === 255))
  const {player, readback} = await openSeededTrial(identity, bytes, source)
  try {
    assert.deepEqual(readback, {battery})
    assert.throws(() => player.capture(), {code:'ENOFRAME'})
    player.step()
    assert.equal(player.describe().memory, 'undetected')
  } finally { player.close() }
  // Matching embedded and external bytes still do not prove a controller.
  battery[battery.length - 1] = 1
  state[state.length - 17] = 1
  await assert.rejects(openSeededTrial(identity, bytes, sealSnapshot(source))
    .then(({player}) => player.close()), {code:'EMEMORY'})
})

test('a cold hardware rule cannot be replaced by a mismatched checkpoint', async () => {
  for (const [from, to] of [['none', 'sram'], ['sram', 'none']]) {
    const bytes = cartridgeRom(to)
    const source = candidateSave(cartridgeRom(from))
    // Reach the memory check with consistent hashes and ROM metadata.
    source.payloads.state.writeUInt32LE(crc32(bytes), 8)
    const wrong = sealSnapshot({...source, game: gba.identify(bytes)})
    await assert.rejects(openSeededTrial(candidateIdentity(bytes), bytes, wrong)
      .then(({player}) => player.close()), {code:'EMEMORY'})
  }
})

test('only a fresh candidate can seed a complete matching checkpoint', async () => {
  const source = candidateSave(rom)
  const identity = candidateIdentity(rom)
  const reject = input => assert.rejects(openSeededTrial(identity, rom, input))
  await reject({...source, build: expectedBuild})
  await reject({...source, hashes: Object.create(source.hashes)})
  await reject({...source, hashes: {...source.hashes, extra: source.hashes.state}})
  const broken = structuredClone(source)
  broken.payloads.frame[3] = 0
  await reject(sealSnapshot(broken))
  await reject({...source, game: gba.identify(cartridgeRom('flash64'))})
  await reject({...source, cartridge: 'sram'})
  await reject({...source, hashes: {...source.hashes, battery: '0'.repeat(64)}})
  await reject({...source, hashes: {...source.hashes, clock: '0'.repeat(64)}})
  await reject({...source, payloads: {...source.payloads, battery: source.payloads.battery.subarray(1)}})
  await reject({...source, payloads: {...source.payloads, clock: undefined}})
  const {clock, ...withoutClock} = source.payloads
  await reject(sealSnapshot({...source, clock: 'none', payloads: withoutClock}))
  for (const corrupt of [
    data => { data.clock[0] = 0 },
    data => { data.clock.writeBigInt64LE(8640000000001n, 12) },
    data => { data.state[0x2b7] &= ~1 },
    data => { data.state[0x2e0] = 3 },
    data => { data.state[data.state.length - 1] = 1 },
    data => { data.battery[20] ^= 1 }
  ]) {
    const payloads = {...source.payloads, clock: Buffer.from(clock),
      state: Buffer.from(source.payloads.state), battery: Buffer.from(source.payloads.battery)}
    corrupt(payloads)
    await reject(sealSnapshot({...source, payloads}))
  }
  const fake = candidateSave(rom, ['b', 'select'])
  fake.cartridge = 'undetected'
  fake.payloads.state.writeInt8(-1, 0x2e0)
  await reject(sealSnapshot(fake))
  const plain = cartridgeRom('flash64')
  await assert.rejects(openSeededTrial(candidateIdentity(plain), plain, {...source, game: gba.identify(plain)}))
  for (const method of ['step', 'reset', 'restore']) {
    const player = openCandidateAdapter(identity, rom)
    try {
      if (method === 'restore') player.restore(source)
      else player[method]()
      assert.throws(() => player.seedCartridge(source), {code: 'EBUSY'})
    } finally { player.close() }
  }
  const raw = openCandidateAdapter(identity, rom)
  try { assert.throws(() => raw.seedMemory(source.payloads.battery), /initialize/) }
  finally { raw.close() }
})

test('invalid cold memory closes the adapter, while a busy seed leaves the owner intact', () => {
  const bytes = cartridgeRom('sram')
  const identity = candidateIdentity(bytes)
  const source = candidateSave(bytes)
  const damaged = structuredClone(source)
  damaged.payloads.battery[0] ^= 1
  const rejected = openCandidateAdapter(identity, bytes)
  try {
    assert.throws(() => rejected.seedCartridge(damaged), {code:'ECHECKPOINT'})
    assert.throws(() => rejected.capability('capture'), {code:'ECLOSED'})
  } finally { rejected.close() }
  const running = openCandidateAdapter(identity, bytes)
  try {
    running.seedMemory(source.payloads.battery)
    assert.throws(() => running.seedCartridge(source), {code:'EBUSY'})
    assert.ok(running.capability('capture').enabled)
    assert.ok(running.step().pixels)
  } finally { running.close() }
})

test('false native seed success closes the disposable machine before any step or save', () => {
  const source = candidateSave(rom, ['a', 'b', 'select'])
  const {battery, clock} = source.payloads
  for (const fault of ['first bank', 'second bank', 'short read', 'read error', 'type', 'length',
    'clock', 'short clock', 'missing clock', 'native error']) {
    const calls = []
    let written = false
    const core = {
      gba_build: dst => dst.write(JSON.stringify(candidateBuild)),
      gba_open: () => 1, gba_close: () => calls.push('close'),
      gba_width: () => gba.width, gba_height: () => gba.height, gba_aspect: () => gba.aspect,
      gba_fps: () => gba.fps, gba_sample_rate: () => gba.sampleRate,
      gba_ram_type: () => written ? (fault === 'type' ? -1 : 3) : 2,
      gba_ram_size: () => written && fault !== 'length' ? 131072 : 65536,
      gba_get_clock(dst) {
        if (written && fault === 'missing clock') return 0
        clock.copy(dst, 0, 0, written && fault === 'short clock' ? 19 : 20)
        if (written && fault === 'clock') dst[12] ^= 1
        return 1
      },
      gba_seed_cartridge(type, bytes, size, rtc, length) {
        calls.push('seed')
        written = true
        assert.deepEqual([type, size, length], [3, battery.length, clock.length])
        bytes.fill(0)
        rtc.fill(0)
        return fault === 'native error' ? -13 : 1
      },
      gba_read_ram(dst) {
        battery.copy(dst, 0, 0, battery.length - Number(fault === 'short read'))
        if (fault === 'first bank') dst[65535] ^= 1
        if (fault === 'second bank') dst[65536] ^= 1
        return fault === 'read error' ? -1 : 1
      },
      gba_step: () => calls.push('step'), gba_save: () => calls.push('save'),
      gba_restore: () => calls.push('restore')
    }
    const player = openCandidateGba(() => ({functions: core, lib: {close: () => calls.push('unload')}}), rom)
    assert.throws(() => player.seedCartridge(source),
      {code: fault.includes('clock') || fault === 'native error' ? 'ECLOCK' : 'EMEMORY'}, fault)
    assert.throws(() => player.step([]), {code: 'ECLOSED'})
    assert.deepEqual(calls, ['seed', 'close', 'unload'])
    assert.equal(checksum(clock), source.hashes.clock)
    assert.equal(checksum(battery), source.hashes.battery)
  }
})
