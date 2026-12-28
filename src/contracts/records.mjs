import {createHash} from 'node:crypto'

export const limits = Object.freeze({
  index: 256 * 1024, manifest: 16 * 1024,
  state: 16 << 20, frame: 16 << 20, battery: 1 << 20, clock: 65536
})
export const filenames = Object.freeze({
  state: 'state.bin', frame: 'frame.bin', battery: 'battery.srm', clock: 'clock.bin'
})
// Pure save metadata is shared by the registry, offline readers and native
// adapter. The v11 serializer adds an extension header only for nonempty RAM.
const memorySizes = Object.freeze({
  none: Object.freeze([0]), undetected: Object.freeze([131072]),
  sram: Object.freeze([32768]), flash: Object.freeze([65536, 131072]),
  eeprom: Object.freeze([512, 8192])
})
const width = 240, height = 160, stateBase = 0x61000
const battery = Math.max(...Object.values(memorySizes).flat())
const stateBytes = size => stateBase + (size ? 48 : 32) + size + 16
export const gbaSave = Object.freeze({
  system: 'gba', width, height, stateBase, stateBytes, memorySizes, clockFormat: 'cartridge-v1',
  maxima: Object.freeze({state: stateBytes(battery), frame: width * height * 4, battery, clock: 20})
})

export const gbClockBytes = 26
export const gbClockFormat = 'mbc3-v1'

// Only battery-backed banks are eligible for a cold boot. Volatile banks
// belong to the running machine and follow its fixed GB v3 image.
const mbc3Sizes = Object.freeze([8192, 32768, 65536])
const gbMemorySizes = Object.freeze({
  none: Object.freeze([0]), mbc1: Object.freeze([8192, 32768]),
  mbc3: mbc3Sizes, 'mbc3-rtc': mbc3Sizes, 'mbc3-rtc-only': Object.freeze([0]),
  mbc5: Object.freeze([8192, 32768, 65536, 131072])
})
function handheldSave(system) {
  const stateBase = 0x11800, battery = Math.max(...gbMemorySizes.mbc5)
  return Object.freeze({
    system, width: 160, height: 144, stateBase, stateBytes: () => stateBase,
    clockFormat: gbClockFormat, memorySizes: gbMemorySizes,
    maxima: Object.freeze({state: stateBase + battery, frame: 160 * 144 * 4, battery, clock: gbClockBytes})
  })
}
const gbSave = handheldSave('gb'), gbcSave = handheldSave('gbc')

// Legacy writers have no selected GB build. Keep their GBA-only boundary.
export function saveProfile(system, build) {
  if (build?.adapter === 'mgba-gb') {
    if (build.serialization === 3 && system === 'gb') return gbSave
    if (build.serialization === 3 && system === 'gbc') return gbcSave
  } else if (system === gbaSave.system) return gbaSave
  throw Object.assign(Error('Invalid save system'), {code: 'EUNSUPPORTED'})
}

export const checksum = bytes => createHash('sha256').update(bytes).digest('hex')

export function expect(valid, field) {
  if (!valid) throw Error('Invalid save ' + field)
}

export function fields(value, keys) {
  expect(value && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), 'fields')
}

export function number(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  expect(Number.isSafeInteger(value) && value >= min && value <= max, 'number')
}

export function text(value, max, min = 1) {
  expect(typeof value === 'string' && value.length >= min && Buffer.byteLength(value) <= max &&
    value.isWellFormed() && !/[\p{Cc}\p{Bidi_Control}]/u.test(value), 'text')
}

function token(value) {
  expect(typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value), 'system or adapter')
}

export function hash(value) {
  expect(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), 'checksum')
}

export function checkId(value) {
  expect(typeof value === 'string' && /^[a-f0-9]{32}$/.test(value), 'generation ID')
}

export function checkGame(game, expected = game) {
  fields(game, ['system', 'digest'])
  token(game.system)
  hash(game.digest)
  if (game.system !== expected.system || game.digest !== expected.digest)
    throw Object.assign(Error('Invalid save game identity'), {code: 'EIDENTITY'})
}

// The manifest hash binds a reference to the captured bytes. A generation
// never supplies a pathname, including for its parent or recovery copies.
export function checkRef(ref) {
  fields(ref, ['id', 'hash'])
  checkId(ref.id)
  hash(ref.hash)
}

const runnerFields = new Set(['root', 'rom', 'route', 'resumePaused', 'standby', 'audioSink',
  'preferences', 'measure', 'speedMode', 'system', 'identity', 'purpose', 'origin', 'scripted'])

const routeFields = new Set(['direct', 'demo', 'resume', 'path', 'choice', 'flags'])
const v2RouteFields = new Set([...routeFields, 'launchSlot', 'expectedPosition', 'archive'])
const workerFields = new Set(['root','game','identity','session','build','route','standby'])

