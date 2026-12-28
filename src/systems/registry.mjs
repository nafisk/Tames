import {extname} from 'node:path'
import {boundaryIdentity, checkBoundary, checkBuildId, checkSystem, fields,
  fingerprintId, gbaSave, hash, saveProfile} from '../contracts/records.mjs'
import {candidateBuild, expectedBuild, gbBuild} from './mgba/compat.mjs'
import {gb, gbc} from './gb-profile.mjs'
import {gba, timing} from './profile.mjs'

const bridgeBasename = /^[a-z0-9][a-z0-9-]{0,63}\.dylib$/
const systemToken = /^[a-z][a-z0-9-]{0,31}$/
const descriptorKeys = new Set(['profile', 'model', 'factory', 'bridge', 'builds', 'clockFormat', 'memorySizes'])
const boundaryInputKeys = new Set(['system', 'rom', 'digest', 'build', 'buildId'])
const receiverOptionKeys = new Set(['rom', 'build'])
const validDescriptors = new WeakSet()

function requireDescriptor(ok, field) {
  if (!ok) throw TypeError('Invalid system descriptor ' + field)
}

function checkPlain(value, message) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype)
    throw TypeError(message)
}

function checkAllowedKeys(value, allowed, message) {
  checkPlain(value, message)
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw TypeError(message + ': ' + key)
  }
}

export function checkBridgeName(name) {
  if (typeof name !== 'string' || !bridgeBasename.test(name))
    throw TypeError('Invalid native bridge basename')
  return name
}

function freezeMemorySizes(memory, sizes) {
  if (sizes === undefined) return null
  checkPlain(sizes, 'Invalid system descriptor memory sizes')
  const frozen = {}
  for (const kind of Object.keys(sizes)) {
    requireDescriptor(memory.includes(kind), 'memory sizes')
    const values = sizes[kind]
    requireDescriptor(Array.isArray(values) && values.length > 0 &&
      values.every(n => Number.isSafeInteger(n) && n >= 0) &&
      new Set(values).size === values.length, 'memory sizes')
    frozen[kind] = Object.freeze([...values])
  }
  requireDescriptor(memory.every(kind => Object.hasOwn(frozen, kind)), 'memory sizes')
  return Object.freeze(frozen)
}

// A descriptor is pure metadata plus pure header and identity checks.
// It never imports or binds a native core library.
export function systemDescriptor(spec) {
  checkAllowedKeys(spec, descriptorKeys, 'Invalid system descriptor field')
  const {profile, model = profile?.model ?? profile?.id, factory, bridge, builds,
    clockFormat, memorySizes} = spec
  requireDescriptor(profile && typeof profile === 'object' && Object.isFrozen(profile) &&
    typeof profile.probe === 'function' && typeof profile.validate === 'function' &&
    typeof profile.identify === 'function' && typeof profile.extension === 'string' &&
    Number.isSafeInteger(profile.minBytes) && Number.isSafeInteger(profile.maxBytes) &&
    profile.minBytes >= 1 && profile.maxBytes >= profile.minBytes &&
    Array.isArray(profile.memory) && ['none', 'optional', 'required'].includes(profile.clock), 'profile')
  timing(profile)
  const system = checkSystem(profile.id)
  checkSystem(model)
  checkSystem(factory)
  if (bridge !== null) checkBridgeName(bridge)
  requireDescriptor(Array.isArray(builds) && builds.length > 0, 'builds')
  const frozenBuilds = []
  const buildIds = []
  const seenBuilds = new Set()
  for (const entry of builds) {
    const id = fingerprintId(entry)
    requireDescriptor(!seenBuilds.has(id), 'duplicate build')
    seenBuilds.add(id)
    frozenBuilds.push(Object.freeze({...entry}))
    buildIds.push(id)
  }
  const clockCodec = clockFormat ?? (profile.clock === 'none' ? 'none' : 'cartridge-v1')
  checkSystem(clockCodec)
  const sizes = freezeMemorySizes(profile.memory, memorySizes)
  const frozenIds = Object.freeze(buildIds)
  const descriptor = Object.freeze({
    system,
    profile,
    model,
    factory,
    bridge,
    builds: Object.freeze(frozenBuilds),
    buildIds: frozenIds,
    defaultBuild: frozenBuilds[0],
    defaultBuildId: frozenIds[0],
    clockFormat: clockCodec,
    memorySizes: sizes,
    acceptsBuild(buildOrId) {
      const id = typeof buildOrId === 'string' ? checkBuildId(buildOrId) : fingerprintId(buildOrId)
      return seenBuilds.has(id)
    }
  })
  validDescriptors.add(descriptor)
  return descriptor
}

