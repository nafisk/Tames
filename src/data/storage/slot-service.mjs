import {readSlots,editSlot,loadSlot,undoLoad,dismissUndo} from './slots.mjs'
import {archiveSlot,backupGame,exportFrozen,readBackup,prepareAdoption,restoreSlotFiles} from './portable.mjs'
import {initializeIndex,ownedIndexesV2,retryPublication,classifyIndexesV2,
  verifyPositionsV2,publishSlotRecovery} from './index.mjs'
import fs from 'node:fs'
import {join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {syncDirectory} from '../files.mjs'
import {resolveTransition} from './transition.mjs'
import {ownedGame,publicationPending} from '../lock.mjs'
import {ownCapture,readGeneration} from './generation.mjs'
import {generationSnapshot} from '../../contracts/snapshot.mjs'
import {checkGame, fingerprintId} from '../../contracts/records.mjs'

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
          syncDirectory(root)
        }
        return result.revision
      }}
    }
  }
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
  return {frameNumber,activeMs,snapshot:generationSnapshot(data,data.ref),
    source:data.source,destination:data.destination,loader:data.loader}
}

function currentPosition(lock,build) {
  const history=initializeIndex(lock).histories.find(item=>item.fingerprint===fingerprintId(build))
  const data=readGeneration(lock,history.current)
  const {frameNumber,activeMs}=data.manifest
  return {frameNumber,activeMs,snapshot:generationSnapshot(data,history.current)}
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
