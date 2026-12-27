// One worker holds the runner's game lock for the lifetime of the session.
// Compression, filesystem barriers, retries and retention share that owner.
import {lstatSync} from 'node:fs'
import {MessageChannel} from 'node:worker_threads'
import {join} from 'node:path'
import {home} from '../root.mjs'
import {lockGame, publicationPending} from '../lock.mjs'
import {classifyIndexes, classifyIndexesV2, ownedIndexesV2, verifyPositionsV2, verifyReferences} from './index.mjs'
import {exportFrozen} from './portable.mjs'
import {inspectRecovery, inspectRecoveryV2, readRecoveryChoice, readResumeV2} from './recovery.mjs'
import {positionReader} from './read.mjs'
import {saveWriter, saveWriterV2} from './writer.mjs'
import {generationSnapshot} from '../../contracts/snapshot.mjs'
import {slotService} from './slot-service.mjs'
import {boundaryIdentity, checkBoundary, checkGame, checkWorkerFields} from '../../contracts/records.mjs'
import {registry} from '../../systems/registry.mjs'
import {trialService} from './trial.mjs'

export async function runStorageWorker(port, workerData, prepareLaunch, systems = registry) {
  return serve(port, workerData, prepareLaunch, systems, false)
}

// Selected by the host, never by a request or an on-disk version flag.
export async function runStorageWorkerV2(port, workerData, systems = registry, launchOwner) {
  return serve(port, workerData, undefined, systems, true, launchOwner)
}

async function serve(port, workerData, prepareLaunch, systems, v2, launchOwner) {
  const {game, build, identity, root = home, session, route} = workerData
  let lease, lock, writer, launch, published, preferences, slots, positions
  let finish, destination
  const createWriter = () => v2 ? saveWriterV2(lock, {session, compress:true, positions})
    : saveWriter(lock, {session, compress:true})
  async function release(abandon) {
    if (v2) await preferences?.close()
    const owner = lease ?? lock
    owner?.close({abandon})
  }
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
    if (v2 && route) {
      if (!launchOwner) throw Error('Unsupported launch route.')
      lease = await launchOwner.openWriter(root)
      lock = lease.claim({games:[game]}).sessions.get(game.system + '/' + game.digest)
    } else lock = lockGame(game, root)
    if (workerData.standby) {
      // Claim the destination without opening even a temporary migration core.
      port.postMessage({reserved:true, session, identity})
      const start = await new Promise(resolve => port.once('message', resolve))
      if (start?.op !== 'activate' || start.session !== session) throw Error('Reservation cancelled.')
      lock.assertHeld()
    }
    if (route && !v2) {
      launch = await prepareLaunch(lock, build, route, verify)
      preferences = launch.preferences
    }
    positions = v2 && positionReader(build)
    const report = v2 ? inspectRecoveryV2(lock, positions) : inspectRecovery(lock, build)
    if (!['new', 'ready'].includes(report.reason)) throw Object.assign(Error('Recovery required.'), {code: 'ERECOVERY'})
    if (report.reason === 'new' && ['.json', '.srm'].some(ext =>
      lstatSync(join(root, game.digest + ext), {throwIfNoEntry: false})))
      throw Object.assign(Error('Legacy progress needs migration.'), {code: 'ERECOVERY'})
    let resume
    if (report.reason === 'ready') {
      const current = v2 ? readResumeV2(lock, positions, report) : readRecoveryChoice(lock, build, report, 'resume')
      const {frameNumber, activeMs} = current.manifest
      resume = {frameNumber, activeMs, snapshot: generationSnapshot(current, report.checkpoint.ref)}
    }
    if (v2 && route) {
      launch = await launchOwner.prepareLaunchV2(lease, lock, positions, route, report)
      preferences = launch.preferences
    }
    writer = createWriter()
    port.postMessage({ready: true, identity, status: status(), resume, launch: launch?.details})
  }

  try {
    await open()
    let ordered = Promise.resolve(), closed = false
    port.on('message', command => {
      ordered = ordered.then(() => handle(command))
    })
    async function handle(command) {
      const {id, op, request} = command ?? {}
      if (closed) return
      try {
        let result
        const snapshot = op === 'present' ? request : request?.snapshot
        if (snapshot) checkBoundary(boundaryIdentity(snapshot.game,snapshot.build),identity)
        if (op === 'slots' && request?.rom !== undefined)
          systems.verifyBoundary(identity,{rom:request.rom})
        if (op === 'release') {
          await release(request.abandon)
          closed = true
          port.close()
          return
        } else if (op === 'present' && launch) {
          // Publication consumes a single-use ticket. If reopening the
          // writer fails, retry just that step and keep the original receipt.
          published ??= await launch.publish(request)
          writer = createWriter()
          result = published
          if (['target','recorded'].includes(result.status)) finish = launch.finish
          if (result.status === 'library-failed' || result.status === 'unlisted')
            finish = () => ({status:'library-failed'})
          published = undefined
          launch = undefined
        } else if (op === 'copy') {
          if (v2 && !writer.status().failed && !launch?.canReturn() && !publicationPending(lock) && !published)
            throw Error('Expected a failed checkpoint.')
          result = exportFrozen(lock, request.snapshot, request.destination)
        } else if (launch && v2 && !(op === 'return' && launch.canReturn()))
          throw Error('Present the first picture before saving.')
        else if (op==='slots' && !launch && !v2) {
          slots??=slotService(lock,writer,build,verify)
          result=await slots(request)
        } else if (op === 'preference' && preferences && !launch) {
          // Invalid input is a settings error, never a failed checkpoint.
          try {
            result = await preferences.command(request)
          } catch { result = {rejected:true} }
        } else if (op === 'return') {
          const state = v2 ? classifyIndexesV2(lock) : classifyIndexes(lock)
          if (published || !state.writable || state.current.index.revision !== writer.status().revision)
            throw Error('Unconfirmed save.')
          if (v2) {
            if (ownedIndexesV2(lock)?.current.revision !== state.current.index.revision)
              throw Error('Unconfirmed save.')
            verifyPositionsV2(lock, state)
          } else verifyReferences(lock, state.current.index)
          if (writer.status().failed) writer.clearFailure()
          if (launch) finish = () => ({status:'library-failed'})
          launch = undefined
          result = {outcome:'unsaved'}
        } else if (op === 'retry') result = await writer.retry()
        else if (op === 'resume') result = writer.resumeBranch(request)
        else if (op === 'submit') {
          const submitted = writer.submit(request)
          if (request.kind === 'detach') destination = request.destination === 'home' ? 'home' : 'detach'
          result = await submitted
        }
        else throw Error('Invalid storage operation.')
        // Retry can complete the original detach. Keep the owner until its
        // shortcut decision finishes, even if the catalog is busy or damaged.
        if (finish && destination && result?.outcome === 'committed' && writer.status().closed) {
          try { result.shortcut = await finish(destination) }
          catch {
            lock.assertHeld()
            result.shortcut = {status:'library-failed'}
          }
          finish = undefined
        }
        port.postMessage({id, result, status: status()})
      } catch (error) {
        port.postMessage({id, error: error.code ?? 'ESAVE', status: status()})
      }
    }
  } catch (error) {
    await release(true)
    port.postMessage({error: error.code ?? 'ESTORAGE', owner:error.owner, report:error.report, settings:error.settings})
    port.close()
  }
}
