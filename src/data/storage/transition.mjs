import fs from 'node:fs'
import {isDeepStrictEqual} from 'node:util'
import {acceptsPresentation, isPackedPicture} from '../../contracts/receipt.mjs'
import {generationSnapshot} from '../../contracts/snapshot.mjs'
import {saveProfile} from '../../systems/mgba/compat.mjs'
import {decodePart, readGeneration, retirementName} from './read.mjs'
import {randomBytes, randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {ownedGame, protectPublication} from '../lock.mjs'
import {publishWindowsDirectory, publishWindowsFile, readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {canTravel} from '../../systems/cartridge.mjs'
import {v2Registry} from '../../systems/registry.mjs'
import {checkId, checkRef, checksum, fields, fingerprintId, hash, limits, number} from '../../contracts/records.mjs'
import {decodeRecord, encodeRecord, indexV2Codec, readGenerationPart} from './schema.mjs'
import {checkSaveOwner, checkpointIndex, classifyIndexes, classifyIndexesV2, decodeIndexesV2, replaceIndex, verifyPositionsV2,
  mirrorAdoptionV2, syncIndexes, verifyPortablePositionsV2, verifyReferences} from './index.mjs'

const windows = process.platform === 'win32'
const journal = 'transition.json'
const limit = 3 * limits.index
const active = new WeakMap()

// Both complete indexes remain pinned while the journal exists. The game
// index itself is the commit point, not the presence of the candidate here.
function pack(id, operation, before, after, previous, orphan, version = 1, proof) {
  checkId(id)
  if (version === 2 && (['adopt','import'].includes(operation) !== !!proof?.adoption))
    throw Error('Missing or unexpected cartridge proof.')
  if (proof) {
    if (orphan !== undefined || !transitionOperations.includes(operation)) throw Error('Invalid branch operation.')
  } else if (operation === 'adopt' || operation === 'restore') checkRef(orphan)
  else if (orphan !== undefined) throw Error('Unexpected orphan reference')
  if ((!proof && !['load', 'undo', 'import', 'adopt', 'restore'].includes(operation)) ||
      (previous !== null && (typeof previous !== 'string' || !/^[0-9a-f]{64}$/.test(previous))))
    throw Error('Invalid transition metadata')
  const record = {version, id, operation, previous, orphan, ...proof,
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
    ? decodeIndexesV2(game, {previous: before, current: after}, operation === 'adopt' && !!record.adoption)
    : {previous: decodeRecord(before, 'index', game), current: decodeRecord(after, 'index', game)}
  const proof = version === 2 && Object.hasOwn(record, 'phase')
    ? evidence(prior, candidate, record.damage, record.adoption) : undefined
  if ((!prior.revision && operation !== 'import') || candidate.revision !== prior.revision + 1 ||
      !pack(id, operation, before, after, previous, orphan, version, proof).equals(bytes))
    throw Error('Invalid transition record')
  return {id, operation, previous, before, after, prior, candidate, orphan, ...proof}
}

export const transitionOperations = Object.freeze(['load', 'undo', 'reset', 'restore', 'adopt', 'import', 'recover'])

function branchRefs(index) {
  return [index.undo, index.preReset, index.migration?.ref, ...index.pins,
    ...index.slots.map(slot => slot?.ref),
    ...(index.autosaves ?? []).map(entry => entry.ref),
    ...index.histories.flatMap(row => [row.current, row.previous])]
}

// Derive the pin set from both images, including the pins a successful
// operation would release. A journal cannot supply independent references.
function evidence(prior, candidate, damage, adoption) {
  hash(damage)
  const pins = new Map()
  for (const index of [prior, candidate]) {
    for (const ref of branchRefs(index)) if (ref) {
      if (pins.has(ref.id) && pins.get(ref.id).hash !== ref.hash) throw Error('Conflicting transition pins.')
      pins.set(ref.id, ref)
    }
  }
  if (adoption !== undefined) {
    fields(adoption, ['romId','ref','manifest','seeded','target'])
    const {romId, ref, manifest, seeded, target} = adoption
    number(romId, 0, 0xffffffff)
    checkRef(ref)
    checkRef(target)
    const bytes = encodeRecord(manifest)
    decodeRecord(bytes, 'manifest', prior.game, ref.id)
    if (checksum(bytes) !== ref.hash || !canTravel(manifest) ||
        seeded !== manifest.payloads.battery.hash || !isDeepStrictEqual(target,candidate.automatic.ref))
      throw Error('Invalid cartridge trial evidence.')
  }
  return {phase:'presented', revision:prior.revision, pins:[...pins.values()], damage, ...(adoption && {adoption})}
}

const damageStamp = damaged => checksum(JSON.stringify([...damaged].sort(([a], [b]) => a.localeCompare(b))))
const previousHash = state => state.previous.bytes ? checksum(state.previous.bytes) : null

// Select only a reference already named in an authoritative history. For a
// previous generation, swap the two names so the newer save stays pinned.
export function selectHistoryV2(prior, ref) {
  checkRef(ref)
  const next = structuredClone(prior)
  const same = item => item?.id === ref.id && item.hash === ref.hash
  const rows = next.histories.filter(row => same(row.current) || same(row.previous))
  if (rows.length !== 1 || same(prior.automatic.ref)) throw Error('Review the available positions again.')
  const [row] = rows
  if (same(row.previous)) [row.current,row.previous] = [row.previous,row.current]
  if (prior.automatic.ref) next.fallback = structuredClone(prior.automatic)
  next.automatic = {fingerprint:row.fingerprint, ref:row.current}
  next.revision++
  return next
}

function verifyConversion(before, {manifest}) {
  if (manifest.parent !== before.manifest.id ||
      fingerprintId(manifest.build) === fingerprintId(before.manifest.build) ||
      ['frameNumber','activeMs','capturedAt','cartridge','clock','width','height'].some(key =>
        manifest[key] !== before.manifest[key]) ||
      ['frame','battery','clock'].some(key => manifest.payloads[key]?.hash !== before.manifest.payloads[key]?.hash))
    throw Error('Recovery changed the selected position.')
}

function verifyHistory(lock, positions, prior, candidate) {
  const target = candidate.automatic.ref
  const data = positions ? positions.read(lock.dir,candidate) : readGeneration(lock,target)
  const existing = prior.histories.some(row => row.current.id === target.id || row.previous?.id === target.id)
  const selected = selectHistoryV2(prior, existing ? target : candidate.fallback?.ref)
  let expected = selected
  if (!existing) {
    // Cross-build trials retain the chosen source and identify the fresh
    // generation by its parent. They may change only the serialized state.
    const ref = selected.automatic.ref
    const before = positions ? positions.read(lock.dir,selected) : readGeneration(lock,ref)
    verifyConversion(before,data)
    expected = checkpointIndex({...selected,revision:prior.revision},data.manifest.build,target)
  }
  if (!isDeepStrictEqual(expected,candidate)) throw Error('Unexpected recovery successor.')
  return data
}

// A copy is another durable reference to the same immutable generation.
// Derive its complete metadata here so replay can check it independently.
export function resetSlotsV2(index, {copyTo, replaceBackup = false}) {
  if (copyTo === undefined) {
    if (replaceBackup !== !!index.preReset) throw Error('Review the previous restart backup.')
    return index.slots
  }
  if (!index.preReset || replaceBackup !== false || !Number.isInteger(copyTo) ||
      index.slots[copyTo - 1] !== null) throw Error('Choose an empty slot.')
  return index.slots.with(copyTo - 1, {name:'Before Start fresh', locked:false, ref:index.preReset})
}

// A missing state cannot become a fallback. Keep the last complete
// predecessor, including when the trial wrote a different build's history.
export function adoptionIndexV2(prior, build, target) {
  const base = structuredClone(prior)
  const i = base.histories.findIndex(row => row.fingerprint === base.automatic.fingerprint)
  const row = base.histories[i]
  if (row.previous) {
    row.current = row.previous
    row.previous = null
  } else base.histories.splice(i,1)
  if (isDeepStrictEqual(base.autosaves?.[0],base.automatic)) {
    base.autosaves.shift()
    if (!base.autosaves.length) delete base.autosaves
  }
  base.automatic = base.fallback ?? 'empty'
  return checkpointIndex(base, build, target)
}

function verifyAdoption(lock, positions, prior, candidate, operation, adoption) {
  const {manifest:source, ref, target} = adoption
  const orphan = operation === 'adopt'
  const active = prior.automatic.ref
  if (!active || target.id === active.id || (orphan && !isDeepStrictEqual(ref,active)))
    throw Error('Wrong cartridge source.')
  positions.route(prior, source, orphan ? prior.automatic.fingerprint : undefined)
  const data = positions.read(lock.dir, candidate)
  const {manifest} = data
  const original = orphan ? source : positions.read(lock.dir,prior).manifest
  const expected = (orphan ? adoptionIndexV2 : checkpointIndex)(prior, manifest.build, target)
  // presentBranch requires the writing build. Replay can read a compatible older checkpoint.
  if (manifest.parent !== active.id || manifest.activeMs !== 0 ||
      manifest.frameNumber !== Math.ceil(v2Registry.profile(prior.game.system).fps * 2) ||
      [original,manifest].some(item => item.cartridge !== source.cartridge || item.clock !== 'none' ||
        item.payloads.battery?.decoded !== source.payloads.battery.decoded) ||
      !isDeepStrictEqual(expected,candidate)) throw Error('Unexpected cartridge successor.')
  return data
}

// Only a new automatic checkpoint and the corresponding branch pin may
// change. Action owners select and trial the target under the game lock.
function verifyBranch(lock, positions, {prior, candidate, operation, adoption}) {
  if (adoption) return verifyAdoption(lock, positions, prior, candidate, operation, adoption)
  const target = candidate.automatic.ref
  if (operation === 'recover' && target) return verifyHistory(lock, positions, prior, candidate)
  if (!target || !prior.automatic.ref) throw Error('Missing branch position.')
  const same = ref => ref?.id === target.id && ref.hash === target.hash
  if (operation === 'reset' && branchRefs(prior).some(same))
    throw Error('Unexpected source position.')
  const data = positions ? positions.read(lock.dir, candidate) : readGeneration(lock, target)
  if (positions) positions.read(lock.dir, prior)
  if (operation === 'load' || operation === 'undo' || operation === 'restore') {
    const pin = operation === 'restore' ? 'preReset' : 'undo'
    const refs = operation === 'load'
      ? [...prior.slots.map(slot => slot?.ref), ...(prior.autosaves ?? []).map(entry => entry.ref)]
      : [prior[pin]]
    if (!refs.some(same)) {
      // A converted generation must be a direct child of a protected pin.
      // Recheck the installed route and picture even during crash replay.
      const i = refs.findIndex(ref => ref && ref.id === data.manifest.parent)
      if (i < 0 || !positions || data.source !== positions.destination) throw Error('Unexpected source position.')
      const source = i < prior.slots.length ? i + 1 : 'autosave:' + (i - prior.slots.length + 1)
      verifyConversion(positions.read(lock.dir,prior,operation === 'load' ? source : pin),data)
    }
  }
  const next = checkpointIndex(prior, data.manifest.build, target)
  if (operation === 'load') next.undo = prior.automatic.ref
  if (operation === 'undo') next.undo = null
  if (operation === 'reset') {
    if (data.manifest.parent !== prior.automatic.ref.id) throw Error('Unexpected restart parent.')
    next.preReset = prior.automatic.ref
    const added = prior.slots.findIndex((slot,i) => !slot && candidate.slots[i])
    if (added >= 0) next.slots = resetSlotsV2(prior,{copyTo:added + 1})
  }
  if (operation === 'restore') next.preReset = null
  if (!isDeepStrictEqual(next, candidate)) throw Error('Unexpected branch successor.')
  return data
}

function cartridgeEvidence({adoption,operation}) {
  return {romId:adoption.romId, orphan:operation === 'adopt' ? adoption.ref : undefined}
}

function verifyImages(lock, state, change, expected, positions) {
  const checked = {...state, journal:false, sideFiles:state.sideFiles.filter(name => name !== journal)}
  if (change.adoption) verifyBranch(lock, positions, change)
  const damaged = change.adoption
    ? verifyPortablePositionsV2(lock,checked,positions,cartridgeEvidence(change),change.prior,change.candidate,expected)
    : verifyPositionsV2(lock,checked,change.prior,change.candidate,state.previous.index,expected)
  if (change.damage && damageStamp(damaged) !== change.damage) throw Error('Damaged slot changed.')
  return damaged
}

// Read-only. Installed publication and replay always use v1, regardless
// of the version claimed by a journal or its embedded indexes.
export function decodeTransitionV2(bytes, game) {
  return unpack(bytes, game, 2)
}

// A failed rename or unlink may have reached disk. While the owner is
// alive, only that single outstanding change can be ambiguous.
function diskPair(state) {
  return {current:state.current.bytes, previous:state.previous.bytes, journal:state.journal}
}

function changePair(entry, update, write) {
  entry.attempt = {...entry.confirmed, ...update}
  write()
  entry.confirmed = entry.attempt
  entry.attempt = undefined
}

// Replay follows the visible commit point only. An absent or unpaired
// index cannot be reconstructed from the journal alone.
export function resolveTransitionV2(lock, expected, positions) {
  const game = ownedGame(lock)
  const file = join(lock.dir, journal)
  let entry = active.get(lock)
  const state = classifyIndexesV2(lock)
  if (!state.journal && !entry) return {outcome:'none'}
  if (state.uncertain && !entry) throw Error('Another publication is pending.')
  const bytes = entry?.bytes ?? readPrivate(file, limit)
  const change = decodeTransitionV2(bytes, game)
  const {before, after, prior, operation, id} = change
  if (expected && (expected.id !== id || expected.operation !== operation ||
      expected.revision !== undefined && expected.revision !== prior.revision))
    throw Error('Another transition needs recovery.')
  const committed = state.current.bytes?.equals(after)
  const pair = diskPair(state)
  const mirror = committed && operation === 'adopt'
  if (change.orphan || !state.paired || !state.current.bytes.equals(committed ? after : before) ||
      (entry && !isDeepStrictEqual(pair,entry.confirmed) && !isDeepStrictEqual(pair,entry.attempt)) ||
      (!state.previous.bytes?.equals(before) && !(mirror && state.previous.bytes?.equals(after)) && (committed ||
        previousHash(state) !== change.previous)))
    throw Error('Conflicting transition. Preserve both save copies.')
  function verify(now, expectedPair = entry.confirmed) {
    if (!now.paired || !isDeepStrictEqual(diskPair(now),expectedPair))
      throw Error('Save indexes changed during recovery.')
    if (now.journal) requireJournal(lock, bytes)
    if (change.phase && !change.adoption) verifyBranch(lock, positions, change)
    return verifyImages(lock, now, change, entry?.damaged, positions)
  }
  const damaged = verify(state,pair)
  entry ??= hold(lock, bytes)
  Object.assign(entry,{confirmed:pair, attempt:undefined, damaged})
  checkSaveOwner(lock)
  syncIndexes(lock, pair.current, pair.previous)
  verify(classifyIndexesV2(lock))
  if (mirror && state.previous.bytes.equals(before)) {
    changePair(entry,{previous:after},() => mirrorAdoptionV2(lock,before,after))
    syncIndexes(lock, after, after)
    verify(classifyIndexesV2(lock))
  }
  if (mirror) {
    // Both indexes now protect the new position. Mark only the verified
    // orphan for normal retirement while replay can still finish the move.
    const {ref} = change.adoption
    const root = join(lock.dir,'generations')
    const source = join(root,ref.id)
    const target = join(root,retirementName(ref))
    if (fs.lstatSync(source,{throwIfNoEntry:false})) {
      if (windows) publishWindowsDirectory(lock,source,target,() => {
        verify(classifyIndexesV2(lock))
        return true
      })
      else renameExclusive(source,target)
    }
    if (!windows) syncDirectory(root)
    verify(classifyIndexesV2(lock))
  }
  if (state.journal) {
    requireJournal(lock, bytes, windows)
    changePair(entry,{journal:false},() => fs.unlinkSync(file))
  }
  if (!windows) syncDirectory(lock.dir)
  const final = classifyIndexesV2(lock)
  if (final.journal) throw Error('Transition removal not confirmed.')
  verify(final)
  checkSaveOwner(lock)
  active.delete(lock)
  entry.release()
  return {outcome:committed ? 'completed' : 'rolled-back', operation, id, index:final.current.index,
    previous:final.previous.bytes}
}

// Check both paths again after writing the temporary file. The primary
// rename is the only commit point. Recovery never repeats these writes.
function publishBranch(lock, positions, job, bytes, change) {
  const {state,damaged} = job
  const {before, after} = change
  const entry = Object.assign(hold(lock, bytes), {damaged, confirmed:diskPair(state)})
  job.change = change
  function install(name, contents, field) {
    const temp = join(lock.dir, '.transition-' + randomUUID())
    const path = join(lock.dir, name)
    try {
      writeNew(temp, contents)
      if (!readPrivate(temp, limit).equals(contents)) throw Error('Transition staging failed.')
      const now = classifyIndexesV2(lock)
      if (!now.paired || !isDeepStrictEqual(diskPair(now),entry.confirmed)) throw Error('Transition inputs changed.')
      if (now.journal) requireJournal(lock, bytes)
      const inputs = {...now, sideFiles:now.sideFiles.filter(file => join(lock.dir,file) !== temp)}
      verifyImages(lock, inputs, change, damaged, positions)
      const replace = !!entry.confirmed[field]
      changePair(entry,{[field]:field === 'journal' ? true : contents},() => {
        checkSaveOwner(lock)
        if (windows) publishWindowsFile(lock, temp, path, contents, replace ? state[field] : null)
        else if (replace) fs.renameSync(temp, path)
        else renameExclusive(temp, path)
      })
    } finally {
      try { fs.unlinkSync(temp) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  }
  install(journal, bytes, 'journal')
  if (!windows) syncDirectory(lock.dir)
  if (!state.previous.bytes?.equals(before)) {
    install('game.previous.json', before, 'previous')
    if (!windows) syncDirectory(lock.dir)
  }
  install('game.json', after, 'current')
}

export function checkTransitionPicture({session, branch, frameNumber, width, height, aspect, hash}, {pending, receipt}) {
  const frame = pending?.frame
  if (pending?.session !== session || pending.branch !== branch || pending.kind !== 'first' ||
      pending.frameNumber !== frameNumber || !isPackedPicture(frame) || frame.width !== width ||
      frame.height !== height || frame.aspect !== aspect || checksum(frame.pixels) !== hash ||
      !acceptsPresentation(pending, receipt)) throw Error('Unconfirmed transition picture.')
}

async function presentBranch(lock, positions, job, candidate, {aspect:defaultAspect, present, beforePublish}) {
  const {ticket, state, damaged} = job
  const {session, id, operation} = ticket
  const prior = state.current.index
  const bytes = pack(id, operation, state.current.bytes, indexV2Codec.encode(candidate),
    previousHash(state), undefined, 2, evidence(prior, candidate, damageStamp(damaged), job.adoption))
  const change = decodeTransitionV2(bytes, ownedGame(lock))
  const data = verifyBranch(lock, positions, change)
  const {width, height, frameNumber, payloads} = data.manifest
  const aspect = data.manifest.version === 2 ? data.manifest.aspect : defaultAspect
  if (data.source !== positions.destination) throw Error('Expected a destination checkpoint.')
  function recheck() {
    const now = classifyIndexesV2(lock)
    if (!now.writable || !now.current.bytes.equals(change.before) ||
        !isDeepStrictEqual(now.previous.bytes, state.previous.bytes)) throw Error('Stale transition.')
    verifyImages(lock, now, change, damaged, positions)
  }
  recheck()
  const pixels = new Uint32Array(width * height)
  new Uint8Array(pixels.buffer).set(data.payloads.frame)
  // A newly staged boot is still absent from both indexes during paint.
  const release = protectPublication(lock)
  let proof
  try {
    proof = await present({session, branch:id, frameNumber, frame:{width,height,aspect,pixels},
      ref:data.ref, revision:change.candidate.revision})
  } finally { release() }
  checkTransitionPicture({session, branch:id, frameNumber, width, height, aspect, hash:payloads.frame.hash}, proof)
  recheck()
  beforePublish?.()
  publishBranch(lock, positions, job, bytes, change)
}

function decision(lock, positions, job) {
  const {state, ticket, damaged, change} = job
  // Retain the exact decision even if the writer's own directory sync
  // fails after the journal was removed, or the final reply was lost.
  if (!job.decision) {
    job.decision = change ? resolveTransitionV2(lock, ticket, positions) :
      {outcome:'rolled-back', index:state.current.index, previous:state.previous.bytes}
  }
  const {outcome, index} = job.decision
  const now = classifyIndexesV2(lock)
  if (!now.writable || !now.current.bytes.equals(indexV2Codec.encode(index)) ||
      !isDeepStrictEqual(now.previous.bytes,job.decision.previous))
    throw Error('Transition decision changed.')
  if (change?.adoption) verifyImages(lock, now, change, damaged, positions)
  else verifyPositionsV2(lock, now, index, index, now.previous.index, damaged)
  return {outcome,index,now}
}

// An offline owner can start with unresolved histories and no live writer.
// Only the decision is repeatable. Never ask the core to run a second trial.
export async function recoverHistoryV2(lock, positions, state, candidate, options) {
  const ticket = {session:randomUUID(), id:randomBytes(16).toString('hex'),
    operation:options.adoption ? options.operation : 'recover', revision:state.current.index.revision}
  const job = {ticket, state, adoption:options.adoption,
    damaged:options.adoption
      ? verifyPortablePositionsV2(lock,state,positions,cartridgeEvidence(options))
      : verifyPositionsV2(lock,state)}
  function finish() {
    try {
      const {outcome,index} = decision(lock,positions,job)
      return {outcome, ref:index.automatic.ref && {...index.automatic.ref}}
    } catch { return {outcome:'uncertain'} }
  }
  try { await presentBranch(lock, positions, job, candidate, options) }
  catch (error) {
    if (!job.change) throw error
    return {result:{outcome:'uncertain'}, retry:finish}
  }
  return {result:finish(), retry:finish}
}

// Hold the drained writer through the trial, first paint, durable decision
// and reopen. Only the host supplies prepare. IPC never supplies an index.
export function transitionServiceV2(lock, writer, positions, {aspect, prepare, present}) {
  let last, frozen, busy = false
  const pending = () => !!last && !last.done

  function original() {
    const state = classifyIndexesV2(lock)
    if (!state.writable || state.current.index.revision !== writer.status().revision)
      throw Error('Unconfirmed branch barrier.')
    checkRef(state.current.index.automatic.ref)
    return state
  }

  // A drained writer needs a position it can reopen even if the trial fails.
  function checkBarrier() {
    if (!positions.read(lock.dir, original().current.index)) throw Error('Missing original position.')
  }

  // Capture the byte pair when the barrier drains, before returning its
  // receipt across IPC. A same-revision swap must not start a trial.
  function freeze() {
    const status = writer.status()
    if (!status.paused || pending()) throw Error('Expected a drained writer.')
    const state = original()
    frozen = {sequence:status.sequence, before:state.current.bytes, previous:state.previous.bytes}
    return state.current.index.automatic.ref
  }

  async function start(job, input) {
    const {ticket, state} = job
    const prior = state.current.index
    const candidate = await prepare({...ticket, base:structuredClone(prior), input})
    return presentBranch(lock, positions, job, candidate, {aspect, present, beforePublish() {
      checkSaveOwner(lock)
      if (!isDeepStrictEqual(writer.status(),job.status)) throw Error('Stale branch barrier.')
    }})
  }

  function finish(job) {
    const {ticket} = job
    const {outcome,index,now} = decision(lock,positions,job)
    if (writer.status().paused) writer.resumeBranch(ticket)
    const reopened = classifyIndexesV2(lock)
    if (!reopened.writable || !reopened.current.bytes.equals(now.current.bytes) ||
        !isDeepStrictEqual(reopened.previous.bytes,now.previous.bytes)) throw Error('Changed during reopen.')
    const data = positions.read(lock.dir, index)
    const {frameNumber, activeMs} = data.manifest
    const position = {frameNumber, activeMs, snapshot:generationSnapshot(data, data.ref, positions.saveProfile ?? saveProfile)}
    const status = writer.status()
    if (status.branch !== ticket.branch + 1 || status.sequence !== ticket.sequence ||
        status.revision !== index.revision || status.paused) throw Error('Stale branch reopen.')
    job.done = true
    return {...ticket, branch:status.branch, revision:status.revision, outcome, ref:data.ref, manifest:data.manifest, position}
  }

  async function run(request, retry = false) {
    if (busy) throw Error('Transition already running.')
    const {session, branch, revision, sequence, id, operation, input} = request
    const ticket = {session, branch, revision, sequence, id, operation}
    const status = writer.status()
    if (retry) {
      if (!last || input !== undefined || !isDeepStrictEqual(last.ticket, ticket) || status.sequence !== sequence)
        throw Error('Stale transition retry.')
    } else {
      checkId(id)
      if (pending() || id === last?.ticket.id || !transitionOperations.includes(operation) || !status.paused ||
          session !== status.session || branch !== status.branch || revision !== status.revision ||
          sequence !== status.sequence) throw Error('Stale branch barrier.')
      const state = classifyIndexesV2(lock)
      if (!state.writable || state.current.index.revision !== revision || frozen?.sequence !== sequence ||
          !state.current.bytes.equals(frozen.before) || !isDeepStrictEqual(state.previous.bytes,frozen.previous) ||
          !positions.read(lock.dir, state.current.index)) throw Error('Missing or changed original position.')
      last = {ticket, state, status, damaged:verifyPositionsV2(lock, state)}
    }
    busy = true
    try {
      if (!retry) {
        try { await start(last, input) }
        catch {
          // Before publication, cancellation or a failed trial returns the
          // verified source. An interrupted write first needs explicit retry.
          if (last.change) return {...ticket, outcome:'uncertain'}
        }
      }
      return finish(last)
    } catch {
      if (last.done) throw Error('Stale transition receipt.')
      return {...ticket, outcome:'uncertain'}
    } finally { busy = false }
  }
  // The runner owns the drained branch until the new position is fully
  // verified, even if a writer internally reopened before a failed reread.
  return {run, pending, checkBarrier, freeze, status:() => pending() ? last.status : writer.status()}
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

function requireJournal(lock, bytes, sync = false) {
  ownedGame(lock)
  if (!readPrivate(join(lock.dir, journal), limit, {sync}).equals(bytes)) throw Error('Transition record changed')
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
