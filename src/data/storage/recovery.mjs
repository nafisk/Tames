import fs from 'node:fs'
import {isDeepStrictEqual} from 'node:util'
import {join} from 'node:path'
import {checkpointIndex,classifyIndexes,classifyIndexesV2,ownedIndexesV2,verifyPositionsV2,verifyReferences} from './index.mjs'
import {checkRestoreIndexes,commitTransition,recoverHistoryV2,restoredIndex,selectHistoryV2} from './transition.mjs'
import {stageHistoryV2} from './generation.mjs'
import {timedCapture} from '../../contracts/snapshot.mjs'
import {backupGame,cartridgeEvidence,portableSavesV2} from './portable.mjs'
import {checkPrivateDirectory} from '../files.mjs'
import {ownedGame} from '../lock.mjs'
import {readGeneration} from './read.mjs'
import {checksum, fingerprintId} from '../../contracts/records.mjs'
import {decodeRecord, readGenerationPart} from './schema.mjs'

// The shell and menus share this vocabulary. Never use an exception's text
// as display text: it can contain paths, escape sequences or game data.
const reasons = {
  'no-history': ['No game has been played yet.', ['home']],
  'missing-game': ['The game file is missing.', ['locate', 'cancel']],
  'setup': ['The emulator is unavailable.', ['check-setup', 'cancel']],
  'busy': ['Another session owns this game. Detach it first.', ['retry', 'cancel']],
  'old-session': ['Close old players. Leave the marker in place. Run tames recover GAME.gba NEW_FOLDER.', ['cancel']],
  'unfinished-copy': ['Recovery is incomplete. Repeat tames recover from the original save folder.', ['cancel']],
  'lost-indexes': ['No usable save index remains. Inspect or copy the files elsewhere.', ['inspect', 'copy']],
  'damaged-index': ['A save index is missing or damaged.', ['inspect', 'copy', 'cancel']],
  'missing-checkpoint': ['A checkpoint file is missing.', ['copy', 'cancel']],
  'damaged-checkpoint': ['The checkpoint could not be verified.', ['copy', 'cancel']],
  'wrong-game': ['The checkpoint belongs to another game.', ['copy', 'cancel']],
  'incompatible': ['This checkpoint requires another emulator build.', ['check-setup', 'copy', 'cancel']],
  'conflict': ['The saved copies disagree. Keep both originals.', ['copy', 'cancel']],
  'history-limit': ['This game has 64 save histories. Open it with a previous build.', ['copy', 'cancel']],
  'unverified-cartridge': ['The cartridge or its clock data could not be verified.', ['copy', 'cancel']],
  'memory-mismatch': ['The restored memory differs from the save. Play is paused.', ['copy', 'cancel']],
  'uncertain': ['The save is not confirmed. Keep play paused.', ['retry', 'copy', 'confirm-exit']],
  'save-failed': ['Saving failed. Play is paused.', ['retry', 'copy', 'resume-1x', 'confirm-exit']],
  'new': ['No previous save exists.', ['start']],
  'ready': ['Checkpoint verified.', ['resume']]
}

function result(reason, operation, durability, {owner, checkpoint, earlier, requiredBuild, revision} = {}) {
  const [message, allowed] = reasons[reason]
  const actions = earlier ? ['restore-earlier', ...allowed] : [...allowed]
  // A legacy process scan can report a launcher in another save folder.
  const explanation = (owner ? 'Another player may be open. Wait or detach it, then retry. Reported PID ' + owner + '.' : message) +
    (durability === 'none' && operation === 'save' ? ' No verified save exists.' : '')
  return Object.freeze({reason, operation, durability, explanation, actions: Object.freeze(actions),
    owner, checkpoint, earlier, requiredBuild, revision})
}

export function recoveryFailure(reason, {operation = 'open', owner, durability = 'unknown'} = {}) {
  if (!Object.hasOwn(reasons, reason) || ['new', 'ready'].includes(reason) ||
      !['open', 'resume', 'save', 'load', 'undo', 'import', 'switch', 'detach'].includes(operation) ||
      !['unknown', 'none', 'verified'].includes(durability)) throw Error('Invalid recovery result')
  return result(reason, operation, durability, {
    owner: reason === 'busy' && Number.isSafeInteger(owner) && owner > 0 ? owner : undefined
  })
}

export function openFailure(error) {
  if (error?.code === 'EBUSY') return recoveryFailure('busy', {owner: error.owner})
  if (error?.code === 'ENOENT') return recoveryFailure('missing-game')
  if (error?.code === 'ERECOVERY') return recoveryFailure('lost-indexes')
  if (error?.code === 'EIDENTITY') return recoveryFailure('wrong-game')
  return recoveryFailure('setup')
}

