import {dlopen} from 'node:ffi'
import {fields} from '../contracts/records.mjs'
import {adapterFor, checkedCore, checkedHost, verifyAv} from './adapter.mjs'
import {bridgeRecord, registry} from './registry.mjs'

const symbols = {
  host_abi:{arguments:[],return:'uint32'},
  host_open:{arguments:['buffer','buffer','buffer','buffer','buffer','uint32'],return:'int32'},
  host_load:{arguments:['buffer','uint32','buffer'],return:'int32'},
  host_close:{arguments:[],return:'void'}
}

const cString = value => Buffer.from(value+'\0')

function bind(descriptor) {
  const trial = process.permission && process.send
  const runner = process.send && process.argv[2] === 'runner'
  if (!trial && !runner && process.argv0 !== 'tames-core-probe') throw Error('Private core child required.')
  const stamp = trial ? process.argv[2] : process.env.TAMES_CORE_STAMP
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
  const handle = bind(descriptor)
  try { return registry.verifyBuild(descriptor.system,descriptor.defaultBuild) }
  finally { handle.close() }
}

function openCore(descriptor, rom) {
  const {profile,defaultBuild:build} = descriptor
  const {host,close} = bind(descriptor)
  try {
    const mode = new Float64Array(5)
    if (!host.host_load(rom,rom.length,mode)) throw Error('Libretro content rejected.')
    const [width,height,aspect,fps,sampleRate] = mode
    const av = verifyAv(profile,{width,height,aspect,fps,sampleRate,channels:2},{modes:profile.modes})
    // adapterFor refuses play until step and exact snapshots are implemented.
    return {describe:() => ({...av,build}),close}
  } catch (error) { close(); throw error }
}

export function loadCandidateAdapter(system) {
  const descriptor = selected(system)
  const {profile,defaultBuild:build} = descriptor
  const adapter = adapterFor(profile,{open:rom => openCore(descriptor,rom)})
  return Object.freeze({...adapter,system,descriptor,probeBuild:() => probeCandidateBuild(system),
    open(rom,options) {
      fields(options,['boundary'])
      if (registry.verifyBoundary(options.boundary,{rom,build}).descriptor !== descriptor)
        throw Error('Unexpected libretro system.')
      return adapter.open(rom)
    }})
}

export function openTrialAdapter(boundary,rom) {
  if (!process.permission || !process.send) throw Error('Private trial channel required.')
  return loadCandidateAdapter(boundary.system).open(rom,{boundary})
}
