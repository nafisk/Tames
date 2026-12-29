import {checkBoundary, fingerprintId} from '../../contracts/records.mjs'
import {gbaDescriptor, v2Registry, verifyBoundary, verifyBuildFor, verifyProbeRequest} from '../registry.mjs'
import {dlopen} from 'node:ffi'
import {adapterFor, bridgePath, checkedBridge, stageBridge} from '../adapter.mjs'
import {gba} from '../profile.mjs'
import {loadedBuild, openGba} from './mgba.mjs'
import {loadedCandidateBuild, openCandidateGba} from './candidate.mjs'
import {loadedGbBuild, openGb} from './gb.mjs'

const bufferLen = {arguments:['buffer','uint32'],return:'int32'}
const size = {arguments:[],return:'uint32'}
const common = {
  gba_build:bufferLen,
  gba_get_clock:bufferLen, gba_set_clock:bufferLen,
  gba_civil_time:{arguments:['double'],return:'void'},
  gba_frame_status:{arguments:[],return:'int32'}, gba_seed_frame:bufferLen,
  gba_open:bufferLen, gba_close:{arguments:[],return:'void'},
  gba_fps:{arguments:[],return:'double'},
  gba_sample_rate:{arguments:[],return:'double'},
  gba_reset:{arguments:[],return:'void'}, gba_reset_audio:{arguments:[],return:'void'},
  gba_state_size:size, gba_ram_size:size, gba_ram_type:{arguments:[],return:'int32'},
  gba_save:bufferLen, gba_restore:bufferLen, gba_read_ram:bufferLen, gba_write_ram:bufferLen
}

const symbols = {
  ...common,
  gba_run:{arguments:['uint32','uint32','buffer','uint32'],return:'void'},
  gba_volume:{arguments:['uint32'],return:'int32'}, sound_played:size, sound_device_changed:size,
  gba_step:{arguments:['uint32','buffer','buffer','uint32'],return:'int32'}
}

const candidateSymbols = {
  ...common,
  gba_width:size, gba_height:size,
  gba_aspect:{arguments:[],return:'double'},
  gba_last_error:{arguments:[],return:'int32'},
  gba_seed_cartridge:{arguments:['int32','buffer','uint32','buffer','uint32'],return:'int32'},
  gba_step:{arguments:['uint32','buffer','uint32','buffer','uint32'],return:'int32'}
}

const status = {arguments:[],return:'int32'}
const ratio = {arguments:[],return:'double'}
const gbRam = {arguments:['int32','buffer','uint32'],return:'int32'}
export const gbSymbols = Object.freeze({
  gb_build:bufferLen,
  gb_open:{arguments:['buffer','uint32','int32'],return:'int32'},
  gb_close:{arguments:[],return:'void'},
  gb_model:status, gb_width:size, gb_height:size, gb_aspect:ratio, gb_fps:ratio, gb_sample_rate:ratio,
  gb_step:{arguments:['uint32','buffer','uint32','buffer','uint32'],return:'int32'},
  gb_frame_status:status, gb_reset:status, gb_reset_audio:status,
  gb_state_size:size, gb_save:bufferLen, gb_read_frame:bufferLen,
  gb_get_clock:bufferLen, gb_set_clock:bufferLen,
  gb_ram_controller:status, gb_ram_size:size, gb_read_ram:gbRam, gb_write_ram:gbRam,
  gb_restore:{arguments:['buffer','uint32','int32','buffer','uint32','buffer','uint32'],return:'int32'}
})

// Only these local factories can supply symbols or open a core.
const factories = new Map([
  ['mgba-gba', {symbols, report:loadedBuild, open:(bind,profile,rom,options) => openGba(bind,rom,null,options)}],
  ['mgba-gba-candidate', {symbols:candidateSymbols, report:loadedCandidateBuild,
    open:(bind,profile,rom,options) => openCandidateGba(bind,rom,options)}],
  ['mgba-gb', {symbols:gbSymbols, report:loadedGbBuild, open:openGb}]
])

