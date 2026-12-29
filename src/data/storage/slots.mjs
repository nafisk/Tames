import {randomBytes} from 'node:crypto'
import {checkpointIndex, classifyIndexes, initializeIndex, ownedIndexesV2, publishIndex,
  publishIndexV2, retryPublication, verifyReferences} from './index.mjs'
import {isAutosave} from './read.mjs'
import {encodeRecord} from './schema.mjs'
import {prepareGenerationV2, readGeneration, stageGeneration} from './generation.mjs'
import {fingerprintId, modeMetadata} from '../../contracts/records.mjs'
import {commitTransition, resolveTransition} from './transition.mjs'
import {generationSnapshot, saveProfile, timedCapture} from '../../systems/mgba/compat.mjs'
import {publicationPending} from '../lock.mjs'

function slotAt(index, number, revision) {
  if (!Number.isInteger(number) || number < 1 || number > index.slots.length)
    throw RangeError(index.version === 2 ? 'Choose slot 1, 2, 3 or 4.' : 'Choose slot 1, 2 or 3.')
  if (index.revision !== revision) throw Object.assign(Error('Save slots changed. Review them again.'),
    {code: 'ESTALE'})
  return index.slots[number - 1]
}

function preview(lock, ref) {
  return thumbnail(readGeneration(lock, ref), ref)
}

function thumbnail({manifest, payloads}, ref, lookup = saveProfile) {
  const {width, height, capturedAt, frameNumber, build} = manifest
  const mode = modeMetadata(manifest.version === 2 ? manifest : lookup(manifest.game.system, build))
  return {ref: {...ref}, capturedAt, frameNumber, width, height, ...mode, build, frame: payloads.frame}
}

export function readSlotsV2(lock, positions) {
  const index = ownedIndexesV2(lock)?.current
  if (!index) throw Error('No save index.')
  const tag = positions.tag(index)
  function view(target) {
    const data = positions.read(lock.dir, index, target)
    return data && {...thumbnail(data, data.ref, positions.saveProfile), tag, target,
      ...(data.source !== data.destination && {requiresUpgrade:true})}
  }
  // An unsupported route says nothing about damage. Preserve its pin
  // without offering either a playable picture or destructive repair.
  function optional(target, ref) {
    if (!ref) return null
    try { return view(target) }
    catch (error) {
      if (error.code === 'EINCOMPATIBLE') return {ref: {...ref}, incompatible: true}
      if (Number.isInteger(target) || isAutosave(target)) return {ref: {...ref}, damaged: true}
      throw error
    }
  }
  const slots = index.slots.map((slot, i) => {
    const info = {number: i + 1, name: slot?.name ?? '', locked: slot?.locked ?? false}
    if (!slot) return {...info, ref: null}
    return {...info, ...optional(i + 1, slot.ref)}
  })
  const autosaves = (index.autosaves ?? []).map(({ref}, i) => {
    const number = 'autosave:' + (i + 1)
    return {number, ...optional(number, ref)}
  })
  const list = {revision: index.revision, automatic: view('automatic'), slots, autosaves,
    undo: optional('undo', index.undo), preReset: optional('preReset', index.preReset)}
  lock.assertHeld()
  return list
}

// Return owned bytes from the referenced generation. A preview cannot
// change a stored frame or supply a path for the next save.
export function readSlots(lock, build) {
  const state = classifyIndexes(lock)
  if (!state.writable) throw Error('Resolve save recovery before opening slots.')
  const index = state.current.index
  const history = index.histories.find(item => item.fingerprint === fingerprintId(build))
  return {revision: index.revision, automatic: history ? preview(lock, history.current) : null,
    undo: index.undo ? preview(lock, index.undo) : null,
    slots: index.slots.map((slot, i) => slot ?
      {number: i + 1, name: slot.name, locked: slot.locked, ...preview(lock, slot.ref)} :
      {number: i + 1, name: '', locked: false, ref: null})}
}

function slotName(value) {
  if (typeof value !== 'string' || !value.isWellFormed() || Buffer.byteLength(value) > 128 ||
      /[\p{Cc}\p{Bidi_Control}]/u.test(value)) throw Error('Invalid slot name.')
  return value.trim()
}

