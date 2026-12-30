import fs from 'node:fs'
import {basename, dirname, extname, isAbsolute, join} from 'node:path'
import {registry as defaultRegistry} from '../../systems/registry.mjs'
import {openWindowsFile} from '../../systems/identity.mjs'
import {parseWindowsPath} from './paths.mjs'

const windows = process.platform === 'win32'
const pending = new WeakMap()
const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW
const error = (code, message) => Object.assign(Error(message), {code})
const changed = () => error('ESTALE', 'The file changed. Choose it again.')

function location(path) {
  if (typeof path !== 'string' || !path || !path.isWellFormed() || path.includes('\0'))
    throw error('EINVAL', 'Enter a file path.')
  if (windows) {
    const parsed = parseWindowsPath(path)
    if (parsed.kind !== 'path') throw error('EINVAL', parsed.message)
    return parsed.path[0].toUpperCase() + parsed.path.slice(1)
  }
  // Keep ".." after a directory link for the filesystem to interpret.
  if (isAbsolute(path)) return path
  const cwd = process.cwd()
  return cwd === '/' ? cwd + path : cwd + '/' + path
}

function matches(info, stamp) {
  return info && (windows ? info.path === stamp?.path : info.isFile()) &&
    info.dev === stamp.dev && info.ino === stamp.ino &&
    info.size === stamp.size && info.mtimeNs === stamp.mtimeNs && info.ctimeNs === stamp.ctimeNs
}

function windowsSource(path, verifying) {
  try { return openWindowsFile(path, 'source') }
  catch (cause) {
    if (verifying) throw changed()
    throw cause
  }
}

