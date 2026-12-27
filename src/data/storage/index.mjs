import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {dirname, join} from 'node:path'
import {ownedGame, protectPublication, publicationPending} from '../lock.mjs'
import {checkPrivateDirectory, readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {checkGame, expect, fingerprintId, limits, number} from '../../contracts/records.mjs'
import {decodeRecord, emptyIndex, encodeRecord, indexV1Codec, indexV2Codec} from './schema.mjs'
import {readGeneration} from './read.mjs'

const pending = new WeakMap()
const primary = 'game.json'
const fallback = 'game.previous.json'

// A kill between replacing the two indexes can leave two identical copies.
function pairedRevisions(current, previous, bytes, priorBytes) {
  if (!previous) return current.revision <= 1
  return previous.revision + 1 === current.revision || bytes.equals(priorBytes)
}

function decodePair(codec, game, {current, previous = null}) {
  const head = codec.decode(current, game)
  const prior = previous === null ? null : codec.decode(previous, game)
  expect(pairedRevisions(head, prior, current, previous), 'index pair')
  expect(head.histories.length || !prior?.histories.length, 'missing automatic history')
  return {current: head, previous: prior}
}

export function decodeIndexesV2(game, copies) {
  return decodePair(indexV2Codec, game, copies)
}

// Read both copies together. An absent, unpaired or mixed store cannot
// grant permission to launch. The owner handles first use separately.
export function inspectIndexesV2(dir, game) {
  checkPrivateDirectory(dir)
  const names = fs.readdirSync(dir)
  if (names.includes('transition.json'))
    throw Object.assign(Error('Pending save transition.'), {code: 'EUNCERTAIN'})
  if (names.every(name => name === 'session.lock')) return null
  if (!names.includes('session.lock')) throw Error('Missing session lock.')
  const copies = decodeIndexesV2(game, {
    current: readPrivate(join(dir, primary), limits.index),
    previous: names.includes(fallback) ? readPrivate(join(dir, fallback), limits.index) : null
  })
  if (copies.current.migration?.phase === 'staged')
    throw Object.assign(Error('Unfinished conversion.'), {code: 'EUNCERTAIN'})
  if (copies.current.revision === 0 && names.includes('generations')) {
    const folder = join(dir, 'generations')
    checkPrivateDirectory(folder)
    if (fs.readdirSync(folder).length) throw Error('Unexpected saved generations.')
  }
  return copies
}

export function ownedIndexesV2(lock) {
  const game = ownedGame(lock)
  if (publicationPending(lock)) throw Object.assign(Error('Save in progress.'), {code: 'EUNCERTAIN'})
  const copies = inspectIndexesV2(lock.dir, game)
  lock.assertHeld()
  return copies
}

// Convert verified v1 copies independently. Never infer the active build
// from the previous copy or use the current copy in place of a missing one.
export function convertIndexesV1(game, copies) {
  const {current, previous} = decodePair(indexV1Codec, game, copies)
  function convert(index) {
    const {histories, slots, activity} = index
    let automatic = 'empty'
    if (histories.length === 1) {
      const [{fingerprint, current: ref}] = histories
      automatic = {fingerprint, ref}
    } else if (histories.length > 1) automatic = 'unresolved'
    return indexV2Codec.encode({...index, version: 2, slots: [...slots, null], preReset: null,
      automatic, activity: activity && {...activity, visibility: null}})
  }
  return {current: convert(current), previous: previous && convert(previous)}
}

// Only a reserved ticket carries visibility evidence. Preserve zero for a
// first direct launch, distinct from null on activity copied from v1.
export function launchActivityV2(game, ticket, {path, playedAt}) {
  checkGame(game)
  expect(!ticket.unlisted && ticket.key === game.system + '/' + game.digest, 'launch ticket')
  number(ticket.order, 1)
  number(ticket.visibility)
  return {order: ticket.order, path, playedAt, visibility: ticket.visibility}
}

// The catalog owner still checks hidden status, order and the cleared watermark.
export function activityForVisibility(index, visibility) {
  if (index.version !== 2 || !Number.isSafeInteger(visibility) || visibility < 1 ||
      index.activity?.visibility !== visibility || !index.automatic?.ref) return null
  return {...index.activity}
}

function inspect(dir, game, name) {
  const path = join(dir, name)
  if (!fs.lstatSync(path, {throwIfNoEntry: false})) return {status: 'missing'}
  try {
    const bytes = readPrivate(path, limits.index)
    return {status: 'valid', bytes, index: decodeRecord(bytes, 'index', game)}
  } catch (error) {
    return {status: 'invalid', error}
  }
}

// Do not parse or replay a journal to decide whether any index survives.
export function classifyIndexes(lock) {
  const state = inspectIndexes(lock.dir,ownedGame(lock))
  const uncertain = publicationPending(lock)
  const writable = state.paired && !state.journal && !uncertain
  lock.assertHeld()
  return {...state,uncertain,writable,cleanable:writable}
}

// A browser can observe the two indexes without acquiring a write lock.
// Only classifyIndexes can grant permission to publish or reclaim data.
export function inspectIndexes(dir,game) {
  const current = inspect(dir,game,primary)
  const previous = inspect(dir,game,fallback)
  const names = fs.readdirSync(dir)
  const empty = names.every(name => name === 'session.lock')
  const journal = names.includes('transition.json')
  const usable = current.status === 'valid' || previous.status === 'valid'
  const paired = current.status === 'valid' && (previous.status === 'valid' || previous.status === 'missing') &&
    pairedRevisions(current.index, previous.index, current.bytes, previous.bytes)
  return {current,previous,empty,journal,usable,paired,readOnly:!empty && !usable}
}

function requireEmpty(lock) {
  ownedGame(lock)
  if (fs.readdirSync(lock.dir).some(name => name !== 'session.lock'))
    throw Error('Save data exists without a usable index. Inspect it or copy it elsewhere.')
}

function bootstrap(lock, game) {
  requireEmpty(lock)
  // Stage beside the game, on its volume. After a crash an unpublished
  // bootstrap cannot be confused with data from a previously played game.
  const file = join(dirname(lock.dir), '.initial-' + randomUUID())
  const bytes = encodeRecord(emptyIndex(game))
  try {
    writeNew(file, bytes)
    if (!readPrivate(file, limits.index).equals(bytes)) throw Error('Initial index verification failed')
    requireEmpty(lock)
    renameExclusive(file, join(lock.dir, 'game.json'))
  } finally {
    try { fs.unlinkSync(file) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

export function initializeIndex(lock) {
  const game = ownedGame(lock)
  let state = classifyIndexes(lock)
  if (state.empty) {
    bootstrap(lock, game)
    state = classifyIndexes(lock)
  }
  if (!state.writable) throw Error('Resolve the pending save or inspect the indexes before saving.')
  lock.recordOwner()
  const index = state.current.index
  if (index.revision === 0) {
    // Redo every required sync on retry, even if the rename is visible.
    // Include the newly created digest, system and games directories.
    let dir = lock.dir
    for (let level = 0; level < 4; level++) {
      syncDirectory(dir)
      dir = dirname(dir)
    }
  } else {
    // The previous process might have died after rename and before sync.
    syncDirectory(lock.dir)
  }
  lock.assertHeld()
  return index
}

export function checkpointIndex(index, build, ref) {
  const next = structuredClone(index)
  const key = fingerprintId(build)
  const entry = next.histories.find(history => history.fingerprint === key)
  if (entry) {
    entry.previous = entry.current
    entry.current = {...ref}
  } else next.histories.push({fingerprint: key, current: {...ref}, previous: null})
  next.revision++
  return next
}

export function verifyReferences(lock, index) {
  const verified = new Map()
  function verify(ref, fingerprint) {
    if (ref === null) return
    if (!verified.has(ref.id)) {
      const {manifest} = readGeneration(lock, ref)
      verified.set(ref.id, fingerprintId(manifest.build))
    }
    if (fingerprint && verified.get(ref.id) !== fingerprint)
      throw Error('Checkpoint belongs to another emulator build')
  }
  for (const history of index.histories) {
    verify(history.current, history.fingerprint)
    verify(history.previous, history.fingerprint)
  }
  for (const slot of index.slots) if (slot) verify(slot.ref)
  verify(index.undo)
  if (index.version === 2) verify(index.preReset)
  for (const pin of index.pins) verify(pin)
  if (index.migration) verify(index.migration.ref)
  return verified
}

function matches(copy, bytes) {
  return bytes ? copy.status === 'valid' && copy.bytes.equals(bytes) : copy.status === 'missing'
}

export function replaceIndex(lock, name, expected, bytes) {
  if (!publicationPending(lock) || ![primary, fallback].includes(name))
    throw Error('Expected an active index publication')
  decodeRecord(bytes, 'index', ownedGame(lock))
  const dest = join(lock.dir, name)
  const temp = join(lock.dir, '.index-' + randomUUID())
  try {
    writeNew(temp, bytes)
    if (!readPrivate(temp, limits.index).equals(bytes)) throw Error('Index staging verification failed')
    if (!matches(inspect(lock.dir, ownedGame(lock), name), expected)) throw Error('Save index changed during publication')
    lock.assertHeld()
    if (expected) fs.renameSync(temp, dest)
    else renameExclusive(temp, dest)
  } finally {
    try { fs.unlinkSync(temp) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

// Keep byte copies, not references supplied by the caller. Until confirmation
// no second publication, staging operation, cleanup or normal close is allowed.
export function publishIndex(lock, base, candidate) {
  const state = classifyIndexes(lock)
  if (!state.writable || !state.current.bytes.equals(encodeRecord(base)) ||
      candidate.revision !== base.revision + 1) throw Error('Pending or stale save revision')
  const next = encodeRecord(candidate)
  const decoded = decodeRecord(next, 'index', ownedGame(lock))
  verifyReferences(lock, state.current.index)
  verifyReferences(lock, decoded)
  pending.set(lock, {base: state.current.bytes, prior: state.previous.bytes,
    next, release: protectPublication(lock)})
  return retryPublication(lock)
}

export function retryPublication(lock) {
  const game = ownedGame(lock)
  const change = pending.get(lock)
  if (!change) throw Error('No pending save to retry')
  const {base, prior, next} = change
  const before = decodeRecord(base, 'index', game)
  const after = decodeRecord(next, 'index', game)
  const state = classifyIndexes(lock)
  const visible = matches(state.current, next)
  if (state.journal || (!visible && !matches(state.current, base)))
    throw Error('Save index changed. Inspect both copies before continuing.')
  verifyReferences(lock, before)
  verifyReferences(lock, after)
  // A rolled-back first import can leave two identical revision-zero indexes.
  const expectedFallback = before.revision > 0 || prior ? base : undefined
  if (!matches(state.previous, expectedFallback)) {
    if (visible || !expectedFallback || !matches(state.previous, prior))
      throw Error('Previous save changed. Preserve both copies.')
    replaceIndex(lock, fallback, prior, base)
  }
  if (expectedFallback) syncDirectory(lock.dir)
  if (!visible) replaceIndex(lock, primary, base, next)
  // Even if the rename is already visible on retry, this flush is mandatory.
  syncDirectory(lock.dir)
  const confirmed = classifyIndexes(lock)
  if (confirmed.journal || !matches(confirmed.current, next) || !matches(confirmed.previous, expectedFallback))
    throw Error('Could not confirm the published indexes')
  verifyReferences(lock, before)
  verifyReferences(lock, after)
  lock.assertHeld()
  pending.delete(lock)
  change.release()
  return after
}
