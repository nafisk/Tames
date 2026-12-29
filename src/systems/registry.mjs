import {extname} from 'node:path'
import {boundaryIdentity, checkBoundary, checkBuildId, checkSystem, fields,
  fingerprintId, hash} from '../contracts/records.mjs'
import {candidateBuild, expectedBuild, gbBridgeHash, gbBuild} from './mgba/compat.mjs'
import {gb, gbc} from './gb-profile.mjs'
import {checkLabel, gba, isSystemProfile} from './profile.mjs'

const bridgeBasename = /^[a-z0-9][a-z0-9-]{0,63}\.dylib$/
const systemToken = /^[a-z][a-z0-9-]{0,31}$/
const descriptorKeys = new Set(['system', 'label', 'order', 'status', 'profile', 'model', 'factory',
  'bridge', 'builds', 'clockFormat', 'memorySizes'])
const readyOperations = new Set(['import', 'play', 'resume', 'demo', 'test-rom', 'recover', 'repair',
  'migrate', 'reset', 'load', 'undo', 'save', 'adopt', 'start-fresh', 'settings'])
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
  const {profile = null, system = profile?.id, label = profile?.name, order = 0, status = 'enabled',
    model = profile?.model ?? system, factory = null, bridge, builds = [], clockFormat, memorySizes} = spec
  checkSystem(system)
  checkLabel(label)
  checkSystem(model)
  requireDescriptor(Number.isSafeInteger(order) && order >= 0, 'order')
  requireDescriptor(['enabled', 'planned', 'disabled', 'retired'].includes(status), 'status')
  requireDescriptor(profile === null || (isSystemProfile(profile) && system === profile.id), 'profile')
  requireDescriptor(Array.isArray(builds), 'builds')
  if (status === 'enabled') {
    requireDescriptor(profile && builds.length, 'enabled profile and builds')
    checkSystem(factory)
    if (bridge !== null) checkBridgeName(bridge)
  } else {
    requireDescriptor(factory === null && bridge == null, 'inactive factory')
  }
  const frozenBuilds = []
  const buildIds = []
  const seenBuilds = new Set()
  for (const entry of builds) {
    checkPlain(entry, 'Invalid build record')
    const build = Object.freeze({...entry})
    const id = fingerprintId(build)
    requireDescriptor(!seenBuilds.has(id), 'duplicate build')
    seenBuilds.add(id)
    frozenBuilds.push(build)
    buildIds.push(id)
  }
  const save = profile?.save
  const clockCodec = clockFormat ?? save?.clockFormat ?? 'none'
  checkSystem(clockCodec)
  const sizes = save && memorySizes === undefined
    ? Object.freeze(Object.fromEntries(profile.memory.map(kind => [kind, save.memorySizes[kind]])))
    : freezeMemorySizes(profile?.memory ?? [], memorySizes)
  const frozenIds = Object.freeze(buildIds)
  const descriptor = Object.freeze({
    system,
    label,
    order,
    status,
    profile,
    model,
    factory,
    bridge: bridge ?? null,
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
  const factories = new Map()
  const bridges = new Map()
  for (const entry of entries) {
    const desc = validDescriptors.has(entry) ? entry : systemDescriptor(entry)
    if (byId.has(desc.system)) throw TypeError('Duplicate system in registry: ' + desc.system)
    byId.set(desc.system, desc)
    if (desc.status !== 'enabled') continue
    // A shared binding (GB and GBC) must select the same executable build.
    const prior = factories.get(desc.factory) ?? bridges.get(desc.bridge)
    if (prior && (prior.factory !== desc.factory || prior.bridge !== desc.bridge ||
        prior.defaultBuildId !== desc.defaultBuildId))
      throw TypeError('Conflicting build registration for ' + desc.system)
    factories.set(desc.factory, desc)
    if (desc.bridge !== null) bridges.set(desc.bridge, desc)
  }
  const list = [...byId.values()].sort((a, b) => a.order - b.order)
  const lineup = Object.freeze(list.filter(d => d.status === 'enabled' || d.status === 'planned'))
  const enabled = list.filter(d => d.status === 'enabled')
  const profiles = Object.freeze(enabled.map(d => d.profile))

  // Only a fresh, local probe of this system's selected build can permit play.
  // Offline operations still need their own destination and ownership checks.
  function authorize(system, operation, evidence) {
    const desc = byId.get(system)
    const allow = {allowed: true, operation}
    const deny = reason => ({allowed: false, reason})
    if (!desc) return deny('unknown')
    if (desc.status === 'retired') return operation === 'preserve' ? allow : deny('retired')
    if (desc.status === 'planned') return deny('planned')
    if (operation === 'inspect') return allow
    if (operation === 'backup') return evidence?.newDestination === true ? allow : deny('destination')
    if (desc.status === 'disabled') return deny('disabled')
    if (operation === 'probe') return allow
    if (operation === 'export-cartridge') return evidence?.verified === true ? allow : deny('unverified')
    if (operation === 'remove-copy')
      return evidence?.managed === true && evidence.confirmed === true ? allow : deny('unconfirmed')
    if (!readyOperations.has(operation)) return deny('unsupported')
    if (!evidence) return deny('unverified')
    if (evidence.status === 'missing') return deny('missing')
    if (evidence.status !== 'ready' || evidence.system !== system || evidence.buildId !== desc.defaultBuildId)
      return deny('incompatible')
    return allow
  }

  function resolve(system) {
    if (typeof system !== 'string' || !systemToken.test(system))
      throw Object.assign(Error('Invalid system ID.'), {code: 'EUNSUPPORTED'})
    const desc = byId.get(system)
    if (desc?.status !== 'enabled')
      throw Object.assign(Error('Unsupported system: ' + system), {code: 'EUNSUPPORTED', system})
    return desc
  }

  // Reading a known layout does not grant execution or write permission.
  function saveProfile(system, build) {
    const desc = byId.get(system)
    const rules = desc?.profile?.save
    if (!rules || desc.status === 'planned')
      throw Object.assign(Error('Invalid save system'), {code: 'EUNSUPPORTED'})
    if (!desc.acceptsBuild(build) || !rules.accepts(build))
      throw Object.assign(Error('Invalid save build'), {code: 'EINCOMPATIBLE'})
    return rules
  }

  function candidates(suffix) {
    if (typeof suffix !== 'string' || !/^\.[a-z0-9]{1,10}$/i.test(suffix)) return []
    const ext = suffix.toLowerCase()
    return profiles.filter(profile => profile.extensions.includes(ext))
  }

  function forExtension(input) {
    if (typeof input !== 'string' || !input || input.includes('\0') || !input.isWellFormed())
      return null
    const matches = candidates(/^\.[a-z0-9]{1,10}$/i.test(input) ? input : extname(input))
    return matches.length === 1 ? resolve(matches[0].id) : null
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
    systems: profiles,
    descriptors: Object.freeze(list),
    ids: Object.freeze(enabled.map(d => d.system)),
    has: system => byId.get(system)?.status === 'enabled',
    lineup: () => lineup,
    candidates,
    authorize,
    saveProfile,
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
  builds: [expectedBuild]
})

// Keep launch identities distinct from the earlier save and regression reader.
const playerGba = systemDescriptor({profile: gba, factory: 'mgba-gba-candidate',
  bridge: 'bridge.dylib', builds: [candidateBuild]})

function playerHandheld(profile) {
  return systemDescriptor({profile, factory: 'mgba-gb', bridge: 'gb-bridge.dylib',
    builds: [gbBuild]})
}

export const v2Registry = createRegistry(process.platform === 'darwin'
  ? [playerGba, playerHandheld(gbc), playerHandheld(gb)]
  : [playerGba])
export const registry = createRegistry([gbaDescriptor])
// Only the two local GBA builds have source pins instead of a binary pin.
// An injected registry can describe a system but cannot authorize its code.
export function bridgeRecord(descriptor) {
  const legacy = descriptor === gbaDescriptor
  const systems = legacy ? registry : v2Registry
  const {system, defaultBuild, bridge, factory} = descriptor
  const mac = process.platform === 'darwin' && process.arch === 'arm64'
  const linux = process.platform === 'linux' && process.arch === 'x64'
  if (!systems.authorize(system, 'probe').allowed || systems.resolve(system) !== descriptor ||
      !(mac || (linux && descriptor === playerGba)) || defaultBuild.abi !== (legacy ? 3 : 4))
    throw Error('Unsupported native bridge.')
  if (legacy || descriptor === playerGba) {
    if (bridge !== 'bridge.dylib' || factory !== (legacy ? 'mgba-gba' : 'mgba-gba-candidate'))
      throw Error('Unexpected GBA binding.')
    return {legacy}
  }
  if (factory !== 'mgba-gb' || bridge !== 'gb-bridge.dylib' ||
      descriptor.defaultBuildId !== fingerprintId(gbBuild)) throw Error('Unsupported optional bridge.')
  hash(gbBridgeHash)
  return {legacy, pin:gbBridgeHash}
}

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
