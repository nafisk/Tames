import {closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync,
  readdirSync, readSync, realpathSync, writeSync} from 'node:fs'
import {join} from 'node:path'
import {home} from '../session.mjs'

// Darwin's <sys/fcntl.h>. Node forwards numeric open flags to libuv but
// does not expose O_EXLOCK or O_NOFOLLOW_ANY in fs.constants.
const O_EXLOCK = 0x20
export const O_NOFOLLOW_ANY = 0x20000000
// Darwin rejects combining O_NOFOLLOW_ANY with the final-component flag.
const safe = constants.O_NONBLOCK | O_NOFOLLOW_ANY

function checkDirectory(path, privateDir) {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid() ||
      (stat.mode & (privateDir ? 0o077 : 0o022)))
    throw Error('Unsafe storage directory. Check ownership, permissions and links.')
}

export function privateDirectory(root, ...parts) {
  if (!lstatSync(root, {throwIfNoEntry: false})) mkdirSync(root, {mode: 0o700, recursive: true})
  checkDirectory(root, false)
  // Resolve system aliases such as /var before forbidding symlinks inside.
  let dir = realpathSync(root)
  for (const part of parts) {
    if (!/^[a-z0-9-]{1,64}$/.test(part)) throw Error('Invalid directory name')
    dir = join(dir, part)
    try {
      if (!lstatSync(dir, {throwIfNoEntry: false})) mkdirSync(dir, {mode: 0o700})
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
    fd = openSync(path, constants.O_RDONLY | safe)
    checkFile(fd, path)
    const bytes = Buffer.alloc(16)
    const text = bytes.toString('utf8', 0, readSync(fd, bytes))
    if (/^[1-9][0-9]{0,9}\n$/.test(text)) return Number(text)
  } catch {
    // A missing or unreadable PID never permits a takeover.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function acquire(dir, name, inspect = false) {
  if (process.platform !== 'darwin') throw Error('Tames storage requires macOS')
  const path = join(dir, name)
  const populated = () => name === 'session.lock' && readdirSync(dir).some(entry => entry !== name)
  const existing = inspect || populated() || (name === 'catalog.lock' &&
    ['library.json', 'library.backup.json', 'catalog.pending.json'].some(file =>
      lstatSync(join(dir, file), {throwIfNoEntry: false})))
  let fd
  try {
    // A missing stable lock in a populated store could still be held on
    // another inode. Do not fabricate a replacement or touch the saves.
    fd = openSync(path, safe | O_EXLOCK | (existing ? 0 : constants.O_CREAT) | constants.O_RDWR, 0o600)
  } catch (error) {
    if (existing && error.code === 'ENOENT')
      throw name === 'catalog.lock'
        ? Object.assign(Error('Missing library lock. Keep both copies.'), {code: 'ECATALOG'})
        : Object.assign(Error('Missing game lock. Inspect or copy the game elsewhere.'), {code: 'ERECOVERY'})
    if (error.code !== 'EAGAIN' && error.code !== 'EWOULDBLOCK') throw error
    const owner = advisoryOwner(path)
    throw Object.assign(Error('Session already open' + (owner ? ' (reported PID ' + owner + ')' : '') +
      '. Detach it first.'), {code: 'EBUSY', owner})
  }
  let published = false
  function writeOwner() {
    if (published) return
    ftruncateSync(fd)
    const pid = process.pid + '\n'
    if (writeSync(fd, pid) !== pid.length) throw Error('Incomplete lock record')
    published = true
  }
  try {
    checkFile(fd, path)
    // An inspection-only restart must leave even the PID bytes untouched.
    if (!inspect && name !== 'catalog.lock' && !populated()) writeOwner()
  } catch (error) {
    closeSync(fd)
    throw error
  }
  let closed = false
  return {
    dir,
    // A permanent mark distinguishes a brand new library from loss of
    // both copies, without consulting any private game folders.
    ...(name === 'catalog.lock' && {
      initialized() { this.assertHeld(); return fstatSync(fd).size !== 0 },
      initialize() {
        this.assertHeld()
        if (!fstatSync(fd).size && writeSync(fd, '1') !== 1) throw Error('Incomplete catalog marker')
        fsyncSync(fd)
      }
    }),
    recordOwner() {
      this.assertHeld()
      writeOwner()
    },
    // Recheck at publication boundaries in case an external tool has
    // replaced the pathname while the kernel still locks the original inode.
    assertHeld() {
      if (closed) throw Error('Lock already closed')
      checkFile(fd, path)
    },
    close() {
      if (closed) return
      closed = true
      // Never unlink or replace the lock. The kernel also closes it on death.
      closeSync(fd)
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

export function lockGame({system, digest}, root = home) {
  if (typeof system !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(system) || typeof digest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(digest)) throw Error('Invalid game identity')
  const owner = acquire(privateDirectory(root, 'games', system, digest), 'session.lock')
  const lock = Object.freeze({...owner, close({abandon = false} = {}) {
    if (protectedGames.has(lock) && abandon !== true)
      throw Error('Retry the pending save or confirm exit without saving.')
    owner.close()
  }})
  games.set(lock, Object.freeze({system, digest}))
  return lock
}
