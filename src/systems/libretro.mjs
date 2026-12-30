import {dlopen} from 'node:ffi'
import {fields} from '../contracts/records.mjs'
import {verifySnapshot} from '../contracts/snapshot.mjs'
import {adapterFor, avTolerance, checkedCore, checkedHost, verifyAv} from './adapter.mjs'
import {stereoBudget} from './profile.mjs'
import {bridgeRecord, registry, windowsCores} from './registry.mjs'

const windows = process.platform === 'win32' ? await import('./windows-role.mjs') : null
const gate = windows && await import('./windows.mjs')

const symbols = {
  host_abi:{arguments:[],return:'uint32'},
  host_open:{arguments:['buffer','buffer','buffer','buffer','buffer','uint32'],return:'int32'},
  host_load:{arguments:['buffer','uint32','buffer'],return:'int32'},
  host_step:{arguments:['uint32','buffer','uint32','buffer','uint32','uint32','buffer','buffer','uint32'],return:'int32'},
  host_state_size:{arguments:['uint32'],return:'uint32'},
  host_save:{arguments:['buffer','uint32'],return:'int32'},
  host_restore:{arguments:['buffer','uint32','buffer'],return:'int32'},
  host_memory_size:{arguments:['uint32','uint32'],return:'int32'},
  host_memory:{arguments:['uint32','buffer','uint32','uint32'],return:'int32'},
  host_reset:{arguments:[],return:'int32'},
  host_close:{arguments:[],return:'void'}
}

const cString = value => Buffer.from(value+'\0')

function posixStamp() {
  const trial = process.permission && process.send
  const runner = process.send && process.argv[2] === 'runner'
  if (!trial && !runner && process.argv0 !== 'tames-core-probe') throw Error('Private core child required.')
  return trial ? process.argv[2] : process.env.TAMES_CORE_STAMP
}

function bind(descriptor, operation) {
  if (windows) {
    const {images} = windowsCores[descriptor.system]
    const {platform,arch,hostDigest,core,coreDigest} = descriptor.libretro
    if (platform !== 'win32' || arch !== process.arch || images[descriptor.bridge] !== hostDigest ||
        images[core] !== coreDigest || !descriptor.profile.save.accepts(descriptor.defaultBuild))
      throw Error('Unregistered Windows libretro pair.')
  }
  const stamp = windows ? windows.windowsStamp(descriptor,operation,gate) : posixStamp()
  const {library,version,options} = descriptor.libretro
  const entries = Object.entries(options)
  // Each option is two zero-terminated fields, copied by host_open.
  const records = Buffer.alloc(Math.max(1,entries.length * 194))
  for (const [i,[key,value]] of entries.entries()) {
    records.write(key,i*194)
    records.write(value,i*194+65)
  }
  const {lib,functions:host} = dlopen(checkedHost(descriptor,stamp),symbols)
  try {
    if (host.host_abi() !== descriptor.defaultBuild.abi ||
        !host.host_open(cString(checkedCore(descriptor,stamp)),cString(library),cString(version),
          cString(descriptor.profile.extension.slice(1)),records,entries.length))
      throw Error('Incompatible libretro core.')
  } catch (error) {
    // host_open unwinds its own failures, including failure to acquire an instance.
    lib.close()
    throw error
  }
  return {host,close() {
    try { host.host_close() } finally { lib.close() }
  }}
}

function selected(system) {
  const descriptor = bridgeRecord(registry.verifyProbeRequest(system))
  if (!descriptor.libretro) throw Error('Expected a libretro registration.')
  return descriptor
}

export function probeCandidateBuild(system) {
  const descriptor = selected(system)
  const handle = bind(descriptor,'probe')
  try { return registry.verifyBuild(descriptor.system,descriptor.defaultBuild) }
  finally { handle.close() }
}

const joypad = ['b','y','select','start','up','down','left','right','a','x','l','r']

function heldMask(buttons) {
  let mask = 0
  for (const button of buttons) {
    const id = joypad.indexOf(button)
    if (id < 0) throw RangeError('Unsupported libretro button.')
    mask |= 1 << id
  }
  return mask
}

function modeValues({width,height,aspect,fps,sampleRate}) {
  return [width,height,aspect,fps,sampleRate]
}