// A runner reuses its controller's sealed copy for probing, play and rollback.
// Direct fixtures share one image while handles are live, including ABI 3 sound.
const localCopies = new Map()
function bind(descriptor, methods, buildStage) {
  function open(stamp) {
    try { return dlopen(checkedBridge(descriptor,stamp),methods) }
    catch (cause) { throw Error('The native bridge is incompatible.',{cause}) }
  }
  if (process.permission) {
    if (!process.send) throw Error('Private trial channel required.')
    return open(process.argv[2])
  }
  const runner = process.send && process.argv[2] === 'runner'
  // The ABI 3 regression fixture also forks directly without a controller.
  if (process.argv0 === 'tames-core-probe' || (runner &&
      (descriptor !== gbaDescriptor || process.env.TAMES_CORE_STAMP !== undefined)))
    return open(process.env.TAMES_CORE_STAMP)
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

function probe(descriptor, buildStage) {
  const factory = factories.get(descriptor.factory)
  const handle = bind(descriptor,factory.symbols,buildStage)
  try {
    const build = factory.report(handle.functions)
    if (fingerprintId(build) !== descriptor.defaultBuildId) throw Error('Unexpected bridge fingerprint.')
    return Object.freeze({system:descriptor.system,build,buildId:descriptor.defaultBuildId})
  } finally { handle.lib.close() }
}

export function probeStagedBuild(name) {
  return probe(gbaDescriptor,name ?? null).build
}

export function probeStagedCandidateBuild(name) {
  return probe(v2Registry.resolve(gba.id),name ?? null).build
}

export function probeStagedGbBuild(name) {
  return probe(v2Registry.resolve('gb'),name ?? null).build
}

export function openGame(rom, saved = null, options) {
  return openGba(() => bind(gbaDescriptor,symbols),rom,saved,options)
}

export const mgba = adapterFor(gba, {open: (rom,options) => openGame(rom,null,options)})

// The ABI 3 fixture keeps its original stereo sink in the bridge.
export function loadSound() {
  const handle = bind(gbaDescriptor, {
    gba_build: bufferLen,
    sound_start: {arguments: ['uint32', 'double', 'uint32', 'uint32'], return: 'int32'},
    sound_configure: {arguments: ['uint32', 'double', 'uint32'], return: 'int32'},
    sound_close: {arguments: [], return: 'void'},
    sound_submit: {arguments: ['buffer', 'uint32'], return: 'int32'},
    sound_read: {arguments: ['buffer', 'uint32'], return: 'uint32'},
    sound_depth: size, sound_room: size, sound_first: size, sound_underruns: size,
    sound_drops: size, sound_played: size, sound_saturation: size, sound_device_changed: size,
    sound_largest_pull: size, sound_minimum_depth: size,
    sound_shortage_request: size, sound_shortage_available: size,
    sound_correction: {arguments: [], return: 'int32'}
  })
  try {
    verifyBuildFor(gba.id,loadedBuild(handle.functions))
    return handle
  } catch (error) {
    handle.lib.close()
    throw error
  }
}

function checkOpenOptions(options) {
  if (options === undefined) return {}
  if (!options || Object.getPrototypeOf(options) !== Object.prototype)
    throw TypeError('Invalid adapter open options.')
  for (const key of Object.keys(options)) {
    if (key !== 'civilTime') throw TypeError('Unexpected adapter open option: ' + key)
  }
  if (options.civilTime !== undefined && typeof options.civilTime !== 'function')
    throw TypeError('Invalid civil time provider.')
  return options.civilTime ? {civilTime: options.civilTime} : {}
}

export function bridgePathFor(request) {
  return bridgePath(verifyProbeRequest(request))
}

export function probeBuild(request) {
  return probe(verifyProbeRequest(request))
}

export function openAdapter(received, rom, options) {
  if (rom === undefined) throw TypeError('Missing cartridge.')
  const {descriptor,identity} = verifyBoundary(received,{rom})
  return openSelected(descriptor,identity,rom,options)
}

function checkInstance(instance, descriptor, identity) {
  try {
    const info = instance.describe()
    const actualBuildId = fingerprintId(info.build)
    if (info.system !== descriptor.system)
      throw Object.assign(Error('Loaded adapter system disagrees with profile.'), {code: 'EIDENTITY'})
    if (!descriptor.acceptsBuild(actualBuildId) || actualBuildId !== identity.buildId)
      throw Object.assign(Error('Loaded native build disagrees with boundary identity.'),
        {code: 'EINCOMPATIBLE', system: descriptor.system, buildId: actualBuildId})
    return instance
  } catch (error) {
    instance.close()
    throw error
  }
}

// Bind a closed built-in descriptor to its static adapter boundary.
export function loadAdapter(request) {
  const descriptor = verifyProbeRequest(request)
  return bindAdapter(descriptor, probeBuild, openAdapter)
}

function bindAdapter(descriptor, probe, open) {
  const {profile} = descriptor
  return Object.freeze({
    system: descriptor.system,
    descriptor,
    profile,
    probe: profile.probe,
    probeBuild: () => probe(descriptor.system),
    open(rom, options) {
      if (options !== undefined && (!options || Object.getPrototypeOf(options) !== Object.prototype))
        throw TypeError('Invalid adapter open options.')
      const {boundary, ...rest} = options ?? {}
      const parsed = checkBoundary(boundary)
      if (parsed.system !== descriptor.system)
        throw Object.assign(Error('Boundary system does not match bound adapter.'), {code: 'EIDENTITY'})
      return open(parsed, rom, rest)
    }
  })
}

export function candidateBridgePath(request = gba.id) {
  return bridgePath(v2Registry.verifyProbeRequest(request))
}

function openSelected(descriptor, identity, rom, options) {
  const {profile} = descriptor
  const factory = factories.get(descriptor.factory)
  const adapter = adapterFor(profile, {open(bytes, config) {
    return factory.open(() => bind(descriptor,factory.symbols),profile,bytes,config)
  }})
  return checkInstance(adapter.open(rom, checkOpenOptions(options)), descriptor, identity)
}

export function openTrialAdapter(received, rom, options) {
  if (!process.permission || !process.send) throw Error('Private trial channel required.')
  return v2Registry.acceptsBuild(received.system,received.buildId)
    ? openCandidateAdapter(received,rom,options) : openAdapter(received,rom,options)
}

export function probeCandidateBuild(request = gba.id) {
  return probe(v2Registry.verifyProbeRequest(request))
}

export function openCandidateAdapter(received, rom, options) {
  if (rom === undefined) throw TypeError('Missing cartridge.')
  const {descriptor, identity} = v2Registry.verifyBoundary(received, {rom})
  return openSelected(descriptor, identity, rom, options)
}

export function loadCandidateAdapter(request = gba.id) {
  const descriptor = v2Registry.verifyProbeRequest(request)
  return bindAdapter(descriptor, probeCandidateBuild, openCandidateAdapter)
}
