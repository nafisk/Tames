import {basename, dirname, extname, isAbsolute, normalize, parse, sep} from 'node:path'
import {parseWindowsPath} from './paths.mjs'
import {checkGame, checksum} from '../../contracts/records.mjs'
import {v2Registry as defaultRegistry} from '../../systems/registry.mjs'

export const catalogLimit = 16 << 20
const maxTimestamp = 8640000000000000
const maxEntries = 50000
const maxViews = 64
const maxUint32 = 0xffffffff
const maxUint64 = 0xffffffffffffffffn
const windows = process.platform === 'win32'
const v1ViewNames = new Set(['library', 'favorites', 'recent', 'alphabetical'])
export const consoleSorts = Object.freeze(['last-played', 'recently-added', 'alphabetical'])

export const gameKey = game => game.system + '/' + game.digest
export function libraryEntry(game, path, revision) {
  checkGame(game)
  return {game: {...game}, path, title: null, favorite: false, hidden: false,
    visibility: revision, activity: null}
}

export function emptyCatalogV2() {
  return {version: 2, revision: 0, parent: null, nextOrder: 1, cleared: 0, target: null,
    lastPlayableSystem: null, entries: [], views: {}}
}

export function nextOrdinal(catalog) {
  let max = 0
  for (const entry of catalog.entries) {
    if (entry.ordinal > max) max = entry.ordinal
  }
  return max + 1
}

export function libraryEntryV2(game, path, revision, {
  ordinal,
  title = null,
  favorite = false,
  hidden = false,
  addedAt = null,
  importId = null,
  managedCopy = null,
  activity = null,
  legacy
} = {}) {
  checkGame(game)
  const entry = {
    game: {...game},
    path,
    title,
    favorite,
    hidden,
    visibility: revision,
    ordinal,
    addedAt,
    importId,
    managedCopy: managedCopy ? {...managedCopy} : null,
    activity: activity ? {...activity} : null
  }
  if (legacy !== undefined) entry.legacy = {...legacy}
  return entry
}

export function emptyCatalogV1() {
  return {version: 1, revision: 0, parent: null, nextOrder: 1, cleared: 0, target: null,
    entries: [], views: {}}
}

export function requireValid(ok) {
  if (!ok) throw Object.assign(Error('Library needs repair. Keep both copies.'), {code: 'ECATALOG'})
}
const integer = n => Number.isSafeInteger(n) && n >= 0
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const systemToken = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value)
const consoleToken = value => systemToken(value) && !v1ViewNames.has(value)
const operationId = value => typeof value === 'string' &&
  /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.test(value)
