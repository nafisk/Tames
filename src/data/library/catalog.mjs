import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {dirname, join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {isDeepStrictEqual} from 'node:util'
import {lockCatalog, lockGuard} from '../lock.mjs'
import {home} from '../root.mjs'
import {checkPrivateDirectory, publishWindowsFile, readPrivate, readWindowsRecord,
  renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {decodePreferenceRecord, preferenceFiles} from '../preferences.mjs'
import {v2Registry} from '../../systems/registry.mjs'
import {openWindowsFile} from '../../systems/identity.mjs'
import {checksum} from '../../contracts/records.mjs'
import {catalogLimit as limit, emptyCatalogV1, emptyCatalogV2, encodeCatalogV1, encodeCatalogV2,
  convertCatalogV1ToV2, decodeCatalogV1, decodeCatalogV2, requireValid, gameKey} from './catalog-records.mjs'
export {gameKey, libraryEntry} from './catalog-records.mjs'

const primary = 'library.json', mirror = 'library.backup.json', pending = 'catalog.pending.json'
const windows = process.platform === 'win32'

function retiredSystems(registry = v2Registry) {
  return registry.descriptors?.filter(entry => entry.status === 'retired').map(entry => entry.system) ?? []
}

// Discovery is independent of the playable view. A managed ROM or a game
// store (including its saves and preferences) can outlive its catalog row.
function hasStoredGame(root, folder, system) {
  const parent = join(root, folder)
  const dir = join(parent, system)
  try {
    checkPrivateDirectory(parent)
    checkPrivateDirectory(dir)
    return fs.readdirSync(dir, {withFileTypes:true}).some(item => folder === 'games'
      ? item.isDirectory() && /^[a-f0-9]{64}$/.test(item.name)
      : item.isFile() && /^[a-f0-9]{64}\.[a-z0-9]{1,10}$/.test(item.name))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return false
  }
}

export function retiredContent(catalog, {root, registry} = {}) {
  const retired = retiredSystems(registry)
  if (!retired.length) return {systems:[], target:null}
  const known = new Set([catalog.lastPlayableSystem, ...Object.keys(catalog.views)])
  let target = null
  for (const {game} of catalog.entries) {
    known.add(game.system)
    if (catalog.target?.key === gameKey(game) && retired.includes(game.system))
      target = {...catalog.target, game:{...game}}
  }
  if (root && fs.lstatSync(root, {throwIfNoEntry:false})?.isDirectory()) {
    if (windows) checkPrivateDirectory(root)
    else root = fs.realpathSync(root)
    const {main, good} = preferenceFiles(root, 'config')
    for (const file of [main, good]) {
      if (!file.bytes) continue
      // Either valid copy can contain the only remaining system override.
      let record
      try { record = decodePreferenceRecord(file.bytes, file === good) }
      catch { continue }
      if (record.version === 2)
        for (const id of Object.keys(record.overrides?.systems ?? {})) known.add(id)
    }
    for (const id of retired) {
      if (!known.has(id) && (hasStoredGame(root, 'games', id) || hasStoredGame(root, 'roms', id)))
        known.add(id)
    }
  }
  return {systems:retired.filter(id => known.has(id)), target}
}

// Never publish a playable projection as the next complete catalog.
function preserveRetired(before, after, registry) {
  for (const id of retiredSystems(registry)) {
    const belongs = row => row.game.system === id
    const rows = before.entries.filter(belongs)
    if (rows.length) requireValid(isDeepStrictEqual(rows, after.entries.filter(belongs)))
    if (before.views[id]) requireValid(isDeepStrictEqual(before.views[id], after.views[id]))
    if (before.target?.key.startsWith(id + '/')) requireValid(after.target?.order >= before.target.order)
  }
}

// Conversion is a single successor to the exact archived catalog. The
// root transaction publishes both mirrors while holding the catalog guard.
export function upgradeCatalogCopies(lock, original, next) {
  lock.assertHeld()
  requireValid(lock.initialized() && next.revision === original.revision + 1 &&
    next.parent === (original.revision ? checksum(encodeCatalogV1(original)) : null))
  const bytes = encodeCatalogV2(next)
  decodeCatalogV2(bytes)
  return new Map([[primary,bytes],[mirror,bytes]])
}

function catalogGuard(owner) {
  if (windows && owner?.exclusive !== false) throw Error('An admitted Windows writer is required.')
  return lockGuard(owner,'catalog',true)
}

// Only the three bounded catalog records are read while holding this
// lock. Retry contention outside the critical section, including between
// separate terminal processes. A busy game never blocks this lock.
async function locked(root, action, acquire = windows ? catalogGuard : lockCatalog) {
  const until = performance.now() + 5000
  let lock
  while (!lock) {
    try { lock = acquire(root) }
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

function windowsRecord(path, sync = false) {
  try { return readWindowsRecord(path,limit,{sync}) }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    return null
  }
}

function checkCopies(dir, copies, code) {
  for (const {name,info,bytes} of copies) {
    const current = windowsRecord(join(dir,name))
    if (!isDeepStrictEqual(current, info ? {info,bytes} : null))
      throw Object.assign(Error('Library changed. Refresh the selection.'), {code})
  }
}

function publishRecord(lock, temp, dest, bytes, old, operation) {
  writeNew(temp,bytes)
  const stage = readWindowsRecord(temp,limit)
  try { publishWindowsFile(lock,temp,dest,bytes,old) }
  catch (error) {
    if (!operation && isDeepStrictEqual(stage,windowsRecord(temp))) {
      lock.assertHeld()
      fs.unlinkSync(temp)
    }
    throw error
  }
  const installed = readWindowsRecord(dest,limit)
  if (installed.info.dev !== stage.info.dev || installed.info.ino !== stage.info.ino ||
      !installed.bytes.equals(bytes)) throw Object.assign(Error('Library changed.'),{code:'ESTALE'})
  return installed
}

function importDecision(operation, key, record) {
  const body = {kind:'managed-import', version:1, operation, key, record}
  const decision = Buffer.from(JSON.stringify({...body, checksum:checksum(JSON.stringify(body))}))
  requireValid(decision.length <= limit)
  return decision
}

function catalogStore({emptyRecord, encode, decode, checkEdit, strictMarker = false}) {
  function inspectCopy(dir, name, options) {
    let bytes, info
    try {
      if (windows) ({bytes,info} = readWindowsRecord(join(dir,name),limit))
      else bytes = readPrivate(join(dir,name),limit)
      return {name, status:'valid', bytes, info, record:decode(bytes,options)}
    } catch (error) {
      if (windows && ['EBUSY','ESTALE'].includes(error.code)) throw error
      const status = error.code === 'ENOENT' ? 'missing' :
        error.reason === 'version' ? 'unsupported' : 'damaged'
      return {name, status, bytes, info}
    }
  }

  function install(lock, name, bytes, old, options, operation) {
    const temp = join(lock.dir, '.catalog-' + (operation ?? randomUUID()))
    const dest = join(lock.dir, name)
    if (windows) return publishRecord(lock,temp,dest,bytes,old,operation)
    let moved = false
    try {
      writeNew(temp, bytes)
      requireValid(readPrivate(temp, limit).equals(bytes))
      lock.assertHeld()
      if (old) {
        requireValid(same(inspectCopy(lock.dir, name, options), old.bytes))
        fs.renameSync(temp, dest)
      } else renameExclusive(temp, dest)
      moved = true
    } finally {
      if (!moved && !operation) {
        try { fs.unlinkSync(temp) }
        catch (error) { if (error.code !== 'ENOENT') throw error }
      }
    }
  }

  function complete(lock, candidate, options, repairing = false) {
    const {dir} = lock
    const {bytes, record, decision = bytes, verifyImport} = candidate
    const intent = windows && (candidate.intent ?? windowsRecord(join(dir,pending),true))
    if (windows && candidate.name === pending) requireValid(isDeepStrictEqual(candidate.info,intent?.info))
    function matchesDecision() {
      if (windows) return intent?.bytes.equals(decision) && isDeepStrictEqual(intent,windowsRecord(join(dir,pending)))
      if (decision === bytes) return same(inspectCopy(dir, pending, options), bytes)
      try { return readPrivate(join(dir, pending), limit).equals(decision) }
      catch { return false }
    }
    requireValid(matchesDecision())
    requireValid(!strictMarker || record.revision === 1 || lock.initialized())
    // A pending operation alone cannot authorize overwriting a conflicting
    // pair. Check both parents before even marking a new library initialized.
    // A live edit must still target the handles' identities from current().
    // Only replay discovers its parents from the durable decision.
    const copies = candidate.parents ?? [inspectCopy(dir, primary, options), inspectCopy(dir, mirror, options)]
    for (const copy of copies) {
      if (same(copy, bytes)) continue
      requireValid(copy.status === 'missing' ? repairing || record.revision === 1 :
        copy.status === 'valid' && copy.record.revision + 1 === record.revision &&
        checksum(copy.bytes) === record.parent)
    }
    if (!windows) syncDirectory(dir)
    verifyImport?.()
    lock.confirmMarker()
    if (!windows && record.revision === 1) syncDirectory(dirname(dir))
    for (const copy of copies) {
      if (!same(copy, bytes)) {
        const installed = install(lock, copy.name, bytes, copy.bytes ? copy : null, options, candidate.operation)
        if (windows) Object.assign(copy,installed,{record,status:'valid'})
      } else if (windows) {
        requireValid(isDeepStrictEqual(windowsRecord(join(dir,copy.name),true),{info:copy.info,bytes}))
      }
      // A visible rename from a killed writer still needs this barrier.
      if (!windows) syncDirectory(dir)
    }
    lock.assertHeld()
    if (windows) checkCopies(dir,copies,'ESTALE')
    else requireValid([primary, mirror].every(name => same(inspectCopy(dir, name, options), bytes)))
    requireValid(matchesDecision())
    verifyImport?.()
    fs.unlinkSync(join(dir, pending))
    if (!windows) syncDirectory(dir)
    return windows ? {record,bytes,copies} : candidate
  }

  function current(lock, options) {
    if (!windows) fs.accessSync(lock.dir, fs.constants.W_OK)
    const pendingCopy = inspectCopy(lock.dir, pending, options)
    if (pendingCopy.status === 'valid') return complete(lock, pendingCopy, options)
    requireValid(pendingCopy.status === 'missing')
    const a = inspectCopy(lock.dir, primary, options), b = inspectCopy(lock.dir, mirror, options)
    const initialized = lock.initialized()
    if (!windows && !initialized && a.status === 'missing' && b.status === 'missing')
      return {record: emptyRecord(), bytes: null}
    requireValid((!strictMarker || initialized) && a.status === 'valid' && same(b, a.bytes))
    if (windows) {
      checkCopies(lock.dir,[a,b],'ESTALE')
      return {...a,copies:[a,b]}
    }
    return a
  }

  async function read(root, options = {}) {
    if (windows && typeof root !== 'object') return peek(root,options)
    return locked(root, lock => current(lock, options).record)
  }

  // list and ID resolution must never create a root or replay a pending
  // change. Read a matching pair and reject a concurrent transition.
  function peek(root = home, options = {}) {
    if (windows) {
      try {
        try { checkPrivateDirectory(root) }
        catch (error) {
          if (error.code === 'ENOENT') return emptyRecord()
          throw error
        }
        const busy = () => { throw Object.assign(Error('Library update in progress.'),{code:'EBUSY'}) }
        if (windowsRecord(join(root,pending))) {
          // Only a pending decision that outlived its writer needs repair.
          let reader
          try { reader = openWindowsFile(join(root,'catalog.lock'),'shared') }
          catch (error) {
            if (error.code === 'ENOENT') requireValid(false)
            throw error
          }
          try {
            const remaining = windowsRecord(join(root,pending))
            reader.check()
            requireValid(!remaining)
          } finally { reader.close() }
          busy()
        }
        const marker = windowsRecord(join(root,'catalog.lock'))
        const copies = [primary,mirror].map(name => inspectCopy(root,name,options))
        checkCopies(root,copies,'EBUSY')
        if (windowsRecord(join(root,pending)) ||
            !isDeepStrictEqual(marker,windowsRecord(join(root,'catalog.lock')))) busy()
        const [a,b] = copies
        if (!marker?.bytes.length && copies.every(copy => copy.status === 'missing')) return emptyRecord()
        requireValid(marker?.bytes.toString() === '1' && a.status === 'valid' && same(b,a.bytes))
        return a.record
      } catch (error) {
        if (error.code === 'ESTALE') error.code = 'EBUSY'
        throw error
      }
    }
    const stat = fs.lstatSync(root, {throwIfNoEntry: false})
    if (!stat) return emptyRecord()
    requireValid(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o022))
    const dir = fs.realpathSync(root)
    requireValid(inspectCopy(dir, pending, options).status === 'missing')
    const a = inspectCopy(dir, primary, options), b = inspectCopy(dir, mirror, options)
    const marker = fs.lstatSync(join(dir, 'catalog.lock'), {throwIfNoEntry: false})
    requireValid(inspectCopy(dir, pending, options).status === 'missing')
    const safeEmptyMarker = !marker || (!strictMarker ? !marker.size :
      marker.isFile() && marker.size === 0 && marker.nlink === 1 &&
      marker.uid === process.getuid() && !(marker.mode & 0o077))
    if (a.status === 'missing' && b.status === 'missing' && safeEmptyMarker) return emptyRecord()
    requireValid(marker?.isFile() && marker.size && marker.nlink === 1 &&
      marker.uid === process.getuid() && (!strictMarker || !(marker.mode & 0o077)) &&
      a.status === 'valid' && same(b, a.bytes))
    return a.record
  }

  // Edits are synchronous in-memory merges against the latest revision.
  // Stage paths, file contents and game-lock work before entering this call.
  function update(root, edit, options) {
    return locked(root, lock => updateHeld(lock,edit,options))
  }

  function updateHeld(lock, edit, {expectedRevision, ...options} = {}, copying) {
    lock.assertHeld()
    const base = current(lock, options)
    const {revision} = base.record
    if (expectedRevision !== undefined && expectedRevision !== revision)
      throw Object.assign(Error('Library changed. Refresh the selection.'), {code: 'ESTALE'})
    const next = structuredClone(base.record)
    const result = edit(next)
    if (result === false && !copying) return base.record
    if (result !== undefined) throw TypeError('Expected a synchronous library edit.')
    next.revision = revision + 1
    next.parent = base.bytes ? checksum(base.bytes) : null
    const bytes = encode(next, options)
    checkEdit?.(base.record, next, options.registry)
    let decision = bytes
    if (copying) {
      const {operation, key, path} = copying
      const row = next.entries.find(entry => entry.importId === operation)
      requireValid(row && !row.hidden && gameKey(row.game) === key && row.path === path)
      // Only the active owner may finish this decision. The top-level version
      // makes both ordinary decoders refuse replay, including explicit repair.
      // A later sort can retain an old entry importId without owning an import.
      decision = importDecision(operation, key, next)
      copying.publish()
    }
    const operation = copying?.operation
    if (windows) checkCopies(lock.dir,base.copies,'ESTALE')
    const intent = install(lock, pending, decision, null, options, operation)
    return complete(lock, {bytes, record:next, decision, operation, verifyImport:copying?.verify,
      intent, parents:base.copies}, options).record
  }

  // Explicit repair only. Never promote a lone primary or guess between
  // two conflicting revisions. Preserve damaged bytes before replacement.
  function repair(root, options = {}, acquire) {
    return locked(root, lock => {
      const {dir} = lock
      const p = inspectCopy(dir, pending, options)
      const copies = [inspectCopy(dir, primary, options), inspectCopy(dir, mirror, options)]
      if (windows) checkCopies(dir,[p,...copies],'ESTALE')
      requireValid(!strictMarker || lock.initialized() || (p.status === 'valid' && p.record.revision === 1))
      if (p.status === 'missing' && copies[0].status === 'valid' && same(copies[1], copies[0].bytes))
        return copies[0].record
      requireValid(p.status !== 'damaged' && p.status !== 'unsupported')
      const candidate = p.status === 'valid' ? p : copies[1]
      requireValid(candidate.status === 'valid')
      const {record, bytes} = candidate
      for (const copy of copies) {
        requireValid(copy.status !== 'unsupported')
        if (copy.status === 'valid' && !same(copy, bytes))
          requireValid(p.status === 'valid' && copy.record.revision + 1 === record.revision &&
            checksum(copy.bytes) === record.parent)
        if (copy.status === 'damaged') requireValid(copy.bytes)
      }
      if (p.status === 'missing') candidate.intent = install(lock, pending, bytes, null, options)
      if (!windows) syncDirectory(dir)
      for (const copy of copies) {
        if (copy.status !== 'damaged') continue
        const source = join(dir, copy.name)
        requireValid(readPrivate(source, limit).equals(copy.bytes))
        lock.assertHeld()
        const target = join(dir, copy.name + '.damaged-' + randomUUID())
        if (windows) {
          checkCopies(dir,[copy],'ESTALE')
          publishWindowsFile(lock,source,target,copy.bytes,null)
        } else {
          renameExclusive(source, target)
          syncDirectory(dir)
        }
      }
      return complete(lock, candidate, options, true).record
    }, acquire)
  }

  return {current, complete, read, peek, update, updateHeld, repair}
}

const v1Store = catalogStore({emptyRecord: emptyCatalogV1, encode: encodeCatalogV1, decode: decodeCatalogV1})
const v2Store = catalogStore({
  emptyRecord: emptyCatalogV2,
  encode: encodeCatalogV2,
  decode: decodeCatalogV2,
  checkEdit: preserveRetired,
  strictMarker: true
})

export const readCatalog = root => v1Store.read(root)
export const peekCatalog = (root = home) => v1Store.peek(root)
export const updateCatalog = (root, edit, options) => v1Store.update(root, edit, options)
export const repairCatalog = root => v1Store.repair(root)

// Replacing a visible link or importing a duplicate keeps even an unknown date.
export function additionTime(entry, now) {
  return !entry || entry.hidden ? now : entry.addedAt
}

// A prepared home supplies its already-held, read-only catalog guard.
export const guardedCatalogV2 = (lock, edit, options) => v2Store.updateHeld(lock, edit, options)
export function publishImportV2(lock, edit, copying) {
  requireValid(typeof copying?.operation === 'string' && copying.operation.length > 0 &&
    Number.isSafeInteger(copying.revision) && copying.revision > 0 &&
    typeof copying.publish === 'function' && typeof copying.verify === 'function')
  return v2Store.updateHeld(lock, edit, {expectedRevision:copying.revision}, copying)
}

// The first guard only identifies the session to acquire. Nothing from
// this read authorizes a write after the guard has been released.
export function pendingImport(lease) {
  const path = join(lease.dir,pending)
  if (windows) {
    // Only absence is conclusive before locking. Recheck all other outcomes under the guard.
    try { openWindowsFile(path,'read').close() }
    catch (error) { if (error.code === 'ENOENT') return }
  } else if (!fs.lstatSync(path,{throwIfNoEntry:false})) return
  const lock = lockGuard(lease,'catalog',true)
  try {
    const stat = windows ? windowsRecord(path) : fs.lstatSync(path,{bigint:true,throwIfNoEntry:false})
    if (!stat) return
    const bytes = windows ? stat.bytes : readPrivate(path,limit)
    const parsed = JSON.parse(bytes)
    if (parsed?.kind !== 'managed-import') return
    const {operation,key,record} = parsed
    requireValid(bytes.equals(importDecision(operation,key,record)))
    encodeCatalogV2(record)
    const entry = record.entries.find(row => gameKey(row.game) === key)
    requireValid(entry && !entry.hidden && operation && entry.importId === operation)
    lock.assertHeld()
    return {game:entry.game,bytes,stat}
  } catch { requireValid(false) }
  finally { lock.close() }
}

// Only the matching game owner can finish an import. The ordinary decoder
// rejects this envelope even if the nested catalog is itself valid.
export function recoverImportCatalog(lock, intent, verify, expected) {
  lock.assertHeld()
  const path = join(lock.dir,pending)
  const {operation,key,revision} = intent
  const stage = join(lock.dir,'.catalog-' + operation)
  const staged = windows ? windowsRecord(stage) : fs.lstatSync(stage,{bigint:true,throwIfNoEntry:false})
  const published = windows ? windowsRecord(path,true) : fs.lstatSync(path,{bigint:true,throwIfNoEntry:false})
  if (expected) requireValid(published && (windows ? isDeepStrictEqual(published,expected.stat) :
    published.dev === expected.stat.dev && published.ino === expected.stat.ino && published.ctimeNs === expected.stat.ctimeNs))
  if (!published && !staged) return v2Store.current(lock).record
  const decision = windows ? (published ?? staged).bytes : readPrivate(published ? path : stage,limit)
  if (expected) requireValid(decision.equals(expected.bytes))
  let parsed
  try { parsed = JSON.parse(decision) } catch { requireValid(false) }
  if (published && !staged && parsed?.kind !== 'managed-import') return v2Store.current(lock).record
  const {record} = parsed
  requireValid(record?.revision === revision + 1 && decision.equals(importDecision(operation,key,record)))
  const bytes = encodeCatalogV2(record)
  const verifyImport = () => verify(record)
  // Only the exclusive rename to pending commits the decision. An earlier
  // stage contains the envelope. Later stages hold a plain catalog mirror.
  if (staged) {
    verifyImport()
    const current = published ? null : v2Store.current(lock)
    if (current) requireValid(current.record.revision === revision && checksum(current.bytes) === record.parent)
    lock.assertHeld()
    if (windows) {
      requireValid(staged.bytes.equals(published ? bytes : decision) &&
        isDeepStrictEqual(windowsRecord(path),published) && isDeepStrictEqual(windowsRecord(stage),staged))
    } else {
      requireValid(readPrivate(stage,limit).equals(published ? bytes : decision))
      const now = fs.lstatSync(stage,{bigint:true})
      requireValid(now.ino === staged.ino && now.dev === staged.dev && now.ctimeNs === staged.ctimeNs)
    }
    fs.unlinkSync(stage)
    if (!windows) syncDirectory(lock.dir)
    if (current) return current.record
  }
  return v2Store.complete(lock,{bytes,record,decision,operation,verifyImport,intent:windows && published}).record
}
export async function editCatalogV2(lease, edit, options) {
  lease.recoverPendingImport?.()
  return locked(lease, guard => guardedCatalogV2(guard, edit, options), catalogGuard)
}
export const readCatalogV2 = (root, options) => v2Store.read(root, options)
export const peekCatalogV2 = (root = home, options) => v2Store.peek(root, options)

// Project a pristine v1 pair for selection before the first edit. Never
// use the old decoder for a partially converted or already marked root.
export function previewCatalogV1(root) {
  const marked = () => ['upgrade.json','.upgrade-next','format.json','.format-next'].some(name =>
    fs.lstatSync(join(root,name),{throwIfNoEntry:false}))
  requireValid(!marked())
  const prior = peekCatalog(root)
  requireValid(prior.revision && !marked())
  return prior
}

export function previewCatalogV2(root = home, options) {
  try { return peekCatalogV2(root,options) }
  catch (error) {
    if (windows || error.code !== 'ECATALOG') throw error
    return convertCatalogV1ToV2(previewCatalogV1(root),options)
  }
}
export const updateCatalogV2 = (root, edit, options) => v2Store.update(root, edit, options)
export const repairCatalogV2 = (root, options) => v2Store.repair(root, options)
export async function repairGuardedCatalogV2(lease, options) {
  lease.recoverPendingImport?.()
  return v2Store.repair(lease, options, catalogGuard)
}

// This is a disposable projection. Even a stale writer must not leak a
// hidden row or change the authoritative target. No game reads here.
export function writeRecents(root, revision, rows) {
  return locked(root, lock => {
    const catalog = (windows ? v2Store : v1Store).current(lock).record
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
    const destination = join(lock.dir, 'recents.json')
    if (windows) {
      publishRecord(lock,temp,destination,bytes,windowsRecord(destination))
      return data
    }
    try {
      writeNew(temp, bytes)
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