// The owner serializes these commands while the game is frozen. Bind the
// answer to the displayed revision and action. Unlock never implies consent.
export function editSlot(lock, request) {
  const base = initializeIndex(lock)
  return changeSlot(base, request, snapshot => {
    const key = fingerprintId(snapshot.build)
    const parent = base.histories.find(item => item.fingerprint === key)?.current.id
    return stageGeneration(lock, snapshot, parent)
  }, next => publishIndex(lock, base, next))
}

// A slot is an independent generation. Metadata edits must never rotate
// the automatic history or turn an invalid position into an empty slot.
export function editSlotV2(lock, positions, base, request) {
  const {action, number, revision, confirmed} = request
  if (base.version !== 2 || !positions.read(lock.dir, base)) throw Error('Missing automatic position.')
  const publish = next => publishIndexV2(lock, base, next)
  if (action === 'keep') {
    const {copyTo} = request
    if (!isAutosave(number) || slotAt(base, copyTo, revision) !== null)
      throw Error('Choose an autosave and an empty slot.')
    // Pin the verified immutable generation before it rolls out of history.
    const source = positions.read(lock.dir, base, number)
    if (!source) throw Error('Missing autosave.')
    const slots = base.slots.with(copyTo - 1, {name:'From autosave', locked:false, ref:source.ref})
    const index = publish({...base, revision:revision + 1, slots})
    return {status:'committed', revision:index.revision, number:copyTo, index}
  }
  if (action === 'dismiss' || action === 'dismiss-reset') {
    const pin = action === 'dismiss' ? 'undo' : 'preReset'
    if (number !== undefined || revision !== base.revision || !positions.read(lock.dir, base, pin))
      throw Error('Review the saved position.')
    if (confirmed !== action) return {status:'confirm', action, revision}
    const index = publish({...base, revision:revision + 1, [pin]:null})
    return {status:'committed', revision:index.revision, index}
  }
  const slot = slotAt(base, number, revision)
  if (slot) {
    // Only the recovery owner may unlock or clear damaged evidence.
    positions.read(lock.dir, base, number)
    if (action === 'unlock' && confirmed !== action) return {status:'confirm', action, number, revision}
  }
  return changeSlot(base, request, snapshot =>
    prepareGenerationV2(snapshot, true, base.game, positions)(lock, base.automatic.ref.id), publish)
}

function changeSlot(base, {action, number, revision, confirmed, snapshot, name}, stage, publish) {
  const slot = slotAt(base, number, revision)
  if (action === 'save' ? slot : !slot) throw Error('Choose an available slot action.')
  if (action === 'replace' || action === 'delete') {
    if (slot.locked) return {status: 'locked'}
    if (confirmed !== action) return {status: 'confirm', action, number, revision}
  }
  const next = structuredClone(base)
  const target = next.slots[number - 1]
  switch (action) {
    case 'save':
    case 'replace': {
      const label = slotName(name === undefined ? slot?.name ?? '' : name)
      const ref = stage(snapshot)
      next.slots[number - 1] = {name: label, locked: false, ref}
      break
    }
    case 'delete': next.slots[number - 1] = null; break
    case 'rename': target.name = slotName(name); break
    case 'lock':
    case 'unlock': target.locked = action === 'lock'; break
    default: throw Error('Unknown slot action.')
  }
  next.revision++
  const index = publish(next)
  return {status: 'committed', revision: index.revision, number, ...(base.version === 2 && {index})}
}

// A retry continues exactly one suspended operation. No old retry button
// can replay a completed load or advance the writer a second time.
function suspended(error, resume) {
  let used = false
  return {status: 'uncertain', error, retry() {
    if (used) throw Error('This recovery request was already used.')
    used = true
    try { return resume() }
    catch (cause) { return suspended(cause, resume) }
  }}
}

function reference(index, build) {
  const key = fingerprintId(build)
  return index.histories.find(row => row.fingerprint === key)?.current
}

