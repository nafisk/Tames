import {dlopen} from 'node:ffi'
import {fileURLToPath} from 'node:url'
import {deflateRawSync,inflateRawSync} from 'node:zlib'
import {verifyBuild} from './native/compat.mjs'
import {fingerprintId} from './storage/schema.mjs'

const bridge = fileURLToPath(new URL('./.native/bridge.dylib',import.meta.url))
// Only this revision + tested restore patch may accept revision-only v1
// files. New saves retain the v1 revision and include the entire fingerprint.
const legacyBuild = '12bbcd2dfb2880f4c3c2a15668448636048c6186d7c9af482dab324971e07f58'
const bufferLen = {arguments:['buffer','uint32'],return:'int32'}
const size = {arguments:[],return:'uint32'}
const symbols = {
  gba_build:bufferLen,
  gba_open:bufferLen, gba_close:{arguments:[],return:'void'},
  gba_run:{arguments:['uint32','uint32','buffer','uint32'],return:'void'},
  gba_volume:{arguments:['uint32'],return:'int32'}, sound_played:size,
  gba_fps:{arguments:[],return:'double'},
  gba_state_size:size, gba_ram_size:size,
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

export function restoreCheckpoint(core, saved, build, screen) {
  const actual = fingerprintId(build)
  const required = Object.hasOwn(saved, 'fingerprint') ? fingerprintId(saved.fingerprint) : legacyBuild
  if (saved.build !== build.revision || required !== actual)
    throw Error('The checkpoint requires a different mGBA build.')
  const ram=unpack(saved.ram,131072)
  const state=unpack(saved.state,4*1024*1024)
  const picture=unpack(saved.picture,screen.length)
  if(picture.length!==screen.length || state.length===0 ||
      (ram.length&&!core.gba_write_ram(ram,ram.length)) || !core.gba_restore(state,state.length))
    throw Error('mGBA could not restore the session. The previous checkpoint was kept.')
  picture.copy(screen)
}

export function openGame(rom,saved=null) {
  if(!Buffer.isBuffer(rom)||rom.length<192||rom.length>32*1024*1024)throw Error('Expected an uncompressed GBA ROM up to 32 MiB.')
  const {functions:core,lib}=dlopen(bridge,symbols)
  let build
  try { build = loadedBuild(core) }
  catch (error) { lib.close(); throw error }
  if(!core.gba_open(rom,rom.length)) {
    lib.close()
    throw Error('mGBA could not load this ROM.')
  }
  const screen=Buffer.alloc(240*160*4)
  const pixels=new Uint32Array(screen.buffer,screen.byteOffset,240*160)
  let closed=false
  function close() {
    if (closed) return
    closed=true
    core.gba_close()
    lib.close()
  }
  try {
    if(saved) restoreCheckpoint(core, saved, build, screen)
    const fps=core.gba_fps()
    if(!(fps>59&&fps<61)) throw Error('Unsupported GBA timing.')
    return {
      pixels, fps, close, build,
      run(count,buttons,speed=1) { core.gba_run(count,buttons,screen,speed) },
      setVolume(percent) {
        if (!Number.isInteger(percent) || percent<0 || percent>100) throw RangeError('Expected volume from 0 to 100')
        return core.gba_volume(percent)
      },
      get audioFrames() { return core.sound_played() },
      ram() {
        const b=Buffer.alloc(core.gba_ram_size())
        if(b.length&&!core.gba_read_ram(b,b.length)) throw Error('Cannot read cartridge memory.')
        return b
      },
      checkpoint() {
        const state=Buffer.alloc(core.gba_state_size())
        if(!state.length || !core.gba_save(state,state.length))throw Error('Cannot create a checkpoint.')
        const ram=this.ram()
        return {build:build.revision,fingerprint:build,state:pack(state),ram:pack(ram),picture:pack(screen)}
      }
    }
  } catch (error) {
    close()
    throw error
  }
}