export function createRegistry(entries) {
  if (!Array.isArray(entries) || !entries.length)
    throw TypeError('System registry requires at least one descriptor.')
  const byId = new Map()
  const byExtension = new Map()
  const list = []
  const profiles = []
  for (const entry of entries) {
    const desc = validDescriptors.has(entry) ? entry : systemDescriptor(entry)
    if (byId.has(desc.system)) throw TypeError('Duplicate system in registry: ' + desc.system)
    const ext = desc.profile.extension.toLowerCase()
    if (byExtension.has(ext)) throw TypeError('Duplicate extension in registry: ' + ext)
    byId.set(desc.system, desc)
    byExtension.set(ext, desc)
    list.push(desc)
    profiles.push(desc.profile)
  }

  function resolve(system) {
    if (typeof system !== 'string' || !systemToken.test(system))
      throw Object.assign(Error('Invalid system ID.'), {code: 'EUNSUPPORTED'})
    const desc = byId.get(system)
    if (!desc) throw Object.assign(Error('Unsupported system: ' + system), {code: 'EUNSUPPORTED', system})
    return desc
  }

  function forExtension(input) {
    if (typeof input !== 'string' || !input || input.includes('\0') || !input.isWellFormed())
      return null
    const ext = (/^\.[a-z0-9]{1,10}$/i.test(input) ? input : extname(input)).toLowerCase()
    return byExtension.get(ext) ?? null
  }

  function verifyBuild(system, build) {
    const desc = resolve(system)
    const buildId = typeof build === 'string' ? checkBuildId(build) : fingerprintId(build)
    if (!desc.acceptsBuild(buildId))
      throw Object.assign(Error('Incompatible native build for ' + desc.system + '.'),
        {code: 'EINCOMPATIBLE', system: desc.system, buildId})
    return Object.freeze({
      system: desc.system,
      buildId,
      ...(typeof build === 'string' ? {} : {build: Object.freeze({...build})})
    })
  }

  // Sender side: resolve profile locally, check ROM header, size and digest
  // plus accepted build, and emit a strict 3-field IPC boundary record.
  function prepareBoundary(request) {
    checkAllowedKeys(request, boundaryInputKeys, 'Unexpected IPC boundary field')
    const desc = resolve(request.system)
    const game = desc.profile.identify(request.rom)
    if (request.digest !== undefined) {
      hash(request.digest)
      if (game.digest !== request.digest)
        throw Object.assign(Error('ROM digest does not match expected identity.'), {code: 'EIDENTITY'})
    }
    const buildId = request.build !== undefined ? fingerprintId(request.build) :
      request.buildId !== undefined ? checkBuildId(request.buildId) : desc.defaultBuildId
    if (request.buildId !== undefined && buildId !== checkBuildId(request.buildId))
      throw Object.assign(Error('Build object disagrees with build identity.'), {code: 'EINCOMPATIBLE'})
    verifyBuild(desc.system, buildId)
    const identity = boundaryIdentity(game, buildId)
    return Object.freeze({descriptor: desc, profile: desc.profile, game, identity})
  }

  // Receiver side: derive descriptor locally from the closed registry, reject
  // injected fields, and reverify ROM bytes and build identity locally.
  function verifyBoundary(received, local = {}) {
    const identity = checkBoundary(received)
    checkAllowedKeys(local, receiverOptionKeys, 'Unexpected local verification option')
    const desc = resolve(identity.system)
    if (!desc.acceptsBuild(identity.buildId))
      throw Object.assign(Error('Incompatible native build for ' + desc.system + '.'),
        {code: 'EINCOMPATIBLE', system: desc.system, buildId: identity.buildId})
    if (local.build !== undefined) {
      const actualBuildId = typeof local.build === 'string'
        ? checkBuildId(local.build) : fingerprintId(local.build)
      if (!desc.acceptsBuild(actualBuildId) || actualBuildId !== identity.buildId)
        throw Object.assign(Error('Mismatched native build identity.'),
          {code: 'EINCOMPATIBLE', system: desc.system, buildId: actualBuildId})
    }
    if (local.rom !== undefined) {
      const actualGame = desc.profile.identify(local.rom)
      if (actualGame.system !== identity.system || actualGame.digest !== identity.digest)
        throw Object.assign(Error('Mismatched game identity.'), {code: 'EIDENTITY'})
    }
    const game = Object.freeze({system: identity.system, digest: identity.digest})
    return Object.freeze({descriptor: desc, profile: desc.profile, game, identity})
  }

  // Build probes take only a system ID or strict {system} object, never a path.
  function verifyProbeRequest(request) {
    if (typeof request === 'string') return resolve(request)
    fields(request, ['system'])
    return resolve(request.system)
  }

  return Object.freeze({
    systems: Object.freeze(profiles),
    descriptors: Object.freeze(list),
    ids: Object.freeze(list.map(d => d.system)),
    has: system => typeof system === 'string' && byId.has(system),
    resolve,
    profile: system => resolve(system).profile,
    forExtension,
    acceptsBuild: (system, buildOrId) => resolve(system).acceptsBuild(buildOrId),
    verifyBuild,
    prepareBoundary,
    verifyBoundary,
    verifyProbeRequest
  })
}

