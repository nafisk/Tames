import fs from 'node:fs'
import {randomBytes} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {dirname, isAbsolute, join} from 'node:path'
import {openSettingsV2} from './settings-writer.mjs'
import {openSettings} from './settings.mjs'
import {gameKey, peekCatalog, peekCatalogV2, readCatalog} from './library/catalog.mjs'
import {verifyUnmigratedFence, verifyBarrier, checkLegacyInputs, legacyInputs} from './upgrade/legacy.mjs'
import {reserveOrder, recordActivity, reserveOrderV2, reserveInCatalog, recordActivityV2, finishTargetV1, finishTargetV2} from './library/activity.mjs'
import {addImportedGame} from './library/import.mjs'
import {displayNameForPath, managedRomPath, stageManagedImport} from './library/managed.mjs'
import {sourceGuard} from './library/source.mjs'
import {readArchive} from './library/selection.mjs'
import {repairLibrary as repair, rebuildRecents as rebuild, repairPlayedGame} from './library/repair.mjs'
import {readActivity, recordOpen, recordOpenV2} from './storage/activity.mjs'
import {activityForVisibility, classifyIndexes, inspectIndexesV2, ownedIndexesV2, retryPublication} from './storage/index.mjs'
import {resetSlotsV2, resolveTransition, transitionServiceV2} from './storage/transition.mjs'
import {preparePositionV2, prepareSlotOpenV2, slotPositionV2, slotServiceV2} from './storage/slot-service.mjs'
import {saveWriterV2} from './storage/writer.mjs'
import {positionReader} from './storage/read.mjs'
import {trialService} from './storage/trial.mjs'
import {inspectRecovery, recoveryFailure} from './storage/recovery.mjs'
import {profileFor, v2Registry} from '../systems/registry.mjs'
import {preparedRoot} from './root.mjs'
import {verifyCurrentFormat} from './upgrade/replay.mjs'
import {sessionParts} from './session.mjs'
import {checkPrivateDirectory} from './files.mjs'
import {lockGuard, ownedGame, publicationPending} from './lock.mjs'
import {checkGame, checksum} from '../contracts/records.mjs'
import {saveProfile} from '../systems/mgba/compat.mjs'
import {generationSnapshot} from '../contracts/snapshot.mjs'

export const rebuildRecents = root => rebuild(readActivity, root)
export const repairLibrary = root => repair(readActivity, root)

export async function repairActivityV2(lease, lock, positions, {registry = v2Registry} = {}) {
  const game = ownedGame(lock)
  const descriptor = registry.resolve(game.system)
  positions ??= positionReader(descriptor.defaultBuild)
  if (dirname(dirname(dirname(lock.dir))) !== lease.dir) throw Error('Wrong library owner.')
  // Verify the complete checkpoint outside the shared catalog lock. The
  // game lock stays held while we wait and recheck the committed index.
  const index = ownedIndexesV2(lock)?.current
  if (!index?.activity || !index.activity.visibility) return {status:'stale'}
  if (!positions.read(lock.dir, index)) throw Error('Missing saved position.')
  return repairPlayedGame(lease, game, visibility => {
    const current = ownedIndexesV2(lock)?.current
    if (!isDeepStrictEqual(current, index)) throw Error('Saved game changed during repair.')
    return activityForVisibility(current, visibility)
  }, {registry})
}

