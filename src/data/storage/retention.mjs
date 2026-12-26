import fs from 'node:fs'
import {join} from 'node:path'
import {ownedGame} from '../lock.mjs'
import {checkPrivateDirectory, readPrivate, renameExclusive, syncDirectory} from '../files.mjs'
import {classifyIndexes, verifyReferences} from './index.mjs'
import {decodePart, verifyGeneration} from './read.mjs'
import {checkRef, checksum, filenames, limits} from '../../contracts/records.mjs'
import {decodeRecord} from './schema.mjs'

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

function protectedIds(lock, state) {
  const ids = new Set()
  for (const {index} of [state.current, state.previous]) {
    if (!index) continue
    for (const history of index.histories) {
      ids.add(history.current.id)
      if (history.previous) ids.add(history.previous.id)
    }
    for (const slot of index.slots) if (slot) ids.add(slot.ref.id)
    if (index.undo) ids.add(index.undo.id)
    if (index.migration) ids.add(index.migration.ref.id)
    for (const pin of index.pins) ids.add(pin.id)
  }
  for (const pin of readers.get(lock) ?? []) ids.add(pin.id)
  return ids
}

// A retirement rename records the ID and the exact manifest digest.
// Delete that manifest last so a restart can check the surviving subset.
function inspectCandidate(dir, name, game) {
  checkPrivateDirectory(dir)
  const retired = /^\.retired-([a-f0-9]{32})-([a-f0-9]{64})$/.exec(name)
  const stage = /^\.stage-[A-Za-z0-9]{6}$/.test(name)
  if (!retired && !stage && !/^[a-f0-9]{32}$/.test(name)) throw Error('Unknown generation name.')
  const bytes = readPrivate(join(dir, 'manifest.json'), limits.manifest)
  const id = stage ? JSON.parse(bytes).record.id : retired?.[1] ?? name
  const hash = checksum(bytes)
  if (!retired) verifyGeneration(dir, game, {id, hash})
  else {
    if (hash !== retired[2]) throw Error('Changed retirement record.')
    const manifest = decodeRecord(bytes, 'manifest', game, id)
    for (const file of fs.readdirSync(dir)) {
      if (file === 'manifest.json') continue
      const key = Object.keys(manifest.payloads).find(part => filenames[part] === file)
      const meta = manifest.payloads[key]
      if (!meta) throw Error('Unknown retired file.')
      decodePart(readPrivate(join(dir, file), meta.stored), manifest, key)
    }
  }
  return {name, id, hash, retired: !!retired}
}

function unchanged(lock, state) {
  const now = classifyIndexes(lock)
  return now.cleanable && now.current.bytes.equals(state.current.bytes) &&
    (state.previous.bytes ? now.previous.bytes?.equals(state.previous.bytes) : !now.previous.bytes)
}

// Called only between synchronous staging operations. Never follow the
// manifest parent chain. A journal or uncertain publication protects the
// entire directory. Unknown, damaged and foreign copies stay for inspection.
export function pruneGenerations(lock) {
  const game = ownedGame(lock)
  const state = classifyIndexes(lock)
  const result = {status: 'paused', removed: 0, retained: 0, unknown: 0}
  if (!state.cleanable || !state.current.index.revision || state.current.index.migration?.phase === 'staged')
    return result
  const root = join(lock.dir, 'generations')
  if (!fs.lstatSync(root, {throwIfNoEntry: false})) return result
  checkPrivateDirectory(root)
  const keep = protectedIds(lock, state)
  const candidates = []
  for (const name of fs.readdirSync(root)) {
    if (keep.has(name)) { ++result.retained; continue }
    const dir = join(root, name)
    try {
      const candidate = inspectCandidate(dir, name, game)
      if (keep.has(candidate.id)) ++result.retained
      else candidates.push(candidate)
    } catch { ++result.unknown }
  }
  if (candidates.length) {
    verifyReferences(lock, state.current.index)
    if (state.previous.index) verifyReferences(lock, state.previous.index)
  }
  for (const {name, id, hash, retired} of candidates) {
    if (!unchanged(lock, state)) return result
    let dir = join(root, name)
    const proof = '.retired-' + id + '-' + hash
    if (!retired) {
      const destination = join(root, proof)
      renameExclusive(dir, destination)
      dir = destination
    }
    syncDirectory(root)
    inspectCandidate(dir, proof, game)
    if (!unchanged(lock, state) || protectedIds(lock, state).has(id)) return result
    for (const file of Object.values(filenames)) {
      const path = join(dir, file)
      if (fs.lstatSync(path, {throwIfNoEntry: false})) fs.unlinkSync(path)
    }
    fs.unlinkSync(join(dir, 'manifest.json'))
    fs.rmdirSync(dir)
    ++result.removed
  }
  if (result.removed) syncDirectory(root)
  return {...result, status: 'complete'}
}
