import fs from 'node:fs'
import {dirname, join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {checksum} from '../../contracts/records.mjs'
import {openPrivate, readPrivate, readWindowsRecord, syncDirectory} from '../files.mjs'
import {checkExclusion} from '../lock.mjs'
import {assertPreparing, inventoryTree} from './inventory.mjs'
import {advanceIntent} from './journal.mjs'
import {requireOlderPlayersStopped} from './legacy.mjs'

const paths = ['games','games/gba','roms','roms/gba']
const parents = ['games/gba','roms/gba']
const locks = ['migration','settings','catalog']
const ignore = new Set(['upgrade.json'])
const openDirectory = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY

const windowsLocks = ['upgrade.lock',...locks.map(name => name+'.lock')]

// Only catalog.lock changes during preparation. Bind the permanent marker
// to the directory and all four file IDs, independent of that one byte.
export function windowsGuards(dir, {info,names}) {
  const ids = {}
  let initialized = false
  for (const name of windowsLocks) {
    if (!names.has(name)) throw Error('Missing Windows writer guard.')
    const catalog = name === 'catalog.lock'
    const {info:file,bytes} = readWindowsRecord(join(dir,name),catalog ? 1 : 0)
    if (file.dev !== info.dev || file.owner !== info.owner || bytes.length && bytes.toString() !== '1')
      throw Error('Invalid Windows writer guard.')
    ids[name] = file.ino
    if (catalog) initialized = bytes.length === 1
  }
  const body = {platform:'win32',version:3,path:info.path,owner:info.owner,
    volume:String(info.dev),fileId:info.ino,guards:ids}
  return {body,initialized}
}

function identity(stat, entry) {
  if (!entry || stat.dev.toString() !== entry.dev || stat.ino.toString() !== entry.ino ||
      stat.uid !== BigInt(process.getuid()) || stat.isDirectory() !== entry.dir ||
      !entry.dir && (!stat.isFile() || stat.nlink !== 1n)) throw Error('Writer guard changed.')
  return Number(stat.mode & 0o7777n)
}

function protect(fd, path, entry, mode) {
  const check = () => {
    const current = identity(fs.fstatSync(fd,{bigint:true}),entry)
    if (current !== identity(fs.lstatSync(path,{bigint:true}),entry))
      throw Error('Writer guard path changed.')
    return current
  }
  const current = check()
  if (current !== mode) {
    if (current !== entry.mode) throw Error('Unexpected guard permissions.')
    fs.fchmodSync(fd,mode)
  }
  fs.fsyncSync(fd)
  if (check() !== mode) throw Error('Guard permissions did not persist.')
  try { fs.accessSync(path,fs.constants.W_OK) }
  catch (error) { if (error.code === 'EACCES') return; throw error }
  throw Error('Old players could still write here.')
}

// Record new directory identities while they are still writable. No old
// file may disappear or change as a consequence of setting up the parents.
function prepareParents(context) {
  const {lease,intent} = context
  const known = new Map(intent.entries.map(item => [item.name,item]))
  const added = new Set()
  for (const name of paths) {
    const path = join(lease.dir,name)
    const prior = known.get(name)
    if (prior) {
      if (!prior.dir || identity(fs.lstatSync(path,{bigint:true}),prior) !== 0o700)
        throw Error('Unexpected storage parent.')
    } else {
      const found = fs.lstatSync(path,{throwIfNoEntry:false})
      if (!found) fs.mkdirSync(path,{mode:0o700})
      else if (!found.isDirectory() || found.uid !== process.getuid() || (found.mode & 0o7777) !== 0o700)
        throw Error('Unsafe partial storage parent.')
      syncDirectory(path)
      syncDirectory(dirname(path))
      added.add(name)
    }
  }
  const entries = inventoryTree(lease.dir,ignore)
  const created = entries.filter(item => added.has(item.name))
  if (created.length !== added.size || created.some(item => !item.dir || item.mode !== 0o700) ||
      !isDeepStrictEqual(entries.filter(item => !added.has(item.name)),intent.entries))
    throw Error('Storage changed before protection.')
  advanceIntent(context,{phase:'guarding',entries,created:[...intent.created,...added]})
}

export function protectedEntries(intent) {
  if (intent.version === 2 && intent.snapshot) return intent.entries
  return intent.entries.map(item => {
    if (parents.includes(item.name)) return {...item,mode:0o500}
    if (item.name === 'catalog.lock')
      return {...item,mode:0o400,size:1,hash:checksum(Buffer.from('1'))}
    if (item.name === 'migration.lock' || item.name === 'settings.lock') return {...item,mode:0o400}
    return item
  })
}

export function verifyGuards({lease,intent,guards,sessions}) {
  assertPreparing(lease)
  for (const lock of sessions.values()) lock.assertHeld()
  for (const name of locks) {
    const lock = guards[name]
    lock.assertHeld()
    const stat = fs.fstatSync(lock.descriptor(),{bigint:true})
    if (identity(stat,intent.entries.find(item => item.name === name+'.lock')) !== 0o400)
      throw Error('Writer guard is writable.')
    checkExclusion(lease,name)
  }
  if (readPrivate(join(lease.dir,'catalog.lock'),1).toString() !== '1') throw Error('Invalid catalog marker.')
  for (const name of parents) {
    const stat = fs.lstatSync(join(lease.dir,name),{bigint:true})
    if (identity(stat,intent.entries.find(item => item.name === name)) !== (intent.version === 2 && intent.snapshot ? 0o700 : 0o500))
      throw Error('Storage parent permissions changed.')
  }
  requireOlderPlayersStopped()
}

export function guardWriters(context) {
  const {lease,guards} = context
  assertPreparing(lease)
  if (process.geteuid() === 0) throw Error('Prepare storage without elevated privileges.')
  if (context.intent.phase === 'setup') prepareParents(context)
  const {intent} = context
  if (intent.phase !== 'guarding') throw Error('Expected a recorded guard operation.')
  for (const name of parents) {
    const path = join(lease.dir,name)
    const fd = openPrivate(path,openDirectory)
    try { protect(fd,path,intent.entries.find(item => item.name === name),0o500) }
    finally { fs.closeSync(fd) }
  }
  for (const name of locks) {
    const lock = guards[name]
    const file = name+'.lock'
    const entry = intent.entries.find(item => item.name === file)
    const fd = lock.descriptor()
    identity(fs.fstatSync(fd,{bigint:true}),entry)
    if (name === 'catalog' && !lock.initialized()) {
      if (entry.size !== 0 || intent.locks[file] === 'initialized') throw Error('Lost catalog marker.')
      lock.initialize()
    }
    protect(fd,join(lease.dir,file),entry,0o400)
  }
  syncDirectory(lease.dir)
  verifyGuards(context)
  if (!isDeepStrictEqual(inventoryTree(lease.dir,ignore),protectedEntries(intent)))
    throw Error('Storage changed during protection.')
  advanceIntent(context,{phase:'guarded'})
  return context
}
