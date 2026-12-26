import {join} from 'node:path'
import {checkGame, limits} from '../../contracts/records.mjs'
import {sessionParts} from '../session.mjs'
import {ownedGame} from '../lock.mjs'
import {readPrivate} from '../files.mjs'
import {decodeRecord} from './schema.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from './index.mjs'
import {stageGeneration} from './generation.mjs'

// Inspect only identities already in a trusted catalog, outside its lock.
// A path from a game record is never used to find other files or titles.
export function readActivity(root, game) {
  try {
    const file = join(root, ...sessionParts(game), 'game.json')
    return decodeRecord(readPrivate(file, limits.index), 'index', game).activity
  } catch { return null }
}

export function recordOpen(lock, ticket, {path, playedAt, initial}) {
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
