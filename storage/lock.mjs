import {closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, writeSync} from 'node:fs'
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
  mkdirSync(root, {mode: 0o700, recursive: true})
  checkDirectory(root, false)
  // Resolve system aliases such as /var before forbidding symlinks inside.
  let dir = realpathSync(root)
  for (const part of parts) {
    if (!/^[a-z0-9-]{1,64}$/.test(part)) throw Error('Invalid directory name')
    dir = join(dir, part)
    try { mkdirSync(dir, {mode: 0o700}) }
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

function acquire(dir, name) {
  if (process.platform !== 'darwin') throw Error('Tames storage requires macOS')
  const path = join(dir, name)
  let fd
  try {
    fd = openSync(path, safe | O_EXLOCK | constants.O_CREAT | constants.O_RDWR, 0o600)
  } catch (error) {
    if (error.code !== 'EAGAIN' && error.code !== 'EWOULDBLOCK') throw error
    const owner = advisoryOwner(path)
    throw Object.assign(Error('Session already open' + (owner ? ' (reported PID ' + owner + ')' : '') +
      '. Detach it first.'), {code: 'EBUSY', owner})
  }
  try {
    checkFile(fd, path)
    ftruncateSync(fd)
    const pid = process.pid + '\n'
    if (writeSync(fd, pid) !== pid.length) throw Error('Incomplete lock record')
  } catch (error) {
    closeSync(fd)
    throw error
  }
  let closed = false
  return {
    dir,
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

export function lockMigration(root = home) {
  return acquire(privateDirectory(root), 'migration.lock')
}

const games = new WeakMap()
const protectedGames = new WeakSet()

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
