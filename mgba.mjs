import {dlopen} from 'node:ffi'
import {fileURLToPath} from 'node:url'
import {deflateRawSync,inflateRawSync} from 'node:zlib'
import {expectedBuild, verifyBuild} from './native/compat.mjs'
import {checksum, fingerprintId} from './storage/schema.mjs'
import {sealSnapshot, verifySnapshot} from './host/snapshot.mjs'
import {validateGba} from './identity.mjs'
import {adapterFor} from './host/adapter.mjs'
import {gba} from './host/profile.mjs'
import {retroPad} from './host/mgba-input.mjs'

const bridge = fileURLToPath(new URL('./.native/bridge.dylib',import.meta.url))
const maxStateBytes = 0x61000 + 48 + 131072 + 16
// Both pre-clock builds share this serializer. Their RTC games lack the
// adapter extension, so compatibility is limited to games without an RTC.
const legacyBuild = '12bbcd2dfb2880f4c3c2a15668448636048c6186d7c9af482dab324971e07f58'
const typedBuild = 'd4b716c01abbd033bb0a80f20f7237b203d8c5fda923c2c082634bafadda0d2d'
const bufferLen = {arguments:['buffer','uint32'],return:'int32'}
const size = {arguments:[],return:'uint32'}
const symbols = {
  gba_build:bufferLen,
  gba_get_clock:bufferLen, gba_set_clock:bufferLen,
  gba_civil_time:{arguments:['double'],return:'void'},
  gba_frame_status:{arguments:[],return:'int32'}, gba_seed_frame:bufferLen,
  gba_open:bufferLen, gba_close:{arguments:[],return:'void'},
  gba_run:{arguments:['uint32','uint32','buffer','uint32'],return:'void'},
  gba_volume:{arguments:['uint32'],return:'int32'}, sound_played:size,
  gba_fps:{arguments:[],return:'double'},
  gba_sample_rate:{arguments:[],return:'double'},
  gba_reset:{arguments:[],return:'void'}, gba_reset_audio:{arguments:[],return:'void'},
  gba_step:{arguments:['uint32','buffer','buffer','uint32'],return:'int32'},
  gba_state_size:size, gba_ram_size:size, gba_ram_type:{arguments:[],return:'int32'},
  gba_save:bufferLen, gba_restore:bufferLen, gba_read_ram:bufferLen, gba_write_ram:bufferLen,
}
const pack=bytes=>deflateRawSync(bytes,{level:1}).toString('base64')
const unpack=(str,limit)=>inflateRawSync(Buffer.from(str,'base64'),{maxOutputLength:limit})

function loadedBuild(core) {
  const bytes = Buffer.alloc(1024)
  const n = core.gba_build(bytes, bytes.length)
  if (n < 1 || n >= bytes.length) throw Error('Unrecognized native build. Run npm run core.')
  return verifyBuild(JSON.parse(bytes.toString('utf8', 0, n)))
}

export function nativeBuild(path = bridge) {
  const {functions, lib} = dlopen(path, {gba_build: bufferLen})
  try { return loadedBuild(functions) }
  finally { lib.close() }
}

// Indexed by the signed GBASavedataType plus one. AUTODETECT describes
// capacity only and must never be promoted to a portable flash save.
const kinds = ['undetected', 'none', 'sram', 'flash', 'flash', 'eeprom', 'eeprom']
const sizes = [131072, 0, 32768, 65536, 131072, 8192, 512]
function memoryKind(type, length) {
  if (!Number.isInteger(type) || sizes[type + 1] !== length)
    throw Error('Unexpected cartridge memory type or size.')
  return kinds[type + 1]
}

function readRam(core) {
  const length = core.gba_ram_size()
  memoryKind(core.gba_ram_type(), length)
  const bytes = Buffer.alloc(length)
  if (length && !core.gba_read_ram(bytes, length)) throw Error('Cannot read cartridge memory.')
  return bytes
}

