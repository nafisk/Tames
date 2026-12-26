import {openSettings} from './settings.mjs'
import {dirname, join} from 'node:path'
import {gameKey, peekCatalog, readCatalog} from './library/catalog.mjs'
import {verifyUnmigratedFence} from './upgrade/legacy.mjs'
import {reserveLaunch, reservePath, finishLaunch} from './library/activity.mjs'
import {classifyIndexes} from './storage/index.mjs'
import {resolveTransition} from './storage/transition.mjs'
import {inspectRecovery, recoveryFailure} from './storage/recovery.mjs'
import {readGba} from '../systems/identity.mjs'
import {ownedGame} from './lock.mjs'
import {checkGame} from '../contracts/records.mjs'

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
export async function prepareLaunch(lock, build, route) {
  const game = ownedGame(lock)
  let file
  if (!route.demo) {
    file = readGba(route.path)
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
    try { convertLegacy(lock, file.rom, known) }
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
      try { checkGame(readGba(file.location).identity, game) }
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
