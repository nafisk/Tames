import {cartridgeSeed, maxStateBytes, memoryKind, verifyStateRom} from './state.mjs'
import {readRam, readClock, restoreMemory, captureNative} from './mgba.mjs'
import {compatibleSources, verifyCandidateBuild} from './compat.mjs'
import {checksum, fields, fingerprintId, gbaSave} from '../../contracts/records.mjs'
import {sealSnapshot, verifySnapshot} from '../../contracts/snapshot.mjs'
import {validateGba} from '../identity.mjs'
import {gba} from '../profile.mjs'
import {verifyAv} from '../adapter.mjs'
import {retroPad} from './mgba-input.mjs'

export const candidateErrors = Object.freeze({
  1: Object.freeze({code: 'EBUSY', message: 'An mGBA session is already open.'}),
  2: Object.freeze({code: 'ELOAD', message: 'mGBA could not load this ROM.'}),
  3: Object.freeze({code: 'EAV', message: 'mGBA reported incompatible video dimensions.'}),
  4: Object.freeze({code: 'EAV', message: 'mGBA reported an incompatible aspect ratio.'}),
  5: Object.freeze({code: 'EAV', message: 'mGBA reported an incompatible frame rate.'}),
  6: Object.freeze({code: 'EAV', message: 'mGBA reported an incompatible audio sample rate.'}),
  7: Object.freeze({code: 'ECALLBACK', message: 'mGBA invoked an incompatible core callback.'}),
  8: Object.freeze({code: 'EFRAME', message: 'mGBA reported an invalid software video frame.'}),
  9: Object.freeze({code: 'EFIRSTREPEAT', message: 'mGBA sent a duplicate frame before the first complete picture.'}),
  10: Object.freeze({code: 'EAUDIO', message: 'mGBA overflowed the stereo audio buffer.'}),
  11: Object.freeze({code: 'ENOFRAME', message: 'mGBA did not produce a video frame.'}),
  12: Object.freeze({code: 'EMEMORY', message: 'Could not verify cartridge memory at power-on.'}),
  13: Object.freeze({code: 'ECLOCK', message: 'Could not verify the cartridge clock at power-on.'})
})

function bridgeFailure(code) {
  const entry = candidateErrors[Math.abs(code)]
  return Object.assign(Error(entry ? entry.message : 'mGBA rejected this operation.'),
    {code: entry ? entry.code : 'EBRIDGE', status: code})
}

export function loadedCandidateBuild(core) {
  const bytes = Buffer.alloc(1024)
  const n = core.gba_build(bytes, bytes.length)
  if (n < 1 || n >= bytes.length) throw Error('Unrecognized candidate native build.')
  return verifyCandidateBuild(JSON.parse(bytes.toString('utf8', 0, n)))
}