function readChoice(lock, ref, key, newer) {
  let manifest
  try {
    const bytes = readGenerationPart(lock.dir, ref.id, 'manifest')
    if (checksum(bytes) !== ref.hash) throw Error('Changed manifest')
    manifest = decodeRecord(bytes, 'manifest', ownedGame(lock), ref.id)
    if (fingerprintId(manifest.build) !== key)
      return {reason: 'incompatible', requiredBuild: Object.freeze(manifest.build)}
    readGeneration(lock, ref)
    const loss = newer == null ? null : newer - manifest.activeMs
    return {choice: Object.freeze({ref: Object.freeze({...ref}), capturedAt: manifest.capturedAt,
      frameNumber: manifest.frameNumber, activeMs: manifest.activeMs, lossMs: loss >= 0 ? loss : null})}
  } catch (error) {
    lock.assertHeld()
    const reason = error.code === 'ENOENT' ? 'missing-checkpoint' :
      error.code === 'EIDENTITY' ? 'wrong-game' : 'damaged-checkpoint'
    return {reason, activeMs: manifest?.activeMs}
  }
}

function history(index, key) {
  return index?.histories.find(item => item.fingerprint === key)
}

// Launch and recovery pin the same verified position. A previous index
// or a different build's row is never an implicit replacement.
export function inspectRecoveryV2(lock, positions) {
  try {
    const index = ownedIndexesV2(lock)?.current
    if (!index?.revision) return result('new', 'open', 'none', {revision: index?.revision})
    const data = positions.read(lock.dir, index)
    if (!data) return recoveryFailure('missing-checkpoint')
    const {capturedAt, frameNumber, activeMs} = data.manifest
    const checkpoint = Object.freeze({ref: Object.freeze(data.ref), tag: positions.tag(index),
      capturedAt, frameNumber, activeMs})
    lock.assertHeld()
    return result('ready', 'resume', 'verified', {revision: index.revision, checkpoint})
  } catch (error) {
    lock.assertHeld()
    const reason = {EINCOMPATIBLE: 'incompatible', EIDENTITY: 'wrong-game',
      ECONFLICT: 'conflict', EHISTORY: 'history-limit', EUNCERTAIN: 'uncertain', ENOENT: 'missing-checkpoint'}[error.code]
    return recoveryFailure(reason ?? 'damaged-checkpoint')
  }
}

export function readResumeV2(lock, positions, shown) {
  const index = ownedIndexesV2(lock)?.current
  if (!index || shown?.reason !== 'ready' || shown.revision !== index.revision ||
      positions.tag(index) !== shown.checkpoint?.tag)
    throw Object.assign(Error('Review the changed save.'), {code: 'ESTALE'})
  const data = positions.read(lock.dir, index)
  if (!data || data.ref.id !== shown.checkpoint.ref.id || data.ref.hash !== shown.checkpoint.ref.hash)
    throw Object.assign(Error('Review the changed save.'), {code: 'ESTALE'})
  lock.assertHeld()
  return data
}

