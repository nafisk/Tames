import fs from 'node:fs'
import {dirname, isAbsolute, join} from 'node:path'
import {gameKey, libraryEntry, peekCatalog, updateCatalog} from './catalog.mjs'
import {isManagedCopy, removeManagedRom, verifyManagedCopy} from './managed.mjs'
import {starterForGame} from '../../../starters/registry.mjs'
import {lockGame, ownedGame} from '../lock.mjs'
import {checkpointIndex, classifyIndexes, initializeIndex, publishIndex, retryPublication} from '../storage/index.mjs'
import {stageGeneration} from '../storage/generation.mjs'
import {checkGame, checksum} from '../../contracts/records.mjs'
import {inspectRecovery} from '../storage/recovery.mjs'
import {verifyBarrier, checkLegacyInputs, legacyInputs} from '../upgrade/legacy.mjs'
import {validateGba} from '../../systems/identity.mjs'

const reservations = new WeakMap()
const pendingLaunches = new WeakSet()
const rootOf = lock => dirname(dirname(dirname(lock.dir)))
const lookup = (catalog, key) => catalog.entries.find(entry => gameKey(entry.game) === key)

// The owner that requested a launch keeps the ticket. The persisted order
// is never reused, even if the renderer or the player crashes before use.
export async function reserveLaunch(lock, {direct = false, demo = false, fresh = false} = {}) {
  if (demo) return null
  const key = gameKey(ownedGame(lock))
  let ticket
  await updateCatalog(rootOf(lock), catalog => {
    lock.assertHeld()
    const entry = lookup(catalog, key)
    if (fresh && (entry?.activity || entry?.legacy))
      throw Object.assign(Error('Played game has no checkpoint.'), {code:'EMISSINGCHECKPOINT'})
    if (!direct && (!entry || entry.hidden))
      throw Object.assign(Error('Game is no longer visible.'), {code: 'EHIDDEN'})
    ticket = Object.freeze({key, order: catalog.nextOrder++, visibility: entry?.visibility ?? 0, direct})
  })
  reservations.set(ticket, lock)
  return ticket
}

