import fs from 'node:fs'
import {randomBytes, randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {ownedGame, protectPublication} from './lock.mjs'
import {readPrivate, renameExclusive, syncDirectory, writeNew} from './files.mjs'
import {checkId, checksum, decodeRecord, encodeRecord, limits} from './schema.mjs'
import {classifyIndexes, replaceIndex, verifyReferences} from './index.mjs'

const journal = 'transition.json'
const limit = 3 * limits.index
const active = new WeakMap()

// Both complete indexes remain pinned while the journal exists. The game
// index itself is the commit point, not the presence of the candidate here.
function pack(id, operation, before, after, previous) {
  checkId(id)
  if (!['load', 'undo', 'import'].includes(operation) ||
      (previous !== null && (typeof previous !== 'string' || !/^[0-9a-f]{64}$/.test(previous))))
    throw Error('Invalid transition metadata')
  const record = {version: 1, id, operation, previous,
    before: before.toString('base64'), after: after.toString('base64')}
  return Buffer.from(JSON.stringify({record, checksum: checksum(JSON.stringify(record))}))
}

function unpack(bytes, game) {
  const {record} = JSON.parse(bytes.toString())
  if (typeof record?.before !== 'string' || typeof record.after !== 'string')
    throw Error('Invalid transition index encoding')
  const {id, operation, previous} = record
  const before = Buffer.from(record.before, 'base64')
  const after = Buffer.from(record.after, 'base64')
  const prior = decodeRecord(before, 'index', game)
  const candidate = decodeRecord(after, 'index', game)
  if (!prior.revision || candidate.revision !== prior.revision + 1 ||
      !pack(id, operation, before, after, previous).equals(bytes)) throw Error('Invalid transition record')
  return {id, operation, previous, before, after, prior, candidate}
}

function hold(lock, bytes) {
  const entry = {bytes, release: protectPublication(lock)}
  active.set(lock, entry)
  return entry
}

function requireJournal(lock, bytes) {
  ownedGame(lock)
  if (!readPrivate(join(lock.dir, journal), limit).equals(bytes)) throw Error('Transition record changed')
}

function finish(lock, entry, outcome, change) {
  const file = join(lock.dir, journal)
  const completed = outcome === 'completed'
  const expected = completed ? change.after : change.before
  const index = completed ? change.candidate : change.prior
  const verify = () => {
    const state = classifyIndexes(lock)
    if (!state.current.bytes?.equals(expected) ||
        (completed && !state.previous.bytes?.equals(change.before))) throw Error('Transition not confirmed')
    verifyReferences(lock, index)
  }
  syncDirectory(lock.dir)
  verify()
  if (fs.lstatSync(file, {throwIfNoEntry: false})) {
    requireJournal(lock, entry.bytes)
    fs.unlinkSync(file)
  }
  // If this fails, the in-memory hold prevents both new saves and cleanup.
  // Recovery repeats the flush even when unlink is already visible.
  syncDirectory(lock.dir)
  verify()
  if (fs.lstatSync(file, {throwIfNoEntry: false})) throw Error('Transition removal not confirmed')
  active.delete(lock)
  entry.release()
  return {outcome, operation: change.operation, id: change.id, index}
}

export function commitTransition(lock, operation, base, candidate, id = randomBytes(16).toString('hex')) {
  const state = classifyIndexes(lock)
  if (!state.writable || !state.current.bytes.equals(encodeRecord(base)))
    throw Error('Resolve earlier changes before changing position')
  const before = state.current.bytes
  const after = encodeRecord(candidate)
  const bytes = pack(id, operation, before, after, state.previous.bytes ? checksum(state.previous.bytes) : null)
  const change = unpack(bytes, ownedGame(lock))
  verifyReferences(lock, change.prior)
  verifyReferences(lock, change.candidate)
  const file = join(lock.dir, journal)
  const temp = join(lock.dir, '.transition-' + randomUUID())
  const entry = hold(lock, bytes)
  try {
    writeNew(temp, bytes)
    if (!readPrivate(temp, limit).equals(bytes)) throw Error('Transition staging failed')
    lock.assertHeld()
    renameExclusive(temp, file)
  } catch (error) {
    fs.rmSync(temp, {force: true})
    throw error
  }
  syncDirectory(lock.dir)
  requireJournal(lock, bytes)
  if (!state.previous.bytes?.equals(before)) {
    replaceIndex(lock, 'game.previous.json', state.previous.bytes, before)
    syncDirectory(lock.dir)
  }
  requireJournal(lock, bytes)
  replaceIndex(lock, 'game.json', before, after)
  return finish(lock, entry, 'completed', change)
}

function preserveDamaged(lock, name) {
  const path = join(lock.dir, name)
  // Do not follow a link or move an unreadable or oversized object.
  readPrivate(path, limits.index)
  lock.assertHeld()
  renameExclusive(path, join(lock.dir, '.damaged-' + randomUUID()))
  syncDirectory(lock.dir)
}

export function resolveTransition(lock) {
  const state = classifyIndexes(lock)
  // Neither the journal nor loose generations authorize a write on their own.
  if (state.readOnly) return {outcome: 'read-only'}
  let entry = active.get(lock)
  if (!state.journal && !entry) return {outcome: 'none'}
  const bytes = entry?.bytes ?? readPrivate(join(lock.dir, journal), limit)
  const change = unpack(bytes, ownedGame(lock))
  const {current, previous} = state
  const candidateVisible = current.bytes?.equals(change.after)
  const priorVisible = current.bytes?.equals(change.before)
  const backed = previous.bytes?.equals(change.before)
  const originalFallback = previous.bytes && checksum(previous.bytes) === change.previous
  if ((current.bytes && !candidateVisible && !priorVisible) ||
      (previous.bytes && !backed && !originalFallback) ||
      (!current.bytes && !backed && !originalFallback))
    throw Error('The journal conflicts with the save indexes. Keep both copies.')

  if (!entry) entry = hold(lock, bytes)
  if (state.journal) requireJournal(lock, bytes)
  verifyReferences(lock, change.prior)
  let complete = false
  if (candidateVisible) {
    try {
      verifyReferences(lock, change.candidate)
      complete = true
    } catch (error) {
      if (error.code && error.code !== 'ENOENT') throw error
      // Recheck the protected position before falling back. Nothing from
      // the damaged candidate is mixed into the previous index.
      verifyReferences(lock, change.prior)
    }
  }
  if (complete && !backed) {
    if (previous.status === 'invalid') preserveDamaged(lock, 'game.previous.json')
    replaceIndex(lock, 'game.previous.json', previous.bytes, change.before)
  }
  if (!complete && !priorVisible) {
    if (current.status === 'invalid') preserveDamaged(lock, 'game.json')
    replaceIndex(lock, 'game.json', current.bytes, change.before)
  }
  return finish(lock, entry, complete ? 'completed' : 'rolled-back', change)
}