// A dated option refers to both exact index copies and a checked build.
// The UI never supplies a path to a generation or an index to install.
export function historyRecoveryV2(lock, options) {
  const {positions, verify, present, aspect} = options
  const saves = options.readRom && options.trial && portableSavesV2(lock,options)
  let busy = false, decision, pending = false, preview
  function source(state, ref) {
    const selected = selectHistoryV2(state.current.index,ref)
    const data = positions.read(lock.dir,selected)
    const {frameNumber,activeMs,capturedAt} = data.manifest
    const tag = [checksum(state.current.bytes),state.previous.bytes && checksum(state.previous.bytes),
      data.destination,data.source,ref.id,ref.hash].join(':')
    const choice = {ref:{...ref},fingerprint:data.source,capturedAt,frameNumber,activeMs,
      revision:state.current.index.revision,tag}
    return {data,selected,choice}
  }
  function checked(choice) {
    const state = classifyIndexesV2(lock)
    if (!state.writable) throw Error('Save history unavailable.')
    const item = source(state,choice.ref)
    if (!isDeepStrictEqual(item.choice,choice)) throw Error('Review the changed save.')
    verifyPositionsV2(lock,{...state,lookup:positions.saveProfile})
    return {...item,state}
  }
  function inspect() {
    const choices = []
    if (pending || busy || preview) return {report:recoveryFailure('uncertain'),choices,pending}
    const state = classifyIndexesV2(lock)
    if (state.journal || state.uncertain) return {report:recoveryFailure('uncertain'),choices,pending}
    if (!state.writable) return {report:recoveryFailure(state.usable ? 'damaged-index' : 'lost-indexes'),
      choices,pending}
    const index = state.current.index
    let report = inspectRecoveryV2(lock,positions)
    const portable = saves?.inspect()
    if (portable?.orphan) return {report,choices,pending,portable}
    if (saves && !portable && report.reason === 'ready')
      report = recoveryFailure('damaged-checkpoint')
    try {
      verifyPositionsV2(lock,{...state,lookup:positions.saveProfile})
      if (report.reason === 'incompatible' && index.automatic.ref) {
        const {manifest} = readGeneration(lock,index.automatic.ref,positions.saveProfile)
        report = Object.freeze({...report,requiredBuild:Object.freeze(manifest.build)})
      }
    } catch {
      lock.assertHeld()
      if (!['missing-checkpoint','wrong-game'].includes(report.reason)) report = recoveryFailure('damaged-checkpoint')
      return {report,choices,pending}
    }
    for (const row of index.histories) for (const ref of [row.current,row.previous]) {
      if (!ref || ref.id === index.automatic.ref?.id) continue
      try { choices.push(source(state,ref).choice) }
      catch { lock.assertHeld() } // Incompatible histories stay available in the backup.
    }
    return {report,choices,pending,portable}
  }
  function result(reply) {
    pending = reply.outcome === 'uncertain'
    return {...reply,backup:decision.backup}
  }
  async function restore({choice,destination,confirmed}) {
    if (busy || pending || preview || confirmed !== 'restore-earlier') throw Error('Confirm the exact earlier position.')
    busy = true
    decision = undefined
    try {
      const shown = structuredClone(choice)
      const proof = await verify(checked(shown).data,{...shown.ref})
      const {data,selected,state} = checked(shown)
      if (proof?.id !== shown.ref.hash || ['frame','battery','clock'].some(key =>
          proof.hashes?.[key] !== data.manifest.payloads[key]?.hash))
        throw Error('Could not verify the earlier position.')
      let candidate = selected
      if (data.source !== data.destination) {
        const capture = timedCapture(proof.snapshot,data.manifest)
        const ref = stageHistoryV2(lock,capture,positions,data)
        candidate = checkpointIndex({...selected,revision:shown.revision},capture.build,ref)
      }
      let beforePublish
      const copy = backupGame(lock,destination,check => { beforePublish = check })
      const outcome = await recoverHistoryV2(lock,positions,state,candidate,
        {aspect:data.manifest.aspect ?? aspect,present,beforePublish})
      decision = {backup:copy.destination,retry:outcome.retry}
      return result(outcome.result)
    } finally { busy = false }
  }
  async function prepare(request) {
    if (!saves || busy || pending || preview) throw Error('Finish recovery first.')
    busy = true
    decision = undefined
    try {
      const operation = await saves.prepare(request)
      if (!operation.verified) return operation
      preview = operation
      return {verified:true,backup:preview.backup,explanation:preview.explanation}
    } finally { busy = false }
  }
  function cancel() {
    preview?.cancel()
    preview = undefined
  }
  async function adopt(confirmed) {
    if (!preview || busy || pending) throw Error('Check this cartridge again.')
    const operation = preview
    preview = undefined
    busy = true
    try {
      const outcome = await operation.confirm(confirmed)
      decision = {backup:operation.backup,retry:outcome.retry}
      return result(outcome.result)
    } finally { busy = false }
  }
  async function retry() {
    if (busy || preview || !decision) throw Error('No recovery operation to retry.')
    return result(decision.retry())
  }
  return {inspect,restore,retry,backup:destination => backupGame(lock,destination),
    prepare,cancel,adopt,incoming:saves?.incoming,exportSave:saves?.exportSave,copyUnknown:saves?.copyUnknown}
}

