import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {basename, dirname, extname, join, resolve} from 'node:path'
import {systems} from '../src/systems/profile.mjs'
import {checkPrivateDirectory, renameExclusive, syncDirectory, writeNew} from '../storage/files.mjs'
import {privateDirectory} from '../storage/lock.mjs'
import {checkGame} from '../storage/schema.mjs'

function profileFor(system) {
  const profile = systems.find(item => item.id === system)
  if (!profile) throw Error('Unsupported console: ' + system)
  return profile
}

function resolvedRoot(root) {
  try { return fs.realpathSync(root) }
  catch { return resolve(root) }
}

// Compute the canonical path for a Tames-owned managed ROM copy.
export function managedRomPath(root, game) {
  checkGame(game)
  const profile = profileFor(game.system)
  return join(resolvedRoot(root), 'roms', game.system, game.digest + profile.extension)
}

// Never trust a JSON flag alone before deleting a file. Prove the path
// lives strictly inside <root>/roms/<system>/<digest><ext> as a private file.
export function isManagedCopy(root, game, candidatePath) {
  if (!candidatePath || typeof candidatePath !== 'string') return false
  try {
    checkGame(game)
    const realRoot = fs.realpathSync(root)
    const dir = join(realRoot, 'roms', game.system)
    checkPrivateDirectory(join(realRoot, 'roms'))
    checkPrivateDirectory(dir)
    const expected = join(dir, game.digest + profileFor(game.system).extension)
    if (resolve(candidatePath) !== expected) return false
    const stat = fs.lstatSync(expected)
    return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.uid === process.getuid()
  } catch {
    return false
  }
}

// Prove BOTH path ownership AND exact ROM content identity before deleting.
export function verifyManagedCopy(root, game, candidatePath) {
  if (!isManagedCopy(root, game, candidatePath)) return false
  try {
    const profile = profileFor(game.system)
    const target = managedRomPath(root, game)
    checkGame(profile.probe(target, {noFollow: true}).identity, game)
    return true
  } catch {
    return false
  }
}

// Copy validated ROM bytes into the Tames-owned roms directory via temp file,
// fsync, full readback verification and atomic publish.
export function copyManagedRom(root, game, romBytes) {
  checkGame(game)
  const profile = profileFor(game.system)
  const dir = privateDirectory(root, 'roms', game.system)
  const dest = join(dir, game.digest + profile.extension)
  const existing = fs.lstatSync(dest, {throwIfNoEntry: false})
  if (existing) {
    if (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1 || existing.uid !== process.getuid())
      throw Error('Invalid managed game copy.')
    checkGame(profile.probe(dest, {noFollow: true}).identity, game)
    return dest
  }
  const temp = join(dir, '.import-' + randomUUID() + profile.extension)
  let moved = false
  try {
    writeNew(temp, romBytes)
    const verified = profile.probe(temp, {noFollow: true})
    checkGame(verified.identity, game)
    if (!verified.rom.equals(romBytes)) throw Error('Copied game verification failed.')
    try {
      renameExclusive(temp, dest)
      moved = true
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      // Concurrent identical copy already won; verify its bytes before trusting it.
      checkGame(profile.probe(dest, {noFollow: true}).identity, game)
    }
    syncDirectory(dir)
    return dest
  } finally {
    if (!moved) {
      try { fs.unlinkSync(temp) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  }
}

// Remove ONLY a verified Tames-owned managed ROM copy whose bytes match game identity.
export function removeManagedRom(root, game, candidatePath) {
  if (!verifyManagedCopy(root, game, candidatePath)) return false
  const target = managedRomPath(root, game)
  fs.unlinkSync(target)
  syncDirectory(dirname(target))
  return true
}

export function ensureStarterRom(root, starter) {
  return copyManagedRom(root, starter.game, starter.rom())
}

export function displayNameForPath(filePath) {
  const base = basename(filePath)
  const ext = extname(base)
  return (ext ? base.slice(0, -ext.length) : base).replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim()
}
