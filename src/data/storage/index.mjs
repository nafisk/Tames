import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {dirname, join} from 'node:path'
import {ownedGame, protectPublication, publicationPending} from '../lock.mjs'
import {readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {fingerprintId, limits} from '../../contracts/records.mjs'
import {decodeRecord, emptyIndex, encodeRecord} from './schema.mjs'
import {readGeneration} from './read.mjs'

const pending = new WeakMap()
const primary = 'game.json'
const fallback = 'game.previous.json'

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
  const revision = current.index?.revision
  // A kill between replacing the two indexes can leave two identical copies.
  const paired = current.status === 'valid' && (
    (previous.status === 'missing' && revision <= 1) ||
    (previous.status === 'valid' && (previous.index.revision + 1 === revision ||
      current.bytes.equals(previous.bytes))))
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
