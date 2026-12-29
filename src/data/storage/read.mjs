import fs from 'node:fs'
import {inflateRawSync} from 'node:zlib'
import {join} from 'node:path'
import {ownedGame} from '../lock.mjs'
import {checkPrivateDirectory, readPrivate} from '../files.mjs'
import {checkCapture, checkGame, checkRef, checksum, filenames, fingerprintId, limits, manifestPart} from '../../contracts/records.mjs'
import {saveProfile, compatibleSources} from '../../systems/mgba/compat.mjs'
import {v2Registry} from '../../systems/registry.mjs'
import {validatePosition} from '../../systems/mgba/state.mjs'
import {decodeRecord, indexV2Codec, requireHistoryRoom} from './schema.mjs'

// Pins outliving the owner are part of both durable indexes. A live
// reader or exporter may additionally hold any number of short leases.
const readers = new WeakMap()
export function retainGeneration(lock, ref) {
  // Taking a pin must not require working storage. In particular, retain
  // a newly renamed generation even if its first directory sync fails.
  ownedGame(lock)
  checkRef(ref)
  const pins = readers.get(lock) ?? new Set()
  readers.set(lock, pins)
  const pin = {id: ref.id}
  pins.add(pin)
  return () => pins.delete(pin)
}

export function readerIds(lock) {
  return new Set(Array.from(readers.get(lock) ?? [], pin => pin.id))
}

export function retirementName({id,hash}) {
  return '.retired-' + id + '-' + hash
}

// Only bounded, privately owned pieces are recoverable. A changed manifest
// can describe a different save, so its identity must still match if present.
export function slotEvidence(lock, ref, mirrored = false) {
  ownedGame(lock)
  const files = inspectSlotEvidence(lock.dir, ref, mirrored)
  lock.assertHeld()
  return files
}

export function inspectSlotEvidence(folder, ref, mirrored = false) {
  checkRef(ref)
  const root = join(folder, 'generations')
  checkPrivateDirectory(root)
  let dir = join(root, ref.id)
  if (mirrored && !fs.lstatSync(dir, {throwIfNoEntry:false}))
    dir = join(root, retirementName(ref))
  const files = new Map()
  if (!fs.lstatSync(dir, {throwIfNoEntry:false})) return files
  checkPrivateDirectory(dir)
  for (const name of fs.readdirSync(dir).sort()) {
    const part = name === 'manifest.json' ? 'manifest' :
      Object.keys(filenames).find(key => filenames[key] === name)
    if (!part) throw Error('Unknown slot contents.')
    const bytes = readPrivate(join(dir, name), limits[part])
    if (part === 'manifest' && checksum(bytes) !== ref.hash) throw Error('Conflicting slot identity.')
    files.set(name, bytes)
  }
  return files
}

export function decodePart(bytes, manifest, part, lookup = saveProfile) {
  const meta = manifestPart(manifest, part, lookup)
  if (bytes instanceof Uint8Array && !(bytes.buffer instanceof SharedArrayBuffer) &&
      bytes.byteLength === meta.stored && checksum(bytes) === (meta.storedHash ?? meta.hash)) {
    if (meta.encoding === 'raw') return bytes
    const {buffer, engine} = inflateRawSync(bytes, {info: true, maxOutputLength: meta.decoded})
    if (engine.bytesWritten === bytes.length && buffer.length === meta.decoded &&
        checksum(buffer) === meta.hash) return buffer
  }
  throw Error('Invalid generation payload: ' + part)
}

export function verifyGeneration(dir, game, ref, lookup = saveProfile) {
  checkPrivateDirectory(dir)
  const data = readPrivate(join(dir, 'manifest.json'), limits.manifest)
  if (checksum(data) !== ref.hash) throw Error('Changed generation manifest')
  const manifest = decodeRecord(data, 'manifest', game, ref.id, lookup)
  const payloads = {}
  for (const [part, meta] of Object.entries(manifest.payloads)) {
    const bytes = readPrivate(join(dir, filenames[part]), meta.stored)
    payloads[part] = decodePart(bytes, manifest, part, lookup)
  }
  if (fs.readdirSync(dir).length !== Object.keys(manifest.payloads).length + 1)
    throw Error('Unexpected generation files')
  if (game.system === 'gb' || game.system === 'gbc') validatePosition(manifest,payloads)
  return {manifest, payloads}
}