const uint64Text = value => typeof value === 'string' &&
  /^(?:0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= maxUint64
const positiveUint64Text = value => typeof value === 'string' &&
  /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= maxUint64
const fields = (item, names) => item && Object.getPrototypeOf(item) === Object.prototype &&
  Object.keys(item).length === names.length && names.every(name => Object.hasOwn(item, name))
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.isWellFormed() &&
  Buffer.byteLength(value) <= max && !value.includes('\0')

function validGame(game) {
  try { checkGame(game); return true }
  catch { return false }
}

function validateLegacyPointer(pointer) {
  const names = ['hash', 'disposition']
  if (pointer && Object.hasOwn(pointer, 'demoDigest')) {
    names.push('demoDigest')
    requireValid(pointer.disposition === 'demo' && digest(pointer.demoDigest))
  }
  requireValid(fields(pointer, names) && digest(pointer.hash) &&
    ['resumed', 'demo', 'superseded'].includes(pointer.disposition))
}

function validateLegacyEntry(entry) {
  const item = entry.legacy
  requireValid(fields(item, ['checkpoint', 'battery', 'status', 'revision']) &&
    (digest(item.checkpoint) || item.checkpoint === null) &&
    (digest(item.battery) || item.battery === null) && (item.checkpoint || item.battery) &&
    entry.game?.system === 'gba' && integer(item.revision) &&
    (item.status === 'locate' ? item.revision === 0 :
      item.status === 'registered' && item.revision > 0 && item.checkpoint !== null))
}

function managedPathShape(filePath, game, registry = defaultRegistry) {
  if (!text(filePath, 16384) || !isAbsolute(filePath)) return false
  if (normalize(filePath) !== filePath || filePath.endsWith(sep)) return false
  const file = basename(filePath)
  const sysDir = dirname(filePath)
  const romsDir = dirname(sysDir)
  const rootDir = dirname(romsDir)
  if (rootDir === parse(filePath).root || rootDir === romsDir) return false
  if (basename(romsDir) !== 'roms' || basename(sysDir) !== game.system) return false
  const ext = extname(file)
  if (!/^\.[a-z0-9]{1,10}$/.test(ext) || file !== game.digest + ext) return false
  const profile = registry?.has(game.system) ? registry.profile(game.system) :
    registry?.descriptors?.find(entry => entry.system === game.system)?.profile
  if (profile && ext !== profile.extension) return false
  return true
}

export function isManagedProofShape(proof) {
  if (windows) return fields(proof,['platform','path','owner','volume','fileId','digest']) &&
    proof.platform === 'win32' && text(proof.path,16384) && /^[A-Z]:\\/.test(proof.path) &&
    parseWindowsPath(proof.path).path === proof.path && !proof.path.endsWith('\\') &&
    typeof proof.owner === 'string' && /^S-1(?:-(?:0|[1-9]\d{0,9})){2,16}$/.test(proof.owner) &&
    proof.owner.split('-').slice(2).every(n => Number(n) <= maxUint32) &&
    uint64Text(proof.volume) && typeof proof.fileId === 'string' &&
    /^[a-f0-9]{32}$/.test(proof.fileId) && proof.fileId !== '0'.repeat(32) && digest(proof.digest)
  return fields(proof, ['path', 'owner', 'device', 'inode', 'digest']) &&
    text(proof.path, 16384) && isAbsolute(proof.path) &&
    integer(proof.owner) && proof.owner <= maxUint32 &&
    uint64Text(proof.device) &&
    positiveUint64Text(proof.inode) &&
    digest(proof.digest)
}

function validate(record) {
  const keys = Object.keys(emptyCatalogV1())
  if (record && Object.hasOwn(record, 'legacyPointer')) {
    keys.push('legacyPointer')
    validateLegacyPointer(record.legacyPointer)
  }
  requireValid(fields(record, keys) && record.version === 1 &&
    integer(record.revision) && record.revision > 0 &&
    (record.revision === 1 ? record.parent === null :
      typeof record.parent === 'string' && /^[0-9a-f]{64}$/.test(record.parent)) &&
    integer(record.nextOrder) && integer(record.cleared) && record.nextOrder > record.cleared &&
    Array.isArray(record.entries) && record.entries.length <= maxEntries)
  const seen = new Map()
  for (const entry of record.entries) {
    const names = ['game', 'path', 'title', 'favorite', 'hidden', 'visibility', 'activity']
    if (entry && Object.hasOwn(entry, 'legacy')) {
      names.push('legacy')
      validateLegacyEntry(entry)
    }
    requireValid(fields(entry, names))
    checkGame(entry.game)
    const key = gameKey(entry.game)
    const path = entry.path === null ? entry.legacy?.status === 'locate' :
      text(entry.path, 16384) && isAbsolute(entry.path)
    requireValid(!seen.has(key) && path &&
      (entry.title === null || text(entry.title, 512)) &&
      typeof entry.hidden === 'boolean' && typeof entry.favorite === 'boolean' &&
      integer(entry.visibility) && entry.visibility > 0 && entry.visibility <= record.revision)
    if (entry.activity !== null) {
      const {order, playedAt} = entry.activity
      requireValid(fields(entry.activity, ['order', 'playedAt']) && integer(order) &&
        order > 0 && order < record.nextOrder && integer(playedAt) && playedAt <= maxTimestamp)
    }
    seen.set(key, entry)
  }
  if (record.target !== null) {
    const {key, order} = record.target
    const entry = seen.get(key)
    requireValid(fields(record.target, ['key', 'order']) && entry && !entry.hidden &&
      integer(order) && order > record.cleared && entry.activity?.order === order)
  }
  requireValid(record.views && Object.getPrototypeOf(record.views) === Object.prototype)
  for (const [name, view] of Object.entries(record.views)) {
    requireValid(v1ViewNames.has(name) &&
      fields(view, ['selected', 'scroll']) && (view.selected === null || seen.has(view.selected)) &&
      integer(view.scroll) && view.scroll <= maxEntries)
  }
}

export function validateCatalogV2(record, {registry = defaultRegistry} = {}) {
  const keys = Object.keys(emptyCatalogV2())
  if (record && Object.hasOwn(record, 'legacyPointer')) {
    keys.push('legacyPointer')
    validateLegacyPointer(record.legacyPointer)
  }
  requireValid(fields(record, keys) && record.version === 2 &&
    integer(record.revision) && record.revision > 0 &&
    (record.revision === 1 ? record.parent === null : digest(record.parent)) &&
    integer(record.nextOrder) && integer(record.cleared) && record.nextOrder > record.cleared &&
    (record.lastPlayableSystem === null || consoleToken(record.lastPlayableSystem)) &&
    Array.isArray(record.entries) && record.entries.length <= maxEntries)
  const seen = new Map()
  const seenOrdinals = new Set()
  const seenOrders = new Set()
  const seenFiles = new Set()
  const imports = new Set()
  for (const entry of record.entries) {
    const names = ['game', 'path', 'title', 'favorite', 'hidden', 'visibility',
      'ordinal', 'addedAt', 'importId', 'managedCopy', 'activity']
    if (entry && Object.hasOwn(entry, 'legacy')) {
      names.push('legacy')
      validateLegacyEntry(entry)
    }
    requireValid(fields(entry, names) && validGame(entry.game))
    const key = gameKey(entry.game)
    const validPath = entry.path === null ? entry.legacy?.status === 'locate' :
      text(entry.path, 16384) && isAbsolute(entry.path)
    requireValid(!seen.has(key) && validPath &&
      (entry.title === null || text(entry.title, 512)) &&
      typeof entry.favorite === 'boolean' && typeof entry.hidden === 'boolean' &&
      integer(entry.visibility) && entry.visibility > 0 && entry.visibility <= record.revision &&
      integer(entry.ordinal) && entry.ordinal > 0 && !seenOrdinals.has(entry.ordinal) &&
      (entry.addedAt === null || (integer(entry.addedAt) && entry.addedAt <= maxTimestamp)) &&
      (entry.importId === null || operationId(entry.importId)))
    if (entry.importId !== null) {
      requireValid(!imports.has(entry.importId))
      imports.add(entry.importId)
    }
    seenOrdinals.add(entry.ordinal)
    if (entry.managedCopy !== null) {
      const proof = entry.managedCopy
      requireValid(entry.path !== null && isManagedProofShape(proof) &&
        proof.path === entry.path && managedPathShape(proof.path, entry.game, registry) &&
        proof.digest === entry.game.digest)
      const fileId = windows ? proof.volume + ':' + proof.fileId : proof.device + ':' + proof.inode
      requireValid(!seenFiles.has(fileId))
      seenFiles.add(fileId)
    }
    if (entry.activity !== null) {
      const {order, playedAt} = entry.activity
      requireValid(fields(entry.activity, ['order', 'playedAt']) && integer(order) &&
        order > 0 && order < record.nextOrder && !seenOrders.has(order) &&
        integer(playedAt) && playedAt <= maxTimestamp)
      seenOrders.add(order)
    }
    seen.set(key, entry)
  }
  if (record.target !== null) {
    const {key, order} = record.target
    const entry = seen.get(key)
    requireValid(fields(record.target, ['key', 'order']) && entry && !entry.hidden &&
      integer(order) && order > record.cleared && entry.activity?.order === order)
  }
  requireValid(record.views && Object.getPrototypeOf(record.views) === Object.prototype)
  const viewEntries = Object.entries(record.views)
  requireValid(viewEntries.length <= maxViews)
  for (const [system, view] of viewEntries) {
    requireValid(consoleToken(system) &&
      fields(view, ['sort', 'selectedKey', 'scroll']) &&
      consoleSorts.includes(view.sort) &&
      (view.selectedKey === null || (seen.has(view.selectedKey) && seen.get(view.selectedKey).game.system === system)) &&
      integer(view.scroll) && view.scroll <= maxEntries)
  }
  return record
}

function envelope(record) {
  const bytes = Buffer.from(JSON.stringify({record, checksum:checksum(JSON.stringify(record))}))
  requireValid(bytes.length <= catalogLimit)
  return bytes
}

export function encodeCatalogV1(record) {
  validate(record)
  return envelope(record)
}

export function encodeCatalogV2(record, options) {
  validateCatalogV2(record, options)
  return envelope(record)
}

function decode(bytes, version, encode, options) {
  requireValid(Buffer.isBuffer(bytes) && bytes.length <= catalogLimit)
  let parsed
  try { parsed = JSON.parse(bytes.toString('utf8')) }
  catch { requireValid(false) }
  // Never repair over a foreign format. A damaged version byte is
  // recoverable only when the original checksum proves the expected tag.
  const foreign = parsed?.record && Object.hasOwn(parsed.record,'version') && parsed.record.version !== version
  if (parsed && Object.hasOwn(parsed,'version') ||
      foreign && checksum(JSON.stringify({...parsed.record,version})) !== parsed.checksum)
    throw Object.assign(Error('Unsupported library format.'), {code:'ECATALOG', reason:'version'})
  try {
    requireValid(fields(parsed,['record','checksum']) && digest(parsed.checksum))
    requireValid(encode(parsed.record,options).equals(bytes))
    return parsed.record
  } catch { requireValid(false) }
}

export const decodeCatalogV1 = bytes => decode(bytes,1,encodeCatalogV1)
export const decodeCatalogV2 = (bytes,options) => decode(bytes,2,encodeCatalogV2,options)

// Convert a validated v1 catalog record into a v2 record without mutating the source.
// Legacy entries never receive fabricated managed copy ownership proof.
export function convertCatalogV1ToV2(v1Record, {registry = defaultRegistry, lastPlayableSystem} = {}) {
  if (v1Record && Object.getPrototypeOf(v1Record) === Object.prototype && v1Record.revision === 0) {
    requireValid(fields(v1Record, Object.keys(emptyCatalogV1())) && v1Record.version === 1 &&
      v1Record.parent === null && v1Record.nextOrder === 1 && v1Record.cleared === 0 &&
      v1Record.target === null && Array.isArray(v1Record.entries) && v1Record.entries.length === 0 &&
      fields(v1Record.views, []))
    const fresh = emptyCatalogV2()
    if (lastPlayableSystem !== undefined) {
      requireValid(lastPlayableSystem === null || consoleToken(lastPlayableSystem))
      fresh.lastPlayableSystem = lastPlayableSystem
    }
    return fresh
  }
  const v1Bytes = encodeCatalogV1(v1Record)
  const parent = checksum(v1Bytes)
  const entries = v1Record.entries.map((entry, i) => {
    const converted = {
      game: {...entry.game},
      path: entry.path,
      title: entry.title,
      favorite: entry.favorite,
      hidden: entry.hidden,
      visibility: entry.visibility,
      ordinal: i + 1,
      addedAt: null,
      importId: null,
      managedCopy: null,
      activity: entry.activity ? {...entry.activity} : null
    }
    if (Object.hasOwn(entry, 'legacy')) converted.legacy = {...entry.legacy}
    return converted
  })
  const byKey = new Map(entries.map(entry => [gameKey(entry.game), entry]))
  const views = {}
  for (const name of ['library', 'recent', 'alphabetical', 'favorites']) {
    if (!Object.hasOwn(v1Record.views, name)) continue
    const view = v1Record.views[name]
    const system = view.selected !== null ? byKey.get(view.selected).game.system : 'gba'
    if (Object.hasOwn(views, system)) continue
    views[system] = {
      sort: name === 'alphabetical' ? 'alphabetical' : 'last-played',
      selectedKey: view.selected,
      scroll: view.scroll
    }
  }
  let resolvedLast = lastPlayableSystem
  if (resolvedLast === undefined) {
    if (v1Record.target) {
      resolvedLast = byKey.get(v1Record.target.key).game.system
    } else {
      const entrySystem = entries.find(entry => registry.has(entry.game.system))?.game.system
      const viewSystem = Object.keys(views).find(system => registry.has(system))
      resolvedLast = entrySystem ?? viewSystem ?? null
    }
  }
  const next = {
    version: 2,
    revision: v1Record.revision + 1,
    parent,
    nextOrder: v1Record.nextOrder,
    cleared: v1Record.cleared,
    target: v1Record.target ? {...v1Record.target} : null,
    lastPlayableSystem: resolvedLast,
    entries,
    views
  }
  if (Object.hasOwn(v1Record, 'legacyPointer')) next.legacyPointer = {...v1Record.legacyPointer}
  return validateCatalogV2(next, {registry})
}
