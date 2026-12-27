import {join} from 'node:path'
import {checkGame, limits} from '../../contracts/records.mjs'
import {sessionParts} from '../session.mjs'
import {ownedGame} from '../lock.mjs'
import {readPrivate, syncDirectory} from '../files.mjs'
import {decodeRecord} from './schema.mjs'
import {checkpointIndex, initializeIndex, initializeIndexV2, launchActivityV2, publishFirstOpenV2,
  publishIndex, publishIndexV2} from './index.mjs'
import {prepareGenerationV2, stageGeneration} from './generation.mjs'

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

// A generation rename can succeed before its directory sync fails.
// Only the same reservation may finish that first checkpoint.
const stagedOpens = new WeakMap()

export function recordOpenV2(lock, ticket, {path, playedAt, initial}, positions) {
  const game = ownedGame(lock)
  const activity = launchActivityV2(game, ticket, {path, playedAt})
  const staged = stagedOpens.get(ticket)
  if (staged && (staged.lock !== lock || staged.destination !== positions.destination ||
      staged.activity.path !== path || staged.activity.order !== activity.order ||
      staged.activity.visibility !== activity.visibility)) throw Error('Different launch pending.')
  const base = initializeIndexV2(lock, staged?.ref)
  if (base.activity?.order >= activity.order) return false
  if (base.revision) {
    if (initial || staged || !positions.read(lock.dir, base)) throw Error('Expected an automatic checkpoint.')
    publishIndexV2(lock, base, {...base, revision: base.revision + 1, activity})
  } else {
    if (!initial) throw Error('Missing initial checkpoint.')
    checkGame(initial.game, game)
    if (staged) {
      syncDirectory(join(lock.dir, 'generations'))
    } else {
      prepareGenerationV2(initial, false, game, positions)(lock, null, ref => {
        stagedOpens.set(ticket, {lock, ref, activity, destination: positions.destination})
      })
    }
    const first = stagedOpens.get(ticket)
    publishFirstOpenV2(lock, base, first.ref, ticket, first.activity)
    stagedOpens.delete(ticket)
  }
  return true
}
