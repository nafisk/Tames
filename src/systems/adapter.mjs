import {stereoBudget, timing} from './profile.mjs'
import fs from 'node:fs'
import {randomBytes} from 'node:crypto'
import {dirname, join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {bridgeRecord, checkBridgeName, v2Registry, windowsImages} from './registry.mjs'
import {candidateFrameworks} from './mgba/compat.mjs'
import {checkGame, checksum, fields, fingerprintId, limits, modeFields, withinTolerance} from '../contracts/records.mjs'
import {sealSnapshot, verifySnapshot} from '../contracts/snapshot.mjs'
export {avTolerance} from '../contracts/records.mjs'

const checkpointActions = ['autosave', 'detach', 'slots', 'save-slot', 'load-slot', 'undo',
  'switch-rollback', 'capture', 'restore']
const ordinary = ['play', 'pause', 'reset', 'leave-without-saving']

export function verifyAv(profile, details, {allowAspectChange = false, modes} = {}) {
  const reported = timing(details)
  if (modes) {
    if (!modes.some(mode => reported.width === mode.width && reported.height === mode.height &&
        reported.sampleRate === mode.sampleRate && reported.channels === mode.channels &&
        withinTolerance(reported.fps, mode.fps) && withinTolerance(reported.aspect, mode.aspect)))
      throw Object.assign(RangeError('Undeclared audiovisual mode.'), {code: 'EAV'})
    return reported
  }
  if (reported.width !== profile.width || reported.height !== profile.height)
    throw Object.assign(RangeError('Reported video dimensions do not match profile.'), {code: 'EAV', field: 'geometry'})
  if (reported.sampleRate !== profile.sampleRate || reported.channels !== profile.channels)
    throw Object.assign(RangeError('Reported audio sample rate does not match profile.'), {code: 'EAV', field: 'sampleRate'})
  if (!withinTolerance(reported.fps, profile.fps))
    throw Object.assign(RangeError('Reported frame rate is outside profile tolerance.'), {code: 'EAV', field: 'fps'})
  if (!allowAspectChange && !withinTolerance(reported.aspect, profile.aspect))
    throw Object.assign(RangeError('Reported aspect ratio is outside profile tolerance.'), {code: 'EAV', field: 'aspect'})
  return reported
}

export function sameMode(a, b) {
  return a.width === b.width && a.height === b.height && a.aspect === b.aspect &&
    a.fps === b.fps && a.sampleRate === b.sampleRate && a.channels === b.channels
}

// Pitch is in bytes, stride in pixels. Padding after the final row is optional.
export function packPixels({width, height, aspect, pixels, pitch, stride = pitch === undefined ? width : pitch / 4,
  format = 'xrgb8888-le'}) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
      width > 4096 || height > 4096 || width * height > 4194304 ||
      !Number.isFinite(aspect) || aspect <= 0 || aspect > 64)
    throw Object.assign(RangeError('Invalid frame geometry.'), {code: 'EFRAME'})
  if (format !== 'xrgb8888-le' || !Number.isSafeInteger(stride) || stride < width || stride > 262144 ||
      (pitch !== undefined && pitch !== stride * 4) ||
      (pixels !== null && (!(pixels instanceof Uint32Array) || pixels.buffer instanceof SharedArrayBuffer ||
        pixels.length < (height - 1) * stride + width)))
    throw Object.assign(RangeError('Invalid frame format, stride or buffer size.'), {code: 'EFRAME'})
  if (pixels === null) return null
  const owned = new Uint32Array(width * height)
  for (let row = 0; row < height; row++) {
    const start = row * stride
    for (let x = 0; x < width; ++x)
      owned[row * width + x] = pixels[start + x] | 0xff000000
  }
  return owned
}

