// One worker holds the runner's game lock for the lifetime of the session.
// Compression, filesystem barriers, retries and retention share that owner.
import {lstatSync} from 'node:fs'
import {MessageChannel} from 'node:worker_threads'
import {join} from 'node:path'
import {home} from '../root.mjs'
import {lockGame, publicationPending} from '../lock.mjs'
import {classifyIndexes, verifyReferences} from './index.mjs'
import {exportFrozen} from './portable.mjs'
import {inspectRecovery, readRecoveryChoice} from './recovery.mjs'
import {saveWriter} from './writer.mjs'
import {generationSnapshot} from '../../contracts/snapshot.mjs'
import {slotService} from './slot-service.mjs'
import {boundaryIdentity, checkBoundary, checkGame, checkWorkerFields} from '../../contracts/records.mjs'
import {registry} from '../../systems/registry.mjs'
import {trialService} from './trial.mjs'

export async function runStorageWorker(port, workerData, prepareLaunch, systems = registry) {
  const {game, build, identity, root = home, session, route} = workerData
  let lock, writer, launch, published, preferences, slots
  // Replies use a dedicated port. They can never be interpreted as a save
  // command or satisfy a later request.
  const verify = trialService(request => new Promise((resolve,reject) => {
    const {port1,port2} = new MessageChannel()
    const lost = () => {
      port1.close()
      reject(Error('Trial unavailable.'))
    }
    port1.once('close',lost)
    port1.once('messageerror',lost)
    port1.once('message',value => {
      port1.close()
      if (value) resolve(value)
      else lost()
    })
    try { port.postMessage({op:'trial',request,reply:port2},[port2]) }
    catch (error) { port1.close(); port2.close(); reject(error) }
  }),session,()=>writer?.status().branch ?? 0)
  function status() {
    return {...writer.status(), uncertain: publicationPending(lock) || !!published,
      launchCommitted: ['target','recorded','library-failed'].includes(published?.status)}
  }
  async function open() {
    checkBoundary(identity,boundaryIdentity(game,build))
    checkWorkerFields(workerData)
    const {profile} = systems.verifyBoundary(identity,{build})
    // Refuse a different destination before asking the source to park.
    // Launch rechecks the file under the lock after activation.
    if (route?.demo) {
      const {testRom} = await import('../../diagnostics/test-rom.mjs')
      if (game.system !== 'gba') throw Error('Invalid diagnostic route.')
      checkGame(profile.identify(testRom()),game)
    } else if (route) checkGame(profile.probe(route.path).identity,game)
    lock = lockGame(game, root)
    if (workerData.standby) {
      // Claim the destination without opening even a temporary migration core.
      port.postMessage({reserved:true, session, identity})
      const start = await new Promise(resolve => port.once('message', resolve))
      if (start?.op !== 'activate' || start.session !== session) throw Error('Reservation cancelled.')
      lock.assertHeld()
    }
    if (route) {
      launch = await prepareLaunch(lock, build, route, verify)
      preferences = launch.preferences
    }
    const report = inspectRecovery(lock, build)
    if (!['new', 'ready'].includes(report.reason)) throw Object.assign(Error('Recovery required.'), {code: 'ERECOVERY'})
    if (report.reason === 'new' && ['.json', '.srm'].some(ext =>
      lstatSync(join(root, game.digest + ext), {throwIfNoEntry: false})))
      throw Object.assign(Error('Legacy progress needs migration.'), {code: 'ERECOVERY'})
    let resume
    if (report.reason === 'ready') {
      const current = readRecoveryChoice(lock, build, report, 'resume')
      const {frameNumber, activeMs} = current.manifest
      resume = {frameNumber, activeMs, snapshot: generationSnapshot(current, report.checkpoint.ref)}
    }
    writer = saveWriter(lock, {session, compress: true})
    port.postMessage({ready: true, identity, status: status(), resume, launch: launch?.details})
  }

  try {
    await open()
    port.on('message', async ({id, op, request}) => {
      try {
        let result
        const snapshot = op === 'present' ? request : request?.snapshot
        if (snapshot) checkBoundary(boundaryIdentity(snapshot.game,snapshot.build),identity)
        if (op === 'slots' && request?.rom !== undefined)
          systems.verifyBoundary(identity,{rom:request.rom})
        if (op === 'release') {
          lock.close({abandon: request.abandon})
          port.close()
          return
        } else if (op === 'present' && launch) {
          // Publication consumes a single-use ticket. If reopening the
          // writer fails, retry just that step and keep the original receipt.
          published ??= await launch.publish(request)
          writer = saveWriter(lock, {session, compress:true})
          result = published
          published = undefined
          launch = undefined
        } else if (op==='slots' && !launch) {
          slots??=slotService(lock,writer,build,verify)
          result=await slots(request)
        } else if (op === 'preference' && preferences && !launch) {
          // Invalid input is a settings error, never a failed checkpoint.
          try {
            result = preferences.command(request)
          } catch { result = {rejected:true} }
        } else if (op === 'copy') {
          result = exportFrozen(lock, request.snapshot, request.destination)
        } else if (op === 'return') {
          const state = classifyIndexes(lock)
          if (published || !state.writable || state.current.index.revision !== writer.status().revision)
            throw Error('Unconfirmed save.')
          verifyReferences(lock, state.current.index)
          if (writer.status().failed) writer.clearFailure()
          result = {outcome:'unsaved'}
        } else if (op === 'retry') result = await writer.retry()
        else if (op === 'resume') result = writer.resumeBranch(request)
        else if (op === 'submit') result = await writer.submit(request)
        else throw Error('Invalid storage operation.')
        port.postMessage({id, result, status: status()})
      } catch (error) {
        port.postMessage({id, error: error.code ?? 'ESAVE', status: status()})
      }
    })
  } catch (error) {
    lock?.close({abandon:true})
    port.postMessage({error: error.code ?? 'ESTORAGE', owner:error.owner, report:error.report, settings:error.settings})
    port.close()
  }
}
