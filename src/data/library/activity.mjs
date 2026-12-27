import {dirname} from 'node:path'
import {libraryEntryV2, nextOrdinal} from './catalog-records.mjs'
import {editCatalogV2, gameKey, libraryEntry, peekCatalog, updateCatalog} from './catalog.mjs'
import {isManagedCopy, managedRomPath, removeManagedRom, verifyManagedCopy} from './managed.mjs'
import {starterForGame} from '../../../starters/registry.mjs'
import {lockGame, ownedGame} from '../lock.mjs'
import {checkGame} from '../../contracts/records.mjs'

const rootOf = lock => dirname(dirname(dirname(lock.dir)))
const lookup = (catalog, key) => catalog.entries.find(entry => gameKey(entry.game) === key)

// The owner that requested a launch keeps the ticket. The persisted order
// is never reused, even if the renderer or the player crashes before use.
export async function reserveOrder(lock, {direct = false, fresh = false} = {}) {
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
  return ticket
}

export async function recordActivity(lock, ticket, {path, playedAt}) {
  const game = ownedGame(lock)
  if (ticket.key !== gameKey(game)) throw Error('Launch belongs to another game.')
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
      publishedVisibility.set(ticket, entry.visibility)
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

// A successful direct open can create a row. Remember its published visibility
// locally, without changing the immutable reservation stored with the save.
const publishedVisibility = new WeakMap()

async function finishTarget(lock, ticket, destination, edit) {
  if (!['home','detach'].includes(destination) || ticket.key !== gameKey(ownedGame(lock)))
    throw Error('Invalid save destination.')
  const {key, order} = ticket
  let status = 'stale'
  await edit(catalog => {
    lock.assertHeld()
    const row = lookup(catalog, key)
    if (!row || row.hidden || row.activity?.order !== order || order <= catalog.cleared ||
        row.visibility !== (publishedVisibility.get(ticket) ?? ticket.visibility)) return false
    const current = catalog.target?.key === key && catalog.target.order === order
    if (destination === 'home') {
      if (!current) return false
      catalog.target = null
      catalog.cleared = Math.max(catalog.cleared, order)
      status = 'cleared'
    } else {
      if (current) {
        status = 'kept'
        return false
      }
      if (catalog.target || catalog.entries.some(entry => entry.activity?.order > order)) return false
      catalog.target = {key, order}
      status = 'restored'
    }
  })
  return {status}
}

export function finishTargetV1(lock, ticket, destination) {
  return finishTarget(lock, ticket, destination, edit => updateCatalog(rootOf(lock), edit))
}

export function finishTargetV2(lease, lock, ticket, destination) {
  return finishTarget(lock, ticket, destination, edit => editCatalogV2(lease, edit))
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

export function reserveInCatalog(catalog, key, {path, direct, fresh}) {
  const entry = lookup(catalog, key)
  if (entry?.hidden || (!direct && entry?.path !== path))
    throw Object.assign(Error('Select the game again.'), {code:'EHIDDEN'})
  if (fresh && (entry?.activity || entry?.legacy))
    throw Object.assign(Error('Played game has no checkpoint.'), {code:'EMISSINGCHECKPOINT'})
  return Object.freeze({key, path:entry?.managedCopy?.path ?? path, direct,
    visibility:entry?.visibility ?? 0, order:catalog.nextOrder++})
}

// The game lock outlives each short catalog edit. A reservation can leave a
// gap in nextOrder, but never changes the visible library or resume target.
export async function reserveOrderV2(lease, lock, {path, direct, fresh}) {
  const game = ownedGame(lock)
  const key = gameKey(game)
  const managed = direct && managedRomPath(lease.dir,game)
  let ticket
  await editCatalogV2(lease, catalog => {
    lock.assertHeld()
    // A reused copy has a canonical location even without deletion rights.
    // Publication verifies its bytes before recording activity.
    if (managed && lookup(catalog,key)?.path === managed) path = managed
    ticket = reserveInCatalog(catalog,key,{path,direct,fresh})
  })
  return ticket
}

export async function recordActivityV2(lease, lock, ticket, playedAt) {
  const game = ownedGame(lock)
  const {key, path, order, visibility, direct} = ticket
  if (key !== gameKey(game) || ticket.unlisted) throw Error('Wrong launch ticket.')
  let status = 'stale'
  await editCatalogV2(lease, catalog => {
    lock.assertHeld()
    let entry = lookup(catalog, key)
    if ((entry?.visibility ?? 0) !== visibility || entry?.hidden || entry?.activity?.order >= order ||
        order >= catalog.nextOrder || (!direct && entry?.path !== path)) return false
    if (!entry) {
      entry = libraryEntryV2(game, path, catalog.revision + 1, {ordinal:nextOrdinal(catalog), addedAt:playedAt})
      catalog.entries.push(entry)
    }
    if (!entry.managedCopy) entry.path = path
    publishedVisibility.set(ticket, entry.visibility)
    entry.activity = {order, playedAt}
    status = 'recorded'
    if (order > catalog.cleared && order > (catalog.target?.order ?? 0)) {
      catalog.target = {key, order}
      catalog.lastPlayableSystem = game.system
      status = 'target'
    }
  })
  return {status}
}
