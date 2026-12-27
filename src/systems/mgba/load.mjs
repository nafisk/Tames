import {basename, dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {checkBoundary, fingerprintId, gbaSave} from '../../contracts/records.mjs'
import {checkBridgeName, createRegistry, systemDescriptor, verifyBoundary, verifyBuildFor,
  verifyProbeRequest} from '../registry.mjs'
import {lstatSync, realpathSync} from 'node:fs'
import {dlopen} from 'node:ffi'
import {adapterFor} from '../adapter.mjs'
import {gba} from '../profile.mjs'
import {candidateBuild} from './compat.mjs'
import {loadedBuild, openGba} from './mgba.mjs'
import {loadedCandidateBuild, openCandidateGba} from './candidate.mjs'

const nativeDir = resolve(fileURLToPath(new URL('../../../.native', import.meta.url)))
const candidateDir = resolve(join(nativeDir, 'candidate'))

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
  gba_volume:{arguments:['uint32'],return:'int32'}, sound_played:size,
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

const candidateDescriptor = systemDescriptor({
  profile: gba,
  model: 'gba',
  factory: 'mgba-gba-candidate',
  bridge: 'bridge.dylib',
  builds: [candidateBuild],
  clockFormat: gbaSave.clockFormat,
  memorySizes: gbaSave.memorySizes
})
const candidateRegistry = createRegistry([candidateDescriptor])

function nativeBuild(path) {
  const {functions, lib} = dlopen(path, {gba_build:bufferLen, sound_device_changed:size})
  try { return loadedBuild(functions) }
  finally { lib.close() }
}

function nativeCandidateBuild(path) {
  // Resolve the same core-only ABI as the runner. A standalone build
  // report cannot prove that a staged library can load a checkpoint.
  let handle
  try {
    handle = dlopen(path, candidateSymbols)
    return loadedCandidateBuild(handle.functions)
  } catch (cause) {
    throw Error('The candidate GBA bridge is incompatible.', {cause})
  } finally { handle?.lib.close() }
}

function checkPrivateDir(path, expectedParent) {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw Error('Invalid staged bridge.')
  if (expectedParent !== undefined && realpathSync(path) !== join(realpathSync(expectedParent), basename(path)))
    throw Error('Invalid staged bridge.')
  return stat
}

function checkPrivateFile(dirPath, filename) {
  const file = join(dirPath, filename)
  const dir = lstatSync(dirPath), bridge = lstatSync(file)
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) ||
      !bridge.isFile() || bridge.uid !== dir.uid || bridge.nlink !== 1 || (bridge.mode & 0o022) ||
      realpathSync(file) !== join(realpathSync(dirPath), filename))
    throw Error('Invalid staged bridge.')
  return file
}

// Only the build probe sees a staging directory. Resolve the bridge name
// locally and refuse path components, links and shared staging directories.
export function probeStagedBuild(name) {
  if (typeof name !== 'string' || !/^build\.[A-Za-z0-9]{8}$/.test(name))
    throw Error('Invalid build stage.')
  const stage = join(nativeDir,name)
  const file = join(stage,basename(bridgePathFor(gba.id)))
  const dir = lstatSync(stage), bridge = lstatSync(file)
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) ||
      !bridge.isFile() || bridge.uid !== dir.uid || bridge.nlink !== 1 ||
      realpathSync(file) !== join(realpathSync(nativeDir),name,basename(file))) throw Error('Invalid staged bridge.')
  return verifyBuildFor(gba.id,nativeBuild(file)).build
}

export function probeStagedCandidateBuild(name) {
  if (typeof name !== 'string' || !/^build\.[A-Za-z0-9]{8}$/.test(name))
    throw Error('Invalid build stage.')
  if (!lstatSync(nativeDir).isDirectory()) throw Error('Invalid staged bridge.')
  checkPrivateDir(candidateDir, nativeDir)
  const stage = join(candidateDir, name)
  checkPrivateDir(stage, candidateDir)
  const file = checkPrivateFile(stage, candidateDescriptor.bridge)
  return candidateRegistry.verifyBuild(gba.id, nativeCandidateBuild(file)).build
}

// The legacy game API is still used by the local measurement tools.
export function openGame(rom, saved = null, options) {
  return openGba(() => dlopen(bridgePathFor(gba.id),symbols),rom,saved,options)
}

