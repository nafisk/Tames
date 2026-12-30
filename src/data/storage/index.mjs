import fs from 'node:fs'
import {isDeepStrictEqual} from 'node:util'
import {randomUUID} from 'node:crypto'
import {dirname, isAbsolute, join} from 'node:path'
import {ownedGame, protectPublication, publicationPending} from '../lock.mjs'
import {checkPrivateDirectory, publishWindowsFile, readPrivate, readWindowsRecord,
  renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {checkGame, checksum, expect, fingerprintId, limits, number, text} from '../../contracts/records.mjs'
import {gbaSave} from '../../systems/mgba/compat.mjs'
import {decodeRecord, emptyIndex, emptyIndexV2, indexV1Codec, indexV2Codec, requireHistoryRoom} from './schema.mjs'
import {canTravel} from '../../systems/cartridge.mjs'
import {stateRomId} from '../../systems/mgba/state.mjs'
import {decodePart, inspectSlotEvidence, readerIds, readGeneration, slotEvidence} from './read.mjs'

// A live worker binds its local registration to the game lease. Offline
// conversions and archive readers retain their own compatibility rules.
const owners = new WeakMap()
export function bindSaveOwner(lock, owner) {
  ownedGame(lock)
  if (owners.has(lock)) throw Error('Save owner already registered.')
  owners.set(lock, owner)
}

export function checkSaveOwner(lock) {
  owners.get(lock)?.authorize()
  lock.assertHeld()
}

const windows = process.platform === 'win32'
const pending = new WeakMap()
const primary = 'game.json'
const fallback = 'game.previous.json'

// A kill between replacing the two indexes can leave two identical copies.
function pairedRevisions(current, previous, bytes, priorBytes, journal) {
  if (!previous && current.revision > 1) return false
  if (previous && previous.revision + 1 !== current.revision) return bytes.equals(priorBytes)
  // Never let a missing or reordered list make previously pinned generations
  // eligible for cleanup. Only the newly committed position can join it.
  const prior = previous?.autosaves
  if (isDeepStrictEqual(current.autosaves, prior)) return true
  // Only an adoption journal can retire an incomplete Resume checkpoint.
  // Replay verifies the cartridge proof and mirrors both copies before use.
  if (journal && prior && isDeepStrictEqual(prior[0],previous.automatic) &&
      isDeepStrictEqual(current.autosaves ?? [],prior.slice(1))) return true
  return isDeepStrictEqual(current.autosaves, [current.automatic, ...(prior ?? []).slice(0,4)])
}

function decodePair(codec, game, {current, previous = null}, adoption) {
  const head = codec.decode(current, game)
  const prior = previous === null ? null : codec.decode(previous, game)
  expect(pairedRevisions(head, prior, current, previous, adoption), 'index pair')
  expect(head.histories.length || !prior?.histories.length, 'missing automatic history')
  return {current: head, previous: prior}
}

export function decodeIndexesV2(game, copies, adoption = false) {
  return decodePair(indexV2Codec, game, copies, adoption)
}

// Read both copies together. An absent, unpaired or mixed store cannot
// grant permission to launch. The owner handles first use separately.
export function inspectIndexesV2(dir, game) {
  return inspectPassiveIndexes(dir, game)
}

export function inspectPassiveIndexes(dir, game, allowV1) {
  checkPrivateDirectory(dir)
  const names = fs.readdirSync(dir)
  if (names.includes('transition.json'))
    throw Object.assign(Error('Pending save transition.'), {code: 'EUNCERTAIN'})
  if (names.every(name => name === 'session.lock')) return null
  if (!names.includes('session.lock')) throw Error('Missing session lock.')
  const bytes = {
    current: readPrivate(join(dir, primary), limits.index),
    previous: names.includes(fallback) ? readPrivate(join(dir, fallback), limits.index) : null
  }
  let copies
  try { copies = decodeIndexesV2(game, bytes) }
  catch (error) {
    if (game.system !== 'gba' || !allowV1?.()) throw error
    copies = decodeIndexesV2(game, convertIndexesV1(game, bytes))
  }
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

// Build a pair from the sealed copy even if the live pair is half converted.
// A newly initialized game has no previous revision. Mirror its sole copy.
export function upgradeIndexCopies(lock, source) {
  const game = ownedGame(lock)
  const copies = convertIndexesV1(game,{
    current:readPrivate(join(source,primary),limits.index),
    previous:fs.lstatSync(join(source,fallback),{throwIfNoEntry:false}) ?
      readPrivate(join(source,fallback),limits.index) : null
  })
  copies.previous ??= copies.current
  const pair = decodeIndexesV2(game,copies)
  verifyReferences(lock,pair.current)
  verifyReferences(lock,pair.previous)
  return new Map([[primary,copies.current],[fallback,copies.previous]])
}

// Only a reserved ticket carries visibility evidence. Preserve zero for a
// first direct launch, distinct from null on activity copied from v1.
export function launchActivityV2(game, ticket, {path, playedAt}) {
  checkGame(game)
  expect(!ticket.unlisted && ticket.key === game.system + '/' + game.digest, 'launch ticket')
  number(ticket.order, 1)
  number(ticket.visibility)
  number(playedAt, 0, 8640000000000000)
  text(path, 4096)
  expect(isAbsolute(path), 'game location')
  return {order: ticket.order, path, playedAt, visibility: ticket.visibility}
}

// The catalog owner still checks hidden status, order and the cleared watermark.
export function activityForVisibility(index, visibility) {
  if (index.version !== 2 || !Number.isSafeInteger(visibility) || visibility < 1 ||
      index.activity?.visibility !== visibility || !index.automatic?.ref) return null
  return {...index.activity}
}

function inspect(dir, game, name, codec) {
  const path = join(dir, name)
  if (!fs.lstatSync(path, {throwIfNoEntry: false})) return {status: 'missing'}
  try {
    const record = windows ? readWindowsRecord(path, limits.index) : {bytes:readPrivate(path, limits.index)}
    return {status: 'valid', ...record, index: codec.decode(record.bytes, game)}
  } catch (error) {
    return {status: 'invalid', error}
  }
}

// Do not parse or replay a journal to decide whether any index survives.
export function classifyIndexes(lock) {
  return classify(lock, indexV1Codec)
}

// Settings and verified flat-save copies cannot name a generation. Check
// them only for cleanup, leaving ordinary index reads independent of them.
function knownCopies(dir, {current, previous, sideFiles}) {
  const migrations = [current.index.migration, previous.index?.migration].filter(Boolean)
  if (!!migrations.length !== sideFiles.includes('v1')) return false
  try {
    checkPrivateDirectory(dir)
    const root = dirname(dirname(dirname(dir)))
    if (fs.lstatSync(join(root, 'upgrade.json'), {throwIfNoEntry:false})) return false
    for (const name of sideFiles) {
      const path = join(dir, name)
      if (name === 'settings.json' || name === 'settings.last-good.json') {
        readPrivate(path, 65536)
      } else if (/^settings-backup-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(name)) {
        checkPrivateDirectory(path)
        for (const file of fs.readdirSync(path)) {
          if (!['settings.json', 'last-good.json'].includes(file)) return false
          readPrivate(join(path, file), 65536)
        }
      } else if (name === 'v1') {
        checkPrivateDirectory(path)
        const files = new Set(fs.readdirSync(path))
        if (files.delete('last.json')) readPrivate(join(path, 'last.json'), 65536)
        for (const [part, ext, limit] of [['checkpoint', '.json', 8 << 20], ['battery', '.srm', gbaSave.maxima.battery]]) {
          const file = current.index.game.digest + ext
          const hash = files.delete(file) ? checksum(readPrivate(join(path, file), limit)) : null
          if (migrations.some(copy => copy[part] !== hash)) return false
        }
        if (files.size) return false
      } else return false
    }
    return true
  } catch { return false }
}

export function classifyIndexesV2(lock) {
  const state = classify(lock, indexV2Codec)
  if (state.cleanable) state.cleanable = knownCopies(lock.dir, state)
  lock.assertHeld()
  return state
}

function classify(lock, codec) {
  const state = inspectCopies(lock.dir, ownedGame(lock), codec)
  const uncertain = publicationPending(lock)
  const writable = state.paired && !state.journal && !uncertain
  const cleanable = writable && (codec === indexV1Codec || state.traceable)
  lock.assertHeld()
  return {...state,uncertain,writable,cleanable}
}

// A browser can observe the two indexes without acquiring a write lock.
// Only classifyIndexes can grant permission to publish or reclaim data.
export function inspectIndexes(dir,game) {
  return inspectCopies(dir, game, indexV1Codec)
}

function inspectCopies(dir, game, codec) {
  const current = inspect(dir,game,primary,codec)
  const previous = inspect(dir,game,fallback,codec)
  const names = fs.readdirSync(dir)
  const empty = names.every(name => name === 'session.lock')
  const journal = names.includes('transition.json')
  const usable = current.status === 'valid' || previous.status === 'valid'
  const paired = current.status === 'valid' && (previous.status === 'valid' || previous.status === 'missing') &&
    pairedRevisions(current.index, previous.index, current.bytes, previous.bytes, journal) &&
    (codec !== indexV2Codec || (current.index.migration?.phase !== 'staged' &&
      (!!current.index.histories.length || !previous.index?.histories.length)))
  const state = {current,previous,empty,journal,usable,paired,readOnly:!empty && !usable}
  if (codec === indexV2Codec) {
    state.traceable = paired && [current.index, previous.index].every(copy =>
      copy?.automatic !== 'unresolved' && copy?.migration?.phase !== 'staged')
    state.sideFiles = names.filter(name => !['session.lock', primary, fallback, 'generations'].includes(name))
  }
  return state
}

function requireEmpty(lock) {
  ownedGame(lock)
  if (fs.readdirSync(lock.dir).some(name => name !== 'session.lock'))
    throw Error('Save data exists without a usable index. Inspect it or copy it elsewhere.')
}

function bootstrap(lock, game, codec) {
  requireEmpty(lock)
  // Stage beside the game, on its volume. After a crash an unpublished
  // bootstrap cannot be confused with data from a previously played game.
  const file = join(dirname(lock.dir), '.initial-' + randomUUID())
  const bytes = codec.encode(codec === indexV2Codec ? emptyIndexV2(game) : emptyIndex(game))
  try {
    writeNew(file, bytes)
    if (!readPrivate(file, limits.index).equals(bytes)) throw Error('Initial index verification failed')
    requireEmpty(lock)
    if (windows) publishWindowsFile(lock, file, join(lock.dir, primary), bytes, null)
    else renameExclusive(file, join(lock.dir, primary))
  } finally {
    try { fs.unlinkSync(file) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

export function initializeIndex(lock) {
  return initialize(lock, indexV1Codec)
}

export function initializeIndexV2(lock, staged) {
  return initialize(lock, indexV2Codec, staged)
}

// WIN13 flushes each promotion. Reopen the selected records for write
// access as a pair as well, including on retry after a visible replacement.
export function syncIndexes(lock, current, previous) {
  if (!windows) return syncDirectory(lock.dir)
  for (const [name, bytes] of [[fallback, previous], [primary, current]]) {
    if (bytes && !readPrivate(join(lock.dir, name), limits.index, {sync:true}).equals(bytes))
      throw Error('Save index changed during confirmation.')
  }
}

function initialize(lock, codec, staged) {
  const game = ownedGame(lock)
  let state = classify(lock, codec)
  if (state.empty) {
    bootstrap(lock, game, codec)
    state = classify(lock, codec)
  }
  if (!state.writable) throw Error('Resolve the pending save or inspect the indexes before saving.')
  const index = state.current.index
  if (codec === indexV2Codec) {
    if (index.automatic === 'unresolved') throw Error('Resolve conflicting saves before writing.')
    if (!index.revision) {
      const folder = join(lock.dir, 'generations')
      if (fs.lstatSync(folder, {throwIfNoEntry:false})) {
        checkPrivateDirectory(folder)
        if (fs.readdirSync(folder).some(name => name !== staged?.id))
          throw Error('Inspect unreferenced progress before saving.')
      }
    }
  }
  lock.recordOwner()
  if (windows) syncIndexes(lock, state.current.bytes, state.previous.bytes)
  else if (index.revision === 0) {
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

export function checkpointIndex(index, build, ref, timing) {
  const next = structuredClone(index)
  const key = fingerprintId(build)
  if (index.version === 2) requireHistoryRoom(index, key)
  const entry = next.histories.find(history => history.fingerprint === key)
  if (entry) {
    entry.previous = entry.current
    entry.current = {...ref}
  } else next.histories.push({fingerprint: key, current: {...ref}, previous: null})
  if (index.version === 2) {
    if (index.automatic === 'unresolved') throw Error('Resolve conflicting saves first.')
    if (index.automatic !== 'empty') next.fallback = structuredClone(index.automatic)
    next.automatic = {fingerprint: key, ref: {...ref}}
    // Count active time on this branch. A delayed publication retains one
    // real capture, never several copies to fill missed intervals.
    if (timing && Math.floor(timing.activeMs / 10000) > Math.floor(timing.previousMs / 10000))
      next.autosaves = [next.automatic, ...(next.autosaves ?? []).slice(0, 4)]
  }
  next.revision++
  return next
}

function references(index, verify) {
  for (const history of index.histories) {
    verify(history.current, history.fingerprint, undefined, true)
    verify(history.previous, history.fingerprint)
  }
  for (const [i,slot] of index.slots.entries()) if (slot) verify(slot.ref, null, i)
  verify(index.undo)
  if (index.version === 2) {
    verify(index.preReset)
    if (index.fallback) verify(index.fallback.ref, index.fallback.fingerprint)
    for (const [i,entry] of (index.autosaves ?? []).entries()) {
      // The boundary capture already appears as this build's current ref.
      // All other uses, including manual copies, remain independent pins.
      if (i || !isDeepStrictEqual(entry,index.automatic)) verify(entry.ref, entry.fingerprint)
    }
  }
  for (const pin of index.pins) verify(pin)
  if (index.migration) verify(index.migration.ref)
}

export function checkSavePicture(frame) {
  for (let i = 3; i < frame.length; i += 4)
    if (frame[i] !== 255) throw Error('Invalid checkpoint picture.')
}

function verifyOrphan(files, game, index, ref, fingerprint, positions) {
  if (files.has('state.bin') || files.has('clock.bin')) throw Error('Unexpected cartridge contents.')
  const manifest = decodeRecord(files.get('manifest.json'), 'manifest', game, ref.id)
  positions.route(index, manifest, fingerprint)
  if (!canTravel(manifest))
    throw Error('Unverified cartridge.')
  decodePart(files.get('battery.srm'), manifest, 'battery')
  if (files.has('frame.bin')) checkSavePicture(decodePart(files.get('frame.bin'), manifest, 'frame'))
}

// Check the displayed pair and only the surviving cartridge's payloads.
// The owner still verifies every position and live lease before adoption.
export function inspectOrphanV2({dir, row, index, previous, positions}) {
  try { return verifySurvivor(dir, row.game, index, previous, positions) }
  catch { return false }
}

function verifySurvivor(dir, game, index, previous, positions) {
  const orphan = index.automatic.ref
  if (!orphan || !fs.lstatSync(join(dir, 'session.lock')).isFile()) return false
  const state = inspectCopies(dir, game, indexV2Codec)
  if (!state.traceable || state.journal || !isDeepStrictEqual(state.current.index, index) ||
      !isDeepStrictEqual(state.previous.index ?? null, previous) || !knownCopies(dir, state)) return false
  positions.tag(index)
  const files = inspectSlotEvidence(dir, orphan)
  positionUses([previous, index], orphan, (copy, ref, fingerprint) =>
    verifyOrphan(files, game, copy, ref, fingerprint, positions))
  return true
}

export function verifyPortablePositionsV2(lock, state, positions, {romId, orphan},
    before = state.current.index, after = before, expected) {
  const mirrored = !!orphan && before.revision + 1 === after.revision &&
    isDeepStrictEqual(state.current.index,after) && isDeepStrictEqual(state.previous.index,after)
  return verifyUses(lock, state, before, after, state.previous.index, expected, undefined,
    {positions,romId,orphan,mirrored})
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
  references(index, verify)
  return verified
}

// Compare uses across both durable indexes and the proposed successor.
// A slot can survive its own bad payload, never a conflicting identity,
// shared use, unverified new reference or a change to its saved metadata.
export function verifyPositionsV2(lock, state, before = state.current.index, after = before,
    previous = state.previous.index, expected, recovery) {
  return verifyUses(lock, state, before, after, previous, expected, recovery)
}

function positionUses(indexes, orphan, checkOrphan) {
  const uses = new Map()
  for (const index of new Set(indexes)) {
    if (!index) continue
    references(index, (ref, fingerprint, slot, current) => {
      if (!ref) return
      // Only the active history may use the missing state, in either index.
      if (ref.id === orphan?.id) {
        if (!current || !isDeepStrictEqual(index.automatic.ref, orphan) || ref.hash !== orphan.hash)
          throw Error('The missing checkpoint is still protected.')
        return checkOrphan(index, ref, fingerprint)
      }
      const use = uses.get(ref.id) ?? {ref, slot}
      if (use.ref.hash !== ref.hash || (fingerprint && use.fingerprint && fingerprint !== use.fingerprint))
        throw Error('Conflicting save references.')
      if (slot !== use.slot) use.slot = undefined
      if (fingerprint) use.fingerprint = fingerprint
      uses.set(ref.id, use)
    })
  }
  return uses
}

function verifyUses(lock, state, before, after, previous, expected, recovery, portable) {
  const lookup = portable?.positions.saveProfile ?? state.lookup ?? owners.get(lock)?.lookup
  const leased = readerIds(lock)
  const uses = positionUses([previous, before, after], portable?.orphan, (index, ref, fingerprint) => {
    if (readerIds(lock).has(ref.id)) throw Error('The missing checkpoint is still protected.')
    const files = slotEvidence(lock, ref, portable.mirrored)
    verifyOrphan(files, ownedGame(lock), index, ref, fingerprint, portable.positions)
  })
  const damaged = new Map()
  for (const {ref, fingerprint, slot} of uses.values()) {
    let data
    try {
      data = readGeneration(lock, ref, lookup)
      if (fingerprint && fingerprintId(data.manifest.build) !== fingerprint)
        throw Error('Checkpoint belongs to another emulator build')
    } catch (error) {
      if (slot === undefined || leased.has(ref.id) || before.version !== 2 || !before.revision ||
          !state.traceable || state.journal || !knownCopies(lock.dir, state) ||
          before.slots[slot]?.ref.id !== ref.id ||
          (slot !== recovery?.slot && !isDeepStrictEqual(before.slots[slot], after.slots[slot])) ||
          (error.code && error.code !== 'ENOENT' && !error.code.startsWith('Z_'))) throw error
      const files = slotEvidence(lock, ref)
      damaged.set(ref.id, Array.from(files, ([name,bytes]) => [name,checksum(bytes)]))
      continue
    }
    if (portable) {
      if (stateRomId(data.payloads.state, data.manifest.game.system) !== portable.romId) throw Error('Wrong checkpoint game.')
      checkSavePicture(data.payloads.frame)
    }
  }
  if (expected && !isDeepStrictEqual(expected, damaged)) throw Error('Damaged slot changed during publication.')
  if (recovery) {
    if (!damaged.has(before.slots[recovery.slot].ref.id)) throw Error('Slot no longer needs recovery.')
    recovery.recheck?.()
  }
  lock.assertHeld()
  return damaged
}

function matches(copy, bytes) {
  return bytes ? copy.status === 'valid' && copy.bytes.equals(bytes) : copy.status === 'missing'
}

export function replaceIndex(lock, name, expected, bytes) {
  return replace(lock, name, expected, bytes, indexV1Codec)
}

// After adoption the prior image points at a missing state. Mirror the
// committed successor while its checked journal still protects both images.
export function mirrorAdoptionV2(lock, before, after) {
  replace(lock, fallback, before, after, indexV2Codec)
}

function replace(lock, name, expected, bytes, codec, info) {
  if (!publicationPending(lock) || ![primary, fallback].includes(name))
    throw Error('Expected an active index publication')
  codec.decode(bytes, ownedGame(lock))
  const dest = join(lock.dir, name)
  const temp = join(lock.dir, '.index-' + randomUUID())
  try {
    writeNew(temp, bytes)
    if (windows) {
      checkSaveOwner(lock)
      return publishWindowsFile(lock, temp, dest, bytes, expected ?
        {info:info ?? readWindowsRecord(dest, limits.index).info, bytes:expected} : null)
    }
    if (!readPrivate(temp, limits.index).equals(bytes)) throw Error('Index staging verification failed')
    if (!matches(inspect(lock.dir, ownedGame(lock), name, codec), expected)) throw Error('Save index changed during publication')
    checkSaveOwner(lock)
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
  return publish(lock, base, candidate, indexV1Codec)
}

export function publishIndexV2(lock, base, candidate, lookup = owners.get(lock)?.lookup) {
  if (base.automatic === 'unresolved' || candidate.migration?.phase === 'staged')
    throw Error('Resolve the pending save before publication.')
  if (base.migration && !isDeepStrictEqual(base.migration, candidate.migration))
    throw Error('Preserve the migration evidence.')
  const changed = JSON.stringify(base.automatic) !== JSON.stringify(candidate.automatic)
  const rotates = !isDeepStrictEqual(base.autosaves, candidate.autosaves)
  if (changed) {
    const {ref} = candidate.automatic
    const {manifest} = readGeneration(lock, ref, lookup)
    const timing = rotates && {activeMs:manifest.activeMs, previousMs:base.automatic.ref
      ? readGeneration(lock,base.automatic.ref,lookup).manifest.activeMs : 0}
    const expected = checkpointIndex(base, manifest.build, ref, timing)
    if (manifest.parent !== (base.automatic?.ref?.id ?? null) ||
        !indexV2Codec.encode(expected).equals(indexV2Codec.encode(candidate)))
      throw Error('Unexpected checkpoint successor.')
  } else if (rotates || JSON.stringify(base.histories) !== JSON.stringify(candidate.histories) ||
      JSON.stringify(base.fallback) !== JSON.stringify(candidate.fallback))
    throw Error('Metadata edits must preserve the automatic save.')
  return publish(lock, base, candidate, indexV2Codec, undefined, lookup)
}

// Construct the only combined checkpoint and activity change here.
// Ordinary checkpoint publications still require an exact successor.
export function publishSlotOpenV2(lock, base, slot, ref, ticket, launch) {
  const source = base.slots[slot-1]?.ref
  if (!source || base.automatic !== 'empty' || !base.revision || !Number.isInteger(slot))
    throw Error('Expected a manual-only save.')
  const {manifest} = readGeneration(lock,ref,owners.get(lock)?.lookup)
  if (!isDeepStrictEqual(source,ref) && manifest.parent !== source.id)
    throw Error('Expected a copy of the selected slot.')
  const next = checkpointIndex(base,manifest.build,ref)
  next.activity = launchActivityV2(base.game,ticket,launch)
  return publish(lock,base,next,indexV2Codec)
}

export function publishFirstOpenV2(lock, base, ref, ticket, launch) {
  if (base.revision !== 0) throw Error('Expected a first launch.')
  const {manifest} = readGeneration(lock, ref, owners.get(lock)?.lookup)
  if (manifest.parent !== null) throw Error('Expected an original checkpoint.')
  const next = checkpointIndex(base, manifest.build, ref)
  next.activity = launchActivityV2(base.game, ticket, launch)
  return publish(lock, base, next, indexV2Codec)
}

// Only an empty store may take its automatic position from the flat save.
// Later verification changes the evidence phase, never a position or pin.
export function publishMigrationV2(lock, base, source, ref) {
  if (!base.revision && !base.migration && ref) {
    const {manifest} = readGeneration(lock, ref)
    if (manifest.parent !== null) throw Error('Expected an original checkpoint.')
    const next = checkpointIndex(base,manifest.build,ref)
    next.migration = {...source,ref,phase:'converted',revision:next.revision}
    return publish(lock,base,next,indexV2Codec)
  }
  if (source || ref || base.migration?.phase !== 'converted' || !base.automatic?.ref)
    throw Error('Expected a converted save.')
  const next = structuredClone(base)
  next.migration.phase = 'verified'
  next.migration.revision = ++next.revision
  return publish(lock,base,next,indexV2Codec)
}

// The recovery path can change only the lock or the one archived slot.
// Ordinary publication cannot request either exception.
export function publishSlotRecovery(lock, base, number, archive) {
  const slot = number - 1
  const next = structuredClone(base)
  const target = next.slots[slot]
  if (base.automatic === 'unresolved' || !target || (archive ? target.locked : !target.locked))
    throw Error('Review the slot and unlock separately before clearing.')
  if (archive) next.slots[slot] = null
  else target.locked = false
  next.revision++
  return publish(lock,base,next,indexV2Codec,{slot,recheck:archive})
}

function publish(lock, base, candidate, codec, recovery, lookup = owners.get(lock)?.lookup) {
  const state = classify(lock, codec)
  if (!state.writable || !state.current.bytes.equals(codec.encode(base)) ||
      candidate.revision !== base.revision + 1) throw Error('Pending or stale save revision')
  const next = codec.encode(candidate)
  const decoded = codec.decode(next, ownedGame(lock))
  let damaged
  if (codec === indexV2Codec)
    damaged = verifyPositionsV2(lock, {...state, lookup}, state.current.index, decoded, state.previous.index, undefined, recovery)
  else {
    verifyReferences(lock, state.current.index)
    verifyReferences(lock, decoded)
  }
  owners.get(lock)?.publishing?.(next, base.revision || state.previous.bytes ? state.current.bytes : null)
  const change = {base: state.current.bytes, prior: state.previous.bytes, damaged, recovery,
    currentInfo:state.current.info, previousInfo:state.previous.info, next, codec, lookup, release:protectPublication(lock)}
  pending.set(lock, change)
  try { return retryPublication(lock) }
  catch (error) {
    if (!windows) throw error
    // A failed stage can be retried normally only while both original
    // names still identify the same records and WIN13 ruled out a move.
    if (error.code !== 'EUNCERTAIN') {
      const now = classify(lock, codec)
      if (!now.journal && matches(now.current, change.base) && matches(now.previous, change.prior) &&
          isDeepStrictEqual(now.current.info, change.currentInfo) &&
          isDeepStrictEqual(now.previous.info, change.previousInfo)) {
        pending.delete(lock)
        change.release()
        throw error
      }
    }
    throw Object.assign(Error('Unconfirmed save.', {cause:error}), {code:'EUNCERTAIN'})
  }
}

// Receipt recovery is read-only. Never repair an unexpected pair from the
// caller's evidence, or decide another operation's journal on its behalf.
export function confirmPublication(lock, positions, proof) {
  function inspect() {
    checkSaveOwner(lock)
    const state = classifyIndexesV2(lock)
    if (!state.writable || state.current.index.revision !== proof.revision ||
        checksum(state.current.bytes) !== proof.current ||
        (state.previous.bytes ? checksum(state.previous.bytes) : null) !== proof.previous ||
        state.current.index.automatic.fingerprint !== positions.destination)
      throw Error('Unconfirmed save.')
    verifyPositionsV2(lock, state)
    positions.read(lock.dir, state.current.index)
    lock.assertHeld()
    return state
  }
  const state = inspect()
  syncIndexes(lock, state.current.bytes, state.previous.bytes)
  return inspect().current.index
}

export function retryPublication(lock, expected) {
  checkSaveOwner(lock)
  const game = ownedGame(lock)
  const change = pending.get(lock)
  if (!change) throw Error('No pending save to retry')
  const {base, prior, next, codec} = change
  // A lock can outlive many writes. A stale queue job must never finish
  // a different in-flight publication, even one on the same revision.
  if (expected && !next.equals(codec.encode(expected))) throw Error('Different save pending.')
  const before = codec.decode(base, game)
  const after = codec.decode(next, game)
  const state = classify(lock, codec)
  const visible = matches(state.current, next)
  if (state.journal || (!visible && !matches(state.current, base)))
    throw Error('Save index changed. Inspect both copies before continuing.')
  const verify = copies => {
    if (codec === indexV2Codec)
      verifyPositionsV2(lock, {...copies, lookup:change.lookup}, before, after, prior ? codec.decode(prior, game) : null,
        change.damaged, change.recovery)
    else {
      verifyReferences(lock, before)
      verifyReferences(lock, after)
    }
  }
  verify(state)
  // A rolled-back first import can leave two identical revision-zero indexes.
  const expectedFallback = before.revision > 0 || prior ? base : undefined
  const clearing = !!change.recovery?.recheck
  const mirrored = clearing && visible && matches(state.previous,next)
  if (!mirrored && !matches(state.previous, expectedFallback)) {
    if (visible || !expectedFallback || !matches(state.previous, prior))
      throw Error('Previous save changed. Preserve both copies.')
    replace(lock, fallback, prior, base, codec, change.previousInfo)
  }
  if (expectedFallback && (!windows || !visible)) syncIndexes(lock, null, expectedFallback)
  if (!visible) replace(lock, primary, base, next, codec, change.currentInfo)
  // Even if the rename is already visible on retry, this flush is mandatory.
  syncIndexes(lock, next, mirrored ? next : expectedFallback)
  let confirmed = classify(lock, codec)
  // After explicit archival, both copies must release the damaged slot
  // before the owner can retire its remaining bytes.
  if (clearing && !mirrored && matches(confirmed.current,next) && matches(confirmed.previous,base)) {
    verify(confirmed)
    replace(lock, fallback, base, next, codec, confirmed.previous.info)
    syncIndexes(lock, next, next)
    confirmed = classify(lock, codec)
  }
  if (confirmed.journal || !confirmed.paired || !matches(confirmed.current, next) ||
      !matches(confirmed.previous, clearing ? next : expectedFallback))
    throw Error('Could not confirm the published indexes')
  verify(confirmed)
  checkSaveOwner(lock)
  pending.delete(lock)
  change.release()
  return after
}