// Read the same evidence before spawning and under the destination lock.
// Only Home can prepare a root, replay imports or convert a new flat save.
export function switchPosition(root, game, registry, route, lock) {
  const exists = path => !!fs.lstatSync(path,{throwIfNoEntry:false})
  try {
    let dir = lock?.dir
    if (!lock) {
      if (process.platform !== 'win32') root = fs.realpathSync(root)
      if (!preparedRoot(root,verifyCurrentFormat)) return
      dir = root
      for (const part of sessionParts(game)) {
        dir = join(dir,part)
        if (exists(dir)) checkPrivateDirectory(dir)
      }
    }
    if (exists(join(root,'catalog.pending.json')) || exists(join(dir,'import.json')) ||
        exists(join(dir,'.import-next'))) return
    const index = lock ? ownedIndexesV2(lock)?.current : exists(dir) && inspectIndexesV2(dir,game)?.current
    if (game.system === 'gba') {
      if (index?.migration) checkLegacyInputs(legacyInputs(root,game),index.migration)
      else if (['.json','.srm'].some(ext => exists(join(root,game.digest+ext)))) return
    }
    if (!index?.revision) return !route.resume && !route.launchSlot ? 'new' : undefined
    const {expectedPosition,launchSlot} = route
    if (expectedPosition && (index.revision !== expectedPosition.revision ||
        !isDeepStrictEqual(index.automatic.ref,expectedPosition.ref))) return
    if (launchSlot && (index.revision !== launchSlot.expectedRevision || index.automatic !== 'empty')) return
    const {defaultBuild} = registry.resolve(game.system)
    const positions = positionReader(defaultBuild,undefined,registry.saveProfile)
    const active = positions.read(dir,index,launchSlot?.slot)
    if (!active || active.source !== positions.destination) return
    return launchSlot ? [index.revision,active.ref.id,active.ref.hash].join(':') : positions.tag(index)
  } catch {
    // Unreadable or interrupted storage needs the normal idle recovery path.
    return
  } finally { lock?.assertHeld() }
}

// Candidate launch and offline restore use the same identity and lock order.
// The caller retains the writer lease until the game has been closed.
export async function reconcileGame(writer, game, path, verify, build, held) {
  if (game.system !== 'gba') throw Object.assign(Error('Expected a GBA legacy save.'), {code:'EIDENTITY'})
  const file = writer.registry.profile(game.system).probe(path,{noFollow:true})
  checkGame(file.identity,game)
  const key = gameKey(game)
  const lock = held ?? writer.claim({games:[game]}).sessions.get(key)
  checkGame(ownedGame(lock),game)
  const guards = {}
  try {
    for (const name of ['migration','settings','catalog']) guards[name] = lockGuard(writer,name,true)
    const catalog = peekCatalogV2(writer.dir,{registry:writer.registry})
    const row = catalog.entries.find(item => gameKey(item.game) === key)
    const {reconcileLegacy} = await import('./upgrade/migrate.mjs')
    const migration = await reconcileLegacy(lock,guards,file.rom,row?.legacy,verify,build)
    return {lock,migration}
  } finally {
    guards.catalog?.close()
    guards.settings?.close()
    guards.migration?.close()
  }
}

const reservations = new WeakMap()
const pendingLaunches = new WeakSet()

export async function reserveLaunch(lock, options = {}) {
  if (options.demo) return null
  const ticket = await reserveOrder(lock, options)
  reservations.set(ticket, lock)
  return ticket
}

// Only the explicit path route may continue without a catalog reservation.
// It must still pass ownership, legacy, storage and exact-resume checks.
export async function reservePath(lock, file, build) {
  const game = ownedGame(lock)
  checkGame(file.identity, game)
  profileFor(game.system).validate(file.rom)
  if (!isAbsolute(file.location) || checksum(file.rom) !== game.digest)
    throw Object.assign(Error('The game file changed.'), {code: 'EIDENTITY'})
  const root = dirname(dirname(dirname(lock.dir)))
  verifyBarrier(root, game)
  const index = classifyIndexes(lock).current.index
  if (index?.migration) checkLegacyInputs(legacyInputs(root, game), index.migration)
  const legacy = ['.json', '.srm'].some(ext =>
    fs.lstatSync(join(root, game.digest + ext), {throwIfNoEntry: false}))
  const report = inspectRecovery(lock, build)
  if ((legacy && !index?.migration) || index?.migration?.phase === 'staged' ||
      !['new', 'ready'].includes(report.reason))
    throw Object.assign(Error('Resolve migration or save recovery before opening.'), {code: 'ERECOVERY'})
  fs.accessSync(lock.dir, fs.constants.W_OK)
  try { return await reserveLaunch(lock, {direct: true, fresh: report.reason === 'new'}) }
  catch (cause) {
    lock.assertHeld()
    if (!['EACCES', 'EPERM', 'EROFS', 'ECATALOG', 'ENOSPC', 'EIO', 'EBUSY'].includes(cause.code))
      throw cause
    const ticket = Object.freeze({unlisted: true, key: gameKey(game),
      explanation: 'Library updates and automatic resume are unavailable. Reopen by file path.'})
    reservations.set(ticket, lock)
    return ticket
  }
}

