import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {basename, dirname, extname, isAbsolute, join, resolve} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {gameKey, isManagedProofShape} from './catalog-records.mjs'
import {peekCatalogV2, publishImportV2} from './catalog.mjs'
import {beginImportIntent, importFileInfo, importOwner, windowsImportProof} from './import-intent.mjs'
import {parseWindowsPath} from './paths.mjs'
import {v2Registry as defaultRegistry} from '../../systems/registry.mjs'
import {openPrivate, checkPrivateDirectory, createPrivate, hashPrivateFile, publishWindowsFile, readPrivate,
  readWindowsRecord, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {lockGuard, ownedGame, privateDirectory} from '../lock.mjs'
import {checkGame} from '../../contracts/records.mjs'

const windows = process.platform === 'win32'

function resolvedRoot(root) {
  if (windows) {
    if (parseWindowsPath(root).path !== root) throw Error('Invalid library path.')
    return root[0].toUpperCase() + root.slice(1)
  }
  try { return fs.realpathSync(root) }
  catch (error) {
    // First launch can precede creation of the data directory under a
    // symlinked parent (for example /var on macOS).
    const path = resolve(root)
    if (error.code !== 'ENOENT' || dirname(path) === path) return path
    return join(resolvedRoot(dirname(path)),basename(path))
  }
}

// Compute the canonical path for a Tames-owned managed ROM copy.
export function managedRomPath(root, game, {registry = defaultRegistry} = {}) {
  checkGame(game)
  const profile = registry.profile(game.system)
  return join(resolvedRoot(root), 'roms', game.system, game.digest + profile.extension)
}

// Never trust a JSON flag alone before deleting a file. Prove the path
// lives strictly inside <root>/roms/<system>/<digest><ext> as a private file.
export function isManagedCopy(root, game, candidatePath, {registry = defaultRegistry} = {}) {
  if (!candidatePath || typeof candidatePath !== 'string') return false
  try {
    checkGame(game)
    const realRoot = fs.realpathSync(root)
    const dir = join(realRoot, 'roms', game.system)
    checkPrivateDirectory(join(realRoot, 'roms'))
    checkPrivateDirectory(dir)
    const expected = join(dir, game.digest + registry.profile(game.system).extension)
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
    const profile = defaultRegistry.profile(game.system)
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
  const profile = defaultRegistry.profile(game.system)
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
  if (windows) return path.toLowerCase() === expected.toLowerCase()
  if (resolve(path) === expected) return true
  try {
    const file = fs.statSync(expected,{bigint:true})
    const other = fs.statSync(path,{bigint:true})
    return file.isFile() && file.dev === other.dev && file.ino === other.ino
  } catch { return false }
}

// Read and identify one private descriptor. Never combine the digest of one
// file with the device and inode of a later replacement at the same path.
function inspectManaged(root, game, path, registry, proof, {beforeUnlink, includeRom} = {}) {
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
  if (windows) {
    try {
      checkPrivateDirectory(realRoot)
      checkPrivateDirectory(join(realRoot,'roms'))
      const {info,bytes} = readWindowsRecord(expected,profile.maxBytes)
      checkGame(profile.identify(bytes),game)
      const actual = windowsImportProof(info,game.digest)
      if (proof && !isDeepStrictEqual(proof,actual)) return mismatch('identity')
      if (beforeUnlink) {
        beforeUnlink()
        if (!proof || !isDeepStrictEqual(hashPrivateFile(expected,profile.maxBytes),proof)) return mismatch('unsafe')
        fs.unlinkSync(expected)
      }
      return {kind:'managed',verified:true,reason:'verified',proof:Object.freeze(actual),...(includeRom && {rom:bytes})}
    } catch (error) { return mismatch(error.code === 'ENOENT' ? 'missing' : 'unsafe') }
  }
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
    fd = openPrivate(expected,fs.constants.O_RDONLY)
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
    beforeUnlink?.()
    const current = fs.lstatSync(resolve(root))
    if (!current.isDirectory() || current.dev !== requested.dev || current.ino !== requested.ino)
      return mismatch('unsafe')
    const after = fs.lstatSync(expected,{bigint:true})
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.ctimeNs !== stat.ctimeNs ||
        after.size !== stat.size || after.nlink !== 1n || !after.isFile()) return mismatch('unsafe')
    if (beforeUnlink) {
      // The descriptor is still open and the directory entry still names it.
      if (!proof || !sameFile(after,proof)) return mismatch('unsafe')
      fs.unlinkSync(expected)
      syncDirectory(dirname(expected))
    }
    return {kind:'managed', verified:true, reason:'verified', ...(includeRom && {rom:bytes}),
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

// An unproven canonical copy can supply bytes, never deletion rights.
export function readManagedCopy(root,entry,registry) {
  const result = inspectManaged(root,entry.game,entry.path,registry,entry.managedCopy ?? undefined,{includeRom:true})
  if (!result.verified) changed()
  return result.rom
}

export function removeOwnedCopy(guard,lock,entry,revision,{registry = defaultRegistry,confirmed} = {}) {
  const root = guard.dir
  const check = () => {
    checkGame(ownedGame(lock),entry.game)
    guard.assertHeld()
    const catalog = peekCatalogV2(root,{registry})
    const key = gameKey(entry.game)
    const hidden = catalog.entries.find(row => gameKey(row.game) === key)
    if (!registry.authorize(entry.game.system,'remove-copy',{managed:true,confirmed}).allowed ||
        catalog.revision !== revision || !hidden?.hidden || hidden.visibility !== revision ||
        hidden.path !== entry.path || catalog.entries.some(row => row !== hidden && row.path === entry.path))
      changed()
  }
  const result = inspectManaged(root,entry.game,entry.path,registry,entry.managedCopy ?? null,{beforeUnlink:check})
  return {deletedCopy:result.verified, retainedCopy:!result.verified &&
    result.kind !== 'external' && result.kind !== 'missing'}
}

const changed = () => {
  throw Object.assign(Error('Managed game or import changed. Check the library.'), {code:'ESTALE'})
}
const sameFile = (stat, id) => windows ? stat && isDeepStrictEqual(windowsImportProof(stat,id.digest),id) :
  stat?.isFile() && stat.uid === BigInt(process.getuid()) &&
  stat.nlink === 1n && !(stat.mode & 0o077n) &&
  String(stat.dev) === id.device && String(stat.ino) === id.inode

// Keep the shared writer lease and game session through publish or cancel.
// Only publish takes the catalog guard. The caller supplies the row policy.
export function stageManagedImport(lease, lock, {game, rom}, {expectedRevision, signal, checkSource} = {}) {
  signal?.throwIfAborted()
  const owner = importOwner(lease, lock)
  checkGame(game, owner)
  const {registry} = lease
  const profile = registry.profile(owner.system)
  checkGame(profile.identify(rom), owner)
  const key = gameKey(owner)
  const root = lease.dir
  const path = managedRomPath(root, owner, {registry})
  // The v1 upgrade only creates the GBA parent. A new profile first
  // needs its private ROM directory when a managed import is committed.
  lease.assertHeld()
  const catalog = peekCatalogV2(root,{registry})
  const {revision} = catalog
  if (!revision || expectedRevision !== undefined && revision !== expectedRevision) changed()
  const creating = !windows && !importFileInfo(dirname(path))
  const dir = privateDirectory(windows ? resolvedRoot(root) : root, 'roms', owner.system)
  if (creating) syncDirectory(dirname(dir))
  const operation = randomUUID()
  const stage = join(dir, '.import-' + operation + profile.extension)
  lease.assertHeld()
  const prior = catalog.entries.find(row => gameKey(row.game) === key) ?? null
  const existing = importFileInfo(path)
  const reused = !!existing
  const journal = beginImportIntent(lease, lock, {
    version:1, operation, key, game:owner, revision, prior, path, stage, existed:reused
  })
  let created, identity, uncertain = false, consumed = false

  function inspect(file, original) {
    const proof = hashPrivateFile(file, profile.maxBytes)
    if (!sameFile(original, proof) || proof.digest !== owner.digest ||
        original.dev !== importFileInfo(dir,'directory').dev) changed()
    return proof
  }

  function clean() {
    journal.current()
    if (created) {
      if (identity && !isDeepStrictEqual(hashPrivateFile(stage, profile.maxBytes), identity)) changed()
      if (windows && !identity && importFileInfo(stage)?.size !== 0n) changed()
      journal.current()
      if (!sameFile(importFileInfo(stage), created)) changed()
      fs.unlinkSync(stage)
      if (!windows) syncDirectory(dir)
    }
    journal.retire()
  }

  try {
    if (!reused) {
      journal.current()
      createPrivate(stage, fd => {
        // Until the file ID is journaled, cleanup cannot prove ownership.
        uncertain = true
        const stat = windows ? fd.info : fs.fstatSync(fd, {bigint:true})
        created = windows ? windowsImportProof(stat,owner.digest) : {device:String(stat.dev), inode:String(stat.ino)}
        if (!sameFile(stat, created) || stat.dev !== importFileInfo(dir,'directory').dev) changed()
        journal.advance('writing', created)
        if (!sameFile(importFileInfo(stage), created)) changed()
        uncertain = false
        if (windows) fd.append(rom)
        else fs.writeFileSync(fd, rom)
        uncertain = true
      })
      if (!windows) syncDirectory(dir)
      uncertain = false
    }
    const original = existing ?? importFileInfo(stage)
    if (created && !sameFile(original,created)) changed()
    identity = inspect(reused ? path : stage, original)
    if (reused && prior?.managedCopy && !isDeepStrictEqual(prior.managedCopy, identity)) changed()
    signal?.throwIfAborted()
  } catch (error) {
    if (!uncertain) clean()
    throw error
  }
  journal.advance('ready', identity)

  // A verified preexisting file can supply bytes, never fresh ownership.
  const managedCopy = reused ? prior?.managedCopy ?? null : {...identity, path}
  const fields = Object.freeze({game:owner, path, importId:operation,
    managedCopy:managedCopy && Object.freeze(managedCopy)})

  function consume() {
    if (consumed) changed()
    consumed = true
    journal.current()
  }

  function publish(edit) {
    consume()
    let guard
    function held() {
      guard.assertHeld()
      journal.current()
    }
    function verify() {
      held()
      if (!isDeepStrictEqual(hashPrivateFile(path, profile.maxBytes), {...identity, path})) changed()
      held()
    }
    function install() {
      held()
      // A reused file has not gone through this writer's synced stage.
      if (reused && !sameFile(importFileInfo(path), identity)) changed()
      uncertain = reused
      const bytes = readPrivate(identity.path, profile.maxBytes, {sync:reused})
      uncertain = false
      if (!bytes.equals(rom) || !sameFile(importFileInfo(identity.path), identity)) changed()
      checkGame(profile.identify(bytes),owner)
      signal?.throwIfAborted()
      held()
      checkSource?.()
      if (!reused) {
        if (importFileInfo(path) || !sameFile(importFileInfo(stage), identity)) changed()
        if (windows) {
          // Check the journaled ID again under WIN13's publication handles.
          publishWindowsFile({assertHeld() {
            held()
            const source = importFileInfo(stage)
            if (source ? !sameFile(source,identity) : !sameFile(importFileInfo(path),{...identity,path})) changed()
          }},stage,path,bytes,null)
        } else renameExclusive(stage, path)
      }
      uncertain = true
      if (!windows) syncDirectory(dir)
      held()
      if (!sameFile(importFileInfo(path), {...identity,path})) changed()
    }
    function release() {
      guard?.close()
      guard = undefined
    }
    try {
      signal?.throwIfAborted()
      guard = lockGuard(lease, 'catalog', true)
      const result = publishImportV2({...guard, assertHeld:held}, next => {
        if (!isDeepStrictEqual(next.entries.find(row => gameKey(row.game) === key) ?? null, prior)) changed()
        const value = edit(next, fields)
        const row = next.entries.find(entry => gameKey(entry.game) === key)
        if (!row || !isDeepStrictEqual(row.managedCopy, managedCopy)) changed()
        return value
      }, {revision, key, operation, path, publish:install, verify})
      release()
      journal.current()
      if (!isDeepStrictEqual(hashPrivateFile(path, profile.maxBytes), {...identity, path})) changed()
      journal.retire()
      return result
    } catch (error) {
      release()
      if (!uncertain && error.code !== 'EUNCERTAIN') clean()
      throw error
    }
  }

  return Object.freeze({operation, key, path, reused, publish, cancel() { consume(); clean() }})
}