// Only the explicit path route may continue without a catalog reservation.
// It must still pass ownership, legacy, storage and exact-resume checks.
export async function reservePath(lock, file, build) {
  const game = ownedGame(lock)
  checkGame(file.identity, game)
  validateGba(file.rom)
  if (!isAbsolute(file.location) || checksum(file.rom) !== game.digest)
    throw Object.assign(Error('The game file changed.'), {code: 'EIDENTITY'})
  const root = rootOf(lock)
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

function recordOpen(lock, ticket, {path, playedAt, initial}) {
  const base = initializeIndex(lock)
  if (base.activity?.order >= ticket.order) return false
  let next
  if (!base.histories.length) {
    // Never create a resume target with only an activity record. A first
    // launch must make its initial picture recoverable in the same revision.
    if (!initial || base.revision !== 0) throw Error('Missing initial checkpoint.')
    checkGame(initial.game, ownedGame(lock))
    const ref = stageGeneration(lock, initial)
    next = checkpointIndex(base, initial.build, ref)
  } else {
    next = structuredClone(base)
    next.revision++
  }
  next.activity = {order: ticket.order, path, playedAt}
  publishIndex(lock, base, next)
  return true
}

export async function finishLaunch(lock, ticket, launch) {
  if (ticket === null) return {status: 'demo'}
  if (reservations.get(ticket) !== lock || !lock) throw Error('Invalid or consumed launch request.')
  if (launch.presented !== true || ticket.unlisted) {
    reservations.delete(ticket)
    return launch.presented !== true ? {status: 'cancelled'} :
      {status: 'unlisted', explanation: ticket.explanation}
  }
  const game = ownedGame(lock)
  const {path, playedAt} = launch
  // Only the ticket which started a publication can retry its barriers.
  // Consume it before awaiting any catalog work.
  let recorded
  if (pendingLaunches.has(ticket)) {
    const committed = retryPublication(lock)
    recorded = committed.activity?.order === ticket.order && committed.activity.path === path
  } else {
    try { recorded = recordOpen(lock, ticket, launch) }
    catch (error) {
      if (classifyIndexes(lock).uncertain) pendingLaunches.add(ticket)
      throw error
    }
  }
  reservations.delete(ticket)
  if (!recorded) return {status:'stale'}
  // The game is durable. A later library error must not trigger a second
  // save or roll back the game. Only merge if visibility is unchanged.
  const {order, key, direct, visibility} = ticket
  let status = 'stale'
  try {
    await updateCatalog(rootOf(lock), catalog => {
      lock.assertHeld()
      let entry = lookup(catalog, key)
      if ((entry?.visibility ?? 0) !== visibility || order >= catalog.nextOrder ||
          entry?.activity?.order >= order) return false
      if (!entry || entry.hidden) {
        if (!direct) return false
        if (!entry) {
          entry = libraryEntry(game, path, catalog.revision + 1)
          catalog.entries.push(entry)
        }
        entry.hidden = false
        entry.visibility = catalog.revision + 1
      }
      const existingManaged = entry.path && isManagedCopy(rootOf(lock), game, entry.path)
      if (!existingManaged || isManagedCopy(rootOf(lock), game, path)) entry.path = path
      const starter = starterForGame(game)
      if (starter && !entry.title) entry.title = starter.title
      entry.activity = {order, playedAt}
      status = 'recorded'
      if (order > catalog.cleared && order > (catalog.target?.order ?? 0)) {
        catalog.target = {key, order}
        status = 'target'
      }
    })
    return {status}
  } catch (cause) {
    return {status: 'library-failed', durable: true, cause}
  }
}

// Explicitly publish this game as the detach launch shortcut after verified detach.
// A later successful detach wins the shortcut without altering other saves.
export function setTarget(root, game) {
  checkGame(game)
  const key = gameKey(game)
  return updateCatalog(root, catalog => {
    const entry = lookup(catalog, key)
    if (!entry || entry.hidden) return false
    const order = catalog.nextOrder++
    entry.activity = {order, playedAt: Date.now()}
    catalog.target = {key, order}
  })
}

// Save & return home saves the game's checkpoint and activity, then clears
// the detach shortcut so the next ordinary `tames` launch opens Home.
export function clearTarget(root, game) {
  checkGame(game)
  const key = gameKey(game)
  return updateCatalog(root, catalog => {
    if (catalog.target?.key !== key) return false
    catalog.target = null
    catalog.cleared = Math.max(catalog.cleared, catalog.nextOrder - 1)
  })
}

export function hideGame(root, game) {
  checkGame(game)
  const key = gameKey(game)
  return updateCatalog(root, catalog => {
    const entry = lookup(catalog, key)
    if (!entry || entry.hidden) return false
    entry.hidden = true
    entry.visibility = catalog.revision + 1
    if (catalog.target?.key === key) {
      catalog.target = null
      catalog.cleared = catalog.nextOrder - 1
    }
  })
}

// Remove a user-added game safely: verify no other terminal is playing it,
// verify managed copy contents before deletion, hide catalog entry FIRST
// (so catalog lock contention never deletes a visible ROM), then unlink ONLY
// the verified Tames copy while preserving original external files and all saves.
export async function removeGame(root, game) {
  checkGame(game)
  if (starterForGame(game)) throw Object.assign(Error('Included starter games cannot be removed.'), {code: 'EBUILTIN'})
  const key = gameKey(game)
  const lock = lockGame(game, root)
  try {
    const snapshot = peekCatalog(root)
    const existing = lookup(snapshot, key)
    if (!existing || existing.hidden) return {removed: false, deletedCopy: false}
    const targetPath = existing.path
    const looksManaged = isManagedCopy(root, game, targetPath)
    if (looksManaged && !verifyManagedCopy(root, game, targetPath)) {
      throw Object.assign(Error('Managed copy could not be verified before removal.'), {code: 'EIDENTITY'})
    }
    let committedPath = null
    try {
      await updateCatalog(root, catalog => {
        lock.assertHeld()
        const entry = lookup(catalog, key)
        if (!entry || entry.hidden) return false
        committedPath = entry.path
        entry.hidden = true
        entry.visibility = catalog.revision + 1
        if (catalog.target?.key === key) {
          catalog.target = null
          catalog.cleared = catalog.nextOrder - 1
        }
      })
    } catch (error) {
      if (error.code === 'EBUSY') error.lock = 'catalog'
      throw error
    }
    if (!committedPath) return {removed: false, deletedCopy: false}
    let deletedCopy = false
    if (isManagedCopy(root, game, committedPath)) {
      lock.assertHeld()
      deletedCopy = removeManagedRom(root, game, committedPath)
      if (!deletedCopy) throw Object.assign(Error('Could not remove the managed copy.'), {code: 'EREMOVE'})
    }
    return {removed: true, deletedCopy}
  } finally {
    lock.close()
  }
}