export async function finishLaunch(lock, ticket, launch) {
  if (ticket === null) return {status: 'demo'}
  if (reservations.get(ticket) !== lock || !lock) throw Error('Invalid or consumed launch request.')
  if (launch.presented !== true || ticket.unlisted) {
    reservations.delete(ticket)
    return launch.presented !== true ? {status: 'cancelled'} :
      {status: 'unlisted', explanation: ticket.explanation}
  }
  ownedGame(lock)
  // Only the ticket which started a publication can retry its barriers.
  // Consume it before awaiting any catalog work.
  let recorded
  if (pendingLaunches.has(ticket)) {
    const committed = retryPublication(lock)
    recorded = committed.activity?.order === ticket.order && committed.activity.path === launch.path
  } else {
    try { recorded = recordOpen(lock, ticket, launch) }
    catch (error) {
      if (classifyIndexes(lock).uncertain) pendingLaunches.add(ticket)
      throw error
    }
  }
  reservations.delete(ticket)
  if (!recorded) return {status:'stale'}
  return recordActivity(lock, ticket, launch)
}

function refuse(report) {
  throw Object.assign(Error('Check saved progress before opening.'), {code:'ERECOVERY', report})
}

function verifiedReopen(lock, root, game, build, error) {
  if (!['EACCES','EROFS','EPERM'].includes(error.code) || error.syscall !== 'open' ||
      error.path !== join(root,'migration.lock')) return false
  const state = classifyIndexes(lock)
  if (!state.writable || state.current.index.migration || state.previous.index?.migration ||
      inspectRecovery(lock,build).reason !== 'ready') return false
  const entry = peekCatalog(root).entries.find(row => gameKey(row.game) === gameKey(game))
  if (entry?.legacy) return false
  verifyUnmigratedFence(lock,root,game)
  return true
}

// The worker already holds the game lock. Re-read identity here so a
// replaced file between selection and acquisition never reaches migration.
export async function prepareLaunch(lock, build, route, verify) {
  const game = ownedGame(lock)
  let file
  if (!route.demo) {
    file = profileFor(game.system).probe(route.path)
    checkGame(file.identity, game)
  }
  const indexes = classifyIndexes(lock)
  if (indexes.readOnly) refuse(recoveryFailure('lost-indexes'))
  if (indexes.journal) {
    try { resolveTransition(lock) }
    catch { refuse(recoveryFailure('uncertain')) }
  }
  if (file) {
    const {convertLegacy} = await import('./upgrade/migrate.mjs')
    const root = dirname(dirname(dirname(lock.dir)))
    let known
    try {
      const catalog = await readCatalog(root)
      known = catalog.entries.find(row => gameKey(row.game) === gameKey(game))?.legacy
    } catch (error) {
      if (!route.direct || !['ECATALOG','EACCES','EPERM','EROFS','EIO','ENOSPC','EBUSY'].includes(error.code))
        throw error
    }
    try { await convertLegacy(lock, file.rom, known, verify) }
    catch (error) {
      if (error.code === 'EBUSY') throw error
      if (!route.direct || known || !verifiedReopen(lock,root,game,build,error))
        refuse(recoveryFailure(error.code === 'EUNCERTAIN' ? 'uncertain' : 'conflict'))
    }
  }
  const report = inspectRecovery(lock, build)
  if (!['new','ready'].includes(report.reason)) refuse(report)
  if (route.resume && report.reason !== 'ready') refuse(recoveryFailure('missing-checkpoint'))
  const preferences = openSettings({lock, flags: route.flags})
  let settings = preferences.review()
  if (settings.needsChoice && route.choice) {
    try {
      if (typeof route.choice==='string') settings=preferences.choose(route.choice)
      else if (route.choice.op==='reset' && route.choice.game===gameKey(game))
        settings=preferences.command(route.choice)
    } catch { settings={...preferences.review(),resetFailed:true} }
  }
  if (settings.needsChoice) throw Object.assign(Error('Choose fallback settings.'),
    {code:'ESETTINGS',settings:{...settings,game:gameKey(game)}})
  const ticket = route.direct ? await reservePath(lock, file, build) :
    await reserveLaunch(lock, {demo: route.demo, fresh: report.reason === 'new'})
  const initial = !!ticket && !ticket.unlisted && report.reason === 'new'
  const details = {settings, initial, warning: ticket?.explanation}
  async function publish(snapshot) {
    if (file) {
      try { checkGame(profileFor(game.system).probe(file.location).identity, game) }
      catch { throw Object.assign(Error('Game changed before launch.'), {code:'EIDENTITY'}) }
    }
    const result = await finishLaunch(lock, ticket, {presented:true, path:file?.location,
      playedAt:Date.now(), initial:snapshot})
    if (result.status === 'library-failed') return {status:result.status, durable:true,
      explanation:'Game saved. Recent games need repair. Reopen by file path.'}
    return result
  }
  return {details, preferences, publish, finish:destination => finishTargetV1(lock, ticket, destination)}
}