function checkFrame(profile, modes, info, frame, previous) {
  if (typeof frame?.duplicate !== 'boolean')
    throw Object.assign(TypeError('Step frame duplicate flag is invalid.'), {code: 'EFRAME'})
  // Fixed drivers predate per-step timing. A partial update cannot identify a batch.
  const legacy = !modes && !('fps' in frame || 'sampleRate' in frame || 'channels' in frame)
  const {fps, sampleRate, channels} = info
  const {width, height, aspect} = frame
  const mode = verifyAv(profile, legacy ? {width, height, aspect, fps, sampleRate, channels} : frame,
    {modes, allowAspectChange: legacy})
  if (frame.duplicate && frame.pixels === null && previous?.pixels && sameMode(previous,mode))
    frame = {...frame,pixels:previous.pixels}
  if (frame.duplicate && (!previous || !frame.pixels ||
      (!(legacy && previous.legacy) && !sameMode(previous, mode))))
    throw Object.assign(Error('Duplicate frame without a prior picture in this mode.'), {code: 'EFIRSTREPEAT'})
  const {samples} = frame
  const {burst} = stereoBudget(mode.sampleRate, mode.fps, undefined, profile.maxAudioFrames)
  const stepLimit = profile.maxAudioFrames ?? burst
  if (!(samples instanceof Int16Array) || samples.buffer instanceof SharedArrayBuffer ||
      samples.length % mode.channels !== 0 || samples.length > stepLimit * mode.channels)
    throw Object.assign(RangeError('Step stereo sample buffer is invalid.'), {code: 'EAUDIO'})
  const pixels = packPixels(frame)
  const {pitch, stride, ...packed} = frame
  return {frame: {...packed, ...mode, pixels, samples: new Int16Array(samples)},
    previous: pixels ? {...mode, legacy} : undefined}
}

export function capability(info, action) {
  const missing = reason => ({enabled: false, reason})
  if (['import-memory', 'export-memory'].includes(action) && !info.portableMemory)
    return missing('This cartridge format has no verified portable save support.')
  if (checkpointActions.includes(action)) {
    if (!info.snapshots) return missing('This emulator cannot save and restore exact positions.')
  } else if (action === 'read-memory' || action === 'export-memory') {
    if (!info.readMemory) return missing('This game has no readable cartridge memory.')
  } else if (action === 'seed-memory' || action === 'import-memory') {
    if (!info.seedMemory) return missing('This emulator cannot initialize cartridge memory.')
    if (action === 'import-memory' && (!info.readMemory || !info.snapshots))
      return missing('Import requires readback and a protected checkpoint.')
  } else if (!ordinary.includes(action)) return missing('Unknown player action.')
  return {enabled: true}
}

export function requireCapability(info, action) {
  const result = capability(info, action)
  if (!result.enabled) throw Object.assign(Error(result.reason), {code: 'EUNSUPPORTED', action})
}

function describe(profile, core, modes, allowAspectChange = false) {
  const {save} = profile
  const details = core.describe()
  const {build, memory, clock, maxStateBytes} = details
  fingerprintId(build)
  if (save && !save.accepts(build))
    throw Object.assign(Error('Incompatible save build.'), {code: 'EINCOMPATIBLE'})
  if (!profile.memory.includes(memory) || typeof clock !== 'boolean' ||
      (profile.clock === 'none' && clock) || (profile.clock === 'required' && !clock))
    throw TypeError('Unexpected cartridge memory or clock')
  if (!Number.isSafeInteger(maxStateBytes) || maxStateBytes < 0 ||
      maxStateBytes > (save?.maxima.state ?? limits.state))
    throw RangeError('Invalid checkpoint limit')
  const snapshots = maxStateBytes > 0 && typeof core.capture === 'function' &&
    typeof core.restore === 'function'
  const info = Object.freeze({system: profile.id, buttons:profile.buttons, speeds:profile.speeds,
    maxAudioFrames:profile.maxAudioFrames, build: Object.freeze({...build}),
    ...verifyAv(profile, details, {allowAspectChange, modes}),
    memory, clock, snapshots, maxStateBytes: snapshots ? maxStateBytes : 0,
    portableMemory: details.portableMemory === true && memory !== 'none' &&
      (save ? !clock && save.portable(memory) : memory !== 'undetected'),
    readMemory: memory !== 'none' && typeof core.readMemory === 'function',
    seedMemory: memory !== 'none' && typeof core.seedMemory === 'function'})
  if (save) {
    requireCapability(info, 'restore')
    if (maxStateBytes < save.stateBase ||
        !save.memorySizes[memory].some(size => save.stateBytes(size) <= maxStateBytes))
      throw RangeError('Checkpoint limit cannot fit cartridge state.')
    if (memory !== 'none') requireCapability(info, 'read-memory')
    if (info.portableMemory) requireCapability(info, 'seed-memory')
  }
  return info
}

