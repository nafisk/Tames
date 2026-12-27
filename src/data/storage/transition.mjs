import fs from 'node:fs'
import {isDeepStrictEqual} from 'node:util'
import {decodePart} from './read.mjs'
import {randomBytes, randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {ownedGame, protectPublication} from '../lock.mjs'
import {readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {checkId, checkRef, checksum, fingerprintId, limits} from '../../contracts/records.mjs'
import {decodeRecord, encodeRecord, readGenerationPart} from './schema.mjs'
import {classifyIndexes, classifyIndexesV2, decodeIndexesV2, replaceIndex, verifyPositionsV2,
  verifyReferences} from './index.mjs'

const journal = 'transition.json'
const limit = 3 * limits.index
const active = new WeakMap()

// Both complete indexes remain pinned while the journal exists. The game
// index itself is the commit point, not the presence of the candidate here.
function pack(id, operation, before, after, previous, orphan, version = 1) {
  checkId(id)
  if (operation === 'adopt' || operation === 'restore') checkRef(orphan)
  else if (orphan !== undefined) throw Error('Unexpected orphan reference')
  if (!['load', 'undo', 'import', 'adopt', 'restore'].includes(operation) ||
      (previous !== null && (typeof previous !== 'string' || !/^[0-9a-f]{64}$/.test(previous))))
    throw Error('Invalid transition metadata')
  const record = {version, id, operation, previous, orphan,
    before: before.toString('base64'), after: after.toString('base64')}
  return Buffer.from(JSON.stringify({record, checksum: checksum(JSON.stringify(record))}))
}

function unpack(bytes, game, version = 1) {
  if (!Buffer.isBuffer(bytes) || bytes.length > limit) throw Error('Invalid transition record')
  const {record} = JSON.parse(bytes.toString())
  if (typeof record?.before !== 'string' || typeof record.after !== 'string')
    throw Error('Invalid transition index encoding')
  const {id, operation, previous, orphan} = record
  const before = Buffer.from(record.before, 'base64')
  const after = Buffer.from(record.after, 'base64')
  const {previous: prior, current: candidate} = version === 2
    ? decodeIndexesV2(game, {previous: before, current: after})
    : {previous: decodeRecord(before, 'index', game), current: decodeRecord(after, 'index', game)}
  if ((!prior.revision && operation !== 'import') || candidate.revision !== prior.revision + 1 ||
      !pack(id, operation, before, after, previous, orphan, version).equals(bytes))
    throw Error('Invalid transition record')
  return {id, operation, previous, before, after, prior, candidate, orphan}
}

// Read-only. Installed publication and replay always use v1, regardless
// of the version claimed by a journal or its embedded indexes.
export function decodeTransitionV2(bytes, game) {
  return unpack(bytes, game, 2)
}

// Replay follows the visible commit point only. An absent or unpaired
// index cannot be reconstructed from the journal alone.
export function resolveTransitionV2(lock) {
  const game = ownedGame(lock)
  const file = join(lock.dir, journal)
  let entry = active.get(lock)
  const state = classifyIndexesV2(lock)
  if (!state.journal && !entry) return {outcome:'none'}
  if (state.uncertain && !entry) throw Error('Another publication is pending.')
  const bytes = entry?.bytes ?? readPrivate(file, limit)
  const change = decodeTransitionV2(bytes, game)
  const {before, after, prior, candidate, operation, id} = change
  const committed = state.current.bytes?.equals(after)
  const visible = committed ? after : before
  if (change.orphan || !state.paired || !state.current.bytes.equals(visible) ||
      (entry && (!entry.visible?.equals(visible) || !isDeepStrictEqual(entry.previous, state.previous.bytes))) ||
      (!state.previous.bytes?.equals(before) && (committed ||
        (state.previous.bytes ? checksum(state.previous.bytes) : null) !== change.previous)))
    throw Error('Conflicting transition. Preserve both save copies.')
  function verify(now) {
    if (!now.current.bytes?.equals(visible) || !now.paired ||
        !isDeepStrictEqual(now.previous.bytes, state.previous.bytes))
      throw Error('Save indexes changed during recovery.')
    if (now.journal) requireJournal(lock, bytes)
    const checked = {...now, journal:false, sideFiles:now.sideFiles.filter(name => name !== journal)}
    return verifyPositionsV2(lock, checked, prior, candidate, now.previous.index, entry?.damaged)
  }
  const damaged = verify(state)
  if (!entry) entry = Object.assign(hold(lock, bytes), {damaged, visible, previous:state.previous.bytes})
  syncDirectory(lock.dir)
  verify(classifyIndexesV2(lock))
  if (state.journal) fs.unlinkSync(file)
  syncDirectory(lock.dir)
  const final = classifyIndexesV2(lock)
  if (final.journal) throw Error('Transition removal not confirmed.')
  verify(final)
  active.delete(lock)
  entry.release()
  return {outcome:committed ? 'completed' : 'rolled-back', operation, id, index:final.current.index}
}

// Restore may select only an existing reference in the authoritative
// index. It cannot synthesize a new generation or drop a slot, migration
// record or undo point. Reconstruct this exact change on journal replay.
export function restoredIndex(prior,ref) {
  checkRef(ref)
  const same=value=>value?.id===ref.id && value.hash===ref.hash
  const next=structuredClone(prior)
  const history=next.histories.find(item=>same(item.previous) || same(item.current))
  if (!history) throw Error('No indexed predecessor.')
  if (same(history.previous)) {
    history.current=history.previous
    history.previous=null
  }
  if (!next.pins.some(same)) next.pins.push({...ref})
  next.revision++
  return next
}

export function checkRestoreIndexes(lock,state) {
  if (state.journal || state.uncertain || !state.usable ||
      (!state.paired && state.current.bytes && state.previous.bytes))
    throw Error('Conflicting save indexes.')
  // Never publish a journal whose recovery would require moving an
  // unsafe or oversized object. Recheck immediately before publication.
  for (const [copy,name] of [[state.current,'game.json'],[state.previous,'game.previous.json']])
    if (copy.status==='invalid') readPrivate(join(lock.dir,name),limits.index)
  lock.assertHeld()
}

// Adoption can start from a missing state file. Reverify every
// surviving byte on replay. An alias from a slot, undo, migration or pin
// still has to pass normal verification. No other damage is excused.
function verifyPrior(lock, change) {
  const {prior, candidate, orphan} = change
  if (!orphan) return verifyReferences(lock, prior)
  if (change.operation==='restore') {
    const expected=restoredIndex(prior,orphan)
    if (!encodeRecord(expected).equals(change.after)) throw Error('Restore changed unrelated progress.')
    return verifyReferences(lock,expected)
  }
  const bytes = readGenerationPart(lock.dir, orphan.id, 'manifest')
  if (checksum(bytes) !== orphan.hash) throw Error('Changed orphan manifest.')
  const manifest = decodeRecord(bytes, 'manifest', ownedGame(lock), orphan.id)
  const key = fingerprintId(manifest.build)
  const index = prior.histories.findIndex(row => row.fingerprint === key)
  const history = prior.histories[index]
  if (history?.current.id !== orphan.id || history.current.hash !== orphan.hash ||
      manifest.clock !== 'none' || !manifest.payloads.battery ||
      fs.lstatSync(join(lock.dir, 'generations', orphan.id, 'state.bin'), {throwIfNoEntry: false}))
    throw Error('Expected one orphaned cartridge.')
  for (const name of Object.keys(manifest.payloads)) {
    if (name === 'state') continue
    const part = readGenerationPart(lock.dir, orphan.id, name, manifest)
    try { decodePart(part, manifest, name) }
    catch { throw Error('Changed orphan data.') }
  }
  const expected = structuredClone(prior)
  expected.revision++
  expected.histories[index].current = candidate.histories[index]?.current
  if (!encodeRecord(expected).equals(change.after)) throw Error('Adoption changed other references.')
  const rest = structuredClone(prior)
  if (history.previous) rest.histories[index] = {...history, current: history.previous, previous: null}
  else rest.histories.splice(index, 1)
  verifyReferences(lock, rest)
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
    if (completed) verifyReferences(lock, index)
    else verifyPrior(lock, change)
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

export function commitTransition(lock, operation, base, candidate, id = randomBytes(16).toString('hex'), orphan) {
  const state = classifyIndexes(lock)
  const repair=operation==='restore' && !state.journal && !state.uncertain &&
    state.usable && (!state.current.bytes || !state.previous.bytes)
  const before=state.current.bytes ?? state.previous.bytes
  if ((!state.writable && !repair) || !before?.equals(encodeRecord(base)))
    throw Error('Resolve earlier changes before changing position')
  const after = encodeRecord(candidate)
  const bytes = pack(id, operation, before, after, state.previous.bytes ? checksum(state.previous.bytes) : null, orphan)
  const change = unpack(bytes, ownedGame(lock))
  verifyPrior(lock, change)
  verifyReferences(lock, change.candidate)
  if (operation==='restore') checkRestoreIndexes(lock,classifyIndexes(lock))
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
  if (repair && state.previous.status==='invalid') preserveDamaged(lock,'game.previous.json')
  if (!state.previous.bytes?.equals(before)) {
    replaceIndex(lock, 'game.previous.json', state.previous.bytes, before)
    syncDirectory(lock.dir)
  }
  requireJournal(lock, bytes)
  if (repair && state.current.status==='invalid') preserveDamaged(lock,'game.json')
  replaceIndex(lock, 'game.json', state.current.bytes, after)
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

export function resolveTransition(lock, expected) {
  const state = classifyIndexes(lock)
  // Neither the journal nor loose generations authorize a write on their own.
  if (state.readOnly) return {outcome: 'read-only'}
  let entry = active.get(lock)
  if (!state.journal && !entry) return {outcome: 'none'}
  const bytes = entry?.bytes ?? readPrivate(join(lock.dir, journal), limit)
  const change = unpack(bytes, ownedGame(lock))
  if (expected && (expected.id !== change.id || expected.operation !== change.operation))
    throw Error('Another transition needs recovery.')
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
  verifyPrior(lock, change)
  let complete = false
  if (candidateVisible) {
    try {
      verifyReferences(lock, change.candidate)
      complete = true
    } catch (error) {
      if (error.code && error.code !== 'ENOENT') throw error
      // Recheck the protected position before falling back. Nothing from
      // the damaged candidate is mixed into the previous index.
      verifyPrior(lock, change)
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
