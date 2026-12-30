import fs from 'node:fs'
import {dirname, join} from 'node:path'
import {ownedGame} from '../lock.mjs'
import {openWindowsFile} from '../../systems/identity.mjs'
import {checkPrivateDirectory, readPrivate, publishWindowsDirectory, renameExclusive, syncDirectory} from '../files.mjs'
import {classifyIndexes, classifyIndexesV2, verifyReferences, verifyPositionsV2} from './index.mjs'
import {decodePart, readerIds, retirementName, verifyGeneration} from './read.mjs'
import {checksum, filenames, limits} from '../../contracts/records.mjs'
import {decodeRecord} from './schema.mjs'

export {retainGeneration} from './read.mjs'

const windows = process.platform === 'win32'

function protectedIds(lock, state) {
  const ids = readerIds(lock)
  for (const {index} of [state.current, state.previous]) {
    if (!index) continue
    if (index.automatic?.ref) ids.add(index.automatic.ref.id)
    if (index.fallback) ids.add(index.fallback.ref.id)
    // Across both copies a rotation can name six, but the newest is already
    // Resume. After cleanup the extra payload and manifest bytes are bounded
    // by 5 * (limits.manifest + sum(profile.maxima)), at most 4,147,620 for
    // GBA or 2,211,970 for GB/GBC. The two index size limits stay unchanged.
    for (const entry of index.autosaves ?? []) ids.add(entry.ref.id)
    if (index.preReset) ids.add(index.preReset.id)
    for (const history of index.histories) {
      ids.add(history.current.id)
      if (history.previous) ids.add(history.previous.id)
    }
    for (const slot of index.slots) if (slot) ids.add(slot.ref.id)
    if (index.undo) ids.add(index.undo.id)
    if (index.migration) ids.add(index.migration.ref.id)
    for (const pin of index.pins) ids.add(pin.id)
  }
  return ids
}

// A retirement rename records the ID and the exact manifest digest.
// Delete that manifest last so a restart can check the surviving subset.
function inspectCandidate(dir, name, game, v2, lookup) {
  checkPrivateDirectory(dir)
  const retired = /^\.retired-([a-f0-9]{32})-([a-f0-9]{64})$/.exec(name)
  const stage = windows ? /^\.stage-[a-f0-9]{32}$/.test(name) : /^\.stage-[A-Za-z0-9]{6}$/.test(name)
  if (!retired && !stage && !/^[a-f0-9]{32}$/.test(name)) throw Error('Unknown generation name.')
  // A crash after the final unlink leaves no manifest. The only safe
  // operation here is rmdir, which refuses any new or surviving file.
  const files = retired && fs.readdirSync(dir)
  if (v2 && retired && !files.length)
    return {name, id:retired[1], hash:retired[2], retired:true, files}
  const bytes = readPrivate(join(dir, 'manifest.json'), limits.manifest)
  const id = stage ? JSON.parse(bytes).record.id : retired?.[1] ?? name
  const hash = checksum(bytes)
  if (!retired) {
    if (windows && stage && name !== '.stage-' + id) throw Error('Changed stage identity.')
    verifyGeneration(dir, game, {id, hash}, lookup)
  } else {
    if (hash !== retired[2]) throw Error('Changed retirement record.')
    const manifest = decodeRecord(bytes, 'manifest', game, id, lookup)
    for (const file of files) {
      if (file === 'manifest.json') continue
      const key = Object.keys(manifest.payloads).find(part => filenames[part] === file)
      const meta = manifest.payloads[key]
      if (!meta) throw Error('Unknown retired file.')
      decodePart(readPrivate(join(dir, file), meta.stored), manifest, key, lookup)
    }
  }
  return {name, id, hash, retired: !!retired, files}
}

function unchanged(lock, state, classify) {
  const now = classify(lock)
  return now.cleanable && now.current.bytes.equals(state.current.bytes) &&
    (state.previous.bytes ? now.previous.bytes?.equals(state.previous.bytes) : !now.previous.bytes)
}

// Called only between synchronous staging operations. Never follow the
// manifest parent chain. A journal or uncertain publication protects the
// entire directory. Unknown, damaged and foreign copies stay for inspection.
export function pruneGenerations(lock) {
  return prune(lock, classifyIndexes)
}

export function pruneGenerationsV2(lock, lookup) {
  return prune(lock, classifyIndexesV2, lookup)
}

function prune(lock, classify, lookup) {
  const game = ownedGame(lock)
  const result = {status: 'paused', removed: 0, retained: 0, unknown: 0}
  const v2 = classify === classifyIndexesV2
  // Never sweep the archived tree, even if a caller supplies its root directly.
  if (dirname(dirname(dirname(lock.dir))).toLowerCase().endsWith('/rollback/v1')) return result
  const state = classify(lock)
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
      const candidate = inspectCandidate(dir, name, game, v2, lookup)
      if (keep.has(candidate.id)) ++result.retained
      else candidates.push(candidate)
    } catch { ++result.unknown }
  }
  if (v2 && result.unknown) return result
  if (candidates.length && v2) verifyPositionsV2(lock, {...state, lookup})
  else if (candidates.length) {
    verifyReferences(lock, state.current.index)
    if (state.previous.index) verifyReferences(lock, state.previous.index)
  }
  // Finish interrupted retirements before reusing their exclusive names.
  if (v2) candidates.sort((a,b) => Number(b.retired) - Number(a.retired))
  for (const {name, id, hash, retired} of candidates) {
    if (!unchanged(lock, state, classify) || protectedIds(lock, state).has(id)) return result
    let dir = join(root, name)
    const proof = retirementName({id,hash})
    if (!retired) {
      const destination = join(root, proof)
      if (windows) publishWindowsDirectory(lock, dir, destination, source => {
        const checked = inspectCandidate(source, name, game, v2, lookup)
        return checked.id === id && checked.hash === hash && unchanged(lock, state, classify) &&
          !protectedIds(lock, state).has(id)
      })
      else renameExclusive(dir, destination)
      dir = destination
    }
    if (!windows) syncDirectory(root)
    const folder = windows ? openWindowsFile(dir, 'directory') : null
    try {
      const {files} = inspectCandidate(dir, proof, game, v2, lookup)
      if (!unchanged(lock, state, classify) || protectedIds(lock, state).has(id)) return result
      if (files.length) {
        for (const file of files) if (file !== 'manifest.json') fs.unlinkSync(join(dir, file))
        fs.unlinkSync(join(dir, 'manifest.json'))
      }
    } finally { folder?.close() }
    fs.rmdirSync(dir)
    if (!windows) syncDirectory(root)
    ++result.removed
  }
  return {...result, status: 'complete'}
}
