import {createHash} from 'node:crypto'

export const limits = Object.freeze({
  index: 256 * 1024, manifest: 16 * 1024,
  state: 16 << 20, frame: 16 << 20, battery: 1 << 20, clock: 65536
})
export const filenames = Object.freeze({
  state: 'state.bin', frame: 'frame.bin', battery: 'battery.srm', clock: 'clock.bin'
})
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
const workerFields = new Set(['root','game','identity','session','build','route','standby'])

export function checkWorkerFields(input) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      Object.keys(input).some(key => !workerFields.has(key)))
    throw TypeError('Unexpected storage option.')
  checkLaunchRoute(input.route)
}

export function checkRunnerFields(input) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      Object.keys(input).some(key => !runnerFields.has(key)))
    throw TypeError('Unexpected runner option.')
  checkLaunchRoute(input.route)
}

function checkLaunchRoute(route) {
  if (route !== undefined && (!route || Object.getPrototypeOf(route) !== Object.prototype ||
      Object.keys(route).some(key => !routeFields.has(key)) ||
      ['direct','demo','resume'].some(key => route[key] !== undefined && typeof route[key] !== 'boolean') ||
      (route.demo ? route.path !== undefined : typeof route.path !== 'string')))
    throw TypeError('Unexpected launch option.')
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

function validateManifest(m, id) {
  fields(m, ['kind', 'version', 'game', 'id', 'parent', 'frameNumber', 'activeMs', 'capturedAt',
    'width', 'height', 'format', 'cartridge', 'clock', 'build', 'payloads'])
  checkId(m.id)
  expect(m.id === id, 'generation identity')
  if (m.parent !== null) {
    checkId(m.parent)
    expect(m.id !== m.parent, 'parent')
  }
  number(m.frameNumber)
  number(m.activeMs)
  number(m.capturedAt, 0, 8640000000000000)
  number(m.width, 1, 4096)
  number(m.height, 1, 4096)
  expect(m.format === 'xrgb8888-le', 'frame format')
  if (m.game.system === 'gba') expect(m.width === 240 && m.height === 160, 'GBA dimensions')
  fingerprintId(m.build)
  const parts = ['state', 'frame']
  token(m.cartridge)
  if (m.cartridge !== 'none') parts.push('battery')
  expect(['none', 'cartridge-v1'].includes(m.clock), 'clock policy')
  if (m.clock !== 'none') parts.push('clock')
  fields(m.payloads, parts)
  for (const part of parts) {
    const p = m.payloads[part]
    const compressed = p.encoding === 'deflate' && (part === 'state' || part === 'frame')
    fields(p, ['encoding', 'stored', 'decoded', 'hash', ...(compressed ? ['storedHash'] : [])])
    number(p.stored, 1, limits[part])
    number(p.decoded, 1, limits[part])
    if (compressed) {
      expect(p.stored < p.decoded, 'compressed length')
      hash(p.storedHash)
    } else expect(p.encoding === 'raw' && p.stored === p.decoded, 'payload encoding')
    hash(p.hash)
  }
  expect(m.payloads.frame.decoded === m.width * m.height * 4, 'frame length')
  if (m.game.system === 'gba') {
    const sizes = {none: [0], undetected: [131072], sram: [32768], flash: [65536, 131072], eeprom: [512, 8192]}
    expect(Object.hasOwn(sizes, m.cartridge) &&
      sizes[m.cartridge].includes(m.payloads.battery?.decoded ?? 0), 'GBA cartridge')
  }
}

// A manifest crosses the process boundary. Index structure stays with storage.
// Both use the same length, identity and canonical-byte checks.
export function recordCodec(kind, validate) {
  function check(value, game, id) {
    expect(value?.version === 1 && value.kind === kind, 'version or kind')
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