// A driver owns native formats, button bits and teardown of partial opens.
// After open succeeds the host owns exactly one close, even on validation failure.
export function adapterFor(profile, driver) {
  const declared = driver.modes === undefined ? profile.modes : driver.modes
  if (declared !== undefined && (!Array.isArray(declared) || !declared.length))
    throw TypeError('Expected declared audiovisual modes.')
  const modes = declared && Object.freeze(Array.from(declared, mode => Object.freeze(timing(mode))))
  return Object.freeze({profile, probe: profile.probe, open(rom, options) {
    const core = driver.open(rom, options)
    let closed = false
    function close() {
      if (closed) return
      closed = true
      core.close()
    }
    function live() {
      if (closed) throw Object.assign(Error('Emulator closed'), {code: 'ECLOSED'})
    }
    try {
      for (const method of ['describe', 'step', 'resetAudio', 'reset', 'close'])
        if (typeof core[method] !== 'function') throw TypeError('Missing adapter method ' + method)
      let info = describe(profile, core, modes), previous
      const variable = profile.save?.modes
      const game = variable && profile.identify(rom)
      const buildId = variable && fingerprintId(info.build)
      function refresh() {
        const current = describe(profile, core, modes, true)
        if (variable && fingerprintId(current.build) !== buildId)
          throw Object.assign(Error('Emulator build changed.'), {code:'EINCOMPATIBLE'})
        // The core may still describe its power-on display after unserializing.
        // Refresh cartridge capabilities without losing the last video callback.
        info = variable && previous ? Object.freeze({...current,...timing(previous)}) : current
        return info
      }
      function picture(frame) {
        const result = checkFrame(profile, modes, info, frame, previous)
        previous = result.previous
        if (variable && previous) previous.pixels = result.frame.pixels.slice()
        return result.frame
      }
      function current(action) {
        live()
        // Cartridge detection can finish after the first step.
        if (action === 'import-memory' || action === 'export-memory' || (profile.save && action === 'read-memory'))
          refresh()
        return info
      }
      function perform(action, fn) {
        requireCapability(current(action), action)
        return fn()
      }
      function boundedSnapshot(snapshot) {
        if (profile.save) {
          const state = snapshot?.payloads?.state
          if (!(state instanceof Uint8Array) || state.buffer instanceof SharedArrayBuffer ||
              state.byteLength < profile.save.stateBase || state.byteLength > info.maxStateBytes)
            throw Object.assign(RangeError('Invalid checkpoint state size.'), {code: 'ECHECKPOINT'})
        }
        return snapshot
      }
      function capture() {
        const shot = boundedSnapshot(core.capture())
        if (!variable) return shot
        if (!previous) throw Object.assign(Error('Waiting for a complete picture.'), {code:'ENOFRAME'})
        checkGame(shot.game,game)
        if (fingerprintId(shot.build) !== buildId)
          throw Object.assign(Error('Checkpoint build changed.'), {code:'EINCOMPATIBLE'})
        const mode = timing(previous)
        if ((modeFields.some(key => Object.hasOwn(shot,key)) && !sameMode(shot,mode)) ||
            (shot.payloads.frame != null && (shot.width !== mode.width || shot.height !== mode.height ||
              !(shot.payloads.frame instanceof Uint8Array) || shot.payloads.frame.buffer instanceof SharedArrayBuffer ||
              !Buffer.from(previous.pixels.buffer).equals(shot.payloads.frame))))
          throw Object.assign(Error('Checkpoint picture changed.'), {code:'ECHECKPOINT'})
        const payloads = {...shot.payloads,frame:Buffer.copyBytesFrom(previous.pixels)}
        return sealSnapshot({...shot,...mode,payloads}, () => profile.save)
      }
      function readMemory() {
        const bytes = core.readMemory()
        if (profile.save && (!(bytes instanceof Uint8Array) || bytes.buffer instanceof SharedArrayBuffer ||
            !profile.save.memorySizes[info.memory].includes(bytes.byteLength)))
          throw Object.assign(Error('Invalid cartridge memory.'), {code:'EMEMORY'})
        return bytes
      }
      function restoreMode(state) {
        verifySnapshot(state,game,info,() => profile.save)
        fields(state.hashes,Object.keys(state.payloads))
        const mode = verifyAv(profile,state,{modes})
        const pixels = new Uint32Array(mode.width * mode.height)
        new Uint8Array(pixels.buffer).set(state.payloads.frame)
        if (pixels.some(pixel => pixel >>> 24 !== 255))
          throw Object.assign(Error('Invalid saved picture.'), {code:'ECHECKPOINT'})
        const {cartridge,clock} = state
        const expected = {...state.hashes}
        const frame = core.restore(state)
        previous = undefined
        refresh()
        if (info.memory !== cartridge || info.clock !== (clock !== 'none') ||
            (expected.battery && checksum(readMemory()) !== expected.battery))
          throw Object.assign(Error('Restored cartridge differs.'), {code:'EMEMORY'})
        // No step is allowed here. Seed an owned picture before checking
        // an optional callback, including a repeat of this exact mode.
        previous = {...mode,pixels}
        if (frame != null) {
          const supplied = checkFrame(profile,modes,info,frame,previous).frame
          if (!sameMode(supplied,mode) || !supplied.pixels || supplied.samples.length ||
              checksum(supplied.pixels) !== expected.frame)
            throw Object.assign(Error('Restored picture differs.'), {code:'ECHECKPOINT'})
        }
        const readback = capture()
        if (readback.cartridge !== cartridge || readback.clock !== clock ||
            readback.hashes.battery !== expected.battery || readback.hashes.clock !== expected.clock)
          throw Object.assign(Error('Restored memory or clock differs.'), {code:'EMEMORY'})
        if (readback.hashes.state !== expected.state)
          throw Object.assign(Error('Restored state differs.'), {code:'ECHECKPOINT'})
        return {...mode,pixels:pixels.slice(),duplicate:false,samples:new Int16Array()}
      }
      return Object.freeze({
        close, modes,
        describe() {
          live()
          return refresh()
        },
        capability(action) { return capability(current(action), action) },
        perform,
        step(held = []) {
          live()
          const buttons = new Set(held)
          for (const button of buttons)
            if (!profile.buttons.includes(button)) throw RangeError('Unknown logical button')
          return picture(core.step(buttons))
        },
        resetAudio() { live(); return core.resetAudio() },
        reset() { live(); previous = undefined; return core.reset() },
        capture() { return perform('capture', capture) },
        restore(state) {
          requireCapability(current('restore'), 'restore')
          if (profile.save && !state?.hashes)
            throw Object.assign(Error('Expected a sealed checkpoint.'), {code:'ECHECKPOINT'})
          // A failed restore must never leave a cold machine available for
          // play or autosave, even when the host rejects it before loading.
          try {
            boundedSnapshot(state)
            if (variable) return restoreMode(state)
            const frame = core.restore(state)
            info = describe(profile, core, modes)
            previous = undefined
            return frame?.pixels === undefined ? frame : picture(frame)
          } catch (error) {
            close()
            throw error
          }
        },
        readMemory() { return perform('read-memory', readMemory) },
        // A snapshot-free driver confirms only after durable write and readback.
        // It can recheck ownership but cannot release the host's lock.
        async flushMemory({dir, assertHeld}) {
          live()
          try {
            assertHeld()
            if (info.snapshots || info.memory === 'none' || await core.flushMemory?.({dir, assertHeld}) !== true)
              throw Error('Unconfirmed cartridge memory flush.')
            assertHeld()
          } catch (cause) {
            throw Object.assign(Error('Could not flush cartridge memory.', {cause}), {code:'EMEMORY'})
          }
        },
        ...(typeof core.seedCartridge === 'function' && {
          seedCartridge(snapshot) {
            live()
            try {
              const readback = core.seedCartridge(snapshot)
              info = describe(profile, core, modes)
              return readback
            } catch (error) {
              // Refusing to seed an already running game leaves it intact.
              if (error.code !== 'EBUSY') close()
              throw error
            }
          }
        }),
        seedMemory(bytes) { return perform('seed-memory', () => core.seedMemory(bytes)) }
      })
    } catch (error) {
      if (typeof core?.close === 'function') close()
      throw error
    }
  }})
}