export function readGeneration(lock, ref, lookup = saveProfile) {
  const game = ownedGame(lock)
  checkRef(ref)
  const dir = join(lock.dir, 'generations')
  checkPrivateDirectory(dir)
  const result = verifyGeneration(join(dir, ref.id), game, ref, lookup)
  lock.assertHeld()
  return result
}

export const isAutosave = target => typeof target === 'string' && /^autosave:[1-5]$/.test(target)

// Every selection is made against a checked index. A request from a menu
// names a slot or an action. It cannot supply a generation path.
function selection(index, target) {
  indexV2Codec.encode(index)
  if (target === 'automatic') {
    if (index.automatic === 'unresolved')
      throw Object.assign(Error('Choose a verified save first.'), {code: 'ECONFLICT'})
    return index.automatic === 'empty' ? null : index.automatic
  }
  if (target === 'undo' || target === 'preReset') return index[target] && {ref: index[target]}
  if (isAutosave(target))
    return index.autosaves?.[Number(target.at(-1)) - 1] ?? null
  if (Number.isInteger(target) && target >= 1 && target <= index.slots.length) {
    const slot = index.slots[target - 1]
    return slot && {ref: slot.ref}
  }
  throw RangeError('Unknown save position.')
}

// The source table is a composition dependency. Neither the index nor a
// launch request can register a loader. Opening a core is a later step.
export function positionReader(build, sources = compatibleSources, lookup = saveProfile) {
  const destination = fingerprintId(build)

  function route(index, manifest, fingerprint) {
    checkGame(manifest.game, index.game)
    const source = fingerprintId(manifest.build)
    const {system} = index.game
    if (!fingerprint || source === fingerprint) {
      if (system === 'gba') {
        const matches = sources(system,destination).filter(item => item.fingerprint === source)
        if (manifest.build.serialization === 11 && matches.length === 1 && matches[0].loader === 'gba-v11')
          return {source,destination,loader:'gba-v11'}
      } else if (system === 'gb' || system === 'gbc') {
        if (manifest.build.serialization === 3 && source === destination &&
            v2Registry.has(system) && v2Registry.resolve(system).defaultBuildId === source)
          return {source,destination,loader:'gb-v3'}
      } else if (source === destination) {
        // A registered layout can read that exact build only. Execution
        // still requires independent approval from the local registry.
        const rules = lookup(system, build)
        if (rules.system === system && rules.accepts(build)) return {source,destination,loader:'exact'}
      }
    }
    throw Object.assign(Error('Unsupported save build.'), {code:'EINCOMPATIBLE'})
  }

  function tag(index) {
    const active = selection(index, 'automatic')
    requireHistoryRoom(index, destination)
    return [index.game.system, index.game.digest, index.revision, active?.ref.id,
      active?.ref.hash, active?.fingerprint, destination].join(':')
  }

  function check(index, {manifest, payloads}, fingerprint) {
    const path = route(index, manifest, fingerprint)
    if (path.loader === 'exact') checkCapture({...manifest,payloads}, index.game, lookup)
    else validatePosition(manifest,payloads)
    return path
  }

  function read(dir, index, target = 'automatic') {
    const item = selection(index, target)
    if (target === 'automatic') requireHistoryRoom(index, destination)
    if (!item) return null
    const {ref, fingerprint} = item
    const folder = join(dir, 'generations')
    checkPrivateDirectory(folder)
    const data = verifyGeneration(join(folder, ref.id), index.game, ref, lookup)
    // verifyGeneration already checked the GB model and clock.
    const path = index.game.system === 'gb' || index.game.system === 'gbc'
      ? route(index,data.manifest,fingerprint) : check(index,data,fingerprint)
    return {...data, ...path, ref: {...ref}, revision: index.revision}
  }

  return Object.freeze({build:Object.freeze({...build}), destination, tag, read, route, check, saveProfile:lookup})
}