// Older callers hold a tagged slot preview instead of the compact Library row.
export async function resetFromLibraryV2(lock, positions, {shown, confirmed, copyTo, replaceBackup, ...options}) {
  if (confirmed !== 'reset') return {result:{outcome:'cancelled'}}
  slotPositionV2(lock,positions,'automatic',shown.revision,shown.automatic)
  const {slots,undo} = ownedIndexesV2(lock).current
  return changeFromLibraryV2(lock,positions,{...options,command:{action:'reset',confirmed,copyTo,replaceBackup},
    shown:{revision:shown.revision, automatic:shown.automatic.ref, preReset:shown.preReset ?? null,
      slots:shown.slots?.map(slot => slot?.ref ? slot : null) ?? slots,
      undo:shown.undo === undefined ? undo && {ref:undo} : shown.undo}})
}

// The Library owner already holds the exact source. Unlike Pause, there
// is no live core or intervening manual save before the writer barrier.
export async function changeFromLibraryV2(lock, positions, {shown, command, systems, rom, run, present}) {
  const {action,confirmed,number,copyTo,replaceBackup} = command
  if (!['load','undo','dismiss','reset','restore','dismiss-reset'].includes(action))
    throw Error('Unknown Library action.')
  if (confirmed !== action) return {result:{outcome:'cancelled'}}
  const {profile,identity} = systems.prepareBoundary({...ownedGame(lock),rom})
  const pair = ownedIndexesV2(lock)
  const index = pair?.current
  if (!index?.automatic.ref || identity.buildId !== positions.destination || index.revision !== shown.revision ||
      !isDeepStrictEqual(index.automatic.ref,shown.automatic) ||
      !isDeepStrictEqual(index.undo,shown.undo && shown.undo.ref) ||
      !isDeepStrictEqual(index.preReset,shown.preReset && shown.preReset.ref) ||
      !Array.isArray(shown.slots) || shown.slots.length !== index.slots.length ||
      !isDeepStrictEqual(index.slots,shown.slots.map(slot =>
        slot && {ref:slot.ref,name:slot.name,locked:slot.locked})))
    throw Object.assign(Error('Review the saved positions again.'),{code:'ESTALE'})
  if ((action === 'load' ? !Number.isInteger(number) : number !== undefined) ||
      (action !== 'reset' && (copyTo !== undefined || replaceBackup !== undefined)))
    throw Error('Invalid Library action.')
  const pin = action === 'undo' || action === 'dismiss' ? 'undo' : 'preReset'
  const selected = number === undefined ? shown[pin] : shown.slots[number - 1]
  if (selected?.damaged || selected?.incompatible || (!selected && action !== 'reset'))
    throw Error('Unavailable saved position.')
  const capturedAt = selected?.capturedAt
  if (action === 'reset') resetSlotsV2(index,{copyTo,replaceBackup})
  const writer = saveWriterV2(lock,{positions})
  const state = writer.status()
  const verify = trialService(run,state.session,() => writer.status().branch,systems)
  const slots = slotServiceV2({lock,writer,positions,verify})
  const list = await slots.run({action:'read'})
  const checked = number === undefined ? list[pin] : list.slots?.[number - 1]
  if (list.status !== 'ready' || !isDeepStrictEqual(ownedIndexesV2(lock),pair) ||
      (capturedAt !== undefined && capturedAt !== checked?.capturedAt))
    throw Object.assign(Error('Save slots changed.'),{code:'ESTALE'})
  if (checked?.damaged || checked?.incompatible) throw Error('Unavailable saved position.')
  const original = positions.read(lock.dir,index)
  const request = {action,confirmed,number,copyTo,replaceBackup,rom,revision:index.revision,stamp:list.stamp}
  const id = randomBytes(16).toString('hex')
  let reply = await slots.run(request)
  if (action === 'dismiss' || action === 'dismiss-reset') {
    // Metadata edits own their barrier and retry only an outstanding publication.
    function result() {
      const {session,branch,revision,sequence} = writer.status()
      const ticket = {session,branch,revision,sequence,operation:action,id}
      if (reply.status === 'uncertain') return {...ticket,outcome:'uncertain'}
      const committed = reply.status === 'committed'
      const expected = committed ? {current:{...index,revision,[pin]:null},previous:index} : pair
      if (!isDeepStrictEqual(ownedIndexesV2(lock),expected)) throw Error('Stale dismissal.')
      const {ref,manifest} = original
      const {frameNumber,activeMs} = manifest
      return {...ticket,outcome:committed ? 'completed' : 'rolled-back',ref,manifest,
        position:{frameNumber,activeMs,snapshot:generationSnapshot(original,ref,positions.saveProfile ?? saveProfile)}}
    }
    return {result:result(),async retry() {
      if (reply.status === 'uncertain') reply = await slots.run({action:'retry'})
      return result()
    }}
  }
  if (reply.status !== 'prepared') throw Error('Unavailable saved position.')
  const change = transitionServiceV2(lock,writer,positions,{
    aspect:profile.aspect, present,
    async prepare({base}) {
      if (!isDeepStrictEqual(ownedIndexesV2(lock),pair)) throw Error('Saved positions changed.')
      return preparePositionV2(lock,positions,verify,base,generationSnapshot(original,original.ref,positions.saveProfile ?? saveProfile),
        {...request,target:number ?? pin},'restore')
    }
  })
  change.checkBarrier()
  const barrier = await writer.submit({...state,kind:'barrier',sequence:state.sequence + 1})
  change.freeze()
  const ticket = {...barrier,operation:action,id}
  return {result:await change.run(ticket), retry:() => change.run(ticket,true)}
}