// Inspect loader metadata without running the image or any of its dependencies.
function compatible(ok) {
  if (!ok) throw Error('The native bridge is incompatible.')
}

// Bootstrap the freestanding reader without using any native PE parser.
// GNU ld may emit a single null import descriptor even with -nostdlib.
export function checkImageReader(bytes) {
  const word = offset => bytes.readUInt16LE(offset), long = offset => bytes.readUInt32LE(offset)
  const pe = long(60), sections = word(pe+6), dirs = pe+136
  compatible(word(0) === 0x5a4d && pe >= 64 && long(pe) === 0x4550 && word(pe+4) === 0x8664 &&
    sections > 0 && sections <= 96 && pe+264+40*sections <= bytes.length &&
    word(pe+20) === 240 && (word(pe+22) & 0x2002) === 0x2002 && word(pe+24) === 0x20b &&
    long(pe+40) === 0 && long(pe+132) === 16)
  for (const index of [9,11,12,13,14])
    compatible(!long(dirs+8*index) && !long(dirs+8*index+4))
  const rva = long(dirs+8), size = long(dirs+12)
  if (!rva && !size) return
  compatible(rva && size === 24)
  let found = false
  for (let i = 0; i < sections; i++) {
    const row = pe+264+40*i, base = long(row+12), raw = long(row+16), offset = long(row+20)
    if (rva+size <= base || rva >= base+Math.max(long(row+8),raw)) continue
    compatible(!found && rva >= base && rva+size <= base+raw && offset+raw <= bytes.length &&
      bytes.subarray(offset+rva-base,offset+rva-base+size).every(byte => !byte))
    found = true
  }
  compatible(found)
}