export const gbaDescriptor = systemDescriptor({
  profile: gba,
  model: 'gba',
  factory: 'mgba-gba',
  bridge: 'bridge.dylib',
  builds: [expectedBuild],
  clockFormat: gbaSave.clockFormat,
  memorySizes: gbaSave.memorySizes
})

// Keep launch identities distinct from the earlier save and regression reader.
const playerGba = systemDescriptor({profile: gba, factory: 'mgba-gba-candidate',
  bridge: 'bridge.dylib', builds: [candidateBuild], clockFormat: gbaSave.clockFormat,
  memorySizes: gbaSave.memorySizes})

function playerHandheld(profile) {
  const {clockFormat, memorySizes} = saveProfile(profile.id, gbBuild)
  return systemDescriptor({profile, factory: 'mgba-gb', bridge: 'gb-bridge.dylib',
    builds: [gbBuild], clockFormat,
    memorySizes: Object.fromEntries(profile.memory.map(kind => [kind, memorySizes[kind]]))})
}

export const v2Registry = createRegistry(process.platform === 'darwin'
  ? [playerGba, playerHandheld(gbc), playerHandheld(gb)]
  : [playerGba])
export const registry = createRegistry([gbaDescriptor])
export const systems = registry.systems
export const descriptors = registry.descriptors
export const hasSystem = registry.has
export const resolveSystem = registry.resolve
export const profileFor = registry.profile
export const descriptorForExtension = registry.forExtension
export const profileForExtension = input => registry.forExtension(input)?.profile ?? null
export const verifyBuildFor = registry.verifyBuild
export const prepareBoundary = registry.prepareBoundary
export const verifyBoundary = registry.verifyBoundary
export const verifyProbeRequest = registry.verifyProbeRequest
