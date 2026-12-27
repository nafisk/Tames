import fs from 'node:fs'
import {extname, isAbsolute} from 'node:path'
import {registry as defaultRegistry} from '../../systems/registry.mjs'

const pending = new WeakMap()
const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW
const error = (code, message) => Object.assign(Error(message), {code})
const changed = () => error('ESTALE', 'The file changed. Choose it again.')

function location(path) {
  if (typeof path !== 'string' || !path || !path.isWellFormed() || path.includes('\0'))
    throw error('EINVAL', 'Enter a file path.')
  // Keep ".." after a directory link for the filesystem to interpret.
  if (isAbsolute(path)) return path
  const cwd = process.cwd()
  return cwd === '/' ? cwd + path : cwd + '/' + path
}

function matches(info, stamp) {
  return info?.isFile() && info.dev === stamp.dev && info.ino === stamp.ino &&
    info.size === stamp.size && info.mtimeNs === stamp.mtimeNs && info.ctimeNs === stamp.ctimeNs
}

function lookup(path, verifying = false) {
  try { return fs.lstatSync(path, {bigint: true}) }
  catch (cause) {
    if (verifying && cause.code === 'ELOOP') throw changed()
    if (!['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes(cause.code)) throw cause
  }
}

function initialStat(path) {
  const before = lookup(path)
  if (!before) throw error('ENOENT', 'Path not found.')
  if (before.isSymbolicLink()) throw error('ELOOP', 'Choose the original file instead of a link.')
  if (!before.isFile()) throw error('EINVAL', 'Choose a regular file.')
  return before
}

// Confirmation verifies the selected bytes. Recheck the path once more
// after staging, just before the irreversible publication decision.
export function sourceGuard(path) {
  const stamp = initialStat(path)
  return () => {
    if (!matches(lookup(path, true), stamp)) throw changed()
  }
}

async function inspectFile(path, expected, limit, visit, signal) {
  signal?.throwIfAborted()
  if (typeof visit !== 'function') throw TypeError('Expected a source visitor.')
  if (expected !== undefined && expected?.path !== path) throw changed()
  const before = expected === undefined ? initialStat(path) : lookup(path, true)
  if (expected !== undefined && !matches(before, expected)) throw changed()
  const {dev, ino, size, mtimeNs, ctimeNs} = before
  if (size < 0n || size > Number.MAX_SAFE_INTEGER) throw error('EFBIG', 'The file is too large.')
  const stamp = Object.freeze({path, dev, ino, size, mtimeNs, ctimeNs})
  const length = Number(size)
  let fd
  try { fd = fs.openSync(path, flags) }
  catch (cause) {
    if (['ELOOP','ENOENT','ENOTDIR'].includes(cause.code) || !matches(lookup(path, true), stamp)) throw changed()
    throw cause
  }
  function verify() {
    if (fd === undefined) throw error('EBADF', 'Source is closed.')
    signal?.throwIfAborted()
    if (!matches(fs.fstatSync(fd, {bigint: true}), stamp) || !matches(lookup(path, true), stamp))
      throw changed()
  }
  function read(offset, count) {
    verify()
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(count) ||
        offset < 0 || count < 0 || count > limit || offset > length - count)
      throw RangeError('Invalid source range.')
    const bytes = Buffer.alloc(count)
    for (let at = 0; at < count;) {
      const n = fs.readSync(fd, bytes, at, count - at, offset + at)
      if (!n) throw changed()
      at += n
      verify()
    }
    return bytes
  }
  try {
    verify()
    const result = await visit(Object.freeze({size: length, stamp, read}))
    verify()
    return result
  } finally {
    const handle = fd
    fd = undefined
    fs.closeSync(handle)
  }
}

// Archive readers share one descriptor for the visit. Keep its stamp to
// reopen the same selection later. One range fits the largest ZIP end record.
export async function withSource(path, visit, expected, {signal} = {}) {
  return inspectFile(location(path), expected, 128 * 1024, visit, signal)
}

function readGame(path, profile, stamp, signal) {
  return inspectFile(path, stamp, profile.maxBytes, source => {
    if (source.size < profile.minBytes || source.size > profile.maxBytes)
      throw error('ERANGE', 'Expected a ' + profile.extension + ' file from ' +
        profile.minBytes + ' through ' + profile.maxBytes + ' bytes.')
    const rom = source.read(0, source.size)
    return {stamp: source.stamp, rom, game: profile.identify(rom)}
  }, signal)
}

// The preview itself is the token. Neither a file handle nor the ROM is
// retained while a folder is being inspected or a user is deciding.
export async function inspectSource(input, {system, registry = defaultRegistry, signal} = {}) {
  const path = location(input)
  signal?.throwIfAborted()
  const selected = system === undefined ? undefined : registry.profile(system)
  const profile = registry.forExtension(extname(path))?.profile
  if (!profile) {
    initialStat(path)
    throw error('EUNSUPPORTED', 'Unsupported file type')
  }
  if (selected && selected !== profile)
    throw error('EUNSUPPORTED', 'Different console (' + profile.name + ')')
  const {stamp, game} = await readGame(path, profile, undefined, signal)
  const token = Object.freeze({path, game, bytes: Number(stamp.size), consoleName: profile.name})
  pending.set(token, {profile, stamp})
  return token
}

export function cancelSource(token) {
  return pending.delete(token)
}

export async function confirmSource(token, {signal} = {}) {
  const selection = pending.get(token)
  // Consume before any I/O, including a failed or concurrent confirmation.
  if (!pending.delete(token)) throw error('ESTALE', 'Inspect the game again before confirming.')
  const {game, rom} = await readGame(selection.stamp.path, selection.profile, selection.stamp, signal)
  if (game.system !== token.game.system || game.digest !== token.game.digest)
    throw error('EIDENTITY', 'Mismatched game identity.')
  return {...token, rom}
}