const viewImports = new Set(['bcrypt.dll','kernel32.dll','ntdll.dll','user32.dll',
  ...['convert','environment','filesystem','heap','math','private','runtime','stdio','string',
    'time','utility','locale'].map(name => 'api-ms-win-crt-'+name+'-l1-1-0.dll')])

function checkImports(names, count, allowed) {
  compatible(Number.isInteger(count) && count > 0 && count <= 64 && names.length === 8192)
  for (let i = 0; i < count; i++) {
    const slot = names.subarray(i*128,i*128+128), end = slot.indexOf(0)
    compatible(end > 0 && allowed(slot.toString('latin1',0,end).toLowerCase()))
  }
}

export function checkViewImports(names, count) {
  checkImports(names,count,name => viewImports.has(name))
}

function exactImports(names,count,expected) {
  const required = new Set(expected)
  checkImports(names,count,name => required.delete(name))
  compatible(!required.size)
}

const systemImports = ['kernel32.dll','advapi32.dll','ntdll.dll']
export function checkFileImports(names,count) {
  exactImports(names,count,systemImports)
}

export function checkWindowsImports(names,count,bytes,expected = systemImports) {
  exactImports(names,count,expected)
  // The x64 reader includes both tables. Reject delayed imports outright.
  compatible(bytes.readBigUInt64LE(bytes.readUInt32LE(60)+136+13*8) === 0n)
}

export const gamepadImports = Object.freeze(['kernel32.dll','advapi32.dll','user32.dll','wtsapi32.dll','xinput1_4.dll'])

// The reader verified the x64 section table. Resolve all three named exports
// before loading, including the ordinal table, so none can forward to a DLL.
export function checkGamepadImage(names,count,bytes) {
  checkWindowsImports(names,count,bytes,gamepadImports)
  const word = at => bytes.readUInt16LE(at), long = at => bytes.readUInt32LE(at)
  const pe = long(60), sections = word(pe+6), directory = long(pe+136), size = long(pe+140)
  compatible(!long(pe+40) && directory && size >= 40 && directory+size <= 0x100000000)
  function offset(rva,length,code = false) {
    let found
    for (let i=0; i<sections; i++) {
      const row = pe+264+40*i, base = long(row+12), raw = long(row+16), start = long(row+20)
      if (rva+length <= base || rva >= base+Math.max(long(row+8),raw)) continue
      compatible(found === undefined && rva >= base && rva+length <= base+raw && start+raw <= bytes.length &&
        (!code || (long(row+36) & 0x20000000)))
      found = start+rva-base
    }
    compatible(found !== undefined)
    return found
  }
  const table = offset(directory,size)
  compatible(long(table+20) === 3 && long(table+24) === 3)
  const functions = offset(long(table+28),12), labels = offset(long(table+32),12), ordinals = offset(long(table+36),6)
  const expected = ['tames_gamepad_abi','tames_gamepad_close','tames_gamepad_sample']
  const remaining = new Set([0,1,2])
  for (const [i,name] of expected.entries()) {
    const at = offset(long(labels+4*i),name.length+1), ordinal = word(ordinals+2*i)
    compatible(bytes.toString('latin1',at,at+name.length+1) === name+'\0' && remaining.delete(ordinal))
    const rva = long(functions+4*ordinal)
    compatible(rva && (rva < directory || rva >= directory+size))
    offset(rva,1,true)
  }
}

export function checkAudioImports(names, count, bytes) {
  checkWindowsImports(names,count,bytes,['kernel32.dll','ole32.dll',
    ...['math','private','runtime','stdio','string'].map(name => 'api-ms-win-crt-'+name+'-l1-1-0.dll')])
}

