import {dlopen} from 'node:ffi'
import {fileURLToPath} from 'node:url'
import {deflateRawSync,inflateRawSync} from 'node:zlib'
import {expectedBuild, verifyBuild} from './native/compat.mjs'
import {fingerprintId} from './storage/schema.mjs'
import {validateGba} from './identity.mjs'
import {adapterFor} from './host/adapter.mjs'
import {gba} from './host/profile.mjs'
import {retroPad} from './host/mgba-input.mjs'

const bridge = fileURLToPath(new URL('./.native/bridge.dylib',import.meta.url))
// Only this revision + tested restore patch may accept revision-only v1
// files. New saves retain the v1 revision and include the entire fingerprint.
const legacyBuild = '12bbcd2dfb2880f4c3c2a15668448636048c6186d7c9af482dab324971e07f58'
const bufferLen = {arguments:['buffer','uint32'],return:'int32'}
const size = {arguments:[],return:'uint32'}
const symbols = {
  gba_build:bufferLen,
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

function restoreMemory(core, state, ram) {
  const type = stateMemory(state, ram)
  if (!core.gba_write_ram(ram, ram.length) || !core.gba_restore(state, state.length) ||
      core.gba_ram_type() !== type || !readRam(core).equals(ram))
    throw Error('Could not verify restored cartridge memory. The previous checkpoint was kept.')
}

export function restoreCheckpoint(core, saved, build, screen) {
  const actual = fingerprintId(build)
  const required = Object.hasOwn(saved, 'fingerprint') ? fingerprintId(saved.fingerprint) : legacyBuild
  if (actual !== fingerprintId(expectedBuild) || saved.build !== build.revision ||
      (required !== actual && required !== legacyBuild))
    throw Error('The checkpoint requires a different mGBA build.')
  const ram=unpack(saved.ram,131072)
  const state=unpack(saved.state,4*1024*1024)
  const picture=unpack(saved.picture,screen.length)
  if (picture.length !== screen.length) throw Error('Invalid checkpoint picture.')
  restoreMemory(core, state, ram)
  if (!core.gba_seed_frame(picture, picture.length))
    throw Error('mGBA could not restore the session. The previous checkpoint was kept.')
  picture.copy(screen)
}

export function openGame(rom,saved=null) {
  validateGba(rom)
  const {functions:core,lib}=dlopen(bridge,symbols)
  let closed = false, acquired = false
  function live() {
    if (closed) throw Object.assign(Error('Emulator closed'), {code: 'ECLOSED'})
  }
  function close() {
    if (closed) return
    closed=true
    try { if (acquired) core.gba_close() }
    finally { lib.close() }
  }
  try {
    const build = loadedBuild(core)
    const status = core.gba_open(rom, rom.length)
    if (status === -1) throw Object.assign(Error('An mGBA session is already open.'), {code: 'EBUSY'})
    if (status !== 1) throw Error('mGBA could not load this ROM.')
    acquired = true
    const screen=Buffer.alloc(240*160*4)
    const pixels=new Uint32Array(screen.buffer,screen.byteOffset,240*160)
    if(saved) restoreCheckpoint(core, saved, build, screen)
    const fps=core.gba_fps()
    if(!(fps>59&&fps<61)) throw Error('Unsupported GBA timing.')
    return {
      pixels, fps, close, build,
      run(count,buttons,speed=1) { live(); core.gba_run(count,buttons,screen,speed) },
      describe() {
        live()
        return {fps, width: gba.width, height: gba.height, aspect: gba.aspect,
          sampleRate: core.gba_sample_rate(), channels: 2, build, clock: false,
          memory: memoryKind(core.gba_ram_type(), core.gba_ram_size()), maxStateBytes: 0}
      },
      step(buttons) {
        live()
        const audio = Buffer.alloc(4096 * 4)
        const count = core.gba_step(retroPad(buttons), screen, audio, audio.length / 4)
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
      ram() {
        live()
        return readRam(core)
      },
      checkpoint() {
        live()
        const state=Buffer.alloc(core.gba_state_size())
        if(!state.length || !core.gba_save(state,state.length))throw Error('Cannot create a checkpoint.')
        const ram=this.ram()
        if (stateMemory(state, ram) !== core.gba_ram_type()) throw Error('Cartridge changed during capture.')
        return {build:build.revision,fingerprint:build,state:pack(state),ram:pack(ram),picture:pack(screen)}
      }
    }
  } catch (error) {
    close()
    throw error
  }
}

export const mgba = adapterFor(gba, {open: rom => openGame(rom)})