// Freeze the source before attempting a transition. The original, undo and
// requested slot stay pinned together while a separate owner verifies it.
async function changePosition({lock, writer, timing, frozen, verify, restoreSource}, operation, target) {
  const request = writer.status()
  const barrier = await writer.submit({...request, kind: 'barrier', sequence: request.sequence + 1})
  const id = randomBytes(16).toString('hex')
  let expected
  function requireCurrent() {
    const state = classifyIndexes(lock)
    if (!expected || !state.writable || !state.current.bytes.equals(encodeRecord(expected)))
      throw Object.assign(Error('The protected save changed.'), {code:'ESTALE'})
    verifyReferences(lock,expected)
  }
  // Once a publication or rollback is durable, a failed directory flush
  // during writer restart must retry only the restart. Never replay the
  // load, replace undo a second time or restore the opposite position.
  function release(result) {
    function resume() {
      requireCurrent()
      writer.resumeBranch(barrier)
      return result
    }
    try { return resume() }
    catch (error) { return suspended(error, resume) }
  }
  let source, protectedIndex, build
  try {
    const base = initializeIndex(lock)
    expected = base
    const moment = timedCapture(frozen, timing)
    build = moment.build
    source = stageGeneration(lock, moment, reference(base, build)?.id)
    protectedIndex = publishIndex(lock, base, checkpointIndex(base, build, source))
    expected = protectedIndex
  } catch (error) {
    // Storage itself may be offline. Keep the barrier and defer all
    // further disk access until a retry can handle another failure.
    if (publicationPending(lock)) return suspended(error, () => {
      expected = retryPublication(lock)
      return release({status: 'cancelled', error})
    })
    const result = release({status: 'cancelled', error})
    if (result.status === 'uncertain') return result
    throw error
  }

  function finish(status, data, frame, error) {
    const {frameNumber, activeMs, capturedAt} = data.manifest
    return release({status, frame, frameNumber, activeMs, capturedAt, error})
  }
  function rollback(error) {
    requireCurrent()
    const data = readGeneration(lock, source)
    // The parked runner already holds the source. An inline owner may
    // instead need the protected snapshot to restore its own position.
    const frame = restoreSource?.(generationSnapshot(data, source))
    return finish('rolled-back', data, frame, error)
  }

  let data, frame
  try {
    data = readGeneration(lock, target)
    const snapshot = generationSnapshot(data, target)
    if (fingerprintId(build) !== fingerprintId(snapshot.build))
      throw Object.assign(Error('Slot requires another emulator build.'), {code: 'EINCOMPATIBLE'})
    frame = await verify(snapshot)
    const next = checkpointIndex(protectedIndex, build, target)
    next.undo = operation === 'load' ? source : null
    expected = commitTransition(lock, operation, protectedIndex, next, id).index
  } catch (error) {
    // A failed sync may mean either position is current. Until resolution
    // the caller has no playable session and the writer admits no saves.
    let decision
    function recover() {
      if (!decision) {
        const state = classifyIndexes(lock)
        if (state.uncertain || state.journal) {
          const {outcome,index} = resolveTransition(lock,{operation,id})
          if (!['completed', 'rolled-back'].includes(outcome)) throw Error('Unresolved slot change.')
          expected = index
          decision = outcome
        } else decision = 'rolled-back'
      }
      if (decision === 'completed') return finish(decision, data, frame)
      return rollback(error)
    }
    if (publicationPending(lock)) return suspended(error, recover)
    try { return recover() }
    catch (cause) { return suspended(cause, recover) }
  }
  return finish('completed', data, frame)
}

export async function loadSlot(context, {number, revision, confirmed}) {
  const slot = slotAt(initializeIndex(context.lock), number, revision)
  if (!slot) throw Error('Empty slot.')
  if (confirmed !== 'load') return {status: 'confirm', action: 'load', number, revision}
  return changePosition(context, 'load', slot.ref)
}

function indexWithUndo(lock, revision) {
  const index = initializeIndex(lock)
  if (index.revision !== revision || !index.undo)
    throw Object.assign(Error('Undo is no longer available. Review the current saves.'), {code: 'ESTALE'})
  return index
}

export async function undoLoad(context, {revision}) {
  return changePosition(context, 'undo', indexWithUndo(context.lock, revision).undo)
}

// Dismissal is a separate explicit choice. It changes no checkpoint and
// cannot clear an undo created after the user opened the menu.
export function dismissUndo(lock, {revision}) {
  const index = indexWithUndo(lock, revision)
  return publishIndex(lock, index, {...index, revision: revision + 1, undo: null})
}
