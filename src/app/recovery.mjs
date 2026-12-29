import {fork} from 'node:child_process'
import {realpathSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {inspectCandidateBuild} from './probe.mjs'
import {randomUUID} from 'node:crypto'
import {controllerTrials, runTrial} from './controller.mjs'
import {trialChannel} from '../runtime/trial.mjs'
import {trialService} from '../data/storage/trial.mjs'
import {generationSnapshot} from '../systems/mgba/compat.mjs'
import {resolveSystem, verifyBoundary} from '../systems/registry.mjs'
import {checkPrivateDirectory} from '../data/files.mjs'
import {gameKey} from '../data/library/catalog-records.mjs'
import {peekCatalogV2} from '../data/library/catalog.mjs'
import {changeFromLibraryV2} from '../data/launch.mjs'
import {recoverSlotV2} from '../data/storage/slot-service.mjs'
import {pastedPath} from '../data/library/import.mjs'
import {preparedRoot} from '../data/root.mjs'
import {sessionParts} from '../data/session.mjs'
import {writerLease} from '../data/upgrade/lease.mjs'
import {verifyFormat} from '../data/upgrade/replay.mjs'
import {lockGame} from '../data/lock.mjs'
import {beginMigration,verifyBarrier,checkLegacyInputs,legacyInputs} from '../data/upgrade/legacy.mjs'
import {classifyIndexes} from '../data/storage/index.mjs'
import {positionReader} from '../data/storage/read.mjs'
import {historyRecoveryV2, recoveryFailure, recoveryOptions, restoreEarlier} from '../data/storage/recovery.mjs'
import {backupGame,prepareAdoption} from '../data/storage/portable.mjs'
import {boundaryIdentity, checkBoundary, checkGame} from '../contracts/records.mjs'
import {pathField} from '../ui/decision.mjs'
import {candidateRecoveryMenu,slotRecoveryMenu} from '../ui/screens/recovery.mjs'
import {menu} from '../ui/menu.mjs'

// Explicit recovery after a refused migration, once the game owner has
// closed. Pass {originFormat:1} for a three-slot writer after both upgrades.
// By default the copy uses the format immediately before the last upgrade.
export {copyRollbackHome as recoverGbaHome} from '../data/upgrade/copy-home.mjs'

// Private candidate only. Inspection must never initialize a root, upgrade
// an older game or create a missing session lock.
async function existingSave(root, entry, systems) {
  const game = Object.freeze({...entry.game})
  const {path} = entry
  const {profile,defaultBuild} = systems.resolve(game.system)
  const parts = sessionParts(game)
  const dir = realpathSync(root)
  if (!preparedRoot(dir, verifyFormat)) throw Error('Storage preparation required.')
  const lease = await writerLease(dir, {verify:verifyFormat})
  const close = () => lease.close({abandon:true})
  try {
    checkPrivateDirectory(join(dir, ...parts))
    const lock = lease.claim({games:[game], existing:true}).sessions.get(gameKey(game))
    function readRom() {
      lock.assertHeld()
      const file = profile.probe(path,{noFollow:true})
      checkGame(file.identity, game)
      return file.rom
    }
    return {lock,game,path,profile,defaultBuild,readRom,close}
  } catch (error) {
    close()
    throw error
  }
}

async function ready(game, inspect) {
  try { return (await inspect({system:game.system})).status === 'ready' }
  catch { return false }
}

// Keep ownership across recovery prompts and uncertain retries. A launch
// takes the game back only after the selected change has been resolved.
export async function candidatePosition({entry,shown,command}, {root,systems,run,present,flags,inspect = inspectCandidateBuild}) {
  const key = gameKey(entry.game)
  const library = notice => ({kind:'library',system:entry.game.system,selected:key,notice})
  if (command.action === 'load' && !shown.automatic) {
    if (command.confirmed !== 'load') return library()
    return {kind:'slot',key,slot:command.number,expectedRevision:shown.revision,confirmed:'load',flags}
  }
  if (['load','undo','reset','restore'].includes(command.action) && !await ready(entry.game,inspect))
    return library('Emulator unavailable. Run npm run core from the Tames checkout.')
  const {lock,defaultBuild,readRom,close} = await existingSave(root,entry,systems)
  try {
    const current = peekCatalogV2(root).entries.find(row => gameKey(row.game) === key)
    if (!current || current.hidden || current.path !== entry.path || current.visibility !== entry.visibility)
      throw Error('Review this game again.')
    const positions = positionReader(defaultBuild)
    const rom = readRom()
    if (command.action === 'recover') {
      const number = command.number
      const slot = {...shown.slots[number-1],number}
      const actions = recoverSlotV2(lock,positions,{number,revision:shown.revision,ref:slot.ref})
      return Object.assign(slotRecoveryMenu({slot,actions,
        pathField:options => pathField({...options,parse:pastedPath}),
        refresh(message) { close(); return library(message) }, back:'library'
      }),{close})
    }
    const change = await changeFromLibraryV2(lock,positions,{shown,command,systems,rom,run,
      async present(picture) {
        readRom()
        const receipt = await present(picture)
        readRom()
        return receipt
      }})
    function finish(result) {
      if (result.outcome === 'uncertain') {
        const page = menu('slot-retry',{title:'Check save',failed:true,
          warning:'Save unconfirmed. Retry before leaving.',items:[{id:'retry',label:'Retry'}]},
          {select:async () => finish(await change.retry())})
        const handle = page.handle
        return Object.assign(page,{close,handle:cmd => cmd?.type === 'cancel' ? undefined : handle(cmd)})
      }
      close()
      if (result.outcome !== 'completed') return library('Review the current saves before trying again.')
      if (command.action.startsWith('dismiss')) return library()
      return {kind:'play',id:entry.game.system+':'+entry.game.digest,
        ref:result.ref,revision:result.revision,flags}
    }
    return finish(change.result)
  } catch (error) {
    close()
    throw error
  }
}

export async function candidateRecovery({root, entry, systems, run, present, back, inspectOnly = false, inspect = inspectCandidateBuild}) {
  const {lock,game,path,profile,defaultBuild,readRom,close} = await existingSave(root,entry,systems)
  try {
    // A late v1 index or an unavailable trial can never authorize a write.
    let report
    if (classifyIndexes(lock).usable) report = {reason:'lost-indexes',
      explanation:'This save uses an older format. Inspect the files or save a copy.'}
    else if (inspectOnly) report = recoveryFailure('busy')
    else if (typeof run !== 'function' || typeof present !== 'function' || !await ready(game,inspect))
      report = recoveryFailure('setup')
    else {
      try { readRom() }
      catch (error) { report = recoveryFailure(!path || error.code === 'ENOENT' ? 'missing-game' : 'wrong-game') }
    }
    const trial = trialService(run,undefined,undefined,systems)
    const owner = report ? {inspect:() => ({report, choices:[], pending:false}),
      backup:destination => backupGame(lock,destination)} : historyRecoveryV2(lock, {
      positions:positionReader(defaultBuild), aspect:profile.aspect, readRom, trial,
      async verify(data,ref) {
        const {snapshot} = await trial(lock,readRom(),'upgrade',generationSnapshot(data,ref))
        readRom()
        return {id:ref.hash,hashes:snapshot.hashes,snapshot}
      },
      async present(picture) {
        const proof = await present(picture)
        readRom()
        return proof
      }
    })
    return candidateRecoveryMenu({entry:{...entry, game, path}, owner, back, close,
      pathField:options => pathField({...options, parse:pastedPath})})
  } catch (error) {
    close()
    throw error
  }
}

// The controller never opens a core or stores recovery bytes. A single
// short-lived child owns the game until confirmation or cancellation.
export function recoveryOwner(root,entry,{inspectOnly=false}={}) {
  const identity=boundaryIdentity(entry.game,resolveSystem(entry.game.system).defaultBuildId)
  const child=fork(new URL('./app.mjs',import.meta.url),['recovery'],{execArgv:['--experimental-ffi'],
    stdio:['ignore','ignore','ignore','ipc'],serialization:'advanced'})
  const session=randomUUID(), branch=randomUUID()
  const trials=controllerTrials(child,session,branch,identity,runTrial)
  let pending,closed=false,sequence=0
  const exit=Promise.withResolvers()
  function lost() {
    closed=true
    pending?.reject(Error('Recovery stopped. Inspect the files before retrying.'))
    pending=undefined
    void trials.close().then(exit.resolve)
  }
  child.once('error',lost)
  child.once('exit',lost)
  child.on('message',function(reply) {
    if (this !== child || !pending) return
    if (reply?.type === 'trial-request') return void trials.relay(this,pending,reply,0)
    if (trials.busy || reply?.session !== session || reply.branch !== branch ||
        reply.sequence !== pending.request.sequence || reply.op !== pending.request.op) return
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
    const request={session,branch,sequence:++sequence,op}
    const kinds=inspectOnly ? [] : op==='restore' ? [['recover']] : op==='trial' ? [['adopt']] : []
    pending={...Promise.withResolvers(),request,kinds}
    child.send({...request,data,identity},error=>{if(error) child.kill()})
    return pending.promise
  }
  async function close() {
    closed=true
    await trials.close()
    if (child.connected) child.disconnect()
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
  let trials,verify,session,branch,sequence=0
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
  async function command({op,data,identity:received,...envelope}) {
    if (!process.connected || envelope.sequence !== sequence+1) return
    if (!trials && op === 'open') {
      session=envelope.session
      branch=envelope.branch
      trials=trialChannel(session,branch,() => sequence)
      verify=trialService(trials.run,session)
    }
    if (!trials || envelope.session !== session || envelope.branch !== branch) return
    ++sequence
    try {
      const value=await run(op,data,received)
      if (process.connected) process.send({op,session,branch,sequence,value,identity})
    } catch(error) {
      if (process.connected) process.send({op,session,branch,sequence,error:{code:error.code??'ERECOVERY',owner:error.owner}})
    }
  }
  let pending = Promise.resolve()
  process.on('message',request => {
    if (trials?.receive(request)) return
    pending = pending.then(() => command(request))
  })
  process.once('disconnect',async()=>{
    trials?.close()
    try { await pending }
    finally { lock?.close({abandon:true}) }
  })
}
