import {randomUUID} from 'node:crypto'
import {readSlots,editSlot,loadSlot,undoLoad,dismissUndo,editSlotV2,readSlotsV2} from './slots.mjs'
import {isAutosave} from './read.mjs'
import {archiveSlot,backupGame,exportFrozen,readBackup,prepareAdoption,restoreSlotFiles} from './portable.mjs'
import {initializeIndex,ownedIndexesV2,retryPublication,classifyIndexesV2,
  checkpointIndex,verifyPositionsV2,publishSlotRecovery,publishSlotOpenV2} from './index.mjs'
import fs from 'node:fs'
import {join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {syncDirectory} from '../files.mjs'
import {resetSlotsV2,resolveTransition} from './transition.mjs'
import {ownedGame,publicationPending} from '../lock.mjs'
import {ownCapture,prepareGenerationV2,readGeneration} from './generation.mjs'
import {generationSnapshot,timedCapture} from '../../contracts/snapshot.mjs'
import {saveProfile} from '../../systems/mgba/compat.mjs'
import {checkGame, checksum, fingerprintId, modeFields} from '../../contracts/records.mjs'

export function recoverSlotV2(lock, positions, {number, revision, ref}) {
  const base = ownedIndexesV2(lock)?.current
  const slot = base?.slots[number - 1]
  if (!Number.isInteger(number) || !slot || base.revision !== revision || !isDeepStrictEqual(slot.ref,ref))
    throw Error('Review this slot again.')
  const damaged = verifyPositionsV2(lock,classifyIndexesV2(lock))
  const pieces = damaged.get(slot.ref.id)
  if (!pieces) throw Error('Slot does not need repair.')
  function recheck() {
    const state = classifyIndexesV2(lock)
    if (!state.writable || !isDeepStrictEqual(state.current.index,base) ||
        !isDeepStrictEqual(verifyPositionsV2(lock,state),damaged)) throw Error('Slot changed. Inspect again.')
  }
  return {
    unlock() {
      recheck()
      return publishSlotRecovery(lock,base,number).revision
    },
    repair(source) {
      recheck()
      return restoreSlotFiles(lock,positions,base,number,source,recheck)
    },
    archive(destination) {
      recheck()
      if (slot.locked) throw Error('Unlock this slot first.')
      const copy = archiveSlot(lock,base,number,destination)
      let pending = true
      return {report:copy.report, cancel() { pending = false }, clear() {
        if (!pending) throw Error('Review this slot again.')
        pending = false
        recheck()
        const result = publishSlotRecovery(lock,base,number,copy.recheck)
        // The archive has been compared with the source after both index
        // syncs. Remove only those exact files, never a recursive tree.
        copy.recheck()
        const root = join(lock.dir,'generations')
        const folder = join(root,slot.ref.id)
        if (fs.lstatSync(folder,{throwIfNoEntry:false})) {
          for (const [name] of pieces) fs.unlinkSync(join(folder,name))
          fs.rmdirSync(folder)
          if (process.platform !== 'win32') syncDirectory(root)
        }
        return result.revision
      }}
    }
  }
}

// A missing automatic checkpoint must never become a manual-only game.
// Keep both exact index images under this owner until the picture is shown.
export function prepareSlotOpenV2(lock, positions, {key,slot,expectedRevision,confirmed}) {
  const pair = ownedIndexesV2(lock)
  const base = pair?.current
  if (!base || base.automatic !== 'empty' || base.revision !== expectedRevision ||
      key !== base.game.system + '/' + base.game.digest || confirmed !== 'load' ||
      !Number.isInteger(slot) || !base.slots[slot-1]) throw Error('Review the selected slot.')
  const state = classifyIndexesV2(lock)
  if (!state.writable) throw Error('Save in progress.')
  const damage = verifyPositionsV2(lock,state)
  const data = positions.read(lock.dir,base,slot)
  const {manifest,ref} = data
  const snapshot = generationSnapshot(data,ref,positions.saveProfile ?? saveProfile)
  const {frameNumber,activeMs} = manifest
  let staged
  function publish(ticket, activity, capture) {
    if (!isDeepStrictEqual(ownedIndexesV2(lock),pair)) throw Error('Save slots changed.')
    verifyPositionsV2(lock,classifyIndexesV2(lock),base,base,pair.previous,damage)
    const current = ownCapture(capture,base.game,positions.saveProfile)
    positions.check(base,{manifest:current,payloads:current.payloads},positions.destination)
    if (current.frameNumber !== frameNumber || current.activeMs !== activeMs ||
        ['width','height','cartridge','clock',...modeFields].some(key => current[key] !== manifest[key]) ||
        ['frame','battery','clock'].some(part => current.payloads[part]
          ? checksum(current.payloads[part]) !== snapshot.hashes[part] : !!snapshot.hashes[part]))
      throw Error('Slot readback changed.')
    if (data.source !== positions.destination && !staged) {
      current.capturedAt = manifest.capturedAt
      staged = prepareGenerationV2(current,true,base.game,positions)(lock,ref.id)
    }
    publishSlotOpenV2(lock,base,slot,staged ?? ref,ticket,activity)
  }
  return {resume:{frameNumber,activeMs,snapshot},picture:{frameNumber,hash:snapshot.hashes.frame},publish}
}

export function slotPositionV2(lock, positions, target, revision, shown) {
  const index = ownedIndexesV2(lock)?.current
  if (!index || index.revision !== revision || shown?.tag !== positions.tag(index) || shown.target !== target)
    throw Object.assign(Error('Save slots changed.'), {code: 'ESTALE'})
  // Only a verified manual-only index can open without an automatic save.
  // A slot is never a silent substitute for a lost active generation.
  if (target !== 'automatic') positions.read(lock.dir, index)
  const data = positions.read(lock.dir, index, target)
  if (!data || data.ref.id !== shown.ref?.id || data.ref.hash !== shown.ref.hash)
    throw Object.assign(Error('Save position changed.'), {code: 'ESTALE'})
  lock.assertHeld()
  const {frameNumber,activeMs} = data.manifest
  return {frameNumber,activeMs,snapshot:generationSnapshot(data,data.ref,positions.saveProfile ?? saveProfile),
    source:data.source,destination:data.destination,loader:data.loader}
}

async function checkedTrial(verify, lock, rom, kind, snapshot) {
  const result = await verify(lock, rom, kind, snapshot)
  const proof = kind === 'upgrade' ? result?.snapshot : result?.verified && result
  if (!proof || ['frame','battery','clock'].some(part =>
      proof.hashes?.[part] !== snapshot.hashes[part])) throw Error('Slot trial failed.')
  return proof
}

// Both entry points hold the verified original under the same game lock.
// A compatible older save must be restored without stepping before seed.
export async function prepareResetV2(lock, positions, verify, base, frozen, {rom, copyTo, replaceBackup}) {
  const slots = resetSlotsV2(base,{copyTo,replaceBackup})
  const convert = fingerprintId(frozen.build) !== positions.destination
  const proof = await checkedTrial(verify,lock,rom,convert ? 'upgrade' : 'source',frozen)
  if (!isDeepStrictEqual(ownedIndexesV2(lock).current,base)) throw Error('Restart position changed.')
  if (copyTo !== undefined) positions.read(lock.dir,{...base,slots},copyTo)
  const {snapshot,frames} = await verify(lock,rom,'reset',convert ? proof : frozen)
  // Reopen the actual boot state on a disposable core before it can
  // replace the previous backup. This second restore never steps.
  await checkedTrial(verify,lock,rom,'source',snapshot)
  const capture = timedCapture(snapshot,{frameNumber:frames, activeMs:0, capturedAt:Date.now()})
  const ref = prepareGenerationV2(capture,true,base.game,positions)(lock,base.automatic.ref.id)
  return {...checkpointIndex(base,capture.build,ref), slots, preReset:base.automatic.ref}
}

// Both entry points verify the frozen source and the destination. Only
// Pause has an intervening manual checkpoint before reaching this point.
export async function preparePositionV2(lock,positions,verify,base,frozen,selected,trialKind = selected.action) {
  const operation = selected.action
  if (operation === 'reset') return prepareResetV2(lock, positions, verify, base, frozen, selected)
  const target = positions.read(lock.dir, base, selected.target)
  const upgrade = fingerprintId(frozen.build) !== positions.destination
  await checkedTrial(verify,lock,selected.rom,upgrade ? 'upgrade' : 'source',frozen)
  const convert = target.source !== positions.destination
  const proof = await checkedTrial(verify,lock,selected.rom,convert ? 'upgrade' : trialKind,
    generationSnapshot(target,target.ref,positions.saveProfile ?? saveProfile))
  let next
  if (convert) {
    const capture = timedCapture(proof,target.manifest)
    const converted = prepareGenerationV2(capture,true,base.game,positions)(lock,target.ref.id)
    next = checkpointIndex(base,capture.build,converted)
  } else next = checkpointIndex(base,target.manifest.build,target.ref)
  if (operation === 'restore') next.preReset = null
  else next.undo = operation === 'load' ? base.automatic.ref : null
  return next
}

// Installed workers never receive this owner. A menu receipt belongs to
// the exact two copies displayed under this lock, including slot metadata.
export function slotServiceV2({lock, writer, positions, verify}) {
  const unavailable = {status:'unavailable'}, uncertain = {status:'uncertain'}
  let shown, choice, pending

  async function edit(request, state, pair) {
    const command = {...request}
    if (command.snapshot) command.snapshot = ownCapture(command.snapshot, pair.current.game, positions.saveProfile)
    let barrier, answer, expected = pair
    async function finish() {
      // A failed drain admitted no edit. Retry only the failed barrier.
      if (!barrier) {
        barrier = await writer.retry()
        answer = unavailable
      }
      if (!answer) {
        const current = retryPublication(lock)
        expected = {current, previous:pair.current}
        answer = {status:'committed', revision:current.revision}
      }
      if (!isDeepStrictEqual(ownedIndexesV2(lock), expected)) throw Error('Slot publication changed.')
      writer.resumeBranch(barrier)
      pending = undefined
      return answer
    }
    pending = finish
    barrier = await writer.submit({...state, kind:'barrier', sequence:state.sequence + 1})
    try {
      if (!isDeepStrictEqual(ownedIndexesV2(lock), pair)) throw Error('Save slots changed.')
      const {index, ...result} = editSlotV2(lock, positions, pair.current, command)
      if (index) expected = {current:index, previous:pair.current}
      answer = result
    } catch {
      if (publicationPending(lock)) return uncertain
      answer = unavailable
    }
    return finish()
  }

  async function run(request) {
    const {action, number, revision, confirmed, stamp} = request ?? {}
    try {
      if (pending) return action === 'retry' ? await pending() : uncertain
      choice = undefined
      const state = writer.status()
      if (state.paused || state.failed || state.active || state.closed) return unavailable
      const pair = ownedIndexesV2(lock)
      if (!pair || pair.current.revision !== state.revision || !pair.current.automatic.ref) return unavailable
      if (action === 'read') {
        const list = readSlotsV2(lock, positions)
        if (!isDeepStrictEqual(ownedIndexesV2(lock), pair)) return {status:'stale'}
        shown = {pair, stamp:randomUUID()}
        return {status:'ready', ...list, stamp:shown.stamp}
      }
      if (!shown || shown.stamp !== stamp || revision !== state.revision || !isDeepStrictEqual(shown.pair, pair))
        return {status:'stale'}
      if (action === 'reset') {
        if (number !== undefined || !positions.read(lock.dir,pair.current)) return unavailable
        if (confirmed !== action) return {status:'confirm', action, revision}
        const {rom, copyTo, replaceBackup} = request
        resetSlotsV2(pair.current,{copyTo,replaceBackup})
        choice = {action, state, index:pair.current, rom, stamp, copyTo, replaceBackup}
        return {status:'prepared'}
      }
      if (action === 'load' || action === 'undo' || action === 'restore') {
        if (action === 'load' ? !Number.isInteger(number) && !isAutosave(number) : number !== undefined) return unavailable
        if (!positions.read(lock.dir, pair.current)) return unavailable
        const target = action === 'load' ? number : action === 'undo' ? 'undo' : 'preReset'
        const data = positions.read(lock.dir, pair.current, target)
        if (!data) return unavailable
        if (confirmed !== action) return {status:'confirm', action, number, revision}
        choice = {action, target, state, index:pair.current, rom:request.rom, stamp}
        return {status:'prepared'}
      }
      if (!['save','replace','delete','rename','lock','unlock','keep','dismiss','dismiss-reset'].includes(action)) return unavailable
      return await edit(request, state, pair)
    } catch { return pending ? uncertain : unavailable }
  }

  // Only a confirmed selection followed by the runner's manual save and
  // its barrier can transfer this branch. The worker chooses both refs.
  async function prepare({operation, base, branch, sequence, input}) {
    const selected = choice
    choice = undefined
    if (!selected || selected.action !== operation || selected.stamp !== input?.stamp ||
        branch !== selected.state.branch || sequence !== selected.state.sequence + 2 ||
        !isDeepStrictEqual(ownedIndexesV2(lock).previous, selected.index))
      throw Error('Stale slot confirmation.')
    const source = positions.read(lock.dir, base)
    const {manifest, ref} = source
    const frozen = generationSnapshot(source, ref, positions.saveProfile ?? saveProfile)
    if (source.source !== positions.destination || manifest.parent !== selected.index.automatic.ref.id ||
        !isDeepStrictEqual(base, checkpointIndex(selected.index, manifest.build, ref)) ||
        manifest.frameNumber !== input.frameNumber || manifest.activeMs !== input.activeMs ||
        !isDeepStrictEqual(frozen.hashes, input.hashes)) throw Error('Frozen position changed.')
    return preparePositionV2(lock,positions,verify,base,frozen,selected)
  }
  return {run, prepare, pending:() => !!pending}
}

function currentPosition(lock,build) {
  const history=initializeIndex(lock).histories.find(item=>item.fingerprint===fingerprintId(build))
  const data=readGeneration(lock,history.current)
  const {frameNumber,activeMs}=data.manifest
  return {frameNumber,activeMs,snapshot:generationSnapshot(data,history.current,saveProfile)}
}

export function slotService(lock,writer,build,verify) {
  let trial,pending
  const blocked={status:'uncertain'}
  const reject={status:'unavailable'}
  const complete={status:'committed'}

  // Only a barrier can fail inside a slot command. No edit was admitted.
  // Keep its receipt if the directory goes offline again during resume.
  function abandonBarrier() {
    let receipt
    return async ()=>{
      receipt??=await writer.retry()
      if (receipt.outcome!=='drained') throw Error('Unexpected slot barrier.')
      writer.resumeBranch(receipt)
      return reject
    }
  }

  // Advance the writer exactly once after each protected metadata edit.
  // If a flush fails, retry the outstanding step, never the user's edit.
  async function edit(apply,importing=false) {
    const state=writer.status()
    const barrier=await writer.submit({...state,kind:'barrier',sequence:state.sequence+1})
    let answer,finished=false
    function finish() {
      if (!answer) {
        if (importing) {
          const result=resolveTransition(lock)
          answer=result.outcome==='completed'?complete:reject
        } else { retryPublication(lock); answer=complete }
      }
      if (!finished) { writer.resumeBranch(barrier); finished=true }
      return importing && answer===complete?
        {status:'completed',position:currentPosition(lock,build)}:answer
    }
    pending=finish
    try { answer=apply() }
    catch {
      if (publicationPending(lock)) return blocked
      answer=reject
    }
    return finish()
  }

  async function change(request,rom) {
    const {action,revision,number,confirmed,timing,snapshot}=request
    if (confirmed!==action) return reject
    async function check(kind, state) {
      if ((await verify(lock,rom,kind,state))?.verified !== true) throw Error('Unverified slot.')
    }
    await check('source',snapshot)
    const context={lock,writer,timing,frozen:snapshot,verify:target=>check(action,target)}
    let result=action==='load'?await loadSlot(context,{number,revision,confirmed}):
      await undoLoad(context,{revision})
    function finish() {
      if (result.status==='uncertain') {
        result=result.retry()
        if (result.status==='uncertain') return blocked
      }
      if (result.status!=='completed') return reject
      return {status:'completed',position:currentPosition(lock,build)}
    }
    pending=finish
    return result.status==='uncertain'?blocked:finish()
  }

  async function handle(request) {
    const {action,revision,number,confirmed,name,source,destination,kind}=request
    const {hashes:_,...moment}=request.snapshot ?? {}
    if (action==='copy') {
      try { backupGame(lock,destination); return {status:'copied'} }
      catch { return reject }
    }
    if (pending) return action==='retry'?pending():blocked
    if (trial && !(action==='adopt' && confirmed==='adopt')) {
      trial.cancel()
      trial=undefined
    }
    if (action==='read') return {status:'ready',...readSlots(lock,build)}
    if (action==='cancel') return {status:'cancelled'}
    if (revision!==writer.status().revision) {
      trial?.cancel()
      trial=undefined
      return {status:'stale'}
    }
    if (action==='export') {
      if (confirmed!=='export') return reject
      return exportFrozen(lock,moment,destination,kind)
    }
    if (action==='inspect') {
      const {header,battery}=readBackup(source)
      checkGame(header.game,ownedGame(lock))
      if (header.kind!=='cartridge') return reject
      return {status:'review',header:{...header,size:battery.length}}
    }
    if (action==='adopt') {
      if (!trial || confirmed!=='adopt') return reject
      const operation=trial
      trial=undefined
      return edit(()=>{operation.confirm();return complete},true)
    }
    if (['load','undo','trial'].includes(action)) {
      const rom=Buffer.from(request.rom)
      if (action!=='trial') return change(request,rom)
      if (trial || typeof request.hash!=='string' || typeof source!=='string') return reject
      const result=await prepareAdoption(lock,{verify,rom,source,backup:destination,frozen:moment,expectedHash:request.hash})
      if (!result.verified) return reject
      trial=result
      const {cancel,confirm,frame,...preview}=trial
      return {status:'review',...preview}
    }
    if (action==='dismiss' && confirmed==='dismiss')
      return edit(()=>{dismissUndo(lock,{revision});return complete})
    if (!['save','replace','delete','lock','unlock','rename'].includes(action)) return reject
    const snapshot=request.snapshot && ownCapture(moment)
    return edit(()=>editSlot(lock,{action,number,revision,name,confirmed,snapshot}))
  }
  return async request=>{
    try {
      const result=await handle(request)
      if (result.status!=='uncertain' && request.action!=='copy') pending=undefined
      return result
    } catch {
      if (!pending && writer.status().failed) pending=abandonBarrier()
      return pending || publicationPending(lock) || writer.status().paused?blocked:reject
    }
  }
}
