import {closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync,
  readdirSync, readSync, realpathSync, writeSync} from 'node:fs'
import {join} from 'node:path'
import {home, windowsLocks} from './root.mjs'
import {sessionParts} from './session.mjs'
import {checkPrivateDirectory, createPrivateDirectory, openPrivate, readPrivate} from './files.mjs'
import {openWindowsFile} from '../systems/identity.mjs'

const windows = process.platform === 'win32'

function checkDirectory(path, privateDir) {
  if (windows) return checkPrivateDirectory(path)
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid() ||
      (stat.mode & (privateDir ? 0o077 : 0o022)))
    throw Error('Unsafe storage directory. Check ownership, permissions and links.')
}

export function privateDirectory(root, ...parts) {
  if (!windows && !lstatSync(root, {throwIfNoEntry: false})) mkdirSync(root, {mode: 0o700, recursive: true})
  checkDirectory(root, false)
  // Resolve system aliases such as /var before forbidding symlinks inside.
  let dir = windows ? root : realpathSync(root)
  for (const part of parts) {
    if (!/^[a-z0-9-]{1,64}$/.test(part)) throw Error('Invalid directory name')
    dir = join(dir, part)
    try {
      if (windows) createPrivateDirectory(dir)
      else if (!lstatSync(dir, {throwIfNoEntry: false})) mkdirSync(dir, {mode: 0o700})
    }
    catch (error) { if (error.code !== 'EEXIST') throw error }
    checkDirectory(dir, true)
  }
  return dir
}

function checkFile(fd, path) {
  const stat = fstatSync(fd, {bigint: true})
  const link = lstatSync(path, {bigint: true})
  if (!stat.isFile() || stat.uid !== BigInt(process.getuid()) ||
      stat.nlink !== 1n || (stat.mode & 0o077n) ||
      stat.ino !== link.ino || stat.dev !== link.dev || realpathSync(path) !== path)
    throw Error('Unsafe or replaced lock file')
}

