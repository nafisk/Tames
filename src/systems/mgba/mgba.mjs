import {maxStateBytes, memoryKind, stateMemory, checkClock, validateState, decodeCheckpoint} from './state.mjs'
import {deflateRawSync} from 'node:zlib'
import {verifyBuild} from './compat.mjs'
import {checksum, gbaSave} from '../../contracts/records.mjs'
import {sealSnapshot, verifySnapshot} from '../../contracts/snapshot.mjs'
import {validateGba} from '../identity.mjs'
import {gba} from '../profile.mjs'
import {retroPad} from './mgba-input.mjs'

const pack=bytes=>deflateRawSync(bytes,{level:1}).toString('base64')

export function loadedBuild(core) {
  const bytes = Buffer.alloc(1024)
  const n = core.gba_build(bytes, bytes.length)
  if (n < 1 || n >= bytes.length) throw Error('Unrecognized native build. Run npm run core.')
  return verifyBuild(JSON.parse(bytes.toString('utf8', 0, n)))
}

export function readRam(core) {
  const length = core.gba_ram_size()
  memoryKind(core.gba_ram_type(), length)
  const bytes = Buffer.alloc(length)
  if (length && !core.gba_read_ram(bytes, length)) throw Error('Cannot read cartridge memory.')
  return bytes
}

export function readClock(core) {
  const bytes = Buffer.alloc(gbaSave.maxima.clock)
  const status = core.gba_get_clock(bytes, bytes.length)
  if (status === 0) return null
  if (status !== 1) throw Error('Cannot read cartridge clock.')
  return checkClock(bytes)
}

export function restoreMemory(core, state, ram, clock, expectedKind) {
  const type = validateState(state, ram, clock, expectedKind)
  if (!core.gba_write_ram(ram, ram.length)) throw Error('Cannot seed cartridge memory.')
  if (!!readClock(core) !== !!clock) throw Error('Cartridge clock does not match this game.')
  if (!core.gba_restore(state, state.length) ||
      core.gba_ram_type() !== type || !readRam(core).equals(ram))
    throw Object.assign(Error('Could not verify restored cartridge memory. The previous checkpoint was kept.'),
      {code: 'EMEMORY'})
  if (clock && (core.gba_set_clock(clock, clock.length) !== 1 || !readClock(core)?.equals(clock)))
    throw Error('Could not verify restored cartridge clock.')
}

export function restoreCheckpoint(core, saved, build, screen) {
  const {state, ram, picture, clock} = decodeCheckpoint(saved, build)
  restoreMemory(core, state, ram, clock)
  if (!core.gba_seed_frame(picture, picture.length))
    throw Error('mGBA could not restore the session. The previous checkpoint was kept.')
  picture.copy(screen)
}

export function captureNative(core) {
  const size = core.gba_state_size()
  const capacity = core.gba_ram_size()
  memoryKind(core.gba_ram_type(), capacity)
  if (size !== gbaSave.stateBytes(capacity)) throw Error('Invalid native state size.')
  const state = Buffer.alloc(size)
  if (!core.gba_save(state, size)) throw Error('Cannot create a checkpoint.')
  const ram = readRam(core)
  const type = stateMemory(state, ram)
  if (type !== core.gba_ram_type()) throw Error('Cartridge changed during capture.')
  return {state, ram, cartridge: memoryKind(type, ram.length), clock: readClock(core)}
}

