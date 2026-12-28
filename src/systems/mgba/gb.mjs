import {crc32} from 'node:zlib'
import {fields, saveProfile} from '../../contracts/records.mjs'
import {sealSnapshot, verifySnapshot} from '../../contracts/snapshot.mjs'
import {verifyAv} from '../adapter.mjs'
import {candidateErrors} from './candidate.mjs'
import {gbBuild, verifyGbBuild} from './compat.mjs'
import {checkGbClockState, decodeGbClock, encodeGbClock, readGbClock, syncGbClock, writeGbClock} from './gb-clock.mjs'
import {gbMemory} from './gb-memory.mjs'
import {retroPad} from './mgba-input.mjs'

function failure(status) {
  const error = status === -14 ? {message: 'Unexpected Game Boy model or border.', code: 'EMODEL'}
    : candidateErrors[-status]
  return Object.assign(Error(error?.message ?? 'The GB bridge rejected this operation.'),
    {code: error?.code ?? 'EBRIDGE', status})
}

export function loadedGbBuild(core) {
  const bytes = Buffer.alloc(1024)
  const n = core.gb_build(bytes, bytes.length)
  if (!Number.isSafeInteger(n) || n < 1 || n >= bytes.length) throw Error('Invalid GB build report.')
  return verifyGbBuild(JSON.parse(bytes.toString('utf8', 0, n)))
}