function advisoryOwner(path) {
  let fd
  try {
    let text
    if (windows) text = readPrivate(path,16).toString()
    else {
      fd = openPrivate(path, constants.O_RDONLY)
      checkFile(fd, path)
      const bytes = Buffer.alloc(16)
      text = bytes.toString('utf8', 0, readSync(fd, bytes))
    }
    if (/^[1-9][0-9]{0,9}\n$/.test(text)) return Number(text)
  } catch {
    // A missing or unreadable PID never permits a takeover.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function posixLock(path, existing, options) {
  const flags = options.readOnly ? constants.O_RDONLY : constants.O_RDWR
  const fd = openPrivate(path, flags | (existing ? 0 : constants.O_CREAT), 0o600,
    options.shared ? 'shared' : 'exclusive')
  return {
    fd,
    check:() => checkFile(fd, path),
    close:() => closeSync(fd),
    flush:() => fsyncSync(fd),
    stat:() => fstatSync(fd,{bigint:true}),
    initialized:() => fstatSync(fd).size !== 0,
    mark(text) {
      if (text !== '1') ftruncateSync(fd)
      if (writeSync(fd, text) !== text.length) throw Error('Incomplete lock record')
    }
  }
}

function windowsLock(path, existing, options) {
  const mode = options.shared ? (existing ? 'shared' : 'ensureShared') :
    (existing ? 'exclusive' : 'ensureExclusive')
  const file = openWindowsFile(path, mode)
  let marked = false
  return {
    check:file.check, close:file.close,
    flush:() => file.check(true),
    stat:() => file.info,
    initialized() {
      if (marked || !file.info.size) return marked
      if (file.info.size !== 1n || file.read(Buffer.alloc(1)).toString() !== '1')
        throw Error('Invalid catalog marker.')
      return true
    },
    mark(text) {
      file.mark(text)
      marked = true
    }
  }
}

function acquire(dir, name, inspect = false, options = {}) {
  const path = join(dir, name)
  const populated = () => name === 'session.lock' && readdirSync(dir).some(entry => entry !== name)
  // Windows checks for a populated store relative to the pinned parent
  // before attempting creation. POSIX keeps its existing admission rules.
  let existing = inspect
  if (!windows && !existing) existing = populated() || (name === 'catalog.lock' &&
    ['library.json', 'library.backup.json', 'catalog.pending.json'].some(file =>
      lstatSync(join(dir, file), {throwIfNoEntry: false})))
  let file
  try {
    file = windows ? windowsLock(path,existing,options) : posixLock(path,existing,options)
  } catch (error) {
    if ((windows || existing) && error.code === 'ENOENT') {
      if (name === 'catalog.lock')
        throw Object.assign(Error('Missing library lock. Keep both copies.'), {code: 'ECATALOG'})
      if (windows && name !== 'session.lock')
        throw Object.assign(Error('Missing writer guard. Keep the store intact.'), {code:'ERECOVERY'})
      throw Object.assign(Error('Missing game lock. Inspect or copy the game elsewhere.'), {code: 'ERECOVERY'})
    }
    if (error.code !== 'EAGAIN' && error.code !== 'EWOULDBLOCK' && !(windows && error.code === 'EBUSY')) throw error
    if (options.silent) throw Object.assign(Error('Another writer holds a required lock.'), {code:'EBUSY'})
    const owner = advisoryOwner(path)
    throw Object.assign(Error('Session already open' + (owner ? ' (reported PID ' + owner + ')' : '') +
      '. Detach it first.'), {code: 'EBUSY', owner})
  }
  let published = false
  function writeOwner() {
    if (published) return
    file.mark(process.pid + '\n')
    published = true
  }
  try {
    file.check()
    if (windows && name === 'catalog.lock' && !file.initialized() && options.readOnly)
      throw Error('Guarded library marker is empty.')
    // An inspection-only restart must leave even the PID bytes untouched.
    if (!inspect && !options.silent && name !== 'catalog.lock' && !populated()) writeOwner()
  } catch (error) {
    file.close()
    throw error
  }
  let closed = false
  return {
    dir,
    ...(options.upgrade && {identity() {
      this.assertHeld()
      const stat = file.stat()
      return stat.dev + ':' + stat.ino
    }}),
    ...(options.prepare && !windows && {descriptor() { this.assertHeld(); return file.fd }}),
    // A permanent mark distinguishes a brand new library from loss of
    // both copies, without consulting any private game folders.
    ...(name === 'catalog.lock' && {
      initialized() { this.assertHeld(); return file.initialized() },
      initialize() {
        this.assertHeld()
        if (options.readOnly) throw Error('Guarded catalog marker is read-only.')
        if (!file.initialized()) file.mark('1')
        file.flush()
      },
      confirmMarker() {
        if (!options.readOnly) return this.initialize()
        if (!this.initialized()) throw Error('Missing guarded catalog marker.')
        file.flush()
      }
    }),
    recordOwner() {
      this.assertHeld()
      if (options.silent) return
      writeOwner()
    },
    // Recheck at publication boundaries in case an external tool has
    // replaced the pathname while the kernel still locks the original inode.
    assertHeld() {
      if (closed) throw Error('Lock already closed')
      options.check?.()
      file.check()
    },
    close() {
      if (closed) return
      closed = true
      // Never unlink or replace the lock. The kernel also closes it on death.
      file.close()
    }
  }
}

export function lockMigration(root = home,inspect=false) {
  return acquire(privateDirectory(root), 'migration.lock',inspect)
}

export function lockCatalog(root = home) {
  return acquire(privateDirectory(root), 'catalog.lock')
}

export function lockSettings(root = home) {
  return acquire(privateDirectory(root), 'settings.lock')
}

// The old launchers never open upgrade.lock. The v2 owner holds it from
// admission through the last directory sync, independently in each process.
export function lockUpgrade(root, exclusive, reopening = false) {
  if (windows) return acquire(privateDirectory(root), windowsLocks[0], reopening,
    {shared:!exclusive, silent:true, upgrade:true})
  // Reopening must never replace a vanished root, even before the lock open.
  if (reopening) checkDirectory(root,false)
  const dir = reopening ? realpathSync(root) : privateDirectory(root)
  const established = ['format.json','upgrade.json','.upgrade-next'].some(name =>
    lstatSync(join(dir,name), {throwIfNoEntry:false}))
  return acquire(dir, 'upgrade.lock', established || reopening, {shared:!exclusive, silent:true, upgrade:true})
}

export function lockGuard(lease, name, existing = false) {
  lease.assertHeld()
  if (!['migration','settings','catalog'].includes(name)) throw Error('Unknown writer lock.')
  const file = name + '.lock'
  if (windows) return acquire(lease.dir,file,existing || !lease.exclusive,
    {readOnly:!lease.exclusive, silent:true, check:lease.assertHeld})
  const stat = lstatSync(join(lease.dir,file), {throwIfNoEntry:false})
  const mode = stat && (stat.mode & 0o7777)
  if ((!lease.exclusive || stat || existing) && mode !== 0o400 && !(lease.exclusive && mode === 0o600))
    throw Error('Missing or unsafe writer guard.')
  const guard = acquire(lease.dir,file,!!stat,{readOnly:mode === 0o400, silent:true,
    check:lease.assertHeld, prepare:lease.exclusive})
  try {
    const after = lstatSync(join(lease.dir,file))
    if (stat && (after.dev !== stat.dev || after.ino !== stat.ino || after.mode !== stat.mode))
      throw Error('Writer guard changed.')
    guard.assertHeld()
    if (mode === 0o400 && name === 'catalog' && !guard.initialized())
      throw Error('Guarded library marker is empty.')
    return guard
  } catch (error) {
    guard.close()
    throw error
  }
}

// A second independent open must contend even with a read-only descriptor.
export function checkExclusion(lease, name) {
  try { lockGuard(lease,name).close() }
  catch (error) {
    if (error.code === 'EBUSY') return
    throw error
  }
  throw Error('Writer guard is ineffective.')
}

const games = new WeakMap()
const protectedGames = new WeakSet()

export const publicationPending = lock => protectedGames.has(lock)

export function protectPublication(lock) {
  ownedGame(lock)
  if (protectedGames.has(lock)) throw Error('Save publication already pending')
  protectedGames.add(lock)
  return () => protectedGames.delete(lock)
}

export function ownedGame(lock) {
  const game = games.get(lock)
  if (!game) throw Error('Game ownership required')
  lock.assertHeld()
  return game
}

// A preview can report contention, but only the eventual writer can
// authorize launch. Never create a directory, marker or PID while browsing.
export function sessionBusy(game, root) {
  if (windows) {
    const dir = join(root,...sessionParts(game))
    let folder
    try {
      folder = openWindowsFile(dir,'directory')
      if (!readdirSync(dir).length) return false
      acquire(dir,'session.lock',true,{readOnly:true,shared:true,silent:true}).close()
      return false
    } catch (error) {
      if (error.code === 'ENOENT') return false
      if (error.code === 'EBUSY') return true
      throw error
    } finally { folder?.close() }
  }
  if (!lstatSync(root,{throwIfNoEntry:false})) return false
  let dir = realpathSync(root)
  for (const part of sessionParts(game)) {
    dir = join(dir,part)
    if (!lstatSync(dir,{throwIfNoEntry:false})) return false
    checkDirectory(dir,true)
  }
  if (!lstatSync(join(dir,'session.lock'),{throwIfNoEntry:false})) return false
  try {
    acquire(dir,'session.lock',true,{readOnly:true,shared:true,silent:true}).close()
    return false
  } catch (error) {
    if (error.code === 'EBUSY') return true
    throw error
  }
}

export function lockGame({system, digest}, root = home, lease, existing = false) {
  const parts = sessionParts({system, digest})
  if (lease) {
    lease.assertHeld()
    if (root !== lease.dir) throw Error('Wrong writer root.')
    if (lease.exclusive || existing) {
      for (let i=1;i<=parts.length;i++) checkDirectory(join(root,...parts.slice(0,i)),true)
    }
  }
  const dir = lease && (lease.exclusive || existing) ? join(root,...parts) : privateDirectory(root,...parts)
  const owner = acquire(dir,'session.lock',existing,lease ?
    {check:lease.assertHeld,silent:true,prepare:lease.exclusive} : {})
  const lock = Object.freeze({...owner, close({abandon = false} = {}) {
    if (protectedGames.has(lock) && abandon !== true)
      throw Error('Retry the pending save or confirm exit without saving.')
    owner.close()
  }})
  games.set(lock, Object.freeze({system, digest}))
  return lock
}
