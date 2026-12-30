import {readFileSync} from 'node:fs'
import {extname} from 'node:path'
import {boundaryIdentity, checkBoundary, checkBuildId, checksum, checkSystem, fields,
  fingerprintId, hash} from '../contracts/records.mjs'
import {windowsAudioBuild} from './audio-compat.mjs'
import {candidateBuild, coreSettings, gbBuild, windowsGba} from './mgba/compat.mjs'
import {nes, nesBuild, fceumm, windowsFceumm, windowsNes, windowsNesInputs} from './nes.mjs'
import {gb, gbc} from './gb-profile.mjs'
import {checkLabel, gba, isSystemProfile} from './profile.mjs'

// Static profile imports required by every read-only trial.
export const profileModules = Object.freeze(['profile','gb-profile','nes','identity','audio-compat','mgba/compat'])

const bridgeBasename = /^[a-z0-9][a-z0-9-]{0,63}\.dylib$/
const systemToken = /^[a-z][a-z0-9-]{0,31}$/
const descriptorKeys = new Set(['system', 'label', 'order', 'status', 'profile', 'model', 'factory',
  'bridge', 'libretro', 'builds', 'clockFormat', 'memorySizes'])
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

function libretroRecord(record, bridge, build) {
  fields(record,['platform','arch','hostDigest','core','coreDigest','library','version','options'])
  const {platform,arch,hostDigest,core,coreDigest,library,version} = record
  hash(hostDigest)
  hash(coreDigest)
  const windows = record === privateNes?.libretro
  if (!windows) checkBridgeName(core)
  checkLabel(library)
  requireDescriptor(typeof version === 'string' && /^[ -~]{1,128}$/.test(version),'core version')
  const pair = windows ? platform === 'win32' && arch === 'x64' &&
    bridge === windowsImages.nes[0] && core === windowsImages.nes[1] :
    platform === 'darwin' && arch === 'arm64' && bridge === 'libretro-host.dylib'
  requireDescriptor(pair && build.abi === 1 && bridge !== core && hostDigest !== coreDigest,'libretro images')
  checkPlain(record.options,'Invalid core options')
  const options = Object.freeze({...record.options})
  const entries = Object.entries(options)
  requireDescriptor(entries.length <= 64 && entries.every(([key,value]) =>
    /^[a-zA-Z0-9_-]{1,64}$/.test(key) && typeof value === 'string' && /^[a-zA-Z0-9_ .+-]{1,128}$/.test(value)) &&
    build.options === checksum(JSON.stringify(options)),'libretro options')
  return Object.freeze({platform,arch,hostDigest,core,coreDigest,library,version,options})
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
    if (bridge !== null && spec !== privateGba && spec !== privateNes) checkBridgeName(bridge)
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
  const paired = factory === 'libretro'
  requireDescriptor(paired ? frozenBuilds.length === 1 : spec.libretro === undefined,'libretro registration')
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
    ...(paired && {libretro:libretroRecord(spec.libretro,bridge,frozenBuilds[0])}),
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
  const pairedBuilds = new Set()
  for (const entry of entries) {
    const desc = validDescriptors.has(entry) ? entry : systemDescriptor(entry)
    if (byId.has(desc.system)) throw TypeError('Duplicate system in registry: ' + desc.system)
    byId.set(desc.system, desc)
    if (desc.status !== 'enabled') continue
    // The shared host has one pin. Each core has its own image and save identity.
    if (desc.libretro) {
      const prior = bridges.get(desc.bridge)
      if ((prior && prior.libretro?.hostDigest !== desc.libretro.hostDigest) ||
          bridges.has(desc.libretro.core) || pairedBuilds.has(desc.defaultBuildId))
        throw TypeError('Conflicting build registration for ' + desc.system)
      bridges.set(desc.bridge,desc)
      bridges.set(desc.libretro.core,desc)
      pairedBuilds.add(desc.defaultBuildId)
      continue
    }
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

// This pin is filled only in the private build's copy, after staging succeeds.
// No process accepts a registration path or digest from its caller or the library.
const windowsPin = null
export const windowsImages = Object.freeze({
  gba:Object.freeze(['bridge.dll']), nes:Object.freeze(['libretro-host.dll','fceumm.dll'])
})

// The compatibility record must be available to a compiler before any DLL exists.
export function windowsBuild(common, system, source) {
  const {target,tools} = common
  requireDescriptor(common.common === 'verified' && target === 'win32-x64' &&
    Object.hasOwn(windowsImages,system) && source[system] === 'verified','Windows target')
  const gbaCore = system === 'gba'
  const {adapter,revision,abi,serialization} = gbaCore ? candidateBuild : nesBuild
  fields(source, [system,'revision','sha256','patches','options',...(gbaCore ? ['bridge','frame','cmake'] : ['host','header'])])
  if (gbaCore) {
    fields(source.patches,['battery','restore'])
    fields(source.cmake,['version','sha256'])
  }
  hash(source.sha256)
  for (const pin of gbaCore ? [source.bridge,source.frame,source.cmake.sha256] : [source.host,source.header]) hash(pin)
  requireDescriptor(source.revision === revision &&
    JSON.stringify(source.options) === JSON.stringify(gbaCore ? coreSettings : fceumm.options) &&
    (gbaCore ? source.patches.restore === candidateBuild.patch && source.patches.battery === coreSettings.batteryPatch
      : Array.isArray(source.patches) && !source.patches.length), 'Windows core inputs')
  const inputs = checksum(JSON.stringify({target,tools,source,...(!gbaCore && {recipe:windowsNesInputs})}))
  return Object.freeze({adapter,revision,abi,serialization,
    patch:gbaCore ? candidateBuild.patch : inputs, options:gbaCore ? inputs : nesBuild.options})
}

export const imageReaderInputs = 'ce2a0d1b63aafc28fdb84a0fc0c18c9d1401878d02a2443490ba38a7dab607b4'
export const fileServiceInputs = 'a4ac4f22b602719b30e9f109a05382b734f45cb7907cbdbe5978b3fe33f764a6'
export const gamepadInputs = 'eb796c2b6149cf9927b295c1beb749557c1eda3fe58352da623b10f8abd78b48'
export const restrictionInputs = 'a6ab63b9c72d67297a15c5b2ed651fe19ef91237fecf9aaa3560ec27a276e1c2'

function registrationFor(bytes, pin, target) {
  requireDescriptor(checksum(bytes) === pin, 'Windows registration digest')
  const registration = JSON.parse(bytes, (key,value) => Object.freeze(value))
  // Input-only stages contain no verifier or file service.
  const keys = ['common','cores','inventory','verifier']
  if (registration.verifier !== null) {
    keys.push('files')
    if (Object.hasOwn(registration,'restriction')) keys.push('restriction')
    if (Object.hasOwn(registration,'audio')) keys.push('audio')
    if (Object.hasOwn(registration,'gamepad')) keys.push('gamepad')
  }
  fields(registration,keys)
  if (registration.verifier !== null) {
    const {verifier,files} = registration
    fields(verifier,['abi','inputs','digest'])
    requireDescriptor(verifier.abi === 1 && verifier.inputs === imageReaderInputs,'Windows image verifier')
    hash(verifier.digest)
    fields(files,['abi','inputs','digest'])
    requireDescriptor(files.abi === 1 && files.inputs === fileServiceInputs &&
      files.digest !== verifier.digest,'Windows file service')
    hash(files.digest)
    if (Object.hasOwn(registration,'gamepad')) {
      const {gamepad} = registration
      fields(gamepad,['abi','inputs','digest'])
      hash(gamepad.digest)
      requireDescriptor(gamepad.abi === 1 && gamepad.inputs === gamepadInputs &&
        ![verifier.digest,files.digest,registration.audio?.digest,registration.restriction?.digest,
          registration.common.dll,registration.common.tools.node.sha256].includes(gamepad.digest),'Windows gamepad')
    }
    if (Object.hasOwn(registration,'restriction')) {
      const {restriction} = registration
      fields(restriction,['abi','inputs','digest'])
      hash(restriction.digest)
      requireDescriptor(restriction.abi === 1 && restriction.inputs === restrictionInputs &&
        ![verifier.digest,files.digest,registration.audio?.digest,registration.common.dll,
          registration.common.tools.node.sha256].includes(restriction.digest),'Windows restriction')
    }
    if (Object.hasOwn(registration,'audio')) {
      const {audio} = registration
      fields(audio,['abi','inputs','digest','probe'])
      hash(audio.digest)
      requireDescriptor(audio.abi === windowsAudioBuild.abi && audio.inputs === windowsAudioBuild.inputs &&
        audio.probe === 'sound_endpoint' &&
        ![verifier.digest,files.digest,registration.common.dll,registration.common.tools.node.sha256].includes(audio.digest),
        'Windows audio')
    }
  }
  hash(registration.inventory)
  const {common,cores} = registration
  fields(common,['common','target','windows','ntfs','terminal','recipe','tools','lock','ffi','opentui','dll'])
  fields(common.tools,['node','npm','gcc','ar','ld','mingw32-make'])
  for (const tool of Object.values(common.tools)) {
    fields(tool,['version','sha256'])
    hash(tool.sha256)
  }
  for (const pin of [common.recipe,common.lock,common.dll]) hash(pin)
  requireDescriptor(target === 'win32-x64' && common.target === target && common.common === 'verified' &&
    common.ntfs === true && common.ffi === true && common.opentui === '0.9.19',
    'Windows target')
  checkAllowedKeys(cores,new Set(Object.keys(windowsImages)),'Invalid Windows core')
  for (const [system,record] of Object.entries(cores)) {
    fields(record,['source','build','images'])
    const expected = windowsBuild(common,system,record.source)
    requireDescriptor(fingerprintId(record.build) === fingerprintId(expected),'Windows compatibility')
    if (record.images === null) continue
    fields(record.images,windowsImages[system])
    const digests = Object.values(record.images)
    digests.forEach(hash)
    requireDescriptor(new Set(digests).size === digests.length && !digests.includes(registration.audio?.digest) &&
      !digests.includes(registration.restriction?.digest) && !digests.includes(registration.gamepad?.digest),'Windows images')
  }
  return registration
}

export function checkWindowsRegistration(bytes, pin, target) {
  return registrationFor(bytes,pin,target).cores
}

const installed = windowsPin === null ? null : registrationFor(
  readFileSync(new URL('../../registration.json',import.meta.url)), windowsPin, process.platform + '-' + process.arch)
export const windowsCores = installed?.cores ?? null
export const windowsAudio = installed?.audio ?? null
export const windowsView = installed?.verifier ? Object.freeze({
  verifier:installed.verifier, files:installed.files, restriction:installed.restriction, gamepad:installed.gamepad,
  opentui:installed.common.dll, node:installed.common.tools.node.sha256
}) : null

// Only this module's own sealed registration may supply a DLL descriptor.
// A matching name or a caller-provided copy of this object is insufficient.
const privateGba = windowsView?.restriction && windowsCores.gba?.images &&
  fingerprintId(windowsCores.gba.build) === windowsGba
  ? {profile:gba, factory:'mgba-gba-candidate', bridge:windowsImages.gba[0], builds:[windowsCores.gba.build]}
  : null

// WIN02 tools and source plus the inspected Windows recipe. The two image
// digests come from the sealed stage, independently of this compatibility ID.
const nesFingerprint = '5eee9acf9219a201234a40d374656d4362a6a65dbf83463069fa197024964bf8'
const nesEntry = windowsCores?.nes
const privateNes = windowsView?.restriction && nesEntry?.images && fingerprintId(nesEntry.build) === nesFingerprint
  ? {profile:windowsNes(nesEntry.build),order:1,factory:'libretro',bridge:windowsImages.nes[0],
    builds:[nesEntry.build],libretro:windowsFceumm(nesEntry.images)}
  : null

function stagedDescriptor(profile, order) {
  if (profile === gba && privateGba) return systemDescriptor(privateGba)
  if (profile === nes && privateNes) return systemDescriptor(privateNes)
  const entry = windowsCores[profile.id]
  return systemDescriptor({profile:profile === nes ? windowsNes() : profile,order,status:'disabled',
    builds:entry ? [entry.build] : []})
}

export const gbaDescriptor = windowsCores ? stagedDescriptor(gba,0) : systemDescriptor({profile:gba,
  factory:'mgba-gba-candidate', bridge:'bridge.dylib', builds:[candidateBuild]})

// The private Mac trial copy adds this descriptor to its local registry.
export const nesTrial = windowsCores ? stagedDescriptor(nes,1) : systemDescriptor({profile:nes, order:1,
  factory:'libretro', bridge:'libretro-host.dylib', builds:[nesBuild], libretro:fceumm})

export const registry = createRegistry([gbaDescriptor, ...(windowsCores ? [nesTrial] : []),
  ...[gbc,gb].map(profile => ({profile,status:'retired',builds:[gbBuild]}))])
export {registry as v2Registry}

// Only a descriptor from this installation can authorize a native load.
export function bridgeRecord(descriptor) {
  if (process.platform === 'win32') {
    const system = descriptor?.system
    const record = windowsCores?.[system]
    if (windowsView?.restriction && record?.images && registry.has(system) && registry.resolve(system) === descriptor &&
        registry.authorize(system,'probe').allowed && descriptor.defaultBuildId === fingerprintId(record.build) &&
        descriptor.bridge === windowsImages[system][0] && descriptor.libretro?.core === windowsImages[system][1])
      return descriptor
    throw Error('Unsupported native bridge.')
  }
  if (descriptor?.libretro && registry.has(descriptor.system) && registry.resolve(descriptor.system) === descriptor &&
      registry.authorize(descriptor.system,'probe').allowed && descriptor.libretro.platform === process.platform &&
      descriptor.libretro.arch === process.arch) return descriptor
  const mac = process.platform === 'darwin' && process.arch === 'arm64'
  const linux = process.platform === 'linux' && process.arch === 'x64'
  if (!(mac || linux) || descriptor !== gbaDescriptor || !registry.authorize(descriptor.system,'probe').allowed ||
      descriptor.defaultBuild.abi !== 4 || descriptor.bridge !== 'bridge.dylib' ||
      descriptor.factory !== 'mgba-gba-candidate') throw Error('Unsupported native bridge.')
  return descriptor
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
