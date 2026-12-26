import {fork} from 'node:child_process'
import {dirname} from 'node:path'
import {readGba} from '../src/systems/identity.mjs'
import {expectedBuild} from '../src/systems/mgba/compat.mjs'
import {lockGame} from '../src/data/lock.mjs'
import {beginMigration,verifyBarrier,checkLegacyInputs,legacyInputs} from '../src/data/upgrade/legacy.mjs'
import {classifyIndexes} from '../src/data/storage/index.mjs'
import {recoveryOptions,restoreEarlier} from '../src/data/storage/recovery.mjs'
import {backupGame,prepareAdoption} from '../src/data/storage/portable.mjs'
import {checkGame} from '../src/data/storage/schema.mjs'

// The controller never opens a core or stores recovery bytes. A single
// short-lived child owns the game until confirmation or cancellation.
export function recoveryOwner(root,entry,{inspectOnly=false}={}) {
  const child=fork(new URL(import.meta.url),[],{execArgv:['--experimental-ffi'],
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
    else job?.resolve(reply.value)
  })
  function request(op,data={}) {
    if (closed || pending) throw Error('Finish the current recovery action first.')
    pending=Promise.withResolvers()
    child.send({op,data},error=>{if(error) child.kill()})
    return pending.promise
  }
  async function close() {
    if (!closed && child.connected) { closed=true; child.disconnect() }
    await exit.promise
  }
  const ready=request('open',{root,game:entry.game,path:entry.path,inspectOnly}).catch(async error=>{
    await close()
    throw error
  })
  return {ready,request,close}
}

if (import.meta.main && process.send) {
  let lock,game,path,details,trial,inspectOnly
  function file() {
    const data=readGba(path)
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
  async function run(op,data) {
    if (op==='open' && !lock) {
      game=data.game
      path=data.path
      inspectOnly=data.inspectOnly
      lock=lockGame(game,data.root)
      details=recoveryOptions(lock,expectedBuild)
      return details
    }
    if (op==='copy') return backupGame(lock,data.destination)
    if (op==='cancel') { trial?.cancel(); trial=undefined; return }
    if (op==='restore' && details.earlier) {
      guard()
      const {mgba,nativeBuild}=await import('../src/systems/mgba/mgba.mjs')
      return restoreEarlier(lock,{adapter:mgba,build:nativeBuild(),rom:file(),shown:details.report,
        destination:data.destination,confirmed:data.confirmed})
    }
    if (op==='trial' && details.cartridge?.eligible && !trial) {
      guard()
      const {mgba}=await import('../src/systems/mgba/mgba.mjs')
      const result=prepareAdoption(lock,{adapter:mgba,rom:file(),source:details.cartridge.ref,backup:data.destination})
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
  process.on('message',async ({op,data})=>{
    try {
      const value=await run(op,data)
      if (process.connected) process.send({value})
    } catch(error) {
      if (process.connected) process.send({error:{code:error.code??'ERECOVERY',owner:error.owner}})
    }
  })
  process.once('disconnect',()=>lock?.close({abandon:true}))
}
