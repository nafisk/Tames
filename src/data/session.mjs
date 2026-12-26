import {checkGame} from '../contracts/records.mjs'

// Readers and writers must address the same session. Return components so
// callers can still validate each directory before opening or creating it.
export function sessionParts(game) {
  try { checkGame(game) }
  catch (cause) { throw Error('Invalid game identity', {cause}) }
  return ['games', game.system, game.digest]
}
