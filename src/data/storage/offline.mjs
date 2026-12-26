import fs from 'node:fs'
import {basename, dirname, join, resolve} from 'node:path'
import {beginMigration, personalDigest, verifyBarrier} from '../upgrade/legacy.mjs'
import {checkPrivateDirectory, readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {O_NOFOLLOW_ANY} from '../lock.mjs'
import {peekCatalog} from '../library/catalog.mjs'
import {checksum} from '../../contracts/records.mjs'

function verifyStopped(bytes) {
  const pid = Number(bytes.toString())
  if (!Number.isInteger(pid) || pid < 1 || pid > 2147483647 || String(pid) !== bytes.toString())
    throw Error('Unrecognized legacy PID. Inspect the original files.')
  try { process.kill(pid, 0) }
  catch (error) {
    if (error.code === 'ESRCH') return
    throw Error('Cannot verify the previous owner.')
  }
  throw Error('The previous owner may still be running.')
}

// A v1 writer must remove the stale marker before it creates its own.
// Keep its original inode open so even PID reuse or a quick start + exit
// between process scans cannot be mistaken for an uninterrupted copy.
function pinMarker(path) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | O_NOFOLLOW_ANY)
  try {
    const start = fs.fstatSync(fd, {bigint: true})
    if (!start.isFile() || start.nlink !== 1n) throw Error('Invalid offline marker')
    return {
      check() {
        const end = fs.lstatSync(path, {bigint: true, throwIfNoEntry: false})
        if (!end || start.ino !== end.ino || start.dev !== end.dev || start.ctimeNs !== end.ctimeNs)
          throw Error('The old player reclaimed the source. Preserve both copies and retry offline.')
      },
      close() { fs.closeSync(fd) }
    }
  } catch (error) { fs.closeSync(fd); throw error }
}

// Stage one title only. Keep the pointer as evidence for later registration.
// Never activate the old last-game selection just by copying a directory.
function collect(source, digest) {
  source.recheck()
  const read = (name, max) => readPrivate(join(source.dir, name), max)
  const pid = read(digest + '.json.pid', 10)
  verifyStopped(pid)
  const rollback = new Map([['original.pid', pid]])
  const inputs = new Map()
  for (const [name, max] of [[digest + '.json', 8 << 20], [digest + '.srm', 1 << 20],
    ['last.json', 65536]]) {
    if (!fs.lstatSync(join(source.dir, name), {throwIfNoEntry: false})) continue
    const bytes = read(name, max)
    rollback.set(name, bytes)
    if (name !== 'last.json') inputs.set(name, bytes)
  }
  if (!inputs.size) throw Error('No legacy progress to copy')
  source.recheck()
  return {rollback, inputs}
}

function compare(original, copy) {
  if (original.size !== copy.size) throw Error('Legacy file list changed')
  for (const [name, bytes] of original)
    if (!copy.get(name)?.equals(bytes)) throw Error('Legacy progress changed. Preserve both copies.')
}

function verify(dir, files, extra = []) {
  checkPrivateDirectory(dir)
  const names = fs.readdirSync(dir)
  if (names.length !== files.size + extra.length || !extra.every(name => names.includes(name)))
    throw Error('Choose a new offline destination')
  for (const [name, bytes] of files) {
    if (!readPrivate(join(dir, name), bytes.length, {sync: true}).equals(bytes))
      throw Error('Offline copy differs. Preserve both copies.')
  }
  syncDirectory(dir)
}

function copy(dir, files) {
  for (const [name, bytes] of files) writeNew(join(dir, name), bytes)
  syncDirectory(dir)
}

function verifyGameTree(dir, digest) {
  for (const part of ['gba', digest]) {
    checkPrivateDirectory(dir)
    const names = fs.readdirSync(dir)
    if (names.length === 0) return // stopped while creating the tree
    if (names.length !== 1 || names[0] !== part) throw Error('Choose a new offline destination')
    dir = join(dir, part)
  }
  checkPrivateDirectory(dir)
}

// The caller must explicitly select a new destination. Only a byte-identical,
// previously published staging result can be reused after interruption.
export function stageOffline(game, root, destination) {
  const digest = personalDigest(game)
  if (!fs.lstatSync(root).isDirectory()) throw Error('Expected a legacy data folder')
  const parent = fs.realpathSync(dirname(resolve(destination)))
  const target = join(parent, basename(resolve(destination)))
  const origin = fs.realpathSync(root)
  if (!basename(resolve(destination)) || target === origin || target.startsWith(origin + '/') ||
      origin.startsWith(target + '/')) throw Error('Choose a separate destination')
  const source = beginMigration(root)
  let marker
  try {
    marker = pinMarker(join(source.dir, digest + '.json.pid'))
    const {inputs, rollback} = collect(source, digest)
    const check = dir => {
      verifyBarrier(dir, game)
      const lock = readPrivate(join(dir, 'migration.lock'), 12).toString()
      if (!/^[1-9]\d{0,9}\n$/.test(lock)) throw Error('Unrecognized destination lock')
      verify(join(dir, 'rollback'), rollback)
      const extra = ['rollback', 'migration.lock', digest + '.json.pid']
      if (dir === target && fs.lstatSync(join(dir, 'catalog.lock'), {throwIfNoEntry: false})) {
        readPrivate(join(dir, 'catalog.lock'), 1)
        extra.push('catalog.lock')
        const catalog = peekCatalog(dir)
        if (catalog.revision) {
          const [row] = catalog.entries
          const hash = ext => inputs.has(digest + ext) ? checksum(inputs.get(digest + ext)) : null
          if (catalog.entries.length !== 1 || row.game.digest !== digest ||
              row.legacy?.checkpoint !== hash('.json') || row.legacy?.battery !== hash('.srm'))
            throw Error('Choose a new offline destination')
          extra.push('library.json', 'library.backup.json')
        }
      }
      // A completed staging step can already have a partially converted
      // game on retry. Recheck the source and every staged input without
      // copying anything over the destination or following derived links.
      if (dir === target && fs.lstatSync(join(dir, 'games'), {throwIfNoEntry: false})) {
        verifyGameTree(join(dir, 'games'), digest)
        extra.push('games')
        if (fs.lstatSync(join(dir, 'settings.lock'), {throwIfNoEntry: false})) {
          readPrivate(join(dir, 'settings.lock'), 12)
          extra.push('settings.lock')
        }
      }
      verify(dir, inputs, extra)
      compare(rollback, collect(source, digest).rollback)
      marker.check()
    }
    if (!fs.lstatSync(target, {throwIfNoEntry: false})) {
      const temp = fs.mkdtempSync(join(parent, '.tames-offline-'))
      try {
        const writer = beginMigration(temp)
        try {
          writer.fence(game)
          const backup = join(temp, 'rollback')
          fs.mkdirSync(backup, {mode: 0o700})
          copy(backup, rollback)
          verify(backup, rollback)
          copy(temp, inputs)
          check(temp)
          writer.recheck()
        } finally { writer.close() }
        marker.check()
        renameExclusive(temp, target)
      } catch (error) {
        fs.rmSync(temp, {force: true, recursive: true})
        throw error
      }
    }
    syncDirectory(parent)
    checkPrivateDirectory(target)
    check(target)
    const reader = beginMigration(target)
    try {
      reader.fence(game)
      check(target)
      reader.recheck()
    } finally { reader.close() }
    marker.check()
    return target
  } finally {
    try { marker?.close() }
    finally { source.close() }
  }
}