export function openGba(bind,rom,saved=null,{civilTime} = {}) {
  validateGba(rom)
  const cartridge = Buffer.from(rom)
  const game = Object.freeze({system: gba.id, digest: checksum(cartridge)})
  const {functions:core,lib}=bind()
  let closed = false, acquired = false
  function live() {
    if (closed) throw Object.assign(Error('Emulator closed'), {code: 'ECLOSED'})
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
    closed=true
    try { if (acquired) core.gba_close() }
    finally { lib.close() }
  }
  function acquire() {
    const status = core.gba_open(cartridge, cartridge.length)
    if (status === -1) throw Object.assign(Error('An mGBA session is already open.'), {code: 'EBUSY'})
    if (status !== 1) throw Error('mGBA could not load this ROM.')
    acquired = true
  }
  try {
    const build = loadedBuild(core)
    acquire()
    const screen=Buffer.alloc(gbaSave.maxima.frame)
    const pixels=new Uint32Array(screen.buffer,screen.byteOffset,gba.width*gba.height)
    if(saved) restoreCheckpoint(core, saved, build, screen)
    const fps=core.gba_fps()
    if(!(fps>59&&fps<61)) throw Error('Unsupported GBA timing.')
    return {
      pixels, fps, close, build,
      run(count,buttons,speed=1) { advance(() => core.gba_run(count,buttons,screen,speed)) },
      describe() {
        live()
        const clock = !!readClock(core)
        const memory = memoryKind(core.gba_ram_type(), core.gba_ram_size())
        return {fps, width: gba.width, height: gba.height, aspect: gba.aspect,
          sampleRate: core.gba_sample_rate(), channels: 2, build, clock, memory, maxStateBytes,
          portableMemory: !clock && ['sram', 'eeprom', 'flash'].includes(memory)}
      },
      capture() {
        live()
        if (core.gba_frame_status() < 1)
          throw Object.assign(Error('Waiting for a complete picture.'), {code: 'ENOFRAME'})
        const {state, ram, cartridge, clock} = captureNative(core)
        const frame = Buffer.from(screen)
        // The legacy run() API exposes unused high bytes as zero.
        for (let i = 3; i < frame.length; i += 4) frame[i] = 255
        return sealSnapshot({game, build, width: gba.width, height: gba.height, format: 'xrgb8888-le',
          cartridge, clock: clock ? gbaSave.clockFormat : 'none',
          payloads: {state, frame, ...(ram.length && {battery: ram}), ...(clock && {clock})}})
      },
      restore(snapshot) {
        live()
        try {
          verifySnapshot(snapshot, game, this.describe())
          const {state, frame, battery = Buffer.alloc(0), clock = null} = snapshot.payloads
          for (let i = 3; i < frame.length; i += 4)
            if (frame[i] !== 255) throw Error('Invalid checkpoint picture.')
          // Even a rewind within one running game must not reuse its backing.
          core.gba_close()
          acquired = false
          acquire()
          restoreMemory(core, Buffer.from(state.buffer, state.byteOffset, state.length),
            battery, clock && Buffer.from(clock.buffer, clock.byteOffset, clock.length), snapshot.cartridge)
          if (!core.gba_seed_frame(frame, frame.length) || core.gba_frame_status() !== 2)
            throw Error('Could not restore the first picture.')
          screen.set(frame)
          return {pixels: pixels.slice(), width: gba.width, height: gba.height, aspect: gba.aspect,
            duplicate: false, samples: new Int16Array()}
        } catch (error) {
          close()
          throw error
        }
      },
      step(buttons) {
        live()
        const audio = Buffer.alloc(4096 * 4)
        const count = advance(() => core.gba_step(retroPad(buttons), screen, audio, audio.length / 4))
        if (count < 0) throw Error('Unexpected stereo sample count')
        const status = core.gba_frame_status()
        if (status < 0) throw Error('Invalid software video frame')
        return {pixels: status ? pixels.slice() : null, duplicate: status === 2,
          width: gba.width, height: gba.height, aspect: gba.aspect,
          samples: new Int16Array(audio.buffer, audio.byteOffset, count * 2)}
      },
      resetAudio() { live(); core.gba_reset_audio() },
      reset() { live(); core.gba_reset(); screen.fill(0) },
      setVolume(percent) {
        live()
        if (!Number.isInteger(percent) || percent<0 || percent>100) throw RangeError('Expected volume from 0 to 100')
        return core.gba_volume(percent)
      },
      get audioFrames() { live(); return core.sound_played() },
      readMemory() { return this.ram() },
      seedMemory(bytes) {
        live()
        // Called on a disposable cold boot only. The core enforces a
        // single seed before any step, reset or restore.
        if (!(bytes instanceof Uint8Array) || bytes.buffer instanceof SharedArrayBuffer ||
            !bytes.length || !Object.values(gbaSave.memorySizes).some(sizes => sizes.includes(bytes.length)) ||
            readClock(core) ||
            !core.gba_write_ram(bytes, bytes.length))
          throw Error('Cannot initialize cartridge memory.')
        const readback = readRam(core)
        if (!readback.subarray(0, bytes.length).equals(bytes) ||
            !readback.subarray(bytes.length).every(byte => byte === 0xff)) {
          close()
          throw Object.assign(Error('Cartridge memory verification failed.'), {code: 'EMEMORY'})
        }
      },
      ram() {
        live()
        return readRam(core)
      },
      checkpoint() {
        live()
        const {state, ram, clock} = captureNative(core)
        return {build:build.revision,fingerprint:build,state:pack(state),ram:pack(ram),picture:pack(screen),
          ...(clock && {clock: pack(clock)})}
      }
    }
  } catch (error) {
    close()
    throw error
  }
}
