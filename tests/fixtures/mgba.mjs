// Regression-only ABI 3 binding. Never imported by the installed player.
import {dlopen} from 'node:ffi'
import {adapterFor, bridgeFiles} from '../../src/systems/adapter.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {createRegistry, systemDescriptor} from '../../src/systems/registry.mjs'
import {boundaryIdentity, checkBoundary, fingerprintId} from '../../src/contracts/records.mjs'
import {bridgeFrameworks, expectedBuild} from '../../src/systems/mgba/compat.mjs'
import {loadedBuild, openGba} from '../../src/systems/mgba/mgba.mjs'
export {restoreCheckpoint} from '../../src/systems/mgba/mgba.mjs'

export const gbaDescriptor = systemDescriptor({profile:gba,factory:'mgba-gba',
  bridge:'bridge.dylib',builds:[expectedBuild]})
export const registry = createRegistry([gbaDescriptor])
export const {systems,descriptors,has:hasSystem,resolve:resolveSystem,profile:profileFor,
  forExtension:descriptorForExtension,verifyBuild:verifyBuildFor,prepareBoundary,
  verifyBoundary,verifyProbeRequest} = registry
export const profileForExtension = input => registry.forExtension(input)?.profile ?? null
const {bridgePath,bindLocal,checkedBridge,spawnWithBridge} = bridgeFiles(descriptor => {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || descriptor !== gbaDescriptor)
    throw Error('Unsupported native bridge.')
  return descriptor
},{folder:'legacy',frameworks:bridgeFrameworks})
export {spawnWithBridge}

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

// Direct fixtures share one image while handles are live, including ABI 3 sound.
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
  if (runner && process.env.TAMES_CORE_STAMP !== undefined)
    return open(process.env.TAMES_CORE_STAMP)
  return bindLocal(descriptor,buildStage,open)
}

function probe(descriptor, buildStage) {
  const handle = bind(descriptor,symbols,buildStage)
  try { return registry.verifyBuild(descriptor.system,loadedBuild(handle.functions)) }
  finally { handle.lib.close() }
}

export const nativeBuild = () => probeBuild('gba').build
export const inspectLegacyStage = name => probe(gbaDescriptor,name ?? null).build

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
  return checkInstance(mgba.open(rom,checkOpenOptions(options)),descriptor,identity)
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


if (import.meta.main) {
  const {serveTrial,restoreTrial,checkTrialRequest} = await import('../../src/runtime/trial.mjs')
  const {inspectCartridge} = await import('../../src/systems/cartridge.mjs')
  serveTrial(request => {
    checkTrialRequest(request,registry)
    const {ticket,rom,input} = request
    const {identity,kind} = ticket
    const {profile} = verifyBoundary(identity,{rom})
    const open = () => openAdapter(identity,rom)
    if (kind === 'adopt') return {ticket,result:inspectCartridge({profile,open},rom,input)}
    if (!['migrate','recover','source','load','undo'].includes(kind)) throw Error('Unknown trial operation.')
    checkBoundary(boundaryIdentity(input.game,input.build),identity)
    return restoreTrial(open(),ticket,input)
  })
}
