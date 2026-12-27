import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {basename, dirname, extname, isAbsolute, join, resolve} from 'node:path'
import {isManagedProofShape} from './catalog-records.mjs'
import {profileFor, registry as defaultRegistry} from '../../systems/registry.mjs'
import {checkPrivateDirectory, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {O_NOFOLLOW_ANY, privateDirectory} from '../lock.mjs'
import {checkGame} from '../../contracts/records.mjs'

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

function mismatch(reason, kind = 'managed-mismatch') {
  return {kind, verified:false, reason}
}

// Filesystem aliases matter only for describing an old entry. They never
// satisfy a proof, even when both names identify the same private file.
function legacyPath(path, expected) {
  if (resolve(path) === expected) return true
  try {
    const file = fs.statSync(expected,{bigint:true})
    const other = fs.statSync(path,{bigint:true})
    return file.isFile() && file.dev === other.dev && file.ino === other.ino
  } catch { return false }
}

// Read and identify one private descriptor. Never combine the digest of one
// file with the device and inode of a later replacement at the same path.
function inspectManaged(root, game, path, registry, proof) {
  checkGame(game)
  if (path === null) return mismatch('missing-path','missing')
  if (typeof path !== 'string' || !isAbsolute(path)) return mismatch('path')
  if (!registry.has(game.system)) return mismatch('unsupported','unsupported')
  const profile = registry.profile(game.system)
  const realRoot = resolvedRoot(root)
  const suffix = ['roms',game.system,game.digest + profile.extension]
  const expected = join(realRoot,...suffix)
  if (proof === null) {
    const legacy = resolve(root,...suffix) === resolve(path) || legacyPath(path,expected)
    return legacy ? mismatch('unproven','legacy') : mismatch('external','external')
  }
  if (proof !== undefined && !isManagedProofShape(proof)) return mismatch('invalid-proof')
  if (path !== expected || (proof && proof.path !== expected)) return mismatch('path')
  const uid = process.getuid()
  if (proof && proof.owner !== uid) return mismatch('owner')
  if (proof && proof.digest !== game.digest) return mismatch('digest')

  let fd
  try {
    const requested = fs.lstatSync(resolve(root))
    if (!requested.isDirectory()) return mismatch('unsafe')
    const parent = fs.lstatSync(realRoot)
    if (requested.dev !== parent.dev || requested.ino !== parent.ino) return mismatch('unsafe')
    if (parent.uid !== uid) return mismatch('owner')
    if (!parent.isDirectory() || parent.mode & 0o022) return mismatch('unsafe')
    checkPrivateDirectory(join(realRoot,'roms'))
    checkPrivateDirectory(dirname(expected))
    fd = fs.openSync(expected,O_NOFOLLOW_ANY | fs.constants.O_NONBLOCK | fs.constants.O_RDONLY)
    const stat = fs.fstatSync(fd,{bigint:true})
    if (!stat.isFile() || stat.nlink !== 1n || stat.mode & 0o077n) return mismatch('unsafe')
    if (stat.uid !== BigInt(uid)) return mismatch('owner')
    const device = String(stat.dev), inode = String(stat.ino)
    if (proof && proof.device !== device) return mismatch('device')
    if (proof && proof.inode !== inode) return mismatch('inode')
    if (stat.size < BigInt(profile.minBytes) || stat.size > BigInt(profile.maxBytes)) return mismatch('digest')
    const bytes = Buffer.alloc(Number(stat.size))
    for (let offset=0; offset<bytes.length;) {
      const n = fs.readSync(fd,bytes,offset,bytes.length-offset,offset)
      if (!n) return mismatch('digest')
      offset += n
    }
    try { checkGame(profile.identify(bytes),game) }
    catch { return mismatch('digest') }
    const after = fs.lstatSync(expected,{bigint:true})
    const current = fs.lstatSync(resolve(root))
    if (!current.isDirectory() || current.dev !== requested.dev || current.ino !== requested.ino)
      return mismatch('unsafe')
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.ctimeNs !== stat.ctimeNs ||
        after.size !== stat.size || after.nlink !== 1n || !after.isFile()) return mismatch('unsafe')
    return {kind:'managed', verified:true, reason:'verified',
      proof:Object.freeze({path:expected, owner:uid, device, inode, digest:game.digest})}
  } catch (error) {
    return mismatch(error.code === 'ENOENT' ? 'missing' : 'unsafe')
  } finally { if (fd !== undefined) fs.closeSync(fd) }
}

// Capture only for an import whose copy is being committed. A migrated
// path alone never authorizes this operation.
export function captureManagedProof(root,game,path,{registry = defaultRegistry} = {}) {
  const result = inspectManaged(root,game,path,registry)
  if (!result.verified) throw Object.assign(Error('Cannot verify the managed copy.'),{code:'EIDENTITY'})
  return result.proof
}

export function verifyManagedOwnership(root,entry,{registry = defaultRegistry} = {}) {
  return inspectManaged(root,entry.game,entry.path,registry,entry.managedCopy ?? null)
}
