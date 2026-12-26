import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {dirname, join} from 'node:path'
import {ownedGame} from './lock.mjs'
import {readPrivate, renameExclusive, syncDirectory, writeNew} from './files.mjs'
import {decodeRecord, emptyIndex, encodeRecord, limits} from './schema.mjs'

function requireEmpty(lock) {
  ownedGame(lock)
  if (fs.readdirSync(lock.dir).some(name => name !== 'session.lock'))
    throw Error('Save data exists without a usable index. Inspect it or copy it elsewhere.')
}

function bootstrap(lock, game) {
  requireEmpty(lock)
  // Stage beside the game, on its volume. After a crash an unpublished
  // bootstrap cannot be confused with data from a previously played game.
  const file = join(dirname(lock.dir), '.initial-' + randomUUID())
  const bytes = encodeRecord(emptyIndex(game))
  try {
    writeNew(file, bytes)
    if (!readPrivate(file, limits.index).equals(bytes)) throw Error('Initial index verification failed')
    requireEmpty(lock)
    renameExclusive(file, join(lock.dir, 'game.json'))
  } finally {
    try { fs.unlinkSync(file) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

export function initializeIndex(lock) {
  const game = ownedGame(lock)
  const file = join(lock.dir, 'game.json')
  if (!fs.lstatSync(file, {throwIfNoEntry: false})) bootstrap(lock, game)
  const index = decodeRecord(readPrivate(file, limits.index), 'index', game)
  if (fs.lstatSync(join(lock.dir, 'transition.json'), {throwIfNoEntry: false}))
    throw Error('Resolve the interrupted operation before saving.')
  if (index.revision === 0) {
    // Redo every required sync on retry, even if the rename is visible.
    // Include the newly created digest, system and games directories.
    let dir = lock.dir
    for (let level = 0; level < 4; level++) {
      syncDirectory(dir)
      dir = dirname(dir)
    }
  }
  lock.assertHeld()
  return index
}