export function checkWorkerFields(input, v2 = false) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      Object.keys(input).some(key => !workerFields.has(key)))
    throw TypeError('Unexpected storage option.')
  checkLaunchRoute(input.route,v2)
}

export function checkRunnerFields(input, v2 = false) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      Object.keys(input).some(key => !runnerFields.has(key)))
    throw TypeError('Unexpected runner option.')
  checkLaunchRoute(input.route,v2)
}

function checkLaunchRoute(route, v2) {
  const allowed = v2 ? v2RouteFields : routeFields
  if (route !== undefined && (!route || Object.getPrototypeOf(route) !== Object.prototype ||
      Object.keys(route).some(key => !allowed.has(key)) ||
      ['direct','demo','resume'].some(key => route[key] !== undefined && typeof route[key] !== 'boolean') ||
      (route.demo ? route.path !== undefined : typeof route.path !== 'string')))
    throw TypeError('Unexpected launch option.')
  if (route && Object.hasOwn(route,'archive')) {
    const source = route.archive
    fields(source,['path','index','stamp'])
    number(source.index,0,255)
    hash(source.stamp)
    if (!route.direct || route.demo || route.resume || typeof source.path !== 'string' ||
        !source.path.startsWith('/') || !source.path.isWellFormed() || source.path.includes('\0') ||
        !/\.zip$/i.test(source.path)) throw TypeError('Invalid archive launch.')
  }
  if (route && Object.hasOwn(route,'expectedPosition')) {
    const selection = route.expectedPosition
    fields(selection,['revision','ref'])
    number(selection.revision,1)
    checkRef(selection.ref)
    if (!route.resume || route.demo || route.direct) throw TypeError('Invalid automatic resume.')
  }
  if (route && Object.hasOwn(route,'launchSlot')) {
    const selection = route.launchSlot
    fields(selection,['key','slot','expectedRevision','confirmed'])
    number(selection.slot,1,4)
    number(selection.expectedRevision,1)
    if (route.demo || route.direct || route.resume || selection.confirmed !== 'load' ||
        typeof selection.key !== 'string' || !/^[a-z][a-z0-9-]{0,31}[/][a-f0-9]{64}$/.test(selection.key))
      throw TypeError('Invalid slot launch.')
  }
}

export function checkSystem(value) {
  token(value)
  return value
}

export function checkBuildId(value) {
  hash(value)
  return value
}

// Carry {system, digest, buildId} across process boundaries. Both ends
// reject unexpected fields such as bridge paths or module specifiers.
export function boundaryIdentity(game, build) {
  checkGame(game)
  const buildId = typeof build === 'string' ? checkBuildId(build) : fingerprintId(build)
  return Object.freeze({system: game.system, digest: game.digest, buildId})
}

export function checkBoundary(value, expected = value) {
  fields(value, ['system', 'digest', 'buildId'])
  token(value.system)
  hash(value.digest)
  hash(value.buildId)
  if (expected !== value) {
    fields(expected, ['system', 'digest', 'buildId'])
    token(expected.system)
    hash(expected.digest)
    hash(expected.buildId)
    if (value.system !== expected.system || value.digest !== expected.digest)
      throw Object.assign(Error('Mismatched game identity'), {code: 'EIDENTITY'})
    if (value.buildId !== expected.buildId)
      throw Object.assign(Error('Mismatched native build identity'), {code: 'EINCOMPATIBLE'})
  }
  return Object.freeze({system: value.system, digest: value.digest, buildId: value.buildId})
}

export function fingerprintId(build) {
  const keys = ['adapter', 'revision', 'patch', 'abi', 'serialization', 'options']
  fields(build, keys)
  token(build.adapter)
  text(build.revision, 128)
  hash(build.patch)
  number(build.abi, 1)
  number(build.serialization, 1)
  hash(build.options)
  return checksum(JSON.stringify(keys.map(key => build[key])))
}

// Keep the storage envelope independent of any one adapter. This check
// applies even to a compressed input whose declared output looks plausible.
export function checkPayloadSize(part, stored, decoded) {
  expect(Object.hasOwn(filenames, part), 'payload name')
  number(stored, 1, limits[part])
  number(decoded, 1, limits[part])
}

function payloadLayout(system, {build, width, height, format, cartridge, clock, payloads}, size) {
  const profile = saveProfile(system, build)
  expect(width === profile.width && height === profile.height, 'dimensions')
  expect(format === 'xrgb8888-le', 'frame format')
  expect(clock === 'none' || clock === profile.clockFormat, 'clock policy')
  token(cartridge)
  const timer = cartridge === 'mbc3-rtc' || cartridge === 'mbc3-rtc-only'
  if (profile.memorySizes === gbMemorySizes) expect(timer === (clock !== 'none'), 'clock policy')
  const volatile = profile.memorySizes === gbMemorySizes && !timer && !size && cartridge !== 'none'
    ? (payloads?.state?.byteLength ?? payloads?.state?.decoded) - profile.stateBase : 0
  expect(Object.hasOwn(profile.memorySizes, cartridge) &&
    profile.memorySizes[cartridge].includes(size || volatile), 'cartridge')
  const lengths = {state: profile.stateBytes(size) + volatile, frame: profile.maxima.frame}
  if (size) lengths.battery = size
  if (clock !== 'none') lengths.clock = profile.maxima.clock
  fields(payloads, Object.keys(lengths))
  return lengths
}

