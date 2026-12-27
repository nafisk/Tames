import fs from 'node:fs'
import {dirname, isAbsolute, join} from 'node:path'
import {openSettings} from './settings.mjs'
import {gameKey, peekCatalog, peekCatalogV2, readCatalog} from './library/catalog.mjs'
import {verifyUnmigratedFence, verifyBarrier, checkLegacyInputs, legacyInputs} from './upgrade/legacy.mjs'
import {reserveOrder, recordActivity} from './library/activity.mjs'
import {repairLibrary as repair, rebuildRecents as rebuild} from './library/repair.mjs'
import {readActivity, recordOpen} from './storage/activity.mjs'
import {classifyIndexes, retryPublication} from './storage/index.mjs'
import {resolveTransition} from './storage/transition.mjs'
import {inspectRecovery, recoveryFailure} from './storage/recovery.mjs'
import {profileFor} from '../systems/registry.mjs'
import {ownedGame} from './lock.mjs'
import {checkGame, checksum} from '../contracts/records.mjs'

export const rebuildRecents = root => rebuild(readActivity, root)
export const repairLibrary = root => repair(readActivity, root)

// Candidate launch and offline restore use the same identity and lock order.
// The caller retains the writer lease until the game has been closed.
export async function reconcileGame(writer, game, path, verify) {
  const file = profileFor(game.system).probe(path)
  checkGame(file.identity,game)
  const {sessions,guards} = writer.claim({games:[game],locks:['migration','settings','catalog']})
  const key = gameKey(game)
  const lock = sessions.get(key)
  try {
    const catalog = peekCatalogV2(writer.dir)
    const row = catalog.entries.find(item => gameKey(item.game) === key)
    const {reconcileLegacy} = await import('./upgrade/migrate.mjs')
    const migration = await reconcileLegacy(lock,guards,file.rom,row?.legacy,verify)
    return {lock,migration}
  } finally {
    guards.catalog.close()
    guards.settings.close()
    guards.migration.close()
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
  return {details, preferences, publish}
}
