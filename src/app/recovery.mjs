import {fork} from 'node:child_process'
import {isDeepStrictEqual} from 'node:util'
import {realpathSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {inspectCandidateBuild, operationBuild, emulatorRepair} from './probe.mjs'
import {randomUUID} from 'node:crypto'
import {controllerTrials, runPlayerTrial} from './controller.mjs'
import {trialChannel} from '../runtime/trial.mjs'
import {trialService} from '../data/storage/trial.mjs'
import {saveProfile} from '../systems/mgba/compat.mjs'
import {generationSnapshot} from '../contracts/snapshot.mjs'
import {registry, resolveSystem, verifyBoundary} from '../systems/registry.mjs'
import {checkPrivateDirectory} from '../data/files.mjs'
import {gameKey} from '../data/library/catalog-records.mjs'
import {previewReaderV2} from '../data/preview.mjs'
import {peekCatalogV2, previewCatalogV1} from '../data/library/catalog.mjs'
import {changeFromLibraryV2} from '../data/launch.mjs'
import {recoverSlotV2} from '../data/storage/slot-service.mjs'
import {pastedPath} from '../data/library/import.mjs'
import {home, preparedRoot} from '../data/root.mjs'
import {sessionParts} from '../data/session.mjs'
import {writerLease} from '../data/upgrade/lease.mjs'
import {formatVersion, openCurrentWriter, verifyCurrentFormat, verifyFormat} from '../data/upgrade/replay.mjs'
import {lockGame} from '../data/lock.mjs'
import {beginMigration,verifyBarrier,checkLegacyInputs,legacyInputs} from '../data/upgrade/legacy.mjs'
import {resetSlotsV2} from '../data/storage/transition.mjs'
import {classifyIndexes, inspectIndexes} from '../data/storage/index.mjs'
import {positionReader} from '../data/storage/read.mjs'
import {historyRecoveryV2, inspectRecoveryV2, recoveryFailure, recoveryOptions, restoreEarlier} from '../data/storage/recovery.mjs'
import {backupGame,cartridgeExportV2,prepareAdoption} from '../data/storage/portable.mjs'
import {boundaryIdentity, checkBoundary, checkGame, fingerprintId} from '../contracts/records.mjs'
import {pathField} from '../ui/decision.mjs'
import {candidateRecoveryMenu,slotRecoveryMenu} from '../ui/screens/recovery.mjs'
import {menu} from '../ui/menu.mjs'

// Explicit recovery after a refused migration, once the game owner has
// closed. Pass {originFormat:1} for a three-slot writer after both upgrades.
// By default the copy uses the format immediately before the last upgrade.
export {copyRollbackHome as recoverGbaHome} from '../data/upgrade/copy-home.mjs'

function selectedEntry(catalog, entry) {
  const key = gameKey(entry.game)
  const current = catalog.entries.find(row => gameKey(row.game) === key)
  if (!current || current.hidden || current.path !== entry.path || current.visibility !== entry.visibility)
    throw Error('Review this game again.')
  return current
}

// The first confirmed edit can also be the first write by this player.
// Match the passive preview before sealing, then check again under the game lock.
function upgradeForPosition(dir, entry, systems, {shown, command}) {
  const released = preparedRoot(dir,verifyFormat)
  const catalog = released ? peekCatalogV2(dir,{registry:systems}) : previewCatalogV1(dir)
  const row = selectedEntry(catalog,entry)
  const view = previewReaderV2(dir,row,undefined,systems).read({root:dir,row})
  if (view.action !== 'Resume' || !isDeepStrictEqual(view.ref,shown.automatic) ||
      ['revision','slots','undo','preReset'].some(key => !isDeepStrictEqual(view[key],shown[key])))
    throw Object.assign(Error('Review the saved positions again.'),{code:'ESTALE'})
  if (!released && !inspectIndexes(join(dir,...sessionParts(row.game)),row.game).paired)
    throw Error('Expected an earlier save.')
  const {action,number,copyTo,replaceBackup} = command
  if (action === 'load' ? !Number.isInteger(number) : number !== undefined) throw Error('Invalid Library action.')
  if (action === 'reset') {
    if (view.preReset?.incompatible) throw Error('Unavailable saved position.')
    resetSlotsV2(view,command)
  } else {
    const target = action === 'load' ? view.slots[number-1] :
      action === 'undo' || action === 'dismiss' ? view.undo : view.preReset
    if (!target || target.damaged || target.incompatible || copyTo !== undefined || replaceBackup !== undefined)
      throw Error('Unavailable saved position.')
  }
  return openCurrentWriter(dir,{registry:systems})
}

async function existingSave(root, entry, systems, {change, inspect = false} = {}) {
  const game = Object.freeze({...entry.game})
  const {path} = entry
  if (!systems.authorize(game.system,'inspect').allowed) throw Error('Inspection unavailable.')
  const {profile,defaultBuild} = systems.descriptors.find(entry => entry.system === game.system)
  const parts = sessionParts(game)
  const dir = process.platform === 'win32' ? root : realpathSync(root)
  const current = preparedRoot(dir,path => formatVersion(path) === 3)
  let lease
  if (current) lease = await writerLease(dir,{verify:verifyCurrentFormat})
  else if (process.platform === 'win32') throw Error('Storage preparation required.')
  else if (change) lease = await upgradeForPosition(dir,entry,systems,change)
  else if (inspect && preparedRoot(dir,verifyFormat)) lease = await writerLease(dir,{verify:verifyFormat})
  else throw Error('Storage preparation required.')
  const close = () => lease.close({abandon:true})
  try {
    checkPrivateDirectory(join(dir, ...parts))
    const lock = lease.claim({games:[game], existing:true}).sessions.get(gameKey(game))
    function readRom() {
      lock.assertHeld()
      const file = systems.profile(game.system).probe(path,{noFollow:true})
      checkGame(file.identity, game)
      return file.rom
    }
    function positions() {
      const active = fingerprintId(defaultBuild)
      return positionReader(defaultBuild,undefined,(system,build) =>
        system === game.system && fingerprintId(build) === active
          ? systems.saveProfile(system,build) : saveProfile(system,build))
    }
    return {lock,game,path,profile,positions,readRom,close,readOnly:!current && !change}
  } catch (error) {
    close()
    throw error
  }
}

// Windows has no flat-save migration. If the game is gone, only an exact,
// unambiguous visible catalog path can identify the existing save to copy.
export async function copyWindowsSave({path,destination,root = home,systems}) {
  if (process.platform !== 'win32' || !systems.authorize('gba','backup',{newDestination:true}).allowed)
    throw Error('Backup unavailable.')
  path = pastedPath(path)
  destination = pastedPath(destination)
  let entry
  try {
    const {profile} = systems.descriptors.find(item => item.system === 'gba')
    entry = {game:profile.probe(path,{noFollow:true}).identity,path}
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const matches = peekCatalogV2(root,{registry:systems}).entries.filter(row =>
      !row.hidden && row.game.system === 'gba' && row.path === path)
    if (matches.length !== 1) throw Error('Choose one saved game.')
    entry = matches[0]
  }
  const {lock,close} = await existingSave(root,entry,systems,{inspect:true})
  try { return backupGame(lock,destination) }
  finally { close() }
}

// Keep ownership across recovery prompts and uncertain retries. A launch
// takes the game back only after the selected change has been resolved.
export async function candidatePosition({entry,shown,command}, {root,systems,run,present,flags,inspect = inspectCandidateBuild}) {
  const key = gameKey(entry.game)
  const library = notice => ({kind:'library',system:entry.game.system,selected:key,notice})
  if (command.action === 'load' && command.confirmed !== 'load') return library()
  const operation = command.action === 'restore' ? 'recover' : command.action.startsWith('dismiss') ? 'save' : command.action
  const evidence = await operationBuild(systems,entry.game.system,operation,inspect)
  if (evidence.status !== 'ready') return library('Emulator unavailable. ' + emulatorRepair(systems,entry.game.system))
  if (command.action === 'load' && !shown.automatic) {
    return {kind:'slot',key,slot:command.number,expectedRevision:shown.revision,confirmed:'load',flags}
  }
  const editing = ['load','undo','restore','reset','dismiss','dismiss-reset'].includes(command.action)
  if (editing && command.confirmed !== command.action) return library()
  const request = editing && typeof run === 'function' && typeof present === 'function' && {shown,command}
  const {lock,positions:reader,readRom,close} = await existingSave(root,entry,systems,{change:request})
  try {
    selectedEntry(peekCatalogV2(root,{registry:systems}),entry)
    const positions = reader()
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
  const {lock,game,path,profile,positions:reader,readRom,close,readOnly} = await existingSave(root,entry,systems,{inspect:true})
  try {
    // A late v1 index or an unavailable trial can never authorize a write.
    let report, evidence
    if (classifyIndexes(lock).usable) report = {reason:'lost-indexes',
      explanation:'This save uses an older format. Inspect the files or save a copy.'}
    else if (inspectOnly) report = recoveryFailure('busy')
    else if (readOnly) report = systems.has(game.system) ? inspectRecoveryV2(lock,reader()) : recoveryFailure('setup')
    else if (typeof run !== 'function' || typeof present !== 'function' ||
        (evidence = await operationBuild(systems,game.system,'recover',inspect)).status !== 'ready')
      report = recoveryFailure('setup')
    else {
      try { readRom() }
      catch (error) { report = recoveryFailure(!path || error.code === 'ENOENT' ? 'missing-game' : 'wrong-game') }
    }
    if (evidence && report?.reason === 'setup')
      report = {...report,explanation:report.explanation + ' ' + emulatorRepair(systems,game.system)}
    const allowed = (operation, proof = evidence) => {
      if (!systems.authorize(game.system,operation,proof).allowed) throw Error('Recovery action unavailable.')
    }
    const positions = !readOnly && !inspectOnly && systems.has(game.system) ? reader() : undefined
    const trial = trialService(run,undefined,undefined,systems)
    const owner = report ? {inspect:() => ({report, choices:[], pending:false})} : historyRecoveryV2(lock, {
      positions, aspect:profile.aspect, readRom, trial,
      async verify(data,ref) {
        const {snapshot} = await trial(lock,readRom(),'upgrade',generationSnapshot(data,ref,positions.saveProfile))
        readRom()
        return {id:ref.hash,hashes:snapshot.hashes,snapshot}
      },
      async present(picture) {
        const proof = await present(picture)
        readRom()
        return proof
      }
    })
    owner.backup = destination => {
      allowed('backup',{newDestination:true})
      return backupGame(lock,destination)
    }
    if (!report) {
      const {restore,prepare,adopt} = owner
      owner.restore = request => { allowed('recover'); return restore(request) }
      owner.prepare = request => { allowed(request.choice?.orphan ? 'adopt' : 'import'); return prepare(request) }
      owner.adopt = confirmed => { allowed('adopt'); return adopt(confirmed) }
    }
    if (positions) {
      const cartridge = cartridgeExportV2(lock,positions,systems)
      const {inspect:inspectHistory,exportSave} = owner
      owner.inspect = () => {
        const view = inspectHistory()
        if (!view.portable && !view.choices.length &&
            ['setup','missing-game','wrong-game','missing-checkpoint','damaged-checkpoint'].includes(view.report.reason))
          return {...view,portable:cartridge.inspect()}
        return view
      }
      owner.exportSave = request => {
        if (!exportSave || request.choice?.exportOnly) return cartridge.exportSave(request)
        if (request.kind === 'cartridge') allowed('export-cartridge',{verified:request.choice?.canTravel})
        else allowed('backup',{newDestination:true})
        return exportSave(request)
      }
    }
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
  const trials=controllerTrials(child,session,branch,identity,runPlayerTrial)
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
    const data=descriptor.profile.probe(path,{noFollow:true})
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
    if (op==='copy') {
      if (!registry.authorize(game.system,'backup',{newDestination:true}).allowed) throw Error('Backup unavailable.')
      return backupGame(lock,data.destination)
    }
    if (op==='cancel') { trial?.cancel(); trial=undefined; return }
    if (!registry.authorize(game.system,op === 'restore' ? 'recover' : 'adopt',
      {status:'ready',...identity}).allowed) throw Error('Recovery unavailable.')
    if (op==='restore' && details.earlier) {
      guard()
      const rom=file()
      return restoreEarlier(lock,{build:descriptor.defaultBuild,shown:details.report,
        async verify(position,ref) {
          const proof = await verify(lock,rom,'recover',generationSnapshot(position,ref,saveProfile))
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