function checkMachO(bytes, frameworks) {
  const word = offset => bytes.readUInt32LE(offset)
  compatible(word(0) === 0xfeedfacf && word(4) === 0x0100000c && word(12) === 6)
  const allowed = new Set(['/usr/lib/libSystem.B.dylib',
    ...frameworks.map(name => '/System/Library/Frameworks/'+name+'.framework/Versions/A/'+name)])
  // Only LC_LOAD_DYLIB can name a dependency. LC_ID_DYLIB is the image itself.
  const metadata = [0x19,0xd,0x80000034,0x80000033,0x80000022,2,0xb,0x1b,0x2a,0x26,0x29,0x1d]
  const end = 32 + word(20)
  let offset = 32, mac = false
  for (let i = 0; i < word(16); i++) {
    const cmd = word(offset), size = word(offset+4)
    compatible(size >= 8 && offset+size <= end && end <= bytes.length)
    if (cmd === 0xc) {
      const start = offset + word(offset+8), zero = bytes.indexOf(0,start)
      compatible(start >= offset+24 && zero >= start && zero < offset+size &&
        allowed.has(bytes.toString('latin1',start,zero)))
    } else if (cmd === 0x32) {
      compatible(size >= 24 && word(offset+8) === 1)
      mac = true
    } else compatible(metadata.includes(cmd))
    offset += size
  }
  compatible(mac && offset === end)
}

// Linux x64 glibc. Follow PT_DYNAMIC through the file-backed PT_LOAD mapping,
// not the optional section headers. Refuse loader search paths and filters.
function checkElf(bytes) {
  const half = offset => bytes.readUInt16LE(offset)
  function quad(offset) {
    const value = Number(bytes.readBigUInt64LE(offset))
    compatible(Number.isSafeInteger(value))
    return value
  }
  compatible(bytes.subarray(0,7).equals(Buffer.from([127,69,76,70,2,1,1])) &&
    [0,3].includes(bytes[7]) && half(16) === 3 && half(18) === 62 && half(54) === 56)
  const loads = [], needed = []
  let dynamic, strings, length
  for (let i = 0; i < half(56); i++) {
    const pos = quad(32) + i*56, type = bytes.readUInt32LE(pos)
    if (type !== 1 && type !== 2) continue
    const segment = {offset:quad(pos+8), address:quad(pos+16), size:quad(pos+32)}
    compatible(segment.offset + segment.size <= bytes.length)
    if (type === 1) loads.push(segment)
    else { compatible(!dynamic); dynamic = segment }
  }
  function fileOffset(address, size) {
    const matches = loads.filter(s => address >= s.address && address+size <= s.address+s.size)
    compatible(matches.length === 1)
    return matches[0].offset + (address-matches[0].address)
  }
  compatible(dynamic && fileOffset(dynamic.address,dynamic.size) === dynamic.offset)
  for (let pos = dynamic.offset; ; pos += 16) {
    compatible(pos+16 <= dynamic.offset+dynamic.size)
    const tag = quad(pos), value = quad(pos+8)
    if (!tag) break
    compatible(![15,29,0x6ffffefb,0x6ffffefc,0x7ffffffd,0x7fffffff].includes(tag))
    if (tag === 1) needed.push(value)
    if (tag === 5) { compatible(strings === undefined); strings = value }
    if (tag === 10) length = value
  }
  compatible(needed.length && length)
  const table = fileOffset(strings,length)
  for (const index of needed) {
    const start = table+index, end = bytes.indexOf(0,start)
    compatible(end >= start && end < table+length &&
      ['libc.so.6','libm.so.6','libpthread.so.0','libdl.so.2'].includes(bytes.toString('latin1',start,end)))
  }
}

const windows = process.platform === 'win32' ? await import('./windows-role.mjs') : null
const native = join(import.meta.dirname,'../../.native')
const scratch = process.platform === 'darwin' ? '/private/tmp' : '/tmp'

function imagePath(descriptor, stage, folder) {
  compatible(!windows)
  checkBridgeName(descriptor.bridge)
  if (folder && !/^[a-z0-9-]+$/.test(folder)) throw Error('Invalid bridge directory.')
  if (stage !== undefined && (typeof stage !== 'string' || !/^build\.[A-Za-z0-9]{8}$/.test(stage)))
    throw Error('Invalid build stage.')
  return join(native,stage ?? folder,descriptor.bridge)
}

