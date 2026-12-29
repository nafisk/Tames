// One worker holds the runner's game lock for the lifetime of the session.
// Compression, filesystem barriers, retries and retention share that owner.
import {lstatSync} from 'node:fs'
import {MessageChannel} from 'node:worker_threads'
import {join} from 'node:path'
import {home} from '../root.mjs'
import {lockGame, publicationPending} from '../lock.mjs'
import {bindSaveOwner, confirmPublication, classifyIndexes, classifyIndexesV2, ownedIndexesV2,
  verifyPositionsV2, verifyReferences} from './index.mjs'
import {exportFrozen} from './portable.mjs'
import {inspectRecovery, inspectRecoveryV2, readRecoveryChoice, readResumeV2, recoveryFailure} from './recovery.mjs'
import {positionReader} from './read.mjs'
import {saveWriter, saveWriterV2} from './writer.mjs'
import {generationSnapshot} from '../../contracts/snapshot.mjs'
import {saveProfile} from '../../systems/mgba/compat.mjs'
import {sessionParts} from '../session.mjs'
import {slotService} from './slot-service.mjs'
import {boundaryIdentity, checkBoundary, checkGame, checkWorkerFields, checksum, fingerprintId, number} from '../../contracts/records.mjs'
import {registry} from '../../systems/registry.mjs'
import {trialService} from './trial.mjs'
import {resolveTransitionV2, transitionServiceV2} from './transition.mjs'

export async function runStorageWorker(port, workerData, prepareLaunch, systems = registry) {
  return serve(port, workerData, prepareLaunch, systems, false)
}

// Selected by the host, never by a request or an on-disk version flag.
export async function runStorageWorkerV2(port, workerData, systems = registry, launchOwner, prepareTransition, createSlots) {
  return serve(port, workerData, undefined, systems, true, launchOwner, prepareTransition, createSlots)
}

