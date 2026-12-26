import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {dirname, isAbsolute, join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {lockCatalog} from '../storage/lock.mjs'
import {home} from '../session.mjs'
import {readPrivate, renameExclusive, syncDirectory, writeNew} from '../storage/files.mjs'
import {checkGame, checksum} from '../storage/schema.mjs'

const limit = 16 << 20
const primary = 'library.json', mirror = 'library.backup.json', pending = 'catalog.pending.json'
export const gameKey = game => game.system + '/' + game.digest
export function libraryEntry(game, path, revision) {
  checkGame(game)
  return {game: {...game}, path, title: null, favorite: false, hidden: false,
    visibility: revision, activity: null}
}

function empty() {
  return {version: 1, revision: 0, parent: null, nextOrder: 1, cleared: 0, target: null,
    entries: [], views: {}}
}

function requireValid(ok) {
  if (!ok) throw Object.assign(Error('Library needs repair. Keep both copies.'), {code: 'ECATALOG'})
}
const integer = n => Number.isSafeInteger(n) && n >= 0
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const fields = (item, names) => item && Object.getPrototypeOf(item) === Object.prototype &&
  Object.keys(item).length === names.length && names.every(name => Object.hasOwn(item, name))
const text = (value, max) => typeof value === 'string' && value.length && value.isWellFormed() &&
  Buffer.byteLength(value) <= max && !value.includes('\0')

function validate(record) {
  const keys = Object.keys(empty())
  if (record && Object.hasOwn(record, 'legacyPointer')) {
    keys.push('legacyPointer')
    const pointer = record.legacyPointer
    const names = ['hash', 'disposition']
    if (pointer && Object.hasOwn(pointer, 'demoDigest')) {
      names.push('demoDigest')
      requireValid(pointer.disposition === 'demo' && digest(pointer.demoDigest))
    }
    requireValid(fields(pointer, names) && digest(pointer.hash) &&
      ['resumed', 'demo', 'superseded'].includes(pointer.disposition))
  }
  requireValid(fields(record, keys) && record.version === 1 &&
    integer(record.revision) && record.revision > 0 &&
    (record.revision === 1 ? record.parent === null :
      typeof record.parent === 'string' && /^[0-9a-f]{64}$/.test(record.parent)) &&
    integer(record.nextOrder) && integer(record.cleared) && record.nextOrder > record.cleared &&
    Array.isArray(record.entries) && record.entries.length <= 50000)
  const seen = new Map()
  for (const entry of record.entries) {
    const names = ['game', 'path', 'title', 'favorite', 'hidden', 'visibility', 'activity']
    if (entry && Object.hasOwn(entry, 'legacy')) {
      names.push('legacy')
      const item = entry.legacy
      requireValid(fields(item, ['checkpoint', 'battery', 'status', 'revision']) &&
        (digest(item.checkpoint) || item.checkpoint === null) &&
        (digest(item.battery) || item.battery === null) && (item.checkpoint || item.battery) &&
        entry.game?.system === 'gba' && integer(item.revision) &&
        (item.status === 'locate' ? item.revision === 0 :
          item.status === 'registered' && item.revision > 0 && item.checkpoint !== null))
    }
    requireValid(fields(entry, names))
    checkGame(entry.game)
    const key = gameKey(entry.game)
    const path = entry.path === null ? entry.legacy?.status === 'locate' :
      text(entry.path, 16384) && isAbsolute(entry.path)
    requireValid(!seen.has(key) && path &&
      (entry.title === null || text(entry.title, 512)) &&
      typeof entry.hidden === 'boolean' && typeof entry.favorite === 'boolean' &&
      integer(entry.visibility) && entry.visibility > 0 && entry.visibility <= record.revision)
    if (entry.activity !== null) {
      const {order, playedAt} = entry.activity
      requireValid(fields(entry.activity, ['order', 'playedAt']) && integer(order) &&
        order > 0 && order < record.nextOrder && integer(playedAt) && playedAt <= 8640000000000000)
    }
    seen.set(key, entry)
  }
  if (record.target !== null) {
    const {key, order} = record.target
    const entry = seen.get(key)
    requireValid(fields(record.target, ['key', 'order']) && entry && !entry.hidden &&
      integer(order) && order > record.cleared && entry.activity?.order === order)
  }
  requireValid(record.views && Object.getPrototypeOf(record.views) === Object.prototype)
  for (const [name, view] of Object.entries(record.views)) {
    requireValid(['library', 'favorites', 'recent', 'alphabetical'].includes(name) &&
      fields(view, ['selected', 'scroll']) && (view.selected === null || seen.has(view.selected)) &&
      integer(view.scroll) && view.scroll <= 50000)
  }
}

function bytesFor(record) {
  validate(record)
  const bytes = Buffer.from(JSON.stringify({record, checksum: checksum(JSON.stringify(record))}))
  requireValid(bytes.length <= limit)
  return bytes
}

function inspect(dir, name) {
  let bytes
  try {
    bytes = readPrivate(join(dir, name), limit)
    const {record} = JSON.parse(bytes.toString('utf8'))
    requireValid(bytesFor(record).equals(bytes))
    return {name, status: 'valid', bytes, record}
  } catch (error) {
    return {name, status: error.code === 'ENOENT' ? 'missing' : 'damaged', bytes}
  }
}

// Only the three bounded catalog records are read while holding this
// lock. Retry contention outside the critical section, including between
// separate terminal processes. A busy game never blocks this lock.
async function locked(root, action) {
  const until = performance.now() + 5000
  let lock
  while (!lock) {
    try { lock = lockCatalog(root) }
    catch (error) {
      if (error.code !== 'EBUSY' || performance.now() >= until) throw error
      await delay(10)
    }
  }
  try { return action(lock) } finally { lock.close() }
}

function same(copy, bytes) {
  return copy.status === 'valid' && copy.bytes.equals(bytes)
}

function install(lock, name, bytes, old) {
  const temp = join(lock.dir, '.catalog-' + randomUUID())
  const dest = join(lock.dir, name)
  let moved = false
  try {
    writeNew(temp, bytes)
    requireValid(readPrivate(temp, limit).equals(bytes))
    lock.assertHeld()
    if (old) {
      requireValid(same(inspect(lock.dir, name), old))
      fs.renameSync(temp, dest)
    } else renameExclusive(temp, dest)
    moved = true
  } finally {
    if (!moved) {
      try { fs.unlinkSync(temp) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  }
}

function complete(lock, candidate, repairing = false) {
  const {dir} = lock
  const {bytes, record} = candidate
  requireValid(same(inspect(dir, pending), bytes))
  // A pending operation alone cannot authorize overwriting a conflicting
  // pair. Check both parents before even marking a new library initialized.
  const copies = [inspect(dir, primary), inspect(dir, mirror)]
  for (const copy of copies) {
    if (same(copy, bytes)) continue
    requireValid(copy.status === 'missing' ? repairing || record.revision === 1 :
      copy.status === 'valid' && copy.record.revision + 1 === record.revision &&
      checksum(copy.bytes) === record.parent)
  }
  syncDirectory(dir)
  lock.initialize()
  if (record.revision === 1) syncDirectory(dirname(dir))
  for (const copy of copies) {
    if (!same(copy, bytes)) install(lock, copy.name, bytes, copy.bytes)
    // A visible rename from a killed writer still needs this barrier.
    syncDirectory(dir)
  }
  lock.assertHeld()
  requireValid([primary, mirror, pending].every(name => same(inspect(dir, name), bytes)))
  fs.unlinkSync(join(dir, pending))
  syncDirectory(dir)
  return candidate
}

function current(lock) {
  fs.accessSync(lock.dir, fs.constants.W_OK)
  const pendingCopy = inspect(lock.dir, pending)
  if (pendingCopy.status === 'valid') return complete(lock, pendingCopy)
  requireValid(pendingCopy.status === 'missing')
  const a = inspect(lock.dir, primary), b = inspect(lock.dir, mirror)
  if (!lock.initialized() && a.status === 'missing' && b.status === 'missing')
    return {record: empty(), bytes: null}
  requireValid(a.status === 'valid' && same(b, a.bytes))
  return a
}

export function readCatalog(root) {
  return locked(root, lock => current(lock).record)
}

// list and ID resolution must never create a root or replay a pending
// change. Read a matching pair and reject a concurrent transition.
export function peekCatalog(root = home) {
  const stat = fs.lstatSync(root, {throwIfNoEntry: false})
  if (!stat) return empty()
  requireValid(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o022))
  const dir = fs.realpathSync(root)
  requireValid(inspect(dir, pending).status === 'missing')
  const a = inspect(dir, primary), b = inspect(dir, mirror)
  const marker = fs.lstatSync(join(dir, 'catalog.lock'), {throwIfNoEntry: false})
  requireValid(inspect(dir, pending).status === 'missing')
  if (a.status === 'missing' && b.status === 'missing' && !marker?.size) return empty()
  requireValid(marker?.isFile() && marker.size && marker.nlink === 1 && marker.uid === process.getuid() &&
    a.status === 'valid' && same(b, a.bytes))
  return a.record
}

// Edits are synchronous in-memory merges against the latest revision.
// Stage paths, file contents and game-lock work before entering this call.
export function updateCatalog(root, edit, {expectedRevision} = {}) {
  return locked(root, lock => {
    const base = current(lock)
    const {revision} = base.record
    if (expectedRevision !== undefined && expectedRevision !== revision)
      throw Object.assign(Error('Library changed. Refresh the selection.'), {code: 'ESTALE'})
    const next = structuredClone(base.record)
    const result = edit(next)
    if (result === false) return base.record
    if (result !== undefined) throw TypeError('Expected a synchronous library edit.')
    next.revision = revision + 1
    next.parent = base.bytes ? checksum(base.bytes) : null
    const bytes = bytesFor(next)
    install(lock, pending, bytes, null)
    return complete(lock, {bytes, record: next}).record
  })
}

// Explicit repair only. Never promote a lone primary or guess between
// two conflicting revisions. Preserve damaged bytes before replacement.
export function repairCatalog(root) {
  return locked(root, lock => {
    const {dir} = lock
    const p = inspect(dir, pending)
    const copies = [inspect(dir, primary), inspect(dir, mirror)]
    if (p.status === 'missing' && copies[0].status === 'valid' && same(copies[1], copies[0].bytes))
      return copies[0].record
    requireValid(p.status !== 'damaged')
    const candidate = p.status === 'valid' ? p : copies[1]
    requireValid(candidate.status === 'valid')
    const {record, bytes} = candidate
    for (const copy of copies) {
      if (copy.status === 'valid' && !same(copy, bytes))
        requireValid(p.status === 'valid' && copy.record.revision + 1 === record.revision &&
          checksum(copy.bytes) === record.parent)
      if (copy.status === 'damaged') requireValid(copy.bytes)
    }
    if (p.status === 'missing') install(lock, pending, bytes, null)
    syncDirectory(dir)
    for (const copy of copies) {
      if (copy.status !== 'damaged') continue
      const source = join(dir, copy.name)
      requireValid(readPrivate(source, limit).equals(copy.bytes))
      lock.assertHeld()
      renameExclusive(source, join(dir, copy.name + '.damaged-' + randomUUID()))
      syncDirectory(dir)
    }
    return complete(lock, candidate, true).record
  })
}

// This is a disposable projection. Even a stale writer must not leak a
// hidden row or change the authoritative target. No game reads here.
export function writeRecents(root, revision, rows) {
  return locked(root, lock => {
    const catalog = current(lock).record
    if (catalog.revision !== revision) throw Object.assign(Error('Library changed.'), {code: 'ESTALE'})
    const visible = new Map(catalog.entries.filter(row => !row.hidden).map(row => [gameKey(row.game), row]))
    const items = rows.map(({key, order}) => {
      const row = visible.get(key)
      requireValid(row && order > 0 && row.activity?.order === order)
      return {key, order}
    })
    const data = {version: 1, revision, items}
    const bytes = Buffer.from(JSON.stringify({data, checksum: checksum(JSON.stringify(data))}))
    requireValid(bytes.length <= limit)
    const temp = join(lock.dir, '.recents-' + randomUUID())
    try {
      writeNew(temp, bytes)
      const destination = join(lock.dir, 'recents.json')
      const existing = fs.lstatSync(destination, {throwIfNoEntry: false})
      if (existing) requireValid(existing.isFile() && existing.nlink === 1 && existing.uid === process.getuid())
      lock.assertHeld()
      fs.renameSync(temp, destination)
      syncDirectory(lock.dir)
    } finally {
      try { fs.unlinkSync(temp) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    return data
  })
}
