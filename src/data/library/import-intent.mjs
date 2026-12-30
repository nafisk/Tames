import fs from 'node:fs'
import {dirname, join} from 'node:path'
import {isDeepStrictEqual as equal} from 'node:util'
import {emptyCatalogV2, isManagedProofShape, validateCatalogV2} from './catalog-records.mjs'
import {checkGame, checksum, fields, number} from '../../contracts/records.mjs'
import {ownedGame} from '../lock.mjs'
import {openWindowsFile} from '../../systems/identity.mjs'
import {checkPrivateDirectory, publishWindowsFile, readPrivate, readWindowsRecord,
  renameExclusive, syncDirectory, writeNew} from '../files.mjs'

const windows = process.platform === 'win32'
const limit = 256 * 1024
const conflict = () => {
  throw Object.assign(Error('Unresolved game import. Keep the files for recovery.'), {code:'ERECOVERY'})
}

function exists(path) {
  if (!windows) return !!importFileInfo(path)
  try { return !!importFileInfo(path) }
  catch { conflict() }
}

function windowsJournal(path, optional = false) {
  try { return readWindowsRecord(path,limit) }
  catch (error) {
    if (optional && error.code === 'ENOENT') return null
    conflict()
  }
}

// NTFS identities use the complete handle ID, including the high 64 bits.
export function importFileInfo(path, mode = 'read') {
  if (!windows) return fs.lstatSync(path,{bigint:true,throwIfNoEntry:false})
  if (mode !== 'read' && mode !== 'directory') conflict()
  let file
  try {
    file = openWindowsFile(path,mode)
    return file.info
  } catch (error) {
    if (error.code !== 'ENOENT' || mode !== 'read') throw error
  } finally { file?.close() }
}

export function windowsImportProof(info, digest) {
  return {platform:'win32',path:info.path,owner:info.owner,volume:String(info.dev),fileId:info.ino,digest}
}

// Check the session before creating a profile directory or its journal.
export function importOwner(lease, lock) {
  const game = ownedGame(lock)
  if (lease.exclusive !== false || lock.dir !== join(lease.dir, 'games', game.system, game.digest))
    conflict()
  lease.assertHeld()
  return game
}

function journalFiles(lease,lock) {
  const game = importOwner(lease, lock)
  const key = game.system + '/' + game.digest
  const root = windows ? lease.dir[0].toUpperCase() + lease.dir.slice(1) : lease.dir
  const dir = join(root, 'roms', game.system)
  function assertOwner() {
    lease.assertHeld()
    lock.assertHeld()
    if (windows) {
      const session = importFileInfo(lock.dir,'directory')
      checkPrivateDirectory(join(lease.dir,'roms'))
      const roms = importFileInfo(dir,'directory')
      if (session.dev !== roms.dev || session.owner !== roms.owner) conflict()
      return roms
    }
    checkPrivateDirectory(lock.dir)
    checkPrivateDirectory(join(lease.dir, 'roms'))
    checkPrivateDirectory(dir)
    const device = fs.lstatSync(dir,{bigint:true}).dev
    if (fs.lstatSync(lock.dir,{bigint:true}).dev !== device) conflict()
    return String(device)
  }

  const file = join(lock.dir, 'import.json')
  const next = join(lock.dir, '.import-next')
  function remove(file,expected) {
    if (windows) {
      assertOwner()
      if (!equal(windowsJournal(file),expected)) conflict()
      fs.unlinkSync(file)
      assertOwner()
      return
    }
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
  }
  return {dir,game,key,file,next,assertOwner,remove}
}

function seal(record) {
  return Buffer.from(JSON.stringify({record, checksum:checksum(JSON.stringify(record))}))
}