export function inspectRecovery(lock, build) {
  const state = classifyIndexes(lock)
  if (state.readOnly) return recoveryFailure('lost-indexes')
  if (state.journal || state.uncertain) return recoveryFailure('uncertain')
  const current = state.current.index
  if (current?.migration?.phase === 'staged') return recoveryFailure('uncertain')
  const previous = state.previous.index
  const revision = current?.revision ?? previous?.revision
  if (state.empty) return result('new', 'open', 'none')
  if (state.paired && revision === 0) {
    const staged = join(lock.dir, 'generations')
    // A failed first write removes its temporary stage but can leave
    // the private parent. Any surviving entry remains recovery evidence.
    try {
      if (fs.lstatSync(staged, {throwIfNoEntry:false})) {
        checkPrivateDirectory(staged)
        if (fs.readdirSync(staged).length) return recoveryFailure('damaged-checkpoint')
        lock.assertHeld()
      }
    } catch { return recoveryFailure('damaged-checkpoint') }
    return result('new', 'open', 'none', {revision})
  }

  const key = fingerprintId(build)
  const latest = history(current, key)
  const older = history(previous, key)
  const match = latest && readChoice(lock, latest.current, key)
  if (state.paired && match?.choice)
    return result('ready', 'resume', 'verified', {revision, checkpoint: match.choice})

  let reason = state.paired ? match?.reason : 'damaged-index'
  let requiredBuild = match?.requiredBuild
  if (!reason) {
    // A different adapter history must never silently cold-boot this game.
    reason = 'damaged-checkpoint'
    for (const entry of current.histories) {
      const other = readChoice(lock, entry.current, entry.fingerprint)
      if (!other.choice) continue
      const {manifest} = readGeneration(lock, entry.current)
      requiredBuild = Object.freeze(manifest.build)
      reason = 'incompatible'
      break
    }
  }
  const seen = new Set([latest?.current.id])
  // If only the fallback index was damaged, prefer the latest verified
  // position in the surviving primary over an unnecessary rewind.
  let earlier=!state.paired && !previous ? match?.choice : undefined
  for (const ref of [latest?.previous, older?.current, older?.previous]) {
    if (earlier) break
    if (!ref || seen.has(ref.id)) continue
    seen.add(ref.id)
    earlier = readChoice(lock, ref, key, match?.activeMs)?.choice
    if (earlier) break
  }
  return result(reason, 'resume', earlier || match?.choice ? 'verified' : 'unknown',
    {revision, earlier, requiredBuild})
}

// A menu can outlive a damaged file or a library change. Verify again
// under the same game lock and only return the bytes the player chose.
export function readRecoveryChoice(lock, build, shown, action) {
  if (!['restore-earlier', 'resume'].includes(action) || !shown.actions.includes(action))
    throw Error('Recovery action unavailable')
  const now = inspectRecovery(lock, build)
  const field = action === 'resume' ? 'checkpoint' : 'earlier'
  const ref = now[field]?.ref
  if (!now.actions.includes(action) || now.revision !== shown.revision ||
      !ref || ref.id !== shown[field]?.ref.id || ref.hash !== shown[field]?.ref.hash)
    throw Error('Recovery choices changed. Inspect the files again.')
  return readGeneration(lock, ref)
}

function checkedRestore(lock,build,shown) {
  const position=readRecoveryChoice(lock,build,shown,'restore-earlier')
  const state=classifyIndexes(lock)
  checkRestoreIndexes(lock,state)
  const base=state.current.index ?? state.previous.index
  const next=restoredIndex(base,shown.earlier.ref)
  verifyReferences(lock,next)
  return {position,base,next}
}

// Offer only actions we could actually commit. Unverified cartridge bytes
// remain available for a raw backup without a boot or a replacement.
export function recoveryOptions(lock,build) {
  const report=inspectRecovery(lock,build)
  const state=classifyIndexes(lock)
  let earlier=false,cartridge
  if (report.earlier) {
    try { checkedRestore(lock,build,report); earlier=true } catch {}
  }
  const ref=state.current.index?.histories.find(h=>h.fingerprint===fingerprintId(build))?.current
  if (ref && !['ready','new'].includes(report.reason)) {
    try {
      const {manifest,battery}=cartridgeEvidence(lock,ref)
      const type=manifest.cartridge, size=battery.length
      const eligible=state.writable && manifest.clock==='none' && ['sram','flash','eeprom'].includes(type) &&
        manifest.payloads.battery.decoded===size && checksum(battery)===manifest.payloads.battery.hash &&
        !fs.lstatSync(join(lock.dir,'generations',ref.id,'state.bin'),{throwIfNoEntry:false})
      cartridge={ref,type,size,clock:manifest.clock,capturedAt:manifest.capturedAt,eligible}
    } catch {}
  }
  return {report,earlier,cartridge,indexes:[state.current.status,state.previous.status]}
}

export async function restoreEarlier(lock,{build,verify,shown,destination,confirmed}) {
  if (confirmed!=='restore-earlier') throw Error('Confirm the exact earlier position.')
  const {position}=checkedRestore(lock,build,shown)
  const ref=shown.earlier.ref
  const proof = await verify(position,ref)
  if (proof?.id !== ref.hash || ['frame','battery','clock'].some(part =>
    proof.hashes?.[part] !== position.manifest.payloads[part]?.hash))
    throw Error('Could not verify the earlier position.')
  const copy=backupGame(lock,destination)
  const {base,next}=checkedRestore(lock,build,shown)
  const result=commitTransition(lock,'restore',base,next,undefined,ref)
  return {outcome:result.outcome,ref,backup:copy.destination}
}
