import fs from 'node:fs'
import {join} from 'node:path'
import {v2Registry} from '../../systems/registry.mjs'
import {verifyStateRom} from '../../systems/mgba/state.mjs'
import {expectedBuild, saveProfile} from '../../systems/mgba/compat.mjs'
import {checkPrivateDirectory} from '../files.mjs'
import {sessionParts} from '../session.mjs'
import {checkGame, filenames, fingerprintId, modeMetadata} from '../../contracts/records.mjs'
import {gameKey} from './catalog-records.mjs'
import {readManagedCopy} from './managed.mjs'
import {readLinkedGame, rowAction} from './query.mjs'

const exists = path => fs.lstatSync(path,{throwIfNoEntry:false}) !== undefined
const flatSave = (root, game) => game.system === 'gba' && ['.json', '.srm'].some(ext => exists(join(root, game.digest + ext)))

// This reader never initializes storage or takes the player's lock.
// A missing save for a known player is evidence of damage, not a new game.
function locate(root,row) {
  const {game} = row
  const parts = sessionParts(game)
  if (!exists(root)) return {fresh: () => ({reason:'new'})}
  if (process.platform === 'win32') checkPrivateDirectory(root)
  else root = fs.realpathSync(root)
  const unknown = {reason:'damaged-checkpoint'}
  const fresh = () => row.activity || row.legacy || flatSave(root, game) ? unknown : {reason:'new'}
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

function picture({manifest,payloads}, ref, profile) {
  const {width,height,capturedAt,activeMs} = manifest
  const mode = modeMetadata(manifest.version === 2 ? manifest : profile)
  return {width,height,...mode,capturedAt,activeMs,id:ref.hash,pixels:new Uint32Array(payloads.frame.buffer,
    payloads.frame.byteOffset,payloads.frame.length/4)}
}

// Inject passive storage readers at composition. Never carry a decoded
// index from the library into a new session or trust a cached picture.
export function libraryPreviewV2(inspectIndexes, positions, options = {}) {
  const {registry = v2Registry} = options
  function inspect(root, row) {
    const {dir, fresh} = locate(root, row)
    const pair = dir && inspectIndexes(dir, row.game)
    const index = pair?.current
    if (!index?.revision) {
      // The index reader checks for staged generations. Loose files can also be surviving progress.
      if (index && fs.readdirSync(dir).some(name => !['session.lock', 'game.json', 'game.previous.json',
          'generations', 'settings.json', 'settings.last-good.json'].includes(name)))
        throw Error('Unrecognized files in an empty save.')
      const reason = row.activity || row.legacy ? 'damaged-checkpoint' : fresh().reason
      return {reason, tag: [row.key, reason, positions.destination].join(':')}
    }
    return {dir, index, previous:pair.previous, tag:positions.tag(index)}
  }
  function tagFor(root, row) {
    if (!registry.has(row.game.system)) return 'unavailable'
    try { return inspect(root, row).tag }
    catch { return row.key + ':unreadable' }
  }

  function saved({dir, index, previous}, row, rom, profile) {
    const {revision, automatic, undo, preReset} = index
    checkGame(index.game, row.game)
    const ref = automatic.ref
    let frame
    function readPosition(target) {
      const data = positions.read(dir, index, target)
      const {state, frame:bytes} = data.payloads
      checkGame(data.manifest.game, row.game)
      if (data.loader === 'exact') {
        registry.verifyBuild(row.game.system, data.manifest.build)
        if (fingerprintId(data.manifest.build) !== positions.destination) throw Error('Build mismatch')
      } else verifyStateRom(state, rom, row.game.system)
      for (let i = 3; i < bytes.length; i += 4)
        if (bytes[i] !== 255) throw Error('Invalid checkpoint picture.')
      return data
    }
    if (automatic === 'empty') {
      if (!index.slots.some(Boolean)) return {action:'Recover'}
    } else {
      try {
        const data = readPosition('automatic')
        frame = picture(data, ref, profile)
      } catch (error) {
        if (error.code === 'ENOENT' && !exists(join(dir, 'generations', ref.id, filenames.state)) &&
            options.inspectCartridge?.({dir, index, previous, row, positions}) === true)
          return {action:'Adopt save', revision, ref}
        throw error
      }
    }

    // Keep thumbnails separate from the metadata passed to save commands.
    const thumbnails = {}
    function describe(target, entry) {
      if (!entry) return null
      try {
        const data = readPosition(target)
        thumbnails[target] = picture(data, entry.ref, profile)
        if (!frame && Number.isInteger(target)) frame = thumbnails[target]
        return {...entry, capturedAt:data.manifest.capturedAt}
      } catch (error) {
        if (error.code === 'EINCOMPATIBLE') return {...entry, incompatible:true}
        if (Number.isInteger(target)) return {...entry, damaged:true}
        throw error
      }
    }
    const slots = index.slots.map((slot, i) => describe(i + 1, slot))
    return {action:ref ? 'Resume' : 'Saves', revision, ref, frame, slots, thumbnails,
      undo:describe('undo', undo && {ref:undo}), preReset:describe('preReset', preReset && {ref:preReset})}
  }

  function read({root, row, available = true, tag, busy}) {
    if (!available || !registry.has(row.game.system)) return {action:'Unavailable'}
    if (busy) return {action:'Busy'}
    const profile = registry.profile(row.game.system)
    let before, rom
    try {
      if (!row.path || (row.key && row.key !== gameKey(row.game))) return {action:'Locate'}
      before = fs.lstatSync(row.path, {bigint:true})
      if (row.managedCopy) rom = readManagedCopy(root,row,registry)
      else {
        const file = readLinkedGame(row.path,row.game.system,registry)
        checkGame(file.identity, row.game)
        rom = file.rom
      }
    } catch { return {action:'Locate'} }

    let result
    try {
      if (options.registry && registry.resolve(row.game.system).defaultBuildId !== positions.destination)
        return {action:'Recover'}
      const current = inspect(root, row)
      if (tag !== undefined && tag !== current.tag) return {action:'Recover'}
      if (current.index && !current.index.migration && (row.legacy || flatSave(root, row.game)))
        return {action:'Recover'}
      result = current.index ? saved(current, row, rom, profile) :
        {action:current.reason === 'new' ? 'Play' : 'Recover'}
      if (tagFor(root, row) !== current.tag) return {action:'Recover'}
    } catch { return {action:'Recover'} }
    try {
      const after = fs.lstatSync(row.path, {bigint:true})
      if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs)
        return {action:'Locate'}
    } catch { return {action:'Locate'} }
    return result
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
      frame = picture({manifest,payloads}, ref, saveProfile(row.game.system, manifest.build))
    }
  } catch { recovery={reason:'damaged-checkpoint'} }
  return {action:rowAction(row,{available,recovery}),frame}
}