export function openGb(bind, profile, rom, {civilTime = Date.now} = {}) {
  if (typeof civilTime !== 'function') throw TypeError('Invalid civil time provider.')
  const model = profile.id === 'gb' && profile.model === 'dmg' ? 0
    : profile.id === 'gbc' && profile.model === 'cgb' ? 0x80 : -1
  if (model < 0) throw failure(-14)
  const game = profile.identify(rom)
  const {system} = game
  const memory = gbMemory(rom, system)
  const portableMemory = memory.battery && !memory.rtc
  const cartridge = Buffer.from(rom)
  const romCrc = crc32(cartridge)
  const {maxima, stateBase, clockFormat} = saveProfile(system, gbBuild)
  const maxStateBytes = stateBase + (memory.battery ? 0 : memory.ramBytes)
  const screen = Buffer.alloc(maxima.frame)
  const pixels = new Uint32Array(screen.buffer, screen.byteOffset, screen.length / 4)
  const {functions: core, lib} = bind()
  let acquired = false, closed = false, haveFrame = false, cold = true

  function live() {
    if (closed) throw Object.assign(Error('Emulator closed'), {code: 'ECLOSED'})
  }
  function close() {
    if (closed) return
    closed = true
    try { if (acquired) core.gb_close() }
    finally { lib.close() }
  }
  function av() {
    if (core.gb_model() !== model) throw failure(-14)
    return verifyAv(profile, {width: core.gb_width(), height: core.gb_height(),
      aspect: core.gb_aspect(), fps: core.gb_fps(), sampleRate: core.gb_sample_rate(), channels: 2})
  }
  function syncClock() {
    return memory.rtc ? syncGbClock(core, system, civilTime()) : null
  }
  function acquire(clock) {
    const status = core.gb_open(cartridge, cartridge.length, model)
    if (status !== 1) throw failure(status)
    acquired = true
    haveFrame = false
    memory.verify(core)
    if (core.gb_state_size() !== stateBase) throw Error('Unexpected GB state size.')
    av()
    const initial = readGbClock(core, system, memory.rtc)
    // A blank timer starts now. Restores use the saved anchor unaltered
    // until the next step, capture or reset consumes elapsed civil time.
    if (initial) writeGbClock(core, system, clock ?? encodeGbClock(system,
      {...decodeGbClock(system, initial), civilMs: civilTime()}))
  }
  function checkState(state) {
    const data = Buffer.from(state.buffer, state.byteOffset, state.length)
    if (data.length !== stateBase || data.readUInt32LE() !== 0x00400003 ||
        data.readUInt32LE(4) !== romCrc || data[8] !== model)
      throw Object.assign(Error('Wrong GB checkpoint version, game or model.'), {code: 'EIDENTITY'})
    if (data[0x16b] >= Math.max(1, memory.ramBanks) || data[0x1dc] >= 32) throw failure(-12)
  }
  function source(snapshot, info) {
    verifySnapshot(snapshot, game, info)
    fields(snapshot.hashes, Object.keys(snapshot.payloads))
    memory.check(snapshot)
    const {state, frame, battery, clock} = snapshot.payloads
    if (state.length !== maxStateBytes) throw failure(-12)
    const machine = state.subarray(0, stateBase)
    checkState(machine)
    if (memory.rtc) checkGbClockState(system, machine, clock)
    for (let i = 3; i < frame.length; i += 4)
      if (frame[i] !== 255) throw failure(-8)
    return {machine, frame, clock, ram: battery ?? state.subarray(stateBase)}
  }
  function saveState(expected) {
    const state = Buffer.alloc(stateBase)
    if (expected) for (let i = 0; i < stateBase; ++i) state[i] = expected[i] ^ 255
    if (core.gb_save(state, state.length) !== 1 || (expected && !state.equals(expected)))
      throw Error('Could not verify GB state.')
    checkState(state)
    return state
  }
  function seed(action) {
    live()
    if (!cold) throw failure(-1)
    cold = false
    try { return action() }
    catch (error) { close(); throw error }
  }
  function picture(duplicate, samples) {
    const {width, height, aspect} = av()
    for (let i = 3; i < screen.length; i += 4)
      if (screen[i] !== 255) throw failure(-8)
    haveFrame = true
    return {pixels: pixels.slice(), width, height, aspect, duplicate, samples}
  }

  try {
    const build = loadedGbBuild(core)
    acquire()
    return {
      close,
      describe() {
        live()
        memory.verify(core)
        return {...av(), build, memory: memory.kind, clock: memory.rtc, maxStateBytes, portableMemory}
      },
      step(buttons) {
        live()
        cold = false
        const mask = retroPad(buttons)
        const audio = Buffer.alloc(4096 * 4)
        try {
          syncClock()
          const count = core.gb_step(mask, screen, screen.length, audio, audio.length)
          if (count < 0) throw failure(count)
          if (!Number.isSafeInteger(count) || count > audio.length / 4) throw failure(-10)
          const status = core.gb_frame_status()
          if (status === 0) throw failure(-11)
          if (status === 2 && !haveFrame) throw failure(-9)
          if (status !== 1 && status !== 2) throw failure(-8)
          return picture(status === 2, new Int16Array(audio.buffer, audio.byteOffset, count * 2))
        } catch (error) {
          close()
          throw error
        }
      },
      resetAudio() {
        live()
        if (core.gb_reset_audio() !== 1) throw failure(-7)
      },
      reset() {
        live()
        cold = false
        haveFrame = false
        screen.fill(0)
        try {
          const clock = syncClock()
          if (core.gb_reset() !== 1) throw failure(-7)
          memory.verify(core)
          readGbClock(core, system, memory.rtc, clock)
          av()
        } catch (error) {
          close()
          throw error
        }
      },
      readMemory() { live(); return memory.read(core) },
      ...(portableMemory && {seedMemory(bytes) { return seed(() => memory.seed(core, bytes)) }}),
      seedCartridge(snapshot) {
        return seed(() => {
          const {ram, clock} = source(snapshot, this.describe())
          // A RAM seed ends cold boot, so install the timer first and
          // verify it again after the last bank has been copied.
          if (clock) writeGbClock(core, system, clock)
          const result = memory.battery ? {battery: memory.seed(core, ram)} : {}
          if (clock) result.clock = readGbClock(core, system, true, clock)
          return result
        })
      },
      capture() {
        live()
        if (!haveFrame || core.gb_frame_status() < 1) throw failure(-11)
        const {width, height} = av()
        const clock = syncClock()
        const payloads = {state: saveState(), frame: Buffer.from(screen)}
        if (clock) {
          checkGbClockState(system, payloads.state, clock)
          payloads.clock = clock
        }
        const ram = memory.read(core)
        if (memory.battery) payloads.battery = ram
        else if (ram.length) payloads.state = Buffer.concat([payloads.state, ram])
        return sealSnapshot({game, build, width, height, format: 'xrgb8888-le',
          cartridge: memory.cartridge, clock: clock ? clockFormat : 'none', payloads})
      },
      restore(snapshot) {
        live()
        try {
          cold = false
          const {machine, ram, frame, clock} = source(snapshot, this.describe())
          core.gb_close()
          acquired = false
          acquire(clock)
          const status = core.gb_restore(Buffer.from(machine), stateBase, memory.code,
            Buffer.from(ram), ram.length, Buffer.from(frame), frame.length)
          if (status !== 1 || core.gb_frame_status() !== 2) throw failure(status < 0 ? status : -8)
          saveState(machine)
          memory.read(core, ram)
          readGbClock(core, system, memory.rtc, clock)
          screen.fill(0)
          if (core.gb_read_frame(screen, screen.length) !== 1 || !screen.equals(frame)) throw failure(-8)
          return picture(false, new Int16Array())
        } catch (error) {
          close()
          throw error
        }
      }
    }
  } catch (error) {
    close()
    throw error
  }
}