// Pinned version 11 uses a 0x61000-byte state followed by 16-byte
// extension headers, an optional save payload and the generic RTC payload.
// Validate the embedded copy too. Native deserialization can replace the
// initially seeded bytes with this copy.
function stateMemory(state, ram) {
  const base = 0x61000
  const start = base + (ram.length ? 48 : 32)
  const end = start + ram.length
  const header = (at, tag, size, offset) => state.readUInt32LE(at) === tag &&
    state.readUInt32LE(at + 4) === size && state.readBigUInt64LE(at + 8) === BigInt(offset)
  if (state.length !== end + 16 || state.readUInt32LE(0) !== 0x0100000b ||
      (ram.length && !header(base, 2, ram.length, start)) || !header(start - 32, 4, 16, end) ||
      !header(start - 16, 0, 0, 0) || !state.subarray(start, end).equals(ram))
    throw Error('Checkpoint and cartridge memory disagree.')
  const type = state.readInt8(0x2e0)
  memoryKind(type, ram.length)
  return type
}

function checkClock(bytes) {
  if (bytes.length !== 20 || bytes.readUInt32LE(0) !== 0x31435452)
    throw Error('Unknown cartridge clock format.')
  for (const at of [4, 12]) {
    const seconds = bytes.readBigInt64LE(at)
    if (seconds < -8640000000000n || seconds > 8640000000000n)
      throw Error('Invalid cartridge clock value.')
  }
  return bytes
}

function readClock(core) {
  const bytes = Buffer.alloc(20)
  const status = core.gba_get_clock(bytes, bytes.length)
  if (status === 0) return null
  if (status !== 1) throw Error('Cannot read cartridge clock.')
  return checkClock(bytes)
}

function restoreMemory(core, state, ram, clock, expectedKind) {
  const type = stateMemory(state, ram)
  if (expectedKind !== undefined && memoryKind(type, ram.length) !== expectedKind)
    throw Error('Checkpoint cartridge type disagrees with the game state.')
  // The generic RTC at the end of v11 must use the civil clock. A fixed
  // or frame-based override would silently freeze or accelerate play.
  if (!!(state[0x2b7] & 1) !== !!clock || !state.subarray(-16).every(byte => byte === 0))
    throw Error('Missing or incompatible cartridge clock. Keep a backup for the original build.')
  if (clock) checkClock(clock)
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
  const actual = fingerprintId(build)
  const required = Object.hasOwn(saved, 'fingerprint') ? fingerprintId(saved.fingerprint) : legacyBuild
  if (actual !== fingerprintId(expectedBuild) || saved.build !== build.revision ||
      (required !== actual && (![legacyBuild, typedBuild].includes(required) || saved.clock != null)))
    throw Error('The checkpoint requires a different mGBA build.')
  const ram=unpack(saved.ram,131072)
  const state=unpack(saved.state,4*1024*1024)
  const picture=unpack(saved.picture,screen.length)
  if (picture.length !== screen.length) throw Error('Invalid checkpoint picture.')
  const clock = saved.clock == null ? null : unpack(saved.clock, 20)
  restoreMemory(core, state, ram, clock)
  if (!core.gba_seed_frame(picture, picture.length))
    throw Error('mGBA could not restore the session. The previous checkpoint was kept.')
  picture.copy(screen)
}

function captureNative(core) {
  const size = core.gba_state_size()
  if (!size || size > maxStateBytes) throw Error('Invalid native state size.')
  const state = Buffer.alloc(size)
  if (!core.gba_save(state, size)) throw Error('Cannot create a checkpoint.')
  const ram = readRam(core)
  const type = stateMemory(state, ram)
  if (type !== core.gba_ram_type()) throw Error('Cartridge changed during capture.')
  return {state, ram, cartridge: memoryKind(type, ram.length), clock: readClock(core)}
}

export function openGame(rom,saved=null,{civilTime} = {}) {
  validateGba(rom)
  const cartridge = Buffer.from(rom)
  const game = Object.freeze({system: gba.id, digest: checksum(cartridge)})
  const {functions:core,lib}=dlopen(bridge,symbols)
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
    const screen=Buffer.alloc(240*160*4)
    const pixels=new Uint32Array(screen.buffer,screen.byteOffset,240*160)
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
          cartridge, clock: clock ? 'cartridge-v1' : 'none',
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
            ![512, 8192, 32768, 65536, 131072].includes(bytes.length) || readClock(core) ||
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

export const mgba = adapterFor(gba, {open: (rom, options) => openGame(rom, null, options)})