function privateDirectory(path) {
  const dir = fs.lstatSync(path)
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) ||
      fs.realpathSync(path) !== path) throw Error('Invalid staged bridge.')
}

function identity(stat) {
  return [stat.dev,stat.ino,stat.ctimeNs,stat.size].join(':')
}

function readBridge(path, sealed) {
  const stat = fs.lstatSync(path,{bigint:true})
  if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid()) ||
      (stat.mode & 0o022n) || (sealed && (stat.mode & 0o7777n) !== 0o400n) ||
      stat.size > (32n << 20n) || fs.realpathSync(path) !== path) throw Error('Invalid staged bridge.')
  const fd = fs.openSync(path,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const id = identity(stat)
    compatible(id === identity(fs.fstatSync(fd,{bigint:true})))
    const bytes = fs.readFileSync(fd)
    compatible(BigInt(bytes.length) === stat.size && id === identity(fs.fstatSync(fd,{bigint:true})) &&
      id === identity(fs.lstatSync(path,{bigint:true})))
    return {bytes,id,digest:checksum(bytes)}
  } finally { fs.closeSync(fd) }
}

function checkImage(descriptor, {bytes,digest}, frameworks, pin) {
  if (descriptor.libretro) {
    compatible(pin === digest)
    return checkMachO(bytes,[])
  }
  if (pin && digest !== pin) throw Error('Unexpected GB bridge fingerprint.')
  compatible(bytes.includes(JSON.stringify(descriptor.defaultBuild)+'\0'))
  if (process.platform === 'darwin') checkMachO(bytes,frameworks)
  else checkElf(bytes)
}

function copyDirectory(token) {
  if (!/^[a-f0-9]{32}$/.test(token)) throw Error('Invalid bridge token.')
  return join(scratch,'tames-core-'+token)
}

function imageRecords({bridge,libretro}, pin) {
  return libretro ? [[bridge,libretro.hostDigest],[libretro.core,libretro.coreDigest]] : [[bridge,pin]]
}

function stageImages(descriptor, source, frameworks, pin) {
  privateDirectory(native)
  if (dirname(source) !== native) privateDirectory(dirname(source))
  const images = imageRecords(descriptor,pin).map(([name,digest]) => {
    const image = readBridge(join(dirname(source),name),false)
    checkImage(descriptor,image,frameworks,digest)
    return {name,...image}
  })
  const token = randomBytes(16).toString('hex')
  const dir = copyDirectory(token), paths = images.map(image => join(dir,image.name))
  fs.mkdirSync(dir,{mode:0o700})
  const owner = fs.lstatSync(dir,{bigint:true})
  function close() {
    try {
      const current = fs.lstatSync(dir,{bigint:true})
      if (current.dev !== owner.dev || current.ino !== owner.ino) return
      for (const path of paths) fs.rmSync(path,{force:true})
      fs.rmdirSync(dir)
    } catch { /* Never follow a replacement or throw from a child exit listener. */ }
  }
  try {
    const stamp = [token,descriptor.defaultBuildId]
    for (const [i,path] of paths.entries()) {
      fs.writeFileSync(path,images[i].bytes,{flag:'wx',mode:0o400})
      const {id,digest} = readBridge(path,true)
      compatible(digest === images[i].digest)
      stamp.push(id,digest)
    }
    return {path:paths[0],paths:Object.freeze(paths),stamp:stamp.join(':'),close}
  } catch (error) { close(); throw error }
}

function checkedImages(descriptor, stamp, frameworks, pin) {
  if (windows) {
    compatible(bridgeRecord(descriptor).defaultBuildId === stamp)
    return windowsImages[descriptor.system].map(name => join(import.meta.dirname,'../../images',name))
  }
  compatible(typeof stamp === 'string')
  const token = stamp.split(':',1)[0]
  const dir = copyDirectory(token)
  if (!process.permission) privateDirectory(dir)
  const expected = [token,descriptor.defaultBuildId]
  const paths = imageRecords(descriptor,pin).map(([name,digest]) => {
    const path = join(dir,name)
    const image = readBridge(path,true)
    checkImage(descriptor,image,frameworks,digest)
    expected.push(image.id,image.digest)
    return path
  })
  compatible(stamp === expected.join(':'))
  return paths
}

// Validate the whole pair before either open. No caller supplies a pathname.
export function checkedHost(descriptor, stamp) {
  compatible(bridgeRecord(descriptor).libretro)
  return checkedImages(descriptor,stamp)[0]
}