function openCore(descriptor, rom, game, operation) {
  const {profile,defaultBuild:build} = descriptor
  const {host,close} = bind(descriptor,operation)
  try {
    const mode = new Float64Array(6)
    if (!host.host_load(rom,rom.length,mode)) throw Error('Libretro content rejected.')
    const {save,modes} = profile
    if (!save?.modes) throw Error('Expected libretro save modes.')
    const declared = new Float64Array(modes.flatMap(modeValues))
    function reported() {
      const [width,height,aspect,fps,sampleRate] = mode
      return {width,height,aspect,fps,sampleRate,channels:2}
    }
    const av = verifyAv(profile,reported(),{modes})
    let capacity = 0, room = 0
    for (const {width,height,fps,sampleRate} of modes) {
      const {burst} = stereoBudget(sampleRate,fps * (1 - avTolerance),undefined,profile.maxAudioFrames)
      capacity = Math.max(capacity,width * height)
      room = Math.max(room,profile.maxAudioFrames ?? burst)
    }
    // adapterFor packs each accepted frame and keeps the previous picture for repeats.
    const pixels = new Uint32Array(capacity)
    const samples = new Int16Array(room * 2)
    const useBurst = profile.maxAudioFrames === undefined ? 1 : 0
    const {maxima} = save
    const maxStateBytes = host.host_state_size(maxima.state)
    if (maxStateBytes < save.stateBase) throw RangeError('Invalid libretro state size.')
    // FCEUmm can infer a battery from the payload despite a clear header bit.
    // A zero limit rejects unexpected save RAM before the host reads any bytes.
    const ramSize = () => host.host_memory_size(0,maxima.battery)
    const rtcSize = () => maxima.clock ? host.host_memory_size(1,maxima.clock) : 0
    const ram = ramSize(), rtc = rtcSize()
    const kinds = profile.memory.filter(kind => (kind === 'none') === (ram === 0) &&
      save.memorySizes[kind].includes(ram))
    if (kinds.length !== 1 || (rtc && rtc !== maxima.clock))
      throw Error('Invalid libretro memory size.')
    const [memory] = kinds
    const clock = rtc ? save.clockFormat : 'none'
    if (save.layout(memory,clock,ram,maxStateBytes,rom) !== maxStateBytes)
      throw RangeError('Unexpected libretro state length.')
    const info = {...av,build,memory,clock:!!rtc,maxStateBytes}
    let cold = true
    function checkSizes() {
      if (host.host_state_size(maxima.state) !== maxStateBytes || ramSize() !== ram || rtcSize() !== rtc)
        throw Error('Libretro save sizes changed.')
    }
    function read(id,size) {
      const bytes = Buffer.alloc(size)
      if (!host.host_memory(id,bytes,size,0)) throw Error('Libretro memory read failed.')
      return bytes
    }
    function readCartridge() {
      checkSizes()
      return {...(ram && {battery:read(0,ram)}),...(rtc && {clock:read(1,rtc)})}
    }
    function seed({cartridge,payloads}) {
      checkSizes()
      if (cartridge !== memory || payloads.state.length !== maxStateBytes ||
          (payloads.battery?.length ?? 0) !== ram || (payloads.clock?.length ?? 0) !== rtc)
        throw Error('Unexpected libretro cartridge layout.')
      if ((ram && !host.host_memory(0,payloads.battery,ram,1)) ||
          (rtc && !host.host_memory(1,payloads.clock,rtc,1)))
        throw Error('Libretro memory seed failed.')
    }
    return {
      describe:() => info,
      readMemory:() => read(0,ram),
      capture() {
        checkSizes()
        const state = Buffer.alloc(maxStateBytes)
        if (!host.host_save(state,state.length)) throw Error('Libretro serialization failed.')
        return {game,build,format:'xrgb8888-le',cartridge:memory,clock,payloads:{state,...readCartridge()}}
      },
      restore(snapshot) {
        cold = false
        seed(snapshot)
        const {state} = snapshot.payloads
        if (!host.host_restore(state,state.length,new Float64Array(modeValues(snapshot))))
          throw Error('Libretro restore failed.')
        // adapterFor reads live memory and recaptures the entire position before play.
      },
      seedCartridge(snapshot) {
        if (!cold) throw Object.assign(Error('A fresh machine is required.'),{code:'EBUSY'})
        cold = false
        verifySnapshot(snapshot,game,info,() => save)
        fields(snapshot.hashes,Object.keys(snapshot.payloads))
        seed(snapshot)
        const parts = readCartridge()
        for (const [name,bytes] of Object.entries(parts))
          if (!bytes.equals(snapshot.payloads[name])) throw Error('Libretro cold readback differs.')
        return parts
      },
      step(buttons) {
        cold = false
        const frames = host.host_step(heldMask(buttons),pixels,capacity,samples,room,
          useBurst,mode,declared,modes.length)
        if (frames < 0 || frames > room) throw Error('Invalid libretro output.')
        const duplicate = mode[5] === 1
        return {...reported(),duplicate,pixels:duplicate ? null : pixels,samples:samples.subarray(0,frames * 2)}
      },
      reset() {
        cold = false
        if (!host.host_reset()) throw Error('Libretro reset failed.')
      },
      resetAudio() {}, // No samples are queued across steps.
      close
    }
  } catch (error) { close(); throw error }
}

function adapterForRole(system, operation) {
  const descriptor = selected(system)
  const {profile,defaultBuild:build} = descriptor
  const adapter = adapterFor(profile,{open:(rom,game) => openCore(descriptor,rom,game,operation)})
  return Object.freeze({...adapter,system,descriptor,probeBuild:() => probeCandidateBuild(system),
    open(rom,options) {
      fields(options,['boundary'])
      const verified = registry.verifyBoundary(options.boundary,{rom,build})
      if (verified.descriptor !== descriptor)
        throw Error('Unexpected libretro system.')
      return adapter.open(rom,verified.game)
    }})
}

export function loadCandidateAdapter(system) {
  return adapterForRole(system,'runner')
}

export function openTrialAdapter(boundary,rom) {
  if (!process.permission || !process.send) throw Error('Private trial channel required.')
  return adapterForRole(boundary.system,'trial').open(rom,{boundary})
}