// Called only by the v2 worker, after it owns this game. The host checks the
// complete first-frame receipt before it sends present. Closing the worker
// without presenting abandons the reservation without publishing activity.
// Check the archive again under game ownership. Until a picture is accepted
// there is no catalog reservation, staged file or journal to undo.
async function prepareArchive(lease,lock,route,fresh) {
  const game = ownedGame(lock)
  const key = gameKey(game)
  const path = managedRomPath(lease.dir,game,{registry:lease.registry})
  if (!route.direct || route.path !== path) throw Object.assign(Error('Invalid destination.'),{code:'EIDENTITY'})
  const checkSource = sourceGuard(route.archive.path)
  const file = await readArchive(route.archive,{registry:lease.registry})
  checkGame(file.game,game)
  const catalog = peekCatalogV2(lease.dir,{registry:lease.registry})
  const prior = catalog.entries.find(row => gameKey(row.game) === key)
  if (prior?.hidden) throw Object.assign(Error('Add the game again.'),{code:'EHIDDEN'})
  if (fresh && (prior?.activity || prior?.legacy)) throw Object.assign(Error('Missing checkpoint.'),{code:'EMISSINGCHECKPOINT'})
  const title = displayNameForPath(file.name) || game.digest.slice(0,8)
  return () => {
    checkSource()
    const staged = stageManagedImport(lease,lock,file,{expectedRevision:catalog.revision,checkSource})
    let ticket
    staged.publish((data,fields) => {
      addImportedGame(data,fields,title,false)
      ticket = reserveInCatalog(data,key,{path,direct:true,fresh})
    })
    return ticket
  }
}