// Validate every view before copying, hashing or compressing the first.
// A capture without an identity needs the game supplied by its lock owner.
export function checkCapture(snapshot, game = snapshot.game) {
  checkGame(game)
  if (Object.hasOwn(snapshot, 'game')) checkGame(snapshot.game, game)
  const {payloads} = snapshot
  const lengths = payloadLayout(game.system, snapshot, payloads?.battery?.byteLength ?? 0)
  const checked = {}
  for (const [part, length] of Object.entries(lengths)) {
    const bytes = payloads[part]
    expect(bytes instanceof Uint8Array && !(bytes.buffer instanceof SharedArrayBuffer), 'capture payload')
    checkPayloadSize(part, bytes.byteLength, bytes.byteLength)
    expect(bytes.byteLength === length && bytes.length === length, part + ' length')
    checked[part] = bytes
  }
  return checked
}

const momentFields = ['frameNumber', 'activeMs', 'capturedAt', 'width', 'height', 'format',
  'cartridge', 'clock', 'build', 'payloads']

function checkMoment(m) {
  number(m.frameNumber)
  number(m.activeMs)
  number(m.capturedAt, 0, 8640000000000000)
  fingerprintId(m.build)
}

// Reject extra data in the metadata before structured cloning it.
export function checkGenerationCapture(snapshot, game) {
  fields(snapshot, Object.hasOwn(snapshot, 'game') ? [...momentFields, 'game'] : momentFields)
  checkMoment(snapshot)
  return checkCapture(snapshot, game)
}

function checkPart(part, p, expected) {
  const compressed = p.encoding === 'deflate' && (part === 'state' || part === 'frame')
  fields(p, ['encoding', 'stored', 'decoded', 'hash', ...(compressed ? ['storedHash'] : [])])
  checkPayloadSize(part, p.stored, p.decoded)
  expect(p.decoded === expected, part + ' length')
  if (compressed) {
    expect(p.stored < p.decoded, 'compressed length')
    hash(p.storedHash)
  } else expect(p.encoding === 'raw' && p.stored === p.decoded, 'payload encoding')
  hash(p.hash)
  return p
}

function manifestLayout(m) {
  return payloadLayout(m.game.system, m, m.payloads?.battery?.decoded ?? 0)
}

// Partial reads (salvage, replay and export) need the same bounds even
// when the other generation files are missing.
export function manifestPart(m, part) {
  const lengths = manifestLayout(m)
  expect(Object.hasOwn(lengths, part), 'payload name')
  return checkPart(part, m.payloads[part], lengths[part])
}

function validateManifest(m, id) {
  fields(m, ['kind', 'version', 'game', 'id', 'parent', ...momentFields])
  checkId(m.id)
  expect(m.id === id, 'generation identity')
  if (m.parent !== null) {
    checkId(m.parent)
    expect(m.id !== m.parent, 'parent')
  }
  checkMoment(m)
  for (const [part, length] of Object.entries(manifestLayout(m)))
    checkPart(part, m.payloads[part], length)
}

// A manifest crosses the process boundary. Index structure stays with storage.
// Both use the same length, identity and canonical-byte checks.
export function recordCodec(kind, validate, version = 1) {
  expect(version === 1 || (kind === 'index' && version === 2), 'record version')
  function check(value, game, id) {
    expect(value?.version === version && value.kind === kind, 'version or kind')
    checkGame(value.game, game)
    validate(value, id)
  }

  function encode(value) {
    check(value, value.game, value.id)
    const bytes = Buffer.from(JSON.stringify({record: value, checksum: checksum(JSON.stringify(value))}))
    expect(bytes.length <= limits[kind], 'record size')
    return bytes
  }

  function decode(bytes, game, id) {
    expect(Buffer.isBuffer(bytes) && bytes.length <= limits[kind], 'record size')
    checkGame(game)
    const envelope = JSON.parse(bytes.toString('utf8'))
    fields(envelope, ['record', 'checksum'])
    check(envelope.record, game, id)
    // Re-encoding also rejects duplicate keys and malformed UTF-8.
    expect(encode(envelope.record).equals(bytes), 'checksum or encoding')
    return envelope.record
  }

  return Object.freeze({encode, decode})
}

export const manifestCodec = recordCodec('manifest', validateManifest)
