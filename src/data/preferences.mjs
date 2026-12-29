import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {dirname, join} from 'node:path'
import {readPrivate, renameExclusive, syncDirectory, writeNew} from './files.mjs'
import {checksum} from '../contracts/records.mjs'

const limit = 64 * 1024
function read(path) {
  try {
    const bytes = readPrivate(path, limit)
    const writable = !!(fs.lstatSync(path).mode & 0o200)
    return {path, bytes, writable, hash: checksum(bytes)}
  } catch (error) {
    if (error.code === 'ENOENT') return {path, bytes: null, hash: null, writable: true}
    return {path, hash: 'unreadable', writable: false}
  }
}

function canCreate(dir) {
  try {
    let parent = dirname(dir)
    while (!fs.lstatSync(parent, {throwIfNoEntry: false})) {
      if (parent === dirname(parent)) return false
      parent = dirname(parent)
    }
    if (!fs.lstatSync(parent).isDirectory()) return false
    fs.accessSync(parent, fs.constants.W_OK | fs.constants.X_OK)
    return true
  } catch { return false }
}

export function preferenceFiles(dir, name) {
  const main = read(join(dir, name + '.json'))
  const good = read(join(dir, name + '.last-good.json'))
  const directory = fs.lstatSync(dir, {throwIfNoEntry: false})
  const writable = !directory ? canCreate(dir) : (directory.isDirectory() && directory.uid === process.getuid() &&
    (directory.mode & 0o222) === 0o200)
  return {dir, main, good, writable: writable && main.writable && good.writable,
    stamp: [main.hash, good.hash].join(':')}
}

function unchanged(file) {
  const current = read(file.path)
  if (!current.writable || current.hash !== file.hash)
    throw Object.assign(Error('Settings changed. Reload before saving.'), {code: 'ESTALE'})
}

function verify(path, bytes) {
  if (!readPrivate(path, limit).equals(bytes)) throw Error('Could not verify the settings copy.')
}

function encode(overrides, backup, version) {
  const data = {version, overrides}
  if (backup) data.checksum = checksum(JSON.stringify(overrides))
  const bytes = Buffer.from(JSON.stringify(data, null, 2) + '\n')
  if (bytes.length > limit) throw Error('Settings are too large.')
  return bytes
}

export {encode as encodePreferenceRecord}

function decodeRecord(bytes, backup, versions) {
  if (!bytes) throw Error('No readable settings.')
  const data = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes))
  if (!versions.includes(data?.version) || !Object.hasOwn(data, 'overrides') ||
      Object.keys(data).length !== (backup ? 3 : 2) ||
      (backup && data.checksum !== checksum(JSON.stringify(data.overrides))))
    throw Error('Invalid settings version or checksum.')
  return {version: data.version, overrides: data.overrides}
}

export function decodePreferences(bytes, backup) {
  return decodeRecord(bytes, backup, [1]).overrides
}

// Keep the version until the caller knows whether this is config or a game.
// Verify last-good against the original overrides before any conversion.
export function decodePreferenceRecord(bytes, backup) {
  return decodeRecord(bytes, backup, [1, 2])
}

function replace(file, bytes, check, published) {
  const dir = dirname(file.path)
  const temp = join(dir, '.settings-' + randomUUID())
  try {
    writeNew(temp, bytes)
    verify(temp, bytes)
    const identity = fs.lstatSync(temp, {bigint:true})
    check?.()
    unchanged(file)
    if (file.bytes) fs.renameSync(temp, file.path)
    else {
      try { renameExclusive(temp, file.path) }
      catch (error) { unchanged(file); throw error }
    }
    published?.(identity)
    syncDirectory(dir)
    try { verify(file.path, bytes) }
    catch (error) {
      const after = fs.lstatSync(file.path, {bigint:true, throwIfNoEntry:false})
      if (identity.dev !== after?.dev || identity.ino !== after.ino)
        throw Object.assign(Error('Settings changed.'), {code:'ESTALE'})
      throw error
    }
  } finally {
    try { fs.unlinkSync(temp) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

// Hold settings.lock across the compare-and-replace. A partial pair must
// never be reported as a successful change. Roll back only our own bytes.
export function storePreferences(files, overrides) {
  return storePair(files, overrides, 1)
}

export function storePreferencesV2(files, overrides, check) {
  return storePair(files, overrides, 2, check)
}

function storePair(files, overrides, version, check) {
  if (!files.writable) throw Error('Settings are read-only.')
  const writes = [[files.good, encode(overrides, true, version)], [files.main, encode(overrides, false, version)]]
  const touched = []
  try {
    for (const [file, bytes] of writes) {
      unchanged(file)
      if (file.bytes?.equals(bytes)) continue
      replace(file, bytes, check, identity => touched.push([file, bytes, identity]))
    }
    if (check) {
      check()
      for (const [file, bytes] of writes)
        if (!read(file.path).bytes?.equals(bytes)) throw Object.assign(Error('Settings changed.'), {code:'ESTALE'})
    }
  } catch (error) {
    for (const [file, bytes, identity] of touched.reverse()) {
      const current = read(file.path)
      if (!current.bytes?.equals(bytes)) continue
      const stat = fs.lstatSync(file.path, {bigint:true, throwIfNoEntry:false})
      if (identity.dev !== stat?.dev || identity.ino !== stat.ino) continue
      check?.({rollback:true})
      if (file.bytes) replace(current, file.bytes)
      else { fs.unlinkSync(file.path); syncDirectory(files.dir) }
    }
    throw error
  }
}

export function backupPreferences(files) {
  const destination = join(files.dir, 'settings-backup-' + randomUUID())
  fs.mkdirSync(destination, {mode: 0o700})
  for (const [name, file] of [['settings.json', files.main], ['last-good.json', files.good]]) {
    if (file.bytes === null) continue
    if (!file.bytes) throw Error('Cannot back up unreadable settings.')
    const path = join(destination, name)
    writeNew(path, file.bytes)
    verify(path, file.bytes)
    unchanged(file)
  }
  syncDirectory(destination)
  syncDirectory(files.dir)
  return destination
}
