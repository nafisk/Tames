import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {dirname, join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {probeImport} from '../../systems/adapter.mjs'
import {v2Registry} from '../../systems/registry.mjs'
import {checksum} from '../../contracts/records.mjs'
import {openPrivate, finishStaged, readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {freshRoot, home, windowsRoot} from '../root.mjs'
import {lockGame, lockGuard} from '../lock.mjs'
import {inspectIndexes, ownedIndexesV2} from '../storage/index.mjs'
import {reconcileImport} from '../library/import-replay.mjs'
import {gameKey, pendingImport} from '../library/catalog.mjs'
import {beginUpgrade, publishConversion} from './convert.mjs'
import {guardWriters, protectedEntries, verifyGuards, windowsGuards} from './guards.mjs'
import {assertPreparing, inventoryTree} from './inventory.mjs'
import {advanceIntent, prepareWindowsJournal, readIntent, windowsMarker} from './journal.mjs'
import {preparationLease, writerLease} from './lease.mjs'
import {sealSnapshot, verifySnapshot} from './snapshot.mjs'

const folders = ['games/gba','roms/gba']
const windows = process.platform === 'win32'
const guards = ['upgrade.lock','migration.lock','settings.lock','catalog.lock']
const anchored = ['','games','roms',...folders,...guards]
const exists = path => !!fs.lstatSync(path,{throwIfNoEntry:false})
const encode = record => Buffer.from(JSON.stringify(record))
const stop = () => { throw Object.assign(Error('Storage changed. Keep the upgrade and original data for inspection.'),
  {code:'ERECOVERY'}) }

function checkID(stat, entry) {
  if (!entry || stat.uid !== BigInt(process.getuid()) || String(stat.dev) !== entry.dev ||
      String(stat.ino) !== entry.ino || (entry.dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n))
    stop()
  return Number(stat.mode & 0o7777n)
}

function relock(lease, intent) {
  const paths = new Map(intent.entries.map(item => [item.name,item]))
  const check = name => checkID(fs.lstatSync(join(lease.dir,name),{bigint:true}),paths.get(name))
  for (const name of anchored) if (paths.has(name) || guards.includes(name)) check(name)
  const games = intent.stores.map(store => store.game)
  for (const game of games) check('games/'+gameKey(game)+'/session.lock')
  const held = lease.claim({games,existing:true})
  for (const [key,lock] of held.sessions)
    checkID(fs.fstatSync(lock.descriptor(),{bigint:true}),paths.get('games/'+key+'/session.lock'))
  for (const [name,lock] of Object.entries(held.guards))
    checkID(fs.fstatSync(lock.descriptor(),{bigint:true}),paths.get(name+'.lock'))
  return {lease,intent,...held}
}

function marker(items, version, operation, snapshot) {
  const entries = new Map(items.map(item => [item.name,item]))
  const records = anchored.map(name => {
    const entry = entries.get(name)
    return entry.dir ? {...entry,mode:0o700} : entry
  })
  const body = {version,operation,snapshot,records}
  return encode({...body,checksum:checksum(encode(body))})
}

// A writable v0.1.0 copy has its own operation and no local rollback seal.
export function copyMarker(entries) {
  return marker(entries,2,randomUUID(),null)
}

export function formatMarker(dir) {
  if (windows) {
    const store = windowsRoot(dir)
    if (!store?.names.has('format.json') ||
        ['upgrade.json','.upgrade-next','.format-next'].some(name => store.names.has(name))) stop()
    const {body,initialized} = windowsGuards(dir,store)
    const bytes = windowsMarker(body)
    if (!initialized || !readPrivate(join(dir,'format.json'),bytes.length).equals(bytes)) stop()
    return body
  }
  let bytes, record
  try {
    bytes = readPrivate(join(dir,'format.json'),16384)
    record = JSON.parse(bytes)
  } catch { stop() }
  const {checksum:hash,...body} = record ?? {}
  if (![2,3].includes(body.version) || !bytes.equals(encode(record)) || checksum(encode(body)) !== hash ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(body.operation) ||
      body.snapshot !== null && !/^[a-f0-9]{64}$/.test(body.snapshot) ||
      !Array.isArray(body.records) || body.records.length !== anchored.length) stop()
  for (const [i,name] of anchored.entries()) {
    const item = body.records[i]
    const path = join(dir,name)
    const mode = !guards.includes(name) ? 0o700 : name === 'upgrade.lock' ? 0o600 : 0o400
    if (item?.name !== name || item.dir !== !guards.includes(name) || item.mode !== mode ||
        checkID(fs.lstatSync(path,{bigint:true}),item) !== mode) stop()
    if (!item.dir) {
      const bytes = readPrivate(path,65536)
      if (checksum(bytes) !== item.hash || name === 'catalog.lock' && bytes.toString() !== '1') stop()
    }
  }
  return body
}

export function formatVersion(dir) {
  return formatMarker(dir).version
}

export function verifyFormat(dir, version = 2) {
  if (formatVersion(dir) !== version) stop()
  return true
}

function restoreFolders({lease,intent}) {
  for (const name of folders) {
    const entry = intent.entries.find(item => item.name === name)
    if (!entry) continue
    const path = join(lease.dir,name)
    const fd = openPrivate(path,fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
    try {
      const mode = checkID(fs.fstatSync(fd,{bigint:true}),entry)
      if (mode === 0o500) fs.fchmodSync(fd,0o700)
      else if (mode !== 0o700) stop()
      fs.fsyncSync(fd)
      if (checkID(fs.lstatSync(path,{bigint:true}),entry) !== 0o700) stop()
    } finally { fs.closeSync(fd) }
  }
}

function retire({lease,intent}) {
  const path = join(lease.dir,'upgrade.json')
  if (!isDeepStrictEqual(readIntent(lease,intent.version),intent)) stop()
  fs.unlinkSync(path)
  syncDirectory(lease.dir)
}

// Permit only recorded successors, intact guards, and cleanup steps already
// completed. Never recalculate the next save from a newer live generation.
function verifyFinalTree({lease,intent}, marked) {
  const base = new Map(protectedEntries(intent).map(item => [item.name,item]))
  const omit = new Set(['upgrade.json','format.json','.format-next'])
  if (intent.seal) omit.add(intent.seal.final)
  const live = new Map(inventoryTree(lease.dir,omit).map(item => [item.name,item]))
  if (intent.seal && !base.has('rollback')) live.delete('rollback')
  if (intent.version === 2 && intent.snapshot) {
    base.delete('format.json')
    if (!isDeepStrictEqual(live,base)) stop()
    return
  }
  for (const {name,to} of intent.targets) {
    const item = live.get(name)
    if (!item || item.hash !== to || item.mode !== 0o600) stop()
    live.delete(name)
    base.delete(name)
  }
  for (const {name,hash} of intent.pending) {
    const item = live.get(name)
    if (item ? item.hash !== hash || item.mode !== 0o600 : !marked) stop()
    live.delete(name)
  }
  for (const name of folders) if (marked && live.get(name)?.mode === 0o700) base.get(name).mode = 0o700
  if (!isDeepStrictEqual(live,base)) stop()
}

function checkOriginal(dir, original) {
  const path = join(dir,'format.json')
  if (!original) {
    if (exists(path)) stop()
    return
  }
  verifyFormat(dir)
  if (checksum(readPrivate(path,16384)) !== original.hash ||
      checkID(fs.lstatSync(path,{bigint:true}),original) !== original.mode) stop()
}

// Pin the synced file before rename so a restart can distinguish both sides
// of publication, even if another file contains an identical marker.
function installMarker(context) {
  const {lease,intent} = context
  const dest = join(lease.dir,'format.json')
  const temp = join(lease.dir,'.format-next')
  const bytes = marker(protectedEntries(intent),intent.version+1,intent.operation,intent.seal?.digest ?? null)
  const original = intent.entries.find(item => item.name === 'format.json')
  const legacy = intent.version === 1
  const installed = legacy ? exists(dest) : intent.phase === 'finishing' ||
    intent.phase === 'marking' && !exists(temp)
  verifyFinalTree(context,legacy ? installed : intent.phase === 'finishing')
  function check(path) {
    if (!exists(path) || !readPrivate(path,bytes.length,{sync:true}).equals(bytes)) stop()
    const stat = fs.lstatSync(path,{bigint:true})
    if (!legacy && checkID(stat,context.intent.marker) !== 0o600) stop()
  }
  if (!installed) {
    checkOriginal(lease.dir,original)
    if (intent.phase !== 'marking') {
      if (!legacy && intent.phase !== 'staging') {
        if (exists(temp)) stop()
        advanceIntent(context,{phase:'staging'})
      }
      if (exists(temp)) finishStaged(temp,bytes)
      else writeNew(temp,bytes)
      if (!legacy) {
        if (!readPrivate(temp,bytes.length,{sync:true}).equals(bytes)) stop()
        const stat = fs.lstatSync(temp,{bigint:true})
        syncDirectory(lease.dir)
        advanceIntent(context,{phase:'marking',marker:{dev:String(stat.dev),ino:String(stat.ino)}})
      }
    }
    check(temp)
    lease.assertHeld()
    checkOriginal(lease.dir,original)
    if (original) fs.renameSync(temp,dest)
    else renameExclusive(temp,dest)
  }
  syncDirectory(lease.dir)
  if (exists(temp)) stop()
  check(dest)
  if (!legacy && intent.phase !== 'finishing') advanceIntent(context,{phase:'finishing'})
}

function finish(context) {
  const {lease,intent} = context
  const released = intent.version === 2 && intent.snapshot
  if (intent.version === 1 || released) verifySnapshot(lease.dir,intent)
  if (released || intent.version === 2 && intent.phase !== 'finishing') verifyGuards(context)
  installMarker(context)
  if (!released) cleanup(context)
  verifyFormat(lease.dir,intent.version+1)
  verifyFinalTree(context,true)
  retire(context)
}

function cleanup(context) {
  const {lease,intent} = context
  for (const {name,hash} of intent.pending) {
    if (name !== 'catalog.pending.json' && !/^games\/gba\/[a-f0-9]{64}\/transition\.json$/.test(name)) stop()
    const path = join(lease.dir,name)
    if (exists(path)) {
      if (checksum(readPrivate(path,16384)) !== hash) stop()
      lease.assertHeld()
      fs.unlinkSync(path)
    }
    syncDirectory(dirname(path))
  }
  restoreFolders(context)
}

// An explicit pre-seal abort may restore permissions and the original
// empty catalog marker only. Never remove a stable lock or copy back saves.
function abort(context) {
  const {lease,intent,guards:held} = context
  if (!['setup','guarding','guarded','aborting'].includes(intent.phase) || intent.seal) stop()
  const observed = inventoryTree(lease.dir,new Set(['upgrade.json']))
  const protectedSet = protectedEntries(intent)
  if (observed.length !== intent.entries.length) stop()
  for (const [i,item] of observed.entries()) {
    const prior = intent.entries[i]
    const restricted = protectedSet[i]
    const writableMarker = item.name === 'catalog.lock' && item.mode === 0o600
    if (!isDeepStrictEqual(item,prior) && !isDeepStrictEqual(item,restricted) &&
        !(writableMarker && isDeepStrictEqual(item,{...restricted,mode:0o600}))) stop()
  }
  if (intent.phase !== 'aborting') advanceIntent(context,{phase:'aborting'})
  for (const [name,lock] of Object.entries(held)) {
    const entry = intent.entries.find(item => item.name === name+'.lock')
    const fd = lock.descriptor()
    checkID(fs.fstatSync(fd,{bigint:true}),entry)
    fs.fchmodSync(fd,0o600)
    fs.fsyncSync(fd)
    if (name === 'catalog' && !entry.size && lock.initialized()) {
      const path = join(lease.dir,entry.name)
      if (readPrivate(path,1).toString() !== '1') stop()
      const writable = openPrivate(path,fs.constants.O_WRONLY)
      try {
        lock.assertHeld()
        checkID(fs.fstatSync(writable,{bigint:true}),entry)
        fs.ftruncateSync(writable,0)
        fs.fsyncSync(writable)
      } finally { fs.closeSync(writable) }
    }
  }
  restoreFolders(context)
  if (!isDeepStrictEqual(inventoryTree(lease.dir,new Set(['upgrade.json'])),intent.entries)) stop()
  retire(context)
}

export function abortUpgrade(root) {
  const lease = preparationLease(root)
  try {
    const intent = readIntent(lease)
    if (intent) abort(relock(lease,intent))
  } finally { lease.close() }
}

// The legacy conversion still owns the complete ordered lock set. Reuse it
// only if the released inventory requests exactly the same games.
function continueUpgrade({lease,sessions,guards}) {
  const retained = {...lease,claim({games,existing}) {
    if (!existing || games.length !== sessions.size || games.some(game => !sessions.has(gameKey(game)))) stop()
    for (const lock of sessions.values()) lock.assertHeld()
    for (const lock of Object.values(guards)) lock.assertHeld()
    return {sessions,guards}
  }}
  return beginUpgrade(retained,{version:2,verify:verifyFormat})
}

function complete(context) {
  const {intent} = context
  const released = intent.version === 2 && intent.snapshot
  if (['setup','guarding'].includes(intent.phase)) guardWriters(context)
  if (['guarded','copying','publishing'].includes(context.intent.phase)) {
    if (intent.version === 2 && !released) advanceIntent(context,{phase:'sealed',seal:null})
    else sealSnapshot(context)
  }
  if (!released && ['sealed','converting','converted'].includes(context.intent.phase)) {
    publishConversion(context)
    if (intent.version === 1) advanceIntent(context,{phase:'finishing'})
  }
  finish(context)
}

export function prepareStorage(lease, {version = 2, fresh = false} = {}) {
  assertPreparing(lease)
  if (windows) {
    if (version !== 3) stop()
    const {names} = windowsRoot(lease.dir)
    if (fresh) {
      if (names.size !== 1 || !names.has('upgrade.lock')) stop()
      readPrivate(join(lease.dir,'upgrade.lock'),0)
    } else if (!names.has('upgrade.json') && !names.has('.upgrade-next')) stop()
    const {guards} = lease.claim({existing:!fresh})
    const store = windowsRoot(lease.dir)
    prepareWindowsJournal(lease,guards.catalog,store.names,windowsGuards(lease.dir,store),fresh)
    return
  }
  if (version !== 2 && version !== 3) stop()
  const intent = readIntent(lease,version === 3 ? 'either' : 1)
  if (!intent && exists(join(lease.dir,'.format-next'))) stop()
  const marked = exists(join(lease.dir,'format.json'))
  if (!intent && marked) {
    const current = formatVersion(lease.dir)
    if (current > version) stop()
    if (current === version) {
      syncDirectory(lease.dir)
      return
    }
  }
  if (intent?.version === 2 && intent.snapshot && !['marking','finishing'].includes(intent.phase))
    checkOriginal(lease.dir,intent.entries.find(item => item.name === 'format.json'))
  const start = version === 3 && (marked || freshRoot(lease.dir)) ? 2 : 1
  const context = intent ? relock(lease,intent) : beginUpgrade(lease,{version:start,verify:verifyFormat})
  if (intent?.phase === 'aborting') return abort(context)
  complete(context)
  if (version === 3 && context.intent.version === 1) complete(continueUpgrade(context))
}

// The released writer and rollback verifier retain their format 2 contract.
const defaultRoot = windows ? home : undefined
export const openCurrentWriter = (root = defaultRoot, options) => openWriter(root,{...options,version:3})
export const verifyCurrentFormat = (dir = defaultRoot) => verifyFormat(dir,3)

export async function openWriter(root, {version = 2, registry = v2Registry, inspectImport = probeImport} = {}) {
  if (version !== 3 && (windows || version !== 2)) stop()
  const verify = version === 3 ? dir => formatVersion(dir) === 3 : verifyFormat
  const lease = await writerLease(root,{verify,prepare:(owner,fresh) => prepareStorage(owner,{version,fresh})})
  let claimed = false

  function reconcile(game,lock,catalog,expected) {
    if (expected || exists(join(lock.dir,'import.json')) || exists(join(lock.dir,'.import-next'))) {
      const {system} = game
      registry.resolve(system)
      if (!registry.authorize(system,'probe').allowed ||
          !registry.authorize(system,'import',inspectImport(system)).allowed)
        throw Object.assign(Error('Import unavailable.'),{code:'EUNSUPPORTED'})
    }
    if (inspectIndexes(lock.dir,game).usable)
      throw Object.assign(Error('Older save found. Inspect or export this game separately.'),{code:'ELATEV1'})
    reconcileImport(writer,lock,path => {
      const names = fs.readdirSync(lock.dir)
      if (names.every(name => ['session.lock','import.json','.import-next'].includes(name))) return false
      const {current,previous} = ownedIndexesV2(lock)
      return current.activity?.path === path || previous?.activity?.path === path
    },catalog,expected)
  }

  function recoverPendingImport(destination) {
    const expected = pendingImport(lease)
    if (!expected) return
    // Never take a second session out of order. A launch does this work
    // before claiming its destination. Later contenders must retry.
    if (claimed) throw Object.assign(Error('Retry the library change after play.'),{code:'EBUSY'})
    let lock, catalog
    try {
      registry.resolve(expected.game.system)
      lock = lockGame(expected.game,lease.dir,lease,true)
      catalog = lockGuard(lease,'catalog',true)
      reconcile(expected.game,lock,catalog,expected)
    } catch (cause) {
      if (cause.code === 'EBUSY') throw cause
      // Unlisted play must not bypass this game's missing import journal.
      const code = isDeepStrictEqual(destination,expected.game) ? 'ERECOVERY' : 'ECATALOG'
      throw Object.assign(Error('Cannot verify the pending import. Keep both copies.'),{code,cause})
    } finally {
      catalog?.close()
      lock?.close()
    }
  }

  const writer = Object.freeze({...lease,registry,recoverPendingImport,claim(options) {
    const held = lease.claim(options)
    claimed = true
    try {
      for (const [key,lock] of held.sessions) {
        const [system,digest] = key.split('/')
        reconcile({system,digest},lock,held.guards.catalog)
      }
      return held
    } catch (error) { lease.close(); throw error }
  }})
  return writer
}
