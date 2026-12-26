import {classifyIndexes, initializeIndex, publishIndex} from './index.mjs'
import {readGeneration, stageGeneration} from './generation.mjs'
import {fingerprintId} from './schema.mjs'

function slotAt(index, number, revision) {
  if (!Number.isInteger(number) || number < 1 || number > 3) throw RangeError('Choose slot 1, 2 or 3.')
  if (index.revision !== revision) throw Object.assign(Error('Save slots changed. Review them again.'),
    {code: 'ESTALE'})
  return index.slots[number - 1]
}

function preview(lock, ref) {
  const {manifest, payloads} = readGeneration(lock, ref)
  const {width, height, capturedAt, frameNumber, build} = manifest
  return {ref: {...ref}, capturedAt, frameNumber, width, height, build, frame: payloads.frame}
}

// Return owned bytes from the referenced generation. A preview cannot
// change a stored frame or supply a path for the next save.
export function readSlots(lock, build) {
  const state = classifyIndexes(lock)
  if (!state.writable) throw Error('Resolve save recovery before opening slots.')
  const index = state.current.index
  const history = index.histories.find(item => item.fingerprint === fingerprintId(build))
  return {revision: index.revision, automatic: history ? preview(lock, history.current) : null,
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
export function editSlot(lock, {action, number, revision, confirmed, snapshot, name}) {
  const base = initializeIndex(lock)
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
      const key = fingerprintId(snapshot.build)
      const parent = base.histories.find(item => item.fingerprint === key)?.current.id
      const ref = stageGeneration(lock, snapshot, parent)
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
  const index = publishIndex(lock, base, next)
  return {status: 'committed', revision: index.revision, number}
}