export function openCandidateGba(bind, rom, {civilTime} = {}) {
  validateGba(rom)
  const cartridge = Buffer.from(rom)
  const game = Object.freeze({system: gba.id, digest: checksum(cartridge)})
  const {functions: core, lib} = bind()
  let closed = false, acquired = false, haveFrame = false, cold = true

  function live() {
    if (closed) throw Object.assign(Error('Emulator closed'), {code: 'ECLOSED'})
  }
  function verifySource(snapshot, info) {
    verifySnapshot(snapshot, game, info)
    fields(snapshot.hashes, Object.keys(snapshot.payloads))
    const {frame} = snapshot.payloads
    for (let i = 3; i < frame.length; i += 4)
      if (frame[i] !== 255) throw Error('Invalid checkpoint picture.')
  }
  function advance(action) {
    live()
    if (!civilTime) return action()
    const ms = civilTime()
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > 8640000000000000)
      throw RangeError('Invalid civil time')
    core.gba_civil_time(ms)
    try { return action() }
    finally { core.gba_civil_time(-1) }
  }
  function close() {
    if (closed) return
    closed = true
    try { if (acquired) core.gba_close() }
    finally { lib.close() }
  }
  function readAv() {
    return verifyAv(gba, {
      width: core.gba_width(),
      height: core.gba_height(),
      aspect: core.gba_aspect(),
      fps: core.gba_fps(),
      sampleRate: core.gba_sample_rate(),
      channels: gba.channels
    })
  }
  function acquire() {
    const status = core.gba_open(cartridge, cartridge.length)
    if (status !== 1) throw bridgeFailure(status < 0 ? status : (core.gba_last_error?.() || 2))
    acquired = true
    haveFrame = false
    return readAv()
  }

  try {
    const build = loadedCandidateBuild(core)
    const initial = acquire()
    const screen = Buffer.alloc(initial.width * initial.height * 4)
    const pixels = new Uint32Array(screen.buffer, screen.byteOffset, initial.width * initial.height)
    return {
      close,
      describe() {
        live()
        const reported = readAv()
        const clock = !!readClock(core)
        const memory = memoryKind(core.gba_ram_type(), core.gba_ram_size())
        return {...reported, build, clock, memory, maxStateBytes,
          portableMemory: !clock && ['sram', 'eeprom', 'flash'].includes(memory)}
      },
      capture() {
        live()
        if (!haveFrame || core.gba_frame_status() < 1)
          throw Object.assign(Error('Waiting for a complete picture.'), {code: 'ENOFRAME'})
        const reported = readAv()
        const {state, ram, cartridge: kind, clock} = captureNative(core)
        const frame = Buffer.from(screen)
        for (let i = 3; i < frame.length; i += 4)
          if (frame[i] !== 255) throw Object.assign(Error('Invalid software frame buffer.'), {code: 'EFRAME'})
        return sealSnapshot({game, build, width: reported.width, height: reported.height, format: 'xrgb8888-le',
          cartridge: kind, clock: clock ? gbaSave.clockFormat : 'none',
          payloads: {state, frame, ...(ram.length && {battery: ram}), ...(clock && {clock})}})
      },
      restore(snapshot) {
        live()
        cold = false
        try {
          const source = fingerprintId(snapshot.build)
          const routes = compatibleSources(game.system, fingerprintId(build))
          if (!routes.some(route => route.fingerprint === source && route.loader === 'gba-v11'))
            throw Object.assign(Error('Unsupported save build.'), {code:'EINCOMPATIBLE'})
          verifySource(snapshot, {...this.describe(), build:snapshot.build})
          const {state, frame, battery = Buffer.alloc(0), clock = null} = snapshot.payloads
          verifyStateRom(state, cartridge)
          core.gba_close()
          acquired = false
          haveFrame = false
          const reported = acquire()
          restoreMemory(core, Buffer.from(state.buffer, state.byteOffset, state.length),
            battery, clock && Buffer.from(clock.buffer, clock.byteOffset, clock.length), snapshot.cartridge)
          if (!core.gba_seed_frame(frame, frame.length) || core.gba_frame_status() !== 2)
            throw Error('Could not restore the first picture.')
          haveFrame = true
          screen.set(frame)
          return {pixels: pixels.slice(), width: reported.width, height: reported.height,
            aspect: reported.aspect, duplicate: false, samples: new Int16Array()}
        } catch (error) {
          close()
          throw error
        }
      },
      step(buttons) {
        live()
        cold = false
        const audio = Buffer.alloc(4096 * 4)
        const count = advance(() => core.gba_step(retroPad(buttons), screen, screen.length, audio, audio.length))
        if (count < 0) throw bridgeFailure(count)
        if (!Number.isSafeInteger(count) || count > audio.length / 4) throw bridgeFailure(-10)
        const status = core.gba_frame_status()
        if (status < 0) throw bridgeFailure(-(core.gba_last_error?.() || 8))
        if (status === 0) throw bridgeFailure(-11)
        if (status === 2 && !haveFrame) throw bridgeFailure(-9)
        if (status !== 1 && status !== 2) throw bridgeFailure(-8)
        const reported = readAv()
        if (status === 1) haveFrame = true
        return {pixels: pixels.slice(), duplicate: status === 2,
          width: reported.width, height: reported.height, aspect: reported.aspect,
          samples: new Int16Array(audio.buffer, audio.byteOffset, count * 2)}
      },
      resetAudio() { live(); core.gba_reset_audio() },
      reset() { live(); cold = false; core.gba_reset(); haveFrame = false; screen.fill(0) },
      readMemory() { live(); return readRam(core) },
      seedCartridge(snapshot) {
        live()
        if (!cold) throw Object.assign(Error('A fresh machine is required.'), {code: 'EBUSY'})
        cold = false
        try {
          const info = this.describe()
          verifySource(snapshot, info)
          const {type, ram, rtc} = cartridgeSeed(snapshot, info.memory, cartridge)
          if (!type) return {} // No battery or RTC. Leave power-on untouched.
          if (type === -1) {
            // Some homebrew never touches a save chip. Leave detection alone
            // only when both the checkpoint and cold mapping are fully erased.
            const battery = Buffer.alloc(ram.length)
            if (!ram.every(byte => byte === 255) || core.gba_ram_type() !== type ||
                core.gba_ram_size() !== ram.length || core.gba_read_ram(battery, battery.length) !== 1 ||
                !battery.equals(ram) || readClock(core))
              throw bridgeFailure(-12)
            return {battery}
          }
          const status = core.gba_seed_cartridge(type, Buffer.from(ram), ram.length,
            rtc ? Buffer.from(rtc) : Buffer.alloc(gbaSave.maxima.clock), rtc?.length ?? 0)
          if (status !== 1) throw bridgeFailure(status < 0 ? status : -12)
          // Read the actual mapping after both writes. Poison every byte so
          // a short native copy cannot pass even for an all-zero save.
          const battery = ram.map(byte => byte ^ 255)
          if (core.gba_ram_type() !== type || core.gba_ram_size() !== ram.length ||
              core.gba_read_ram(battery, battery.length) !== 1 || !battery.equals(ram))
            throw bridgeFailure(-12)
          const clock = rtc ? rtc.map(byte => byte ^ 255) : Buffer.alloc(gbaSave.maxima.clock)
          const present = core.gba_get_clock(clock, clock.length)
          if (rtc ? present !== 1 || !clock.equals(rtc) : present !== 0) throw bridgeFailure(-13)
          return rtc ? {battery, clock} : {battery}
        } catch (error) {
          close()
          throw error
        }
      },
      seedMemory(bytes) {
        live()
        cold = false
        if (!(bytes instanceof Uint8Array) || bytes.buffer instanceof SharedArrayBuffer ||
            !bytes.length || !Object.values(gbaSave.memorySizes).some(sizes => sizes.includes(bytes.length)) ||
            readClock(core) || !core.gba_write_ram(bytes, bytes.length))
          throw Error('Cannot initialize cartridge memory.')
        const readback = readRam(core)
        if (!readback.subarray(0, bytes.length).equals(bytes) ||
            !readback.subarray(bytes.length).every(byte => byte === 0xff)) {
          close()
          throw Object.assign(Error('Cartridge memory verification failed.'), {code: 'EMEMORY'})
        }
      }
    }
  } catch (error) {
    close()
    throw error
  }
}
