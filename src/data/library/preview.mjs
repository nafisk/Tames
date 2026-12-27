import fs from 'node:fs'
import {join} from 'node:path'
import {expectedBuild} from '../../systems/mgba/compat.mjs'
import {checkPrivateDirectory} from '../files.mjs'
import {sessionParts} from '../session.mjs'
import {fingerprintId} from '../../contracts/records.mjs'
import {rowAction} from './query.mjs'

const exists = path => fs.lstatSync(path,{throwIfNoEntry:false}) !== undefined

// This reader never initializes storage or takes the player's lock.
// A missing save for a known player is evidence of damage, not a new game.
function locate(root,row) {
  const {game} = row
  const parts = sessionParts(game)
  if (!exists(root)) return {fresh: () => ({reason:'new'})}
  root = fs.realpathSync(root)
  const unknown = {reason:'damaged-checkpoint'}
  const fresh = () => row.activity || row.legacy ||
    ['.json','.srm'].some(ext=>exists(join(root,game.digest+ext))) ? unknown : {reason:'new'}
  let dir = root
  for (const name of parts) {
    dir = join(dir,name)
    if (!exists(dir)) return {fresh}
    checkPrivateDirectory(dir)
  }
  return {dir, fresh}
}

function pointer(inspectIndexes,root,row,build) {
  const {dir,fresh} = locate(root,row)
  if (!dir) return fresh()
  const {game} = row
  const unknown = {reason:'damaged-checkpoint'}
  const state = inspectIndexes(dir,game)
  if (state.empty) return fresh()
  const index = state.current.index
  if (!state.paired || state.journal || index.migration?.phase === 'staged') return unknown
  if (index.revision === 0) {
    const folder = join(dir,'generations')
    if (exists(folder)) {
      checkPrivateDirectory(folder)
      if (fs.readdirSync(folder).length) return unknown
    }
    return fresh()
  }
  const ref = index.histories.find(entry=>entry.fingerprint===fingerprintId(build))?.current
  if (!ref) return unknown
  return {reason:'ready',dir,revision:index.revision,ref}
}

function picture({manifest,payloads}, ref) {
  const {width,height,capturedAt,activeMs} = manifest
  return {width,height,capturedAt,activeMs,id:ref.hash,pixels:new Uint32Array(payloads.frame.buffer,
    payloads.frame.byteOffset,payloads.frame.length/4)}
}

// Inject passive storage readers at composition. Never carry a decoded
// index from the library into a new session or trust a cached picture.
export function libraryPreviewV2(inspectIndexes, positions) {
  function inspect(root, row) {
    const {dir, fresh} = locate(root, row)
    const index = dir && inspectIndexes(dir, row.game)?.current
    if (!index || !index.revision) {
      const reason = row.activity || row.legacy ? 'damaged-checkpoint' : fresh().reason
      return {reason, tag: [row.key, reason, positions.destination].join(':')}
    }
    return {dir, index, tag: positions.tag(index)}
  }
  function tagFor(root, row) {
    try { return inspect(root, row).tag }
    catch { return row.key + ':unreadable' }
  }
  function read({root, row, available, tag}) {
    try {
      const current = inspect(root, row)
      if (tag !== undefined && tag !== current.tag) throw Error('Preview changed.')
      const data = current.index && positions.read(current.dir, current.index)
      if (data && tagFor(root, row) !== current.tag) throw Error('Preview changed.')
      const reason = data ? 'ready' : current.reason ?? 'damaged-checkpoint'
      const action = rowAction(row, {available, recovery: {reason}})
      return {action, frame: action === 'Resume' ? picture(data, data.ref) : undefined}
    } catch {
      return {action: rowAction(row, {available, recovery: {reason: 'damaged-checkpoint'}})}
    }
  }
  return Object.freeze({tagFor, read})
}

export function previewTag({inspectIndexes},root,row,build=expectedBuild) {
  try {
    const {reason,revision,ref} = pointer(inspectIndexes,root,row,build)
    return [row.key,reason,revision,ref?.id,ref?.hash].join(':')
  } catch { return row.key+':unreadable' }
}

export function readPreview({inspectIndexes,verifyGeneration},{root,row,available,build=expectedBuild}) {
  let recovery,frame
  try {
    recovery = pointer(inspectIndexes,root,row,build)
    if (recovery.ref) {
      const {dir,ref} = recovery
      checkPrivateDirectory(join(dir,'generations'))
      const {manifest,payloads} = verifyGeneration(join(dir,'generations',ref.id),row.game,ref)
      if (fingerprintId(manifest.build)!==fingerprintId(build)) throw Error('Build mismatch')
      frame = picture({manifest,payloads}, ref)
    }
  } catch { recovery={reason:'damaged-checkpoint'} }
  return {action:rowAction(row,{available,recovery}),frame}
}
