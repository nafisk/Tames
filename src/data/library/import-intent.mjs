import fs from 'node:fs'
import {dirname, join} from 'node:path'
import {checkGame, checksum} from '../../contracts/records.mjs'
import {ownedGame} from '../lock.mjs'
import {checkPrivateDirectory, readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'

const limit = 256 * 1024
const exists = path => fs.lstatSync(path, {throwIfNoEntry:false})
const conflict = () => {
  throw Object.assign(Error('Unresolved game import. Keep the files for recovery.'), {code:'ERECOVERY'})
}

// Only the live writer can advance this operation. Compare the exact sealed
// bytes before each change. A surviving successor also requires recovery.
export function beginImportIntent(lease, lock, initial) {
  const game = ownedGame(lock)
  checkGame(initial.game, game)
  const key = game.system + '/' + game.digest
  if (lease.exclusive !== false || initial.key !== key || lock.dir !== join(lease.dir, 'games', key))
    conflict()
  const dir = join(lease.dir, 'roms', game.system)
  function assertOwner() {
    lease.assertHeld()
    lock.assertHeld()
    checkPrivateDirectory(lock.dir)
    checkPrivateDirectory(join(lease.dir, 'roms'))
    checkPrivateDirectory(dir)
    if (fs.lstatSync(lock.dir).dev !== fs.lstatSync(dir).dev) conflict()
  }

  const file = join(lock.dir, 'import.json')
  const next = join(lock.dir, '.import-next')
  let expected = null

  function check() {
    assertOwner()
    if (!expected) {
      if (exists(file)) conflict()
      return
    }
    let bytes
    try { bytes = readPrivate(file, limit) }
    catch { conflict() }
    if (!bytes.equals(expected)) conflict()
  }

  function current() {
    check()
    if (exists(next)) conflict()
  }

  function advance(phase, identity) {
    current()
    const record = {...initial, phase, identity}
    const bytes = Buffer.from(JSON.stringify({record, checksum:checksum(JSON.stringify(record))}))
    if (bytes.length > limit) conflict()
    writeNew(next, bytes)
    if (!readPrivate(next, limit).equals(bytes)) conflict()
    check()
    if (expected) fs.renameSync(next, file)
    else renameExclusive(next, file)
    syncDirectory(lock.dir)
    // A first import may also have created this game's session directory.
    if (!expected) syncDirectory(dirname(lock.dir))
    expected = bytes
    current()
  }

  function retire() {
    current()
    fs.unlinkSync(file)
    try { syncDirectory(lock.dir) }
    catch (error) {
      // Leave a visible blocker even if unlink succeeded before the error.
      assertOwner()
      if (!exists(file)) {
        writeNew(file, expected)
        syncDirectory(lock.dir)
      }
      throw error
    }
    assertOwner()
    if (exists(file) || exists(next)) conflict()
  }

  advance('preparing', null)
  return {current, advance, retire}
}
