import fs from 'node:fs'
import {basename, dirname, join, resolve} from 'node:path'
import {beginMigration, personalDigest, verifyBarrier} from '../upgrade/legacy.mjs'
import {checkPrivateDirectory, readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {gbaSave} from '../../contracts/records.mjs'
import {O_NOFOLLOW_ANY} from '../lock.mjs'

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

export function staleSession(root, game) {
  const file = join(fs.realpathSync(root), personalDigest(game)+'.json.pid')
  const marker = fs.lstatSync(file,{throwIfNoEntry:false})
  if (!marker || marker.isDirectory()) return false
  verifyStopped(readPrivate(file,10))
  return true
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
  for (const [name, max] of [[digest + '.json', 8 << 20], [digest + '.srm', gbaSave.maxima.battery],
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
export function stageOffline(game, root, destination, catalogFiles) {
  const copy = pinOffline(game,root,destination,catalogFiles)
  try { return copy.target } finally { copy.close() }
}

// Keep the old PID inode pinned across asynchronous preparation and trial.
export function pinOffline(game, root, destination, catalogFiles, candidate = false) {
  const digest = personalDigest(game)
  if (!fs.lstatSync(root).isDirectory()) throw Error('Expected a legacy data folder')
  const parent = fs.realpathSync(dirname(resolve(destination)))
  const target = join(parent, basename(resolve(destination)))
  const origin = fs.realpathSync(root)
  if (!basename(resolve(destination)) || target === origin || target.startsWith(origin + '/') ||
      origin.startsWith(target + '/')) throw Error('Choose a separate destination')
  const source = beginMigration(root)
  let marker
  function close() {
    try { marker?.close() }
    finally { source.close() }
  }
  try {
    marker = pinMarker(join(source.dir, digest + '.json.pid'))
    const {inputs, rollback} = collect(source, digest)
    const recheck = () => {
      compare(rollback, collect(source,digest).rollback)
      marker.check()
    }
    const check = dir => {
      verifyBarrier(dir, game)
      const lock = readPrivate(join(dir, 'migration.lock'), 12).toString()
      if (!/^[1-9]\d{0,9}\n$/.test(lock)) throw Error('Unrecognized destination lock')
      verify(join(dir, 'rollback'), rollback)
      const extra = ['rollback', 'migration.lock', digest + '.json.pid']
      if (dir === target) {
        extra.push(...catalogFiles(dir, digest, inputs))
        // Preparation can stop after taking the first lock, before intent.
        if (candidate && present('upgrade.lock')) {
          readPrivate(join(dir,'upgrade.lock'),0)
          extra.push('upgrade.lock')
          if (present('roms')) {
            verify(join(dir,'roms'),new Map(),['gba'])
            verify(join(dir,'roms/gba'),new Map())
            extra.push('roms')
          }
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
      recheck()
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
    const start = fs.lstatSync(target,{bigint:true})
    const present = name => !!fs.lstatSync(join(target,name),{throwIfNoEntry:false})
    function confirm() {
      const end = fs.lstatSync(target,{bigint:true})
      if (end.dev !== start.dev || end.ino !== start.ino) throw Error('Offline destination changed.')
      verifyBarrier(target,game)
      for (const [name,bytes] of inputs)
        if (!readPrivate(join(target,name),bytes.length).equals(bytes)) throw Error('Offline input changed.')
      for (const ext of ['.json','.srm'])
        if (present(digest+ext) !== inputs.has(digest+ext)) throw Error('Offline inputs changed.')
      if (present('games')) verifyGameTree(join(target,'games'),digest)
      recheck()
    }
    function verifyPrepared(hasSnapshot) {
      confirm()
      verify(join(target,'rollback'),rollback,hasSnapshot ? ['v1'] : [])
      verify(target,inputs,['rollback',digest+'.json.pid','format.json','upgrade.lock','migration.lock',
        'settings.lock','catalog.lock','games','roms','library.json','library.backup.json',
        ...(present('catalog.pending.json') ? ['catalog.pending.json'] : [])])
      verify(join(target,'roms'),new Map(),['gba'])
      verify(join(target,'roms/gba'),new Map())
    }
    const pinned = {target,verifyPrepared,close}
    if (candidate && ['format.json','upgrade.json','.upgrade-next'].some(present)) {
      confirm()
      // Replay is responsible for validating a pending rollback/v1 tree.
      // Never accept changes to the flat source or its original PID.
      for (const [name,bytes] of rollback)
        if (!readPrivate(join(target,'rollback',name),bytes.length).equals(bytes))
          throw Error('Offline copy differs. Preserve both copies.')
      return pinned
    }
    check(target)
    const reader = beginMigration(target,{inspect:true})
    try {
      check(target)
      reader.recheck()
    } finally { reader.close() }
    marker.check()
    return pinned
  } catch (error) {
    close()
    throw error
  }
}
