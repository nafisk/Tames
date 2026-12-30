import {dirname, extname} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {v2Registry} from '../../systems/registry.mjs'
import {readLinkedGame, readLocatedArchive} from './query.mjs'
import {probePath, sourceGuard} from './source.mjs'
import {libraryEntryV2, nextOrdinal} from './catalog-records.mjs'
import {editCatalogV2, gameKey, guardedCatalogV2, libraryEntry, peekCatalog,
  peekCatalogV2, updateCatalog} from './catalog.mjs'
import {isManagedCopy, managedRomPath, readManagedCopy, removeManagedRom, removeOwnedCopy,
  stageManagedImport, verifyManagedCopy} from './managed.mjs'
import {checkedPriorEntry, retiredTitle} from '../upgrade/starters.mjs'
import {lockGame, lockGuard, ownedGame} from '../lock.mjs'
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
    if ((!direct && !entry) || (entry?.hidden && (!direct || retiredTitle(entry.game))))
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
      const title = retiredTitle(game)
      if (title) entry.title ??= title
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

export function finishTargetV2(lease, lock, ticket, destination, {registry = v2Registry} = {}) {
  registry.resolve(ownedGame(lock).system)
  return finishTarget(lock, ticket, destination, edit => editCatalogV2(lease, edit, {registry}))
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
export async function removeGame(root, game, selected) {
  checkGame(game)
  const key = gameKey(game)
  const lock = lockGame(game, root)
  try {
    const snapshot = peekCatalog(root)
    const existing = checkedPriorEntry(root,game,lookup(snapshot,key),selected)
    if (!existing || existing.hidden) return {removed: false, deletedCopy: false}
    const targetPath = existing.path
    // A known digest does not prove ownership of a copy left by an older player.
    const looksManaged = !retiredTitle(game) && isManagedCopy(root, game, targetPath)
    if (looksManaged && !verifyManagedCopy(root, game, targetPath)) {
      throw Object.assign(Error('Managed copy could not be verified before removal.'), {code: 'EIDENTITY'})
    }
    try {
      await updateCatalog(root, catalog => {
        lock.assertHeld()
        let entry = lookup(catalog, key)
        const row = checkedPriorEntry(root,game,entry,existing)
        if (!entry) {
          entry = row
          catalog.entries.push(entry)
        }
        entry.hidden = true
        entry.visibility = catalog.revision + 1
        if (catalog.target?.key === key) {
          catalog.cleared = Math.max(catalog.cleared,catalog.target.order)
          catalog.target = null
        }
      })
    } catch (error) {
      if (error.code === 'EBUSY') error.lock = 'catalog'
      throw error
    }
    let deletedCopy = false
    if (looksManaged) {
      lock.assertHeld()
      deletedCopy = removeManagedRom(root, game, targetPath)
      if (!deletedCopy) throw Object.assign(Error('Could not remove the managed copy.'), {code: 'EREMOVE'})
    }
    const retainedCopy = !deletedCopy && retiredTitle(game) && isManagedCopy(root,game,targetPath)
    return {removed: true, deletedCopy, ...(retainedCopy && {retainedCopy:true})}
  } finally {
    lock.close()
  }
}

// A confirmation belongs to the row that was shown, even if another
// terminal removes and re-adds the same bytes before Enter is pressed.
function selectedEntry(catalog, key, selected) {
  const entry = lookup(catalog,key)
  if (!entry || entry.hidden || selected.hidden || entry.visibility !== selected.visibility ||
      entry.path !== selected.path || entry.importId !== selected.importId ||
      entry.activity?.order !== selected.activity?.order ||
      !isDeepStrictEqual(entry.managedCopy,selected.managedCopy))
    throw Object.assign(Error('Game changed. Choose it again.'),{code:'ESTALE'})
  return entry
}

export async function removeGameV2(lease,selected,{registry = lease.registry, confirmed} = {}) {
  const {game} = selected
  registry.resolve(game.system)
  if (confirmed !== true) return {removed:false,deletedCopy:false}
  const key = gameKey(game)
  const lock = lease.claim({games:[game]}).sessions.get(key)
  let guard, prior
  try { guard = lockGuard(lease,'catalog',true) }
  catch (error) {
    if (error.code === 'EBUSY') error.lock = 'catalog'
    throw error
  }
  try {
    const catalog = guardedCatalogV2(guard,data => {
      lock.assertHeld()
      const entry = selectedEntry(data,key,selected)
      // The confirmed snapshot must still match before we hide or delete anything.
      prior = {...entry}
      entry.hidden = true
      entry.visibility = data.revision + 1
      entry.managedCopy = entry.importId = null
      if (data.target?.key === key) {
        data.cleared = Math.max(data.cleared,data.target.order)
        data.target = null
      }
      const view = data.views[game.system]
      if (view?.selectedKey === key) view.selectedKey = null
    }, {registry})
    // The hide is durable. Failure here must leave the saved game hidden
    // and report the remaining file, never retry using an old proof.
    try { return {removed:true,...removeOwnedCopy(guard,lock,prior,catalog.revision,{registry,confirmed})} }
    catch { return {removed:true,deletedCopy:false,retainedCopy:true} }
  } finally { guard.close() }
}

export async function locateGameV2(lease,selected,path,{registry = lease.registry, signal} = {}) {
  const {game} = selected
  const key = gameKey(game)
  signal?.throwIfAborted()
  const check = sourceGuard(path)
  if (extname(path).toLowerCase() === '.zip') {
    const file = await readLocatedArchive(path,game,{registry,signal})
    signal?.throwIfAborted()
    if (!file) return {status:'mismatch'}
    const lock = lease.claim({games:[game]}).sessions.get(key)
    const catalog = peekCatalogV2(lease.dir,{registry})
    const entry = selectedEntry(catalog,key,selected)
    if (entry.path === managedRomPath(lease.dir,game,{registry})) {
      let current
      try { current = readManagedCopy(lease.dir,entry,registry) }
      catch (error) {
        // Staging can restore a missing copy and refuses a damaged destination.
        if (error.code !== 'ESTALE') throw error
      }
      if (current) {
        lock.assertHeld()
        check()
        return current.equals(file.rom) ? {status:'located',key} : {status:'mismatch'}
      }
    }
    check()
    const staged = stageManagedImport(lease,lock,file,{expectedRevision:catalog.revision,signal,checkSource:check})
    staged.publish((data,{path,importId,managedCopy}) => {
      Object.assign(selectedEntry(data,key,selected),{path,importId,managedCopy})
    })
    return {status:'located',key}
  }
  const file = readLinkedGame(probePath(path),game.system,registry)
  if (!file || gameKey(file.identity) !== key) return {status:'mismatch'}
  const lock = lease.claim({games:[game]}).sessions.get(key)
  await editCatalogV2(lease,data => {
    lock.assertHeld()
    const entry = selectedEntry(data,key,selected)
    // Never replace a working private copy with an external link.
    let keep = entry.path === file.location
    if (entry.path === managedRomPath(lease.dir,game,{registry})) {
      try { keep = readManagedCopy(lease.dir,entry,registry).equals(file.rom) }
      catch {
        if (keep) throw Object.assign(Error('Managed copy changed.'),{code:'ESTALE'})
      }
    }
    check()
    if (keep) return false
    entry.path = file.location
    entry.managedCopy = entry.importId = null
  }, {registry})
  return {status:'located',key}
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
export async function reserveOrderV2(lease, lock, {path, direct, fresh, registry = v2Registry}) {
  const game = ownedGame(lock)
  registry.resolve(game.system)
  const key = gameKey(game)
  const managed = direct && managedRomPath(lease.dir,game,{registry})
  let ticket
  await editCatalogV2(lease, catalog => {
    lock.assertHeld()
    // A reused copy has a canonical location even without deletion rights.
    // Publication verifies its bytes before recording activity.
    if (managed && lookup(catalog,key)?.path === managed) path = managed
    ticket = reserveInCatalog(catalog,key,{path,direct,fresh})
  }, {registry})
  return ticket
}

export async function recordActivityV2(lease, lock, ticket, playedAt, {registry = v2Registry} = {}) {
  const game = ownedGame(lock)
  registry.resolve(game.system)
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
  }, {registry})
  return {status}
}
