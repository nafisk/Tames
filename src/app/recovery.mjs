import {fork} from 'node:child_process'
import {dirname} from 'node:path'
import {trialOwner} from '../runtime/trial.mjs'
import {trialService} from '../data/storage/trial.mjs'
import {generationSnapshot} from '../contracts/snapshot.mjs'
import {resolveSystem, verifyBoundary} from '../systems/registry.mjs'
import {lockGame} from '../data/lock.mjs'
import {beginMigration,verifyBarrier,checkLegacyInputs,legacyInputs} from '../data/upgrade/legacy.mjs'
import {classifyIndexes} from '../data/storage/index.mjs'
import {recoveryOptions,restoreEarlier} from '../data/storage/recovery.mjs'
import {backupGame,prepareAdoption} from '../data/storage/portable.mjs'
import {boundaryIdentity, checkBoundary, checkGame} from '../contracts/records.mjs'

// The controller never opens a core or stores recovery bytes. A single
// short-lived child owns the game until confirmation or cancellation.
export function recoveryOwner(root,entry,{inspectOnly=false}={}) {
  const identity=boundaryIdentity(entry.game,resolveSystem(entry.game.system).defaultBuildId)
  const child=fork(new URL('./v1-entry.mjs',import.meta.url),['recovery'],{execArgv:['--experimental-ffi'],
    stdio:['ignore','ignore','ignore','ipc'],serialization:'advanced'})
  let pending,closed=false
  const exit=Promise.withResolvers()
  function lost() {
    closed=true
    pending?.reject(Error('Recovery stopped. Inspect the files before retrying.'))
    pending=undefined
    exit.resolve()
  }
  child.once('error',lost)
  child.once('exit',lost)
  child.on('message',reply=>{
    const job=pending
    pending=undefined
    if (reply.error) job?.reject(Object.assign(Error('Recovery unavailable.'),reply.error))
    else {
      try { checkBoundary(reply.identity,identity); job?.resolve(reply.value) }
      catch (error) { job?.reject(error); void close() }
    }
  })
  function request(op,data={}) {
    if (closed || pending) throw Error('Finish the current recovery action first.')
    pending=Promise.withResolvers()
    child.send({op,data,identity},error=>{if(error) child.kill()})
    return pending.promise
  }
  async function close() {
    if (!closed && child.connected) { closed=true; child.disconnect() }
    await exit.promise
  }
  const ready=request('open',{root,path:entry.path,inspectOnly}).catch(async error=>{
    await close()
    throw error
  })
  return {ready,request,close}
}

export function startRecovery() {
  let lock,game,path,details,trial,inspectOnly,identity,descriptor
  const trials = trialOwner()
  const verify = trialService(trials.run)
  function file() {
    const data=descriptor.profile.probe(path)
    checkGame(data.identity,game)
    return data.rom
  }
  function guard() {
    if (inspectOnly) throw Error('Detach the active game before recovery.')
    const root=dirname(dirname(dirname(lock.dir)))
    const migration=beginMigration(root,{inspect:true})
    try {
      verifyBarrier(root,game)
      const inputs=legacyInputs(root,game)
      const state=classifyIndexes(lock)
      const prior=(state.current.index ?? state.previous.index)?.migration
      if (prior) checkLegacyInputs(inputs,prior)
      else if (inputs.checkpoint || inputs.battery) throw Error('Check legacy saves first.')
      migration.recheck()
      lock.assertHeld()
    } finally { migration.close() }
  }
  async function run(op,data,received) {
    if (op==='open' && !lock) {
      const verified=verifyBoundary(received)
      game=verified.game
      identity=verified.identity
      descriptor=verified.descriptor
      path=data.path
      inspectOnly=data.inspectOnly
      lock=lockGame(game,data.root)
      details=recoveryOptions(lock,descriptor.defaultBuild)
      return details
    }
    if (!lock) throw Error('No recovery owner.')
    checkBoundary(received,identity)
    if (op==='copy') return backupGame(lock,data.destination)
    if (op==='cancel') { trial?.cancel(); trial=undefined; return }
    if (op==='restore' && details.earlier) {
      guard()
      const rom=file()
      return restoreEarlier(lock,{build:descriptor.defaultBuild,shown:details.report,
        async verify(position,ref) {
          const proof = await verify(lock,rom,'recover',generationSnapshot(position,ref))
          guard()
          file()
          return {id:ref.hash,hashes:proof.hashes}
        },
        destination:data.destination,confirmed:data.confirmed})
    }
    if (op==='trial' && details.cartridge?.eligible && !trial) {
      guard()
      const result=await prepareAdoption(lock,{verify,rom:file(),source:details.cartridge.ref,backup:data.destination})
      if (!result.verified) return result
      trial=result
      const {confirm,cancel,frame,...report}=result
      return report
    }
    if (op==='adopt' && trial && data.confirmed==='adopt') {
      // One confirmation consumes its trial even if ownership or the
      // game path changes while the user is reviewing the backup.
      const next=trial
      trial=undefined
      try { guard(); file() }
      catch (error) { next.cancel(); throw error }
      const {outcome,ref,backup}=next.confirm()
      return {outcome,ref,backup}
    }
    throw Error('Recovery action unavailable.')
  }
  async function command({op,data,identity:received}) {
    if (!process.connected) return
    try {
      const value=await run(op,data,received)
      if (process.connected) process.send({value,identity})
    } catch(error) {
      if (process.connected) process.send({error:{code:error.code??'ERECOVERY',owner:error.owner}})
    }
  }
  let pending = Promise.resolve()
  process.on('message',request => {
    pending = pending.then(() => command(request))
  })
  process.once('disconnect',async()=>{
    await trials.close()
    try { await pending }
    finally { lock?.close({abandon:true}) }
  })
}
