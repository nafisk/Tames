import {dirname} from 'node:path'
import {gameKey, libraryEntry, updateCatalog} from './catalog.mjs'
import {ownedGame} from '../storage/lock.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from '../storage/index.mjs'
import {stageGeneration} from '../storage/generation.mjs'
import {checkGame} from '../storage/schema.mjs'

const reservations = new WeakMap()
const rootOf = lock => dirname(dirname(dirname(lock.dir)))
const lookup = (catalog, key) => catalog.entries.find(entry => gameKey(entry.game) === key)

// The owner that requested a launch keeps the ticket. The persisted order
// is never reused, even if the renderer or the player crashes before use.
export async function reserveLaunch(lock, {direct = false, demo = false} = {}) {
  if (demo) return null
  const key = gameKey(ownedGame(lock))
  let ticket
  await updateCatalog(rootOf(lock), catalog => {
    lock.assertHeld()
    const entry = lookup(catalog, key)
    if (!direct && (!entry || entry.hidden))
      throw Object.assign(Error('Game is no longer visible.'), {code: 'EHIDDEN'})
    ticket = Object.freeze({key, order: catalog.nextOrder++, visibility: entry?.visibility ?? 0, direct})
  })
  reservations.set(ticket, lock)
  return ticket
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
  reservations.delete(ticket)
  if (launch.presented !== true) return {status: 'cancelled'}
  const game = ownedGame(lock)
  const {path, playedAt} = launch
  if (!recordOpen(lock, ticket, launch)) return {status: 'stale'}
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
      entry.path = path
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
