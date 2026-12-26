import {createHash} from 'node:crypto'
import {isAbsolute, join} from 'node:path'
import {checkPrivateDirectory, readPrivate} from '../files.mjs'

export const limits = Object.freeze({
  index: 256 * 1024, manifest: 16 * 1024,
  state: 16 << 20, frame: 16 << 20, battery: 1 << 20, clock: 65536
})
export const filenames = Object.freeze({
  state: 'state.bin', frame: 'frame.bin', battery: 'battery.srm', clock: 'clock.bin'
})
export const checksum = bytes => createHash('sha256').update(bytes).digest('hex')

function expect(valid, field) {
  if (!valid) throw Error('Invalid save ' + field)
}

function fields(value, keys) {
  expect(value && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), 'fields')
}

function number(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  expect(Number.isSafeInteger(value) && value >= min && value <= max, 'number')
}

function text(value, max, min = 1) {
  expect(typeof value === 'string' && value.length >= min && Buffer.byteLength(value) <= max &&
    value.isWellFormed() && !/[\p{Cc}\p{Bidi_Control}]/u.test(value), 'text')
}

function token(value) {
  expect(typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value), 'system or adapter')
}

function hash(value) {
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

export function emptyIndex(game) {
  checkGame(game)
  return {kind: 'index', version: 1, game: {...game}, revision: 0, activity: null,
    histories: [], slots: [null, null, null], undo: null, pins: [], migration: null}
}

function validateIndex(index) {
  fields(index, ['kind', 'version', 'game', 'revision', 'activity', 'histories', 'slots',
    'undo', 'pins', 'migration'])
  number(index.revision)
  const {activity, migration} = index
  if (activity !== null) {
    fields(activity, ['order', 'path', 'playedAt'])
    number(activity.order, 1)
    number(activity.playedAt, 0, 8640000000000000)
    // External ROM location only. Never use this as a storage reference.
    text(activity.path, 4096)
    expect(isAbsolute(activity.path), 'game location')
  }
  const seen = new Map()
  function visit(ref) {
    checkRef(ref)
    expect(!seen.has(ref.id) || seen.get(ref.id) === ref.hash, 'conflicting references')
    seen.set(ref.id, ref.hash)
  }
  expect(Array.isArray(index.histories) && index.histories.length <= 64, 'histories')
  const builds = new Set()
  for (const entry of index.histories) {
    fields(entry, ['fingerprint', 'current', 'previous'])
    hash(entry.fingerprint)
    expect(!builds.has(entry.fingerprint), 'duplicate history')
    builds.add(entry.fingerprint)
    visit(entry.current)
    if (entry.previous !== null) {
      visit(entry.previous)
      expect(entry.previous.id !== entry.current.id, 'previous checkpoint')
    }
  }
  expect(Array.isArray(index.slots) && index.slots.length === 3, 'slots')
  for (const slot of index.slots) {
    if (slot === null) continue
    fields(slot, ['name', 'locked', 'ref'])
    text(slot.name, 128, 0)
    expect(typeof slot.locked === 'boolean', 'slot lock')
    visit(slot.ref)
  }
  if (index.undo !== null) visit(index.undo)
  expect(Array.isArray(index.pins) && index.pins.length <= 128, 'recovery copies')
  for (const pin of index.pins) visit(pin)
  if (migration !== null) {
    fields(migration, ['digest', 'checkpoint', 'battery', 'phase', 'revision', 'ref'])
    expect(migration.digest === index.game.digest, 'migration identity')
    expect(migration.checkpoint !== null || migration.battery !== null, 'migration evidence')
    if (migration.checkpoint !== null) hash(migration.checkpoint)
    if (migration.battery !== null) hash(migration.battery)
    expect(['staged', 'converted', 'verified'].includes(migration.phase), 'migration phase')
    number(migration.revision, 1, index.revision)
    visit(migration.ref)
  }
  if (!index.revision) expect(!seen.size && activity === null, 'initial index')
}

function validate(value, kind, game, id) {
  expect(value?.version === 1 && value.kind === kind, 'version or kind')
  checkGame(value.game, game)
  if (kind === 'manifest') validateManifest(value, id)
  else if (kind === 'index') validateIndex(value)
  else throw Error('Unknown save kind')
}

export function encodeRecord(value) {
  validate(value, value.kind, value.game, value.id)
  const data = JSON.stringify(value)
  const bytes = Buffer.from(JSON.stringify({record: value, checksum: checksum(data)}))
  expect(bytes.length <= limits[value.kind], 'record size')
  return bytes
}

export function decodeRecord(bytes, kind, game, id) {
  expect(['index', 'manifest'].includes(kind) && Buffer.isBuffer(bytes) &&
    bytes.length <= limits[kind], 'record size')
  checkGame(game)
  const envelope = JSON.parse(bytes.toString('utf8'))
  fields(envelope, ['record', 'checksum'])
  validate(envelope.record, kind, game, id)
  // Re-encoding also rejects duplicate keys and malformed UTF-8.
  expect(encodeRecord(envelope.record).equals(bytes), 'checksum or encoding')
  return envelope.record
}

export function readGenerationPart(dir, id, part) {
  checkId(id)
  expect(part === 'manifest' || Object.hasOwn(filenames, part), 'payload name')
  const folder = join(dir, 'generations', id)
  for (const path of [dir, join(dir, 'generations'), folder]) checkPrivateDirectory(path)
  const file = part === 'manifest' ? 'manifest.json' : filenames[part]
  return readPrivate(join(folder, file), limits[part])
}