export function checkedCore(descriptor, stamp) {
  compatible(bridgeRecord(descriptor).libretro)
  return checkedImages(descriptor,stamp)[1]
}

// A binding owns its policy. Only the installed binding is used by player processes.
export function bridgeFiles(resolve, {folder = '', frameworks = candidateFrameworks, pin} = {}) {
  function sourcePath(record, stage) {
    // The ABI 3 fixture resolver cannot confer authority over a pair.
    if (record.libretro) {
      bridgeRecord(record)
      compatible(stage === undefined && !folder)
    }
    return imagePath(record,stage,folder)
  }
  function bridgePath(descriptor, stage) {
    return sourcePath(resolve(descriptor),stage)
  }
  function stageBridge(descriptor, stage) {
    const record = resolve(descriptor)
    return stageImages(record,sourcePath(record,stage),frameworks,pin)
  }
  function checkedBridge(descriptor, stamp) {
    const record = resolve(descriptor)
    compatible(!record.libretro)
    return checkedImages(record,stamp,frameworks,pin)[0]
  }
  function spawnWithBridge(descriptor, launch) {
    const stage = stageBridge(descriptor)
    try {
      const child = launch(stage)
      child.once('exit',stage.close)
      child.once('error',() => { if (!child.pid) stage.close() })
      return child
    } catch (error) { stage.close(); throw error }
  }
  // Direct opens share one verified image until the final handle closes.
  const localCopies = new Map()
  function bindLocal(descriptor, buildStage, open) {
    compatible(!resolve(descriptor).libretro)
    const key = buildStage === undefined ? descriptor.factory : bridgePath(descriptor,buildStage)
    let stage = localCopies.get(key)
    if (!stage) {
      stage = stageBridge(descriptor,buildStage)
      stage.users = 0
      localCopies.set(key,stage)
    }
    stage.users++
    function release() {
      if (--stage.users) return
      localCopies.delete(key)
      stage.close()
    }
    try {
      const {functions,lib} = open(stage.stamp)
      let closed = false
      return {functions,lib:{close() {
        if (closed) return
        closed = true
        try { lib.close() } finally { release() }
      }}}
    } catch (error) { release(); throw error }
  }
  return {bridgePath,stageBridge,checkedBridge,spawnWithBridge,bindLocal}
}

export const {bridgePath,stageBridge,checkedBridge,spawnWithBridge,bindLocal} = bridgeFiles(bridgeRecord)

export function bridgeEnvironment(stage) {
  if (stage?.paths?.length === 2) return {cwd:dirname(stage.path),env:{TAMES_CORE_STAMP:stage.stamp}}
  return {env:{...process.env,TAMES_CORE_STAMP:stage?.stamp}}
}

// A single launch policy covers the menu and synchronous journal replay.
export function windowsProbe(descriptor) {
  const {execArgv,...options} = windows.windowsChild(bridgeRecord(descriptor),'probe')
  const args = [...execArgv,join(import.meta.dirname,'../app/probe.mjs'),descriptor.system]
  return {args,options}
}

export function checkedProbe(system, output) {
  const build = JSON.parse(output)
  if (JSON.stringify(build) !== output) throw Error('Invalid probe reply.')
  const verified = v2Registry.verifyBuild(system,build)
  if (!verified.build || verified.buildId !== v2Registry.resolve(system).defaultBuildId) throw Error('Unexpected probe build.')
  return verified
}

// Journal replay runs under synchronous ownership. Only a surviving
// journal needs this isolated check. Never stage an injected descriptor.
export function probeImport(system) {
  const descriptor = v2Registry.verifyProbeRequest(system)
  if (!v2Registry.authorize(system,'probe').allowed) throw Error('Probe unavailable.')
  const stage = windows ? null : stageBridge(descriptor)
  try {
    const {args,options} = windows ? windowsProbe(descriptor) : {
      args:['--experimental-ffi',join(import.meta.dirname,'../app/probe.mjs'),system],
      options:{argv0:'tames-core-probe',...bridgeEnvironment(stage)}
    }
    const result = spawnSync(process.execPath,args,{...options,
      stdio:['ignore','pipe','ignore'],encoding:'utf8',maxBuffer:2048,timeout:3000,killSignal:'SIGKILL'})
    if (result.error || result.signal || result.status !== 0) throw Error('Import probe failed.')
    const {buildId} = checkedProbe(system,result.stdout)
    return {status:'ready',system,buildId}
  } finally { stage?.close() }
}
