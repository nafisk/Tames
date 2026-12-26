import {basename, dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {checkBoundary, fingerprintId} from '../../contracts/records.mjs'
import {checkBridgeName, verifyBoundary, verifyBuildFor, verifyProbeRequest} from '../registry.mjs'
import {mgba, nativeBuild} from './mgba.mjs'

const nativeDir = resolve(fileURLToPath(new URL('../../../.native', import.meta.url)))

// Closed static map from built-in descriptor factory IDs to local bindings.
// Untrusted input can never select a module, bridge path or factory.
const factories = new Map([
  ['mgba-gba', Object.freeze({
    bridge: 'bridge.dylib',
    probe: path => nativeBuild(path),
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
  const instance = factory.open(rom, openOptions)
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
  const {profile} = descriptor
  return Object.freeze({
    system: descriptor.system,
    descriptor,
    profile,
    probe: profile.probe,
    probeBuild: () => probeBuild(descriptor.system),
    open(rom, options) {
      if (options !== undefined && (!options || Object.getPrototypeOf(options) !== Object.prototype))
        throw TypeError('Invalid adapter open options.')
      const {boundary, ...rest} = options ?? {}
      const parsed = checkBoundary(boundary)
      if (parsed.system !== descriptor.system)
        throw Object.assign(Error('Boundary system does not match bound adapter.'), {code: 'EIDENTITY'})
      return openAdapter(parsed, rom, rest)
    }
  })
}