export async function prepareLaunchV2(lease, lock, positions, route, report) {
  const game = ownedGame(lock)
  const {registry} = lease
  const profile = registry.profile(game.system)
  let archive = route.archive && await prepareArchive(lease,lock,route,report.reason === 'new')
  const file = route.demo || archive ? null : profile.probe(route.path,{noFollow:true})
  if (file) checkGame(file.identity, game)
  if (route.resume && report.reason !== 'ready') refuse(recoveryFailure('missing-checkpoint'))
  let slot
  if (route.launchSlot) {
    if (!file || route.direct || report.reason !== 'missing-checkpoint') refuse(recoveryFailure('conflict'))
    try { slot = prepareSlotOpenV2(lock,positions,route.launchSlot) }
    catch { refuse(report) }
  }
  const preferences = openSettingsV2({root:lease.dir, lease, lock, registry, flags:route.flags})
  let settings = preferences.review()
  if (settings.needsChoice && route.choice) {
    try {
      if (typeof route.choice === 'string') settings = await preferences.command({op:'choose',value:route.choice})
      else if (route.choice.op === 'reset' && route.choice.game === gameKey(game))
        settings = await preferences.command(route.choice)
    } catch { settings = {...preferences.review(),resetFailed:true} }
  }
  if (settings.needsChoice) throw Object.assign(Error('Choose fallback settings.'),
    {code:'ESETTINGS',settings:{...settings,game:gameKey(game)}})

  let ticket
  if (file) {
    try {
      ticket = await reserveOrderV2(lease, lock, {registry, path:file.location,
        direct:!!route.direct, fresh:report.reason === 'new'})
    } catch (error) {
      lock.assertHeld()
      if (!route.direct || !['ECATALOG','EACCES','EPERM','EROFS','EIO','ENOSPC','EBUSY'].includes(error.code))
        throw error
      ticket = Object.freeze({key:gameKey(game), unlisted:true,
        explanation:'Library updates and automatic resume are unavailable. Reopen by file path.'})
    }
  }
  const initial = !!slot || (!!archive || !!ticket && !ticket.unlisted) && report.reason === 'new'
  const details = {settings, initial, warning:ticket?.explanation, ...(slot && {slot:slot.picture})}
  let consumed = false, pending = false, playedAt
  async function publish(snapshot) {
    lock.assertHeld()
    if (consumed) throw Error('Launch already decided.')
    if (archive) {
      try { ticket = archive() }
      catch (error) {
        // No checkpoint has started. A failed import needs a new launch,
        // never a retry against a partially committed import operation.
        consumed = true
        const code = ['ESTALE','ENOENT','EIDENTITY'].includes(error.code) ? 'EIDENTITY' : 'EIMPORT'
        throw Object.assign(Error('Archive import could not be confirmed.'),{code})
      }
      archive = undefined
    }
    if (!ticket) {
      consumed = true
      return {status:'demo'}
    }
    if (pending) {
      const {activity} = retryPublication(lock)
      if (activity?.order !== ticket.order || activity.path !== ticket.path ||
          activity.visibility !== ticket.visibility || activity.playedAt !== playedAt)
        throw Error('Launch changed during publication.')
    } else {
      try {
        if (file) checkGame(profile.probe(file.location,{noFollow:true}).identity,game)
        if (!file || (!ticket.unlisted && ticket.path !== file.location))
          checkGame(profile.probe(ticket.path,{noFollow:true}).identity,game)
      }
      catch {
        consumed = true
        throw Object.assign(Error('Game changed before launch.'), {code:'EIDENTITY'})
      }
      if (ticket.unlisted) {
        consumed = true
        return {status:'unlisted',explanation:ticket.explanation}
      }
      playedAt ??= Date.now()
      try {
        if (slot) slot.publish(ticket,{path:ticket.path,playedAt},snapshot)
        else if (!recordOpenV2(lock, ticket, {path:ticket.path, playedAt, initial:snapshot}, positions)) {
          consumed = true
          return {status:'stale'}
        }
      } catch (error) {
        pending = publicationPending(lock)
        throw error
      }
    }
    consumed = true
    try { return await recordActivityV2(lease, lock, ticket, playedAt, {registry}) }
    catch {
      lock.assertHeld()
      return {status:'library-failed',durable:true,
        explanation:'Game saved. Recent games need repair. Reopen by file path.'}
    }
  }
  return {details, preferences, publish, resume:slot?.resume,
    canReturn:() => !slot && playedAt !== undefined && !pending && !consumed,
    finish:destination => finishTargetV2(lease, lock, ticket, destination, {registry})}
}
