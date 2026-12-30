import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {dirname, join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {checkPrivateDirectory, createPrivateDirectory, publishWindowsFile, readPrivate,
  readWindowsRecord, renameExclusive, syncDirectory, writeNew} from './files.mjs'
import {openWindowsFile} from '../systems/identity.mjs'
import {checksum} from '../contracts/records.mjs'

const limit = 64 * 1024
const windows = process.platform === 'win32'
function read(path) {
  try {
    if (windows) {
      const {info,bytes} = readWindowsRecord(path,limit)
      const hash = checksum([info.owner,info.dev,info.ino,info.ctimeNs,info.mtimeNs,checksum(bytes)].join(':'))
      return {path,info,bytes,hash,writable:true}
    }
    const bytes = readPrivate(path, limit)
    const writable = !!(fs.lstatSync(path).mode & 0o200)
    return {path, bytes, writable, hash: checksum(bytes)}
  } catch (error) {
    if (windows && ['EBUSY','ESTALE'].includes(error.code)) throw error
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

function writableDirectory(dir) {
  if (windows) {
    try { checkPrivateDirectory(dir) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    return true
  }
  const directory = fs.lstatSync(dir, {throwIfNoEntry: false})
  return !directory ? canCreate(dir) : (directory.isDirectory() && directory.uid === process.getuid() &&
    (directory.mode & 0o222) === 0o200)
}

export function preferenceFiles(dir, name, guard) {
  let reader
  try {
    const main = read(join(dir, name + '.json'))
    const good = read(join(dir, name + '.last-good.json'))
    const writable = writableDirectory(dir)
    if (windows) {
      // A paused writer can leave two individually stable generations.
      // Take the shared byte for confirmation unless we own the writer.
      if (guard) guard.assertHeld()
      else {
        const root = name === 'config' ? dir : dirname(dirname(dirname(dir)))
        try { reader = openWindowsFile(join(root,'settings.lock'),'shared') }
        catch (error) {
          if (error.code !== 'ENOENT' || main.bytes !== null || good.bytes !== null) throw error
        }
      }
      if (!isDeepStrictEqual(read(main.path),main) || !isDeepStrictEqual(read(good.path),good))
        throw Object.assign(Error('Settings changed. Try again.'),{code:'EBUSY'})
      reader?.check()
    }
    return {dir, main, good, writable: writable && main.writable && good.writable,
      stamp: [main.hash, good.hash].join(':')}
  } catch (error) {
    if (windows && error.code === 'ESTALE') error.code = 'EBUSY'
    throw error
  } finally { reader?.close() }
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

function replace(file, bytes, check, published, guard) {
  const dir = dirname(file.path)
  const temp = join(dir, '.settings-' + randomUUID())
  if (windows) {
    writeNew(temp,bytes)
    const stage = readWindowsRecord(temp,limit)
    try {
      check()
      publishWindowsFile(guard,temp,file.path,bytes,file.bytes ? file : null)
    } catch (error) {
      if (isDeepStrictEqual(stage.info,read(temp).info)) {
        guard.assertHeld()
        fs.unlinkSync(temp)
      }
      throw error
    }
    const {info,bytes:installed} = readWindowsRecord(file.path,limit)
    if (info.dev !== stage.info.dev || info.ino !== stage.info.ino || !installed.equals(bytes))
      throw Object.assign(Error('Settings changed.'),{code:'ESTALE'})
    published?.(info)
    return
  }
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

export function storePreferencesV2(files, overrides, check, guard) {
  return storePair(files, overrides, 2, check, guard)
}

function storePair(files, overrides, version, check, guard) {
  if (windows) {
    if (!guard || !check) throw Error('An admitted settings writer is required.')
    guard.assertHeld()
    unchanged(files.main)
  }
  if (!files.writable) throw Error('Settings are read-only.')
  const writes = [[files.good, encode(overrides, true, version)], [files.main, encode(overrides, false, version)]]
  const touched = []
  try {
    for (const [file, bytes] of writes) {
      unchanged(file)
      if (file.bytes?.equals(bytes)) continue
      replace(file, bytes, check, identity => touched.push([file, bytes, identity]), guard)
    }
    if (check) {
      check()
      for (const [file, bytes] of writes) {
        const current = read(file.path)
        const expected = touched.find(([prior]) => prior === file)?.[2] ?? file.info
        if (!current.bytes?.equals(bytes) || windows && !isDeepStrictEqual(current.info,expected))
          throw Object.assign(Error('Settings changed.'), {code:'ESTALE'})
      }
    }
  } catch (error) {
    for (const [file, bytes, identity] of touched.reverse()) {
      const current = read(file.path)
      if (!current.bytes?.equals(bytes)) continue
      if (windows) {
        if (!isDeepStrictEqual(identity,current.info)) continue
      } else {
        const stat = fs.lstatSync(file.path, {bigint:true, throwIfNoEntry:false})
        if (identity.dev !== stat?.dev || identity.ino !== stat.ino) continue
      }
      const rollback = () => check?.({rollback:true})
      rollback()
      if (file.bytes) replace(current, file.bytes, windows ? rollback : undefined, undefined, guard)
      else {
        if (windows) unchanged(current)
        fs.unlinkSync(file.path)
        if (!windows) syncDirectory(files.dir)
      }
    }
    throw error
  }
}

export function backupPreferences(files) {
  const destination = join(files.dir, 'settings-backup-' + randomUUID())
  createPrivateDirectory(destination)
  for (const [name, file] of [['settings.json', files.main], ['last-good.json', files.good]]) {
    if (file.bytes === null) continue
    if (!file.bytes) throw Error('Cannot back up unreadable settings.')
    const path = join(destination, name)
    writeNew(path, file.bytes)
    verify(path, file.bytes)
    unchanged(file)
  }
  if (!windows) {
    syncDirectory(destination)
    syncDirectory(files.dir)
  }
  return destination
}