async function serve(port, workerData, prepareLaunch, systems, v2, launchOwner, prepareTransition, createSlots) {
  const {game, build, identity, root = home, session, route} = workerData
  let lease, lock, writer, launch, published, preferences, slots, positions
  let finish, destination, changes, aspect, barrierPending
  let publishing, authorize
  async function release(abandon) {
    if (v2) await preferences?.close()
    const owner = lease ?? lock
    owner?.close({abandon})
  }
  // Replies use a dedicated port. They can never be interpreted as a save
  // command or satisfy a later request.
  const exchange = (op, request) => new Promise((resolve,reject) => {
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
    try { port.postMessage({op,request,reply:port2},[port2]) }
    catch (error) { port1.close(); port2.close(); reject(error) }
  })
  const verify = trialService(request => exchange('trial',request),session,()=>writer?.status().branch ?? 0,
    v2 ? systems : undefined)
  function status() {
    const branch = changes ? changes.status() : writer?.status() ??
      {session, branch:0, sequence:0, revision:route.launchSlot.expectedRevision, paused:true}
    return {...branch, uncertain: publicationPending(lock) || !!published || !!changes?.pending() || !!slots?.pending?.(),
      launchCommitted: ['target','recorded','library-failed'].includes(published?.status)}
  }
  async function open() {
    checkBoundary(identity,boundaryIdentity(game,build))
    checkWorkerFields(workerData,v2)
    const {profile, identity:verified} = systems.verifyBoundary(identity,{build})
    const evidence = Object.freeze({status:'ready', system:verified.system, buildId:verified.buildId})
    authorize = (operation = 'save', proof = evidence) => {
      if (!systems.authorize(verified.system,operation,proof).allowed)
        throw Object.assign(Error('Operation unavailable.'), {code:'EUNSUPPORTED'})
    }
    const operation = route?.demo ? 'demo' : route?.launchSlot ? 'load' : route?.resume ? 'resume' : 'play'
    function authorizeLaunch() {
      authorize(operation)
      if (route?.demo) authorize('test-rom')
      if (route?.archive) authorize('import')
      authorize()
    }
    authorizeLaunch()
    // Historical generations can use an earlier serializer. Restrict the
    // active destination to its own registered profile, even during retry.
    const lookup = (system, source) => system === verified.system &&
      fingerprintId(source) === verified.buildId
      ? systems.saveProfile(system, source) : saveProfile(system, source)
    aspect = profile.aspect
    // Refuse a different destination before asking the source to park.
    // Launch rechecks the file under the lock after activation.
    if (route?.demo) {
      const {testRom} = await import('../../diagnostics/test-rom.mjs')
      if (game.system !== 'gba') throw Error('Invalid diagnostic route.')
      checkGame(profile.identify(testRom()),game)
    } else if (route?.archive) {
      checkGame((await launchOwner.readArchive(route.archive,{registry:systems})).game,game)
    } else if (route) checkGame(profile.probe(route.path,{noFollow:true}).identity,game)
    const expected = v2 && route?.expectedPosition
    const inspection = v2 && !route && workerData.standby
    // The installed owner supplies a shared-only reopen for both forms of standby.
    const reservation = v2 && workerData.standby && route && launchOwner?.reopen
    let switchTag
    if (reservation) {
      try {
        lease = await launchOwner.reopen(root,{registry:systems})
        const existing = !!(route.launchSlot || expected)
        lock = lease.claim({games:[game],existing}).sessions.get(game.system + '/' + game.digest)
        switchTag = launchOwner.switchPosition(lease.dir,game,systems,route,lock)
        if (!switchTag) throw Error('Destination needs preparation.')
      } catch (cause) {
        if (cause.code === 'EBUSY') throw cause
        throw Object.assign(Error('Check saved progress from Home.'),{code:'EHOME',cause})
      }
    } else if (inspection) {
      if (launchOwner) {
        lease = await launchOwner.reopen(root,{registry:systems})
        lock = lease.claim({games:[game],existing:true}).sessions.get(game.system + '/' + game.digest)
      } else {
        lstatSync(join(root,...sessionParts(game),'session.lock'))
        lock = lockGame(game, root, undefined, true)
      }
    } else if (v2 && (route || launchOwner)) {
      if (!launchOwner) throw Error('Unsupported launch route.')
      // The ABI 3 fixture has no installed candidate probe. Its worker
      // already verified this exact build against its GBA-only registry.
      lease = await launchOwner.openWriter(root,{registry:systems,
        ...(systems === registry && {inspectImport:system => system === verified.system ? evidence : undefined})})
      if (!route?.demo) {
        try { lease.recoverPendingImport(game) }
        catch (error) {
          // Only raw direct play can continue without library publication.
          // The destination's own journal must still pass claim below.
          if (!route?.direct || route.archive || !['EBUSY','ECATALOG'].includes(error.code)) throw error
        }
      }
      const existing = !!(route?.launchSlot || expected)
      lock = lease.claim({games:[game],existing}).sessions.get(game.system + '/' + game.digest)
    } else lock = lockGame(game, root)
    bindSaveOwner(lock, {authorize, lookup, publishing:(next, prior) => publishing?.(next, prior)})
    positions = v2 && positionReader(build, undefined, lookup)
    let report
    if (expected) {
      // Check before standby or journal replay. Activation rechecks this same report in readResumeV2.
      report = inspectRecoveryV2(lock, positions)
      if (report.reason !== 'ready') throw Object.assign(Error('Recovery required.'), {code:'ERECOVERY',
        report:report.reason === 'new' ? recoveryFailure('missing-checkpoint') : report})
      const {ref} = report.checkpoint
      if (report.revision !== expected.revision || ref.id !== expected.ref.id || ref.hash !== expected.ref.hash)
        throw Object.assign(Error('Review the changed save.'), {code:'ESTALE'})
    }
    if (workerData.standby) {
      // Claim the destination without opening even a temporary migration core.
      port.postMessage({reserved:true, session, identity, ...(switchTag && {switchTag})})
      const start = await new Promise(resolve => port.once('message', resolve))
      authorizeLaunch()
      if (inspection && start?.op === 'confirm' && start.session === session) {
        const {proof} = start
        if (proof.session !== session || !['autosave','manual','detach','switch'].includes(proof.kind))
          throw Error('Unexpected publication.')
        number(proof.sequence,1)
        number(proof.branch)
        number(proof.revision,1)
        const index = confirmPublication(lock, positions, proof)
        const closed = ['detach','switch'].includes(proof.kind)
        if (!closed && launchOwner) {
          preferences = launchOwner.openSettingsV2({root:lease.dir,lease,lock,registry:systems,flags:start.flags})
          preferences.review()
        }
        if (proof.shortcut) finish = () => ({status:'unconfirmed'})
        startWriter({index, sequence:proof.sequence, branch:proof.branch, closed})
        port.postMessage({confirmed:proof, status:status(), identity})
        return
      }
      if (start?.op !== 'activate' || start.session !== session) throw Error('Reservation cancelled.')
      lock.assertHeld()
      if (reservation && launchOwner.switchPosition(lease.dir,game,systems,route,lock) !== switchTag)
        throw Object.assign(Error('Destination changed.'),{code:'EHOME'})
    }
    if (route && !v2) {
      launch = await prepareLaunch(lock, build, route, verify)
      preferences = launch.preferences
    }
    const fromSlot = v2 && !!route?.launchSlot
    if (fromSlot && classifyIndexesV2(lock).journal)
      throw Object.assign(Error('Resolve the interrupted transition.'), {code:'ERECOVERY'})
    if (v2 && !expected) {
      try { resolveTransitionV2(lock, undefined, positions) }
      catch { throw Object.assign(Error('Resolve the interrupted transition.'), {code:'ERECOVERY'}) }
    }
    // Recheck flat progress under the same game lease that will publish
    // play. A standby worker must wait for activation before running a trial.
    if (v2 && route && !route.demo && !route.archive && !fromSlot && game.system === 'gba' &&
        (['.json','.srm'].some(ext => lstatSync(join(root,game.digest+ext),{throwIfNoEntry:false})) ||
          classifyIndexesV2(lock).current.index?.migration)) {
      authorize('migrate')
      if (!launchOwner.reconcileGame) throw Object.assign(Error('Check older saves.'),{code:'ERECOVERY'})
      await launchOwner.reconcileGame(lease,game,route.path,verify,build,lock)
    }
    report ??= v2 ? inspectRecoveryV2(lock, positions) : inspectRecovery(lock, build)
    if (fromSlot ? report.reason !== 'missing-checkpoint' : !['new', 'ready'].includes(report.reason))
      throw Object.assign(Error('Recovery required.'), {code:'ERECOVERY',report})
    if (game.system === 'gba' && (report.reason === 'new' || fromSlot) && ['.json', '.srm'].some(ext =>
      lstatSync(join(root, game.digest + ext), {throwIfNoEntry: false})))
      throw Object.assign(Error('Legacy progress needs migration.'), {code: 'ERECOVERY'})
    let resume
    if (report.reason === 'ready') {
      const current = v2 ? readResumeV2(lock, positions, report) : readRecoveryChoice(lock, build, report, 'resume')
      const {frameNumber, activeMs} = current.manifest
      const snapshot = generationSnapshot(current, report.checkpoint.ref, positions?.saveProfile ?? saveProfile)
      resume = {frameNumber, activeMs, snapshot}
    }
    if (v2 && route) {
      authorizeLaunch()
      if (route.choice) authorize('settings')
      launch = await launchOwner.prepareLaunchV2(lease, lock, positions, route, report)
      preferences = launch.preferences
      if (fromSlot) {
        if (!launch.resume) throw Error('Expected the selected slot.')
        resume = launch.resume
      }
    }
    if (!fromSlot) startWriter()
    port.postMessage({ready: true, identity, status: status(), resume, launch: launch?.details, v2,
      ...((changes || fromSlot && (prepareTransition || createSlots)) && {transitions:true})})
  }
  function startWriter(confirmed) {
    writer = v2 ? saveWriterV2(lock, {session, compress:true, positions, confirmed})
      : saveWriter(lock, {session, compress:true})
    if (v2 && createSlots) slots = createSlots({lock, writer, positions, verify})
    if (v2 && (prepareTransition || slots)) changes = transitionServiceV2(lock, writer, positions, {
      aspect,
      prepare(request) {
        if (slots && ['load','undo','reset','restore'].includes(request.operation)) return slots.prepare(request)
        if (!prepareTransition) throw Error('Unsupported transition.')
        return prepareTransition({lock, positions, verify, ...request})
      },
      present:request => exchange('transitionPicture', request)
    })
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
        if (v2 && command.observe === true && (op === 'submit' || op === 'retry')) {
          publishing = (next, prior) => {
            const {branch, sequence, revision, active:kind} = writer.status()
            port.postMessage({op:'publishing', id, proof:{session, branch, sequence, kind,
              revision:revision + 1, current:checksum(next), previous:prior && checksum(prior), shortcut:!!finish}})
          }
        }
        const snapshot = op === 'present' ? request : request?.snapshot
        if (snapshot) checkBoundary(boundaryIdentity(snapshot.game,snapshot.build),identity)
        if (op === 'slots' && request?.rom !== undefined)
          systems.verifyBoundary(identity,{rom:request.rom})
        if (changes?.pending() && op !== 'retryTransition' && !(op === 'release' && request?.abandon === true))
          throw Error('Finish the pending transition first.')
        if (v2 && slots?.pending() && op !== 'slots' && !(op === 'release' && request?.abandon === true))
          throw Error('Finish the pending slot change first.')
        if (op === 'release') {
          await release(request.abandon)
          closed = true
          port.close()
          return
        } else if (op === 'present' && launch) {
          // Publication consumes a single-use ticket. If reopening the
          // writer fails, retry just that step and keep the original receipt.
          authorize(route.demo ? 'demo' : route.launchSlot ? 'load' : route.resume ? 'resume' : 'play')
          if (route.archive) authorize('import')
          published ??= await launch.publish(request)
          startWriter()
          result = published
          if (['target','recorded'].includes(result.status)) finish = launch.finish
          if (result.status === 'library-failed' || result.status === 'unlisted')
            finish = () => ({status:'library-failed'})
          published = undefined
          launch = undefined
        } else if (!writer) throw Error('Present the selected slot before saving.')
        else if (op === 'copy') {
          if (v2 && !writer.status().failed && !launch?.canReturn() && !publicationPending(lock) && !published)
            throw Error('Expected a failed checkpoint.')
          authorize('backup',{newDestination:true})
          result = exportFrozen(lock, request.snapshot, request.destination)
        } else if (launch && v2 && !(op === 'return' && launch.canReturn()))
          throw Error('Present the first picture before saving.')
        else if (changes && (op === 'transition' || op === 'retryTransition')) {
          authorize(request.operation === 'restore' ? 'recover' : request.operation)
          result = await changes.run(request, op === 'retryTransition')
        } else if (op === 'slots' && v2 && slots) {
          if (['load','undo','reset'].includes(request.action)) authorize(request.action)
          result = await slots.run(request)
        } else if (op==='slots' && !launch && !v2) {
          slots??=slotService(lock,writer,build,verify)
          result=await slots(request)
        } else if (op === 'preference' && preferences && !launch) {
          // Invalid input is a settings error, never a failed checkpoint.
          try {
            authorize('settings')
            result = await preferences.command(request)
          } catch { result = {rejected:true} }
        } else if (op === 'return') {
          if (writer.status().paused) throw Error('Resolve the branch barrier first.')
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
        } else if (op === 'retry') {
          if (barrierPending) changes.checkBarrier()
          result = await writer.retry()
        } else if (op === 'resume') result = writer.resumeBranch(request)
        else if (op === 'submit') {
          const barrier = changes && request.kind === 'barrier'
          if (barrier) changes.checkBarrier()
          const submitted = writer.submit(request)
          barrierPending = barrier
          if (request.kind === 'detach') destination = request.destination === 'home' ? 'home' : 'detach'
          result = await submitted
        }
        else throw Error('Invalid storage operation.')
        if (changes && result?.outcome === 'drained') {
          barrierPending = false
          result.original = changes.freeze()
        }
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
      } finally { publishing = undefined }
    }
  } catch (error) {
    await release(true)
    port.postMessage({error: error.code ?? 'ESTORAGE', owner:error.owner, report:error.report, settings:error.settings})
    port.close()
  }
}