// Only the live writer can advance this operation. Compare the exact sealed
// bytes before each change. A surviving successor also requires recovery.
export function beginImportIntent(lease, lock, initial) {
  const {game,key,file,next,assertOwner,remove} = journalFiles(lease,lock)
  checkGame(initial.game, game)
  if (initial.key !== key) conflict()
  let expected = null

  function check() {
    assertOwner()
    if (!expected) {
      if (exists(file)) conflict()
      return
    }
    if (windows) {
      if (!equal(windowsJournal(file),expected)) conflict()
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
    const bytes = seal(record)
    if (bytes.length > limit) conflict()
    writeNew(next, bytes)
    if (windows) {
      const staged = windowsJournal(next)
      check()
      publishWindowsFile({assertHeld:assertOwner},next,file,bytes,expected)
      expected = windowsJournal(file)
      if (expected.info.dev !== staged.info.dev || expected.info.ino !== staged.info.ino ||
          !expected.bytes.equals(bytes)) conflict()
      return current()
    }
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
    remove(file,expected)
    if (exists(file) || exists(next)) conflict()
  }

  advance('preparing', null)
  return {current, advance, retire}
}

// A fully written successor may survive before its rename. Accept only the
// next phase of the same operation, with the original stage identity intact.
export function readImportIntent(lease,lock) {
  if (!exists(join(lock.dir,'import.json')) && !exists(join(lock.dir,'.import-next'))) return null
  const {game,key,file,next,dir,assertOwner,remove} = journalFiles(lease,lock)
  // The journal owner can differ from the game requesting a catalog edit.
  // Resolve it again here, including for a claim with no pending catalog.
  const {registry} = lease
  const profile = registry.profile(game.system)
  const ext = profile.extension
  function read(path) {
    if (windows) return windowsJournal(path,true)
    const before = fs.lstatSync(path,{bigint:true,throwIfNoEntry:false})
    if (!before) return null
    const bytes = readPrivate(path,limit)
    const {dev,ino,ctimeNs} = fs.lstatSync(path,{bigint:true})
    if (before.dev !== dev || before.ino !== ino || before.ctimeNs !== ctimeNs) conflict()
    return {bytes,dev,ino,ctimeNs}
  }
  function decode(bytes) {
    if (!bytes) return null
    const {record} = JSON.parse(bytes)
    if (!bytes.equals(seal(record))) conflict()
    fields(record,['version','key','operation','stage','path','revision','prior','game','existed','phase','identity'])
    const {operation,phase,identity,existed,prior} = record
    if (typeof operation !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operation) ||
        record.version !== 1 || typeof existed !== 'boolean' || record.key !== key ||
        record.stage !== join(dir,'.import-'+operation+ext) || record.path !== join(dir,game.digest+ext)) conflict()
    checkGame(record.game,game)
    number(record.revision,1,Number.MAX_SAFE_INTEGER - 1)
    if (prior !== null) {
      checkGame(prior.game,game)
      if (prior.importId === operation) conflict()
      // Reuse the catalog's entry checks without treating the journal as a catalog.
      validateCatalogV2({...emptyCatalogV2(),entries:[prior],revision:record.revision,
        parent:record.revision === 1 ? null : '0'.repeat(64),nextOrder:(prior.activity?.order ?? 0) + 1},{registry})
    }
    if (phase === 'preparing') {
      if (identity !== null) conflict()
    } else {
      if (phase !== 'ready' && (phase !== 'writing' || existed)) conflict()
      const directory = assertOwner()
      const owner = windows ? directory.owner : process.getuid()
      let proof = identity
      if (!windows && phase === 'writing') {
        fields(identity,['device','inode'])
        proof = {...identity,owner,path:record.stage,digest:game.digest}
      }
      if (!isManagedProofShape(proof) || proof.owner !== owner ||
          (windows ? proof.volume !== String(directory.dev) : proof.device !== directory) ||
          proof.digest !== game.digest || proof.path !== (existed ? record.path : record.stage) ||
          existed && prior?.managedCopy && !equal(prior.managedCopy,proof)) conflict()
    }
    return record
  }
  try {
    const a = read(file), b = read(next)
    const first = decode(a?.bytes), second = decode(b?.bytes)
    if (second) {
      if (!first && second.phase !== 'preparing') conflict()
      if (first) {
        const {phase,identity,...base} = first
        const wanted = first.existed || phase === 'writing' ? 'ready' : 'writing'
        if (phase === 'ready' || !equal({...base,phase:wanted,identity:second.identity},second) ||
            identity && (windows ? !equal(identity,second.identity) :
              identity.device !== second.identity.device || identity.inode !== second.identity.inode)) conflict()
      }
    }
    function current() {
      assertOwner()
      if (!equal(read(file),a) || !equal(read(next),b)) conflict()
    }
    function retire() {
      current()
      if (b) remove(next,windows ? b : b.bytes)
      if (a) {
        if (!equal(read(file),a) || exists(next)) conflict()
        remove(file,windows ? a : a.bytes)
      }
      if (exists(file) || exists(next)) conflict()
    }
    current()
    return {record:second ?? first,profile,current,retire}
  } catch { conflict() }
}