function lookup(path, verifying = false) {
  if (windows) {
    const file = windowsSource(path, verifying)
    try { return file.info }
    finally { file.close() }
  }
  try { return fs.lstatSync(path, {bigint: true}) }
  catch (cause) {
    if (verifying && cause.code === 'ELOOP') throw changed()
    if (!['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes(cause.code)) throw cause
  }
}

function initialStat(path) {
  const before = lookup(path)
  if (windows) return before
  if (!before) throw error('ENOENT', 'Path not found.')
  if (before.isSymbolicLink()) throw error('ELOOP', 'Choose the original file instead of a link.')
  if (!before.isFile()) throw error('EINVAL', 'Choose a regular file.')
  return before
}

// Let the filesystem interpret ".." after directory links before the probe
// normalizes the path. Leave the final component for the no-follow open.
export function probePath(path) {
  if (windows || !path.split('/').includes('..')) return path
  return join(fs.realpathSync.native(dirname(path)),basename(path))
}

// Confirmation verifies the selected bytes. Recheck the path once more
// after staging, just before the irreversible publication decision.
export function sourceGuard(path) {
  if (windows) path = location(path)
  const stamp = initialStat(path)
  if (windows) path = stamp.path
  return () => {
    if (!matches(lookup(path, true), stamp)) throw changed()
  }
}

function sourceStamp(path, before, expected) {
  if (expected !== undefined && !matches(before, expected)) throw changed()
  const {dev, ino, size, mtimeNs, ctimeNs} = before
  if (size < 0n || size > Number.MAX_SAFE_INTEGER) throw error('EFBIG', 'The file is too large.')
  return Object.freeze({path, dev, ino, size, mtimeNs, ctimeNs})
}

async function inspectFile(path, expected, limit, visit, signal) {
  signal?.throwIfAborted()
  if (typeof visit !== 'function') throw TypeError('Expected a source visitor.')
  if (windows) {
    const file = windowsSource(path, expected !== undefined)
    try {
      return await visitFile(sourceStamp(file.info.path, file.info, expected), file, limit, visit, signal)
    } finally { file.close() }
  }
  if (expected !== undefined && expected?.path !== path) throw changed()
  const before = expected === undefined ? initialStat(path) : lookup(path, true)
  const stamp = sourceStamp(path, before, expected)
  let fd
  try { fd = fs.openSync(path, flags) }
  catch (cause) {
    if (['ELOOP','ENOENT','ENOTDIR'].includes(cause.code) || !matches(lookup(path, true), stamp)) throw changed()
    throw cause
  }
  try { return await visitFile(stamp, fd, limit, visit, signal) }
  finally { fs.closeSync(fd) }
}

async function visitFile(stamp, fd, limit, visit, signal) {
  const {path, size} = stamp
  const length = Number(size)
  function verify() {
    if (fd === undefined) throw error('EBADF', 'Source is closed.')
    signal?.throwIfAborted()
    if (windows) return fd.check()
    if (!matches(fs.fstatSync(fd, {bigint: true}), stamp) || !matches(lookup(path, true), stamp))
      throw changed()
  }
  function read(offset, count) {
    verify()
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(count) ||
        offset < 0 || count < 0 || count > limit || offset > length - count)
      throw RangeError('Invalid source range.')
    const bytes = Buffer.alloc(count)
    if (windows) {
      fd.read(bytes, offset)
      verify()
      return bytes
    }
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
  } finally { fd = undefined }
}

// Archive readers share one descriptor for the visit. Keep its stamp to
// reopen the same selection later. One range fits the largest ZIP end record.
export async function withSource(path, visit, expected, {signal} = {}) {
  return inspectFile(location(path), expected, 128 * 1024, visit, signal)
}

function readMatches(path, profiles, stamp, signal) {
  const maxBytes = Math.max(...profiles.map(profile => profile.maxBytes))
  return inspectFile(path, stamp, maxBytes, source => {
    const sized = profiles.filter(profile => source.size >= profile.minBytes && source.size <= profile.maxBytes)
    if (!sized.length) {
      if (profiles.length === 1) {
        const [profile] = profiles
        throw error('ERANGE', 'Expected a ' + profile.extension + ' file from ' +
          profile.minBytes + ' through ' + profile.maxBytes + ' bytes.')
      }
      throw error('ERANGE', 'Choose a game within the size limit for this console.')
    }
    const rom = source.read(0, source.size)
    const identified = []
    let lastError
    for (const profile of sized) {
      try { identified.push({profile, game: profile.identify(rom)}) }
      catch (cause) { lastError = cause }
    }
    if (!identified.length) throw lastError
    return {stamp: source.stamp, rom, identified}
  }, signal)
}

// The preview itself is the token. Neither a file handle nor the ROM is
// retained while a folder is being inspected or a user is deciding.
export async function inspectSource(input, {system, registry = defaultRegistry, signal, interactive = false} = {}) {
  const path = location(input)
  signal?.throwIfAborted()
  const selected = system === undefined ? undefined : registry.profile(system)
  const matches = registry.candidates(extname(path))
  if (!matches.length) {
    initialStat(path)
    throw error('EUNSUPPORTED', 'Unsupported file type')
  }
  const profiles = selected ? matches.filter(profile => profile === selected) : matches
  if (!profiles.length)
    throw error('EUNSUPPORTED', 'Different console (' + matches.map(profile => profile.name).join(', ') + ')')
  const {stamp, identified} = await readMatches(path, profiles, undefined, signal)
  if (identified.length > 1) {
    if (interactive !== true)
      throw error('EAMBIGUOUS', 'Multiple consoles match this file. Choose a console or open it in an interactive terminal.')
    const choices = identified.map(({profile}) => Object.freeze({system: profile.id, consoleName: profile.name}))
    const token = Object.freeze({kind: 'choose', path:stamp.path, choices: Object.freeze(choices)})
    const games = new Map(identified.map(({profile, game}) => [profile.id, {profile, game}]))
    pending.set(token, {stamp, games})
    return token
  }
  const [{profile, game}] = identified
  const token = Object.freeze({path:stamp.path, game, bytes: Number(stamp.size), consoleName: profile.name})
  pending.set(token, {profile, stamp})
  return token
}

export async function chooseSource(token, system, {signal} = {}) {
  const selection = pending.get(token)
  // Consume before any I/O, including a failed or concurrent selection.
  if (!pending.delete(token) || token?.kind !== 'choose')
    throw error('ESTALE', 'Inspect the game again before confirming.')
  signal?.throwIfAborted()
  const expected = selection.games.get(system)
  if (!expected) throw error('EINVAL', 'Choose a console from the list.')
  const {stamp, identified: [{game}]} = await readMatches(selection.stamp.path, [expected.profile], selection.stamp, signal)
  if (game.system !== expected.game.system || game.digest !== expected.game.digest)
    throw error('EIDENTITY', 'Mismatched game identity.')
  const ready = Object.freeze({path: stamp.path, game, bytes: Number(stamp.size), consoleName: expected.profile.name})
  pending.set(ready, {profile: expected.profile, stamp})
  return ready
}

export function cancelSource(token) {
  return pending.delete(token)
}

export async function confirmSource(token, {signal} = {}) {
  const selection = pending.get(token)
  // Consume before any I/O, including a failed or concurrent confirmation.
  if (!pending.delete(token) || !selection?.profile)
    throw error('ESTALE', 'Inspect the game again before confirming.')
  const {identified: [{game}], rom} = await readMatches(selection.stamp.path, [selection.profile], selection.stamp, signal)
  if (game.system !== token.game.system || game.digest !== token.game.digest)
    throw error('EIDENTITY', 'Mismatched game identity.')
  return {...token, rom}
}
