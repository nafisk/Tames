import assert from 'node:assert/strict'
import {test} from 'node:test'
import {deflateRawSync, inflateRawSync} from 'node:zlib'
import {clockRom, cartridgeRom} from '../fixtures/cartridges.mjs'
import {mgba, openGame, restoreCheckpoint} from '../../src/systems/mgba/mgba.mjs'
import {randomUUID} from 'node:crypto'
import {storageFixture} from '../fixtures/storage.mjs'
import {gameRunner} from '../../src/runtime/runner.mjs'
import {inputTimeline} from '../../src/runtime/playback.mjs'
import {checkpointService} from '../../src/runtime/checkpoints.mjs'
import {sealSnapshot} from '../../src/contracts/snapshot.mjs'
import {captureMoment} from '../../src/runtime/snapshot.mjs'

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
  const opts={game:initial.game,root}
  worker=await checkpointService(player,{...opts,session:randomUUID()})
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
  worker=await checkpointService(player,{...opts,session:randomUUID()})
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