export const mgba = adapterFor(gba, {open: (rom,options) => openGame(rom,null,options)})

// ABI 3 still ships the stereo sink in the GBA bridge. Only the runner
// supplies this binding to audio, and only for a non-silent sink.
export function loadSound() {
  const handle = dlopen(bridgePathFor(gba.id), {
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

// Closed static map from built-in descriptor factory IDs to local bindings.
// Untrusted input can never select a module, bridge path or factory.
const factories = new Map([
  ['mgba-gba', Object.freeze({
    bridge: 'bridge.dylib',
    probe: nativeBuild,
    open: (rom, options) => mgba.open(rom, options)
  })]
])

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

function resolveFactory(descriptor) {
  if (descriptor.bridge === null)
    throw Object.assign(Error('System has no native bridge.'), {code: 'EUNSUPPORTED', system: descriptor.system})
  const name = checkBridgeName(descriptor.bridge)
  const factory = factories.get(descriptor.factory)
  if (!factory || factory.bridge !== name)
    throw Object.assign(Error('Unsupported native adapter factory.'), {code: 'EUNSUPPORTED', system: descriptor.system})
  const bridgePath = resolve(join(nativeDir, name))
  if (dirname(bridgePath) !== nativeDir || basename(bridgePath) !== name)
    throw Error('Invalid native bridge path.')
  return {factory, bridgePath}
}

export function bridgePathFor(request) {
  const descriptor = verifyProbeRequest(request)
  return resolveFactory(descriptor).bridgePath
}

// Probe only the build identity of a locally resolved built-in profile.
export function probeBuild(request) {
  const descriptor = verifyProbeRequest(request)
  const {factory, bridgePath} = resolveFactory(descriptor)
  const build = factory.probe(bridgePath)
  const verified = verifyBuildFor(descriptor.system, build)
  return Object.freeze({system: descriptor.system, build: verified.build, buildId: verified.buildId})
}

// Open one verified adapter session at an IPC receiver boundary.
// Independently checks system, ROM header, size, digest, expected buildId and
// the actual loaded native library identity before returning the handle.
export function openAdapter(received, rom, options) {
  const openOptions = checkOpenOptions(options)
  if (rom === undefined) throw TypeError('Missing cartridge.')
  const {descriptor, identity} = verifyBoundary(received, {rom})
  const {factory} = resolveFactory(descriptor)
  // The driver takes its private copy before invoking the core.
  return checkInstance(factory.open(rom, openOptions), descriptor, identity)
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
  resolveFactory(descriptor)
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
  const descriptor = candidateRegistry.verifyProbeRequest(request)
  const name = checkBridgeName(descriptor.bridge)
  const bridgePath = resolve(join(candidateDir, name))
  if (dirname(bridgePath) !== candidateDir || basename(bridgePath) !== name)
    throw Error('Invalid native candidate bridge path.')
  return bridgePath
}

function verifiedCandidateBridge(request = gba.id) {
  const bridgePath = candidateBridgePath(request)
  if (!lstatSync(nativeDir).isDirectory()) throw Error('Invalid staged bridge.')
  checkPrivateDir(candidateDir, nativeDir)
  checkPrivateFile(candidateDir, basename(bridgePath))
  return bridgePath
}

const candidateMgba = adapterFor(gba, {
  open: (rom, options) => openCandidateGba(() => dlopen(verifiedCandidateBridge(gba.id), candidateSymbols), rom, options)
})

export function probeCandidateBuild(request = gba.id) {
  const descriptor = candidateRegistry.verifyProbeRequest(request)
  const build = nativeCandidateBuild(verifiedCandidateBridge(descriptor.system))
  const verified = candidateRegistry.verifyBuild(descriptor.system, build)
  return Object.freeze({system: descriptor.system, build: verified.build, buildId: verified.buildId})
}

export function openCandidateAdapter(received, rom, options) {
  const openOptions = checkOpenOptions(options)
  if (rom === undefined) throw TypeError('Missing cartridge.')
  const {descriptor, identity} = candidateRegistry.verifyBoundary(received, {rom})
  return checkInstance(candidateMgba.open(rom, openOptions), descriptor, identity)
}

export function loadCandidateAdapter(request = gba.id) {
  const descriptor = candidateRegistry.verifyProbeRequest(request)
  return bindAdapter(descriptor, probeCandidateBuild, openCandidateAdapter)
}
