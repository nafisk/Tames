import fs from 'node:fs'
import {isDeepStrictEqual} from 'node:util'
import {dirname, join} from 'node:path'
import {resolveSystem} from '../../systems/registry.mjs'
import {generationSnapshot, timedCapture} from '../../systems/mgba/compat.mjs'
import {importFlatSettings, openSettings} from '../settings.mjs'
import {readGba, validateGba} from '../../systems/identity.mjs'
import {gameKey, guardedCatalogV2, libraryEntry, readCatalog, updateCatalog} from '../library/catalog.mjs'
import {libraryEntryV2} from '../library/catalog-records.mjs'
import {offlineSource} from './convert.mjs'
import {openWriter} from './replay.mjs'
import {verifySealedHome} from './snapshot.mjs'
import {lockGame, ownedGame} from '../lock.mjs'
import {beginMigration, checkLegacyInputs, decodeLegacy, decodeLegacyPointer, guardedSource, legacyInputs,
  verifyBarrier} from './legacy.mjs'
import {checkPrivateDirectory, readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {checkpointIndex, classifyIndexes, classifyIndexesV2, initializeIndex, initializeIndexV2,
  publishIndex, publishMigrationV2} from '../storage/index.mjs'
import {describeGeneration, prepareGenerationV2, readGeneration, stageGeneration} from '../storage/generation.mjs'
import {positionReader} from '../storage/read.mjs'
import {checksum, fingerprintId} from '../../contracts/records.mjs'

const exists = path => !!fs.lstatSync(path, {throwIfNoEntry: false})
function conflict() {
  throw Object.assign(Error('Migration conflicts with existing data. Preserve both copies.'), {code: 'ECONFLICT'})
}

// The previous player takes a path or last.json. Use a separate directory
// with no format marker so rollback never needs to remove the live fence.
function preserve(lock, root, inputs, required) {
  const {digest} = ownedGame(lock)
  const dest = join(lock.dir, 'v1')
  const files = new Map([[digest + '.json', inputs.checkpoint]])
  if (inputs.battery) files.set(digest + '.srm', inputs.battery)
  if (!exists(dest)) {
    if (required) conflict()
    const stage = fs.mkdtempSync(join(lock.dir, '.rollback-'))
    try {
      for (const [name, bytes] of files) writeNew(join(stage, name), bytes)
      const last = join(root, 'last.json')
      if (exists(last)) writeNew(join(stage, 'last.json'), readPrivate(last, 65536))
      syncDirectory(stage)
      lock.assertHeld()
      renameExclusive(stage, dest)
    } catch (error) {
      fs.rmSync(stage, {recursive: true, force: true})
      throw error
    }
  }
  checkPrivateDirectory(dest)
  for (const [name, bytes] of files)
    if (!readPrivate(join(dest, name), bytes.length, {sync: true}).equals(bytes)) conflict()
  if (!inputs.battery && exists(join(dest, digest + '.srm'))) conflict()
  syncDirectory(dest)
  syncDirectory(lock.dir)
  return dest
}

function changed(initial, current) {
  const before = initial.manifest.payloads, after = current.manifest.payloads
  if (before.battery)
    return !!after.battery && before.battery.hash !== after.battery.hash
  return !after.battery && before.state.hash !== after.state.hash && before.frame.hash !== after.frame.hash
}

// Caller retains game ownership. No legacy progress is ever written over
// an existing history. Only the first publication creates a checkpoint.
export async function convertLegacy(lock, rom, registered, verify) {
  const game = ownedGame(lock)
  if (game.system !== 'gba') throw Object.assign(Error('Expected a GBA legacy save.'),{code:'EIDENTITY'})
  validateGba(rom)
  if (checksum(rom) !== game.digest) throw Object.assign(Error('Wrong game.'), {code: 'EIDENTITY'})
  const root = dirname(dirname(dirname(lock.dir)))
  const source = beginMigration(root)
  try {
    source.fence(game)
    const inputs = legacyInputs(root, game)
    const prior = classifyIndexes(lock).current.index?.migration
    // Locate can have evidence before there is any game index. A direct
    // open must not silently accept a missing or substituted original.
    if (registered) checkLegacyInputs(inputs, registered)
    if (registered?.status === 'registered' && (!prior || prior.phase === 'staged' ||
        prior.revision < registered.revision)) conflict()
    if (prior) checkLegacyInputs(inputs, prior)
    if (!inputs.checkpoint && !inputs.battery) {
      if (exists(join(lock.dir, 'v1'))) conflict()
      return null
    }
    const build = resolveSystem(game.system).defaultBuild
    const decoded = decodeLegacy(game, inputs.checkpoint, inputs.battery, build)
    let index = initializeIndex(lock)
    if (index.revision && !index.migration) conflict()
    const rollback = preserve(lock, root, inputs, !!index.migration)
    function commit(next, phase) {
      source.recheck()
      checkLegacyInputs(legacyInputs(root, game), decoded.source)
      next.migration.phase = phase
      next.migration.revision = next.revision
      index = publishIndex(lock, index, next)
    }
    function advance(phase) {
      const next = structuredClone(index)
      next.revision++
      commit(next, phase)
    }
    if (!index.migration) {
      const {hashes: _, ...capture} = decoded.snapshot
      const ref = stageGeneration(lock, {...capture, capturedAt: inputs.capturedAt,
        frameNumber: decoded.frameNumber, activeMs: decoded.activeMs})
      const next = checkpointIndex(index, build, ref)
      next.migration = {...decoded.source, ref}
      commit(next, 'staged')
    }
    const ref = index.migration.ref
    const initial = readGeneration(lock, ref)
    const latest = index.histories.find(h => h.fingerprint === fingerprintId(build))?.current
    if (!latest) conflict()
    const current = latest.id === ref.id ? initial : readGeneration(lock, latest)
    const proof = await verify(lock,rom,'migrate',generationSnapshot(current, latest))
    if (proof?.verified !== true) conflict()
    source.recheck()
    checkLegacyInputs(legacyInputs(root, game), index.migration)
    if (index.migration.phase === 'staged') {
      if (latest.id !== ref.id) conflict()
      const settings = openSettings({lock}).importLegacy(decoded.preferences)
      if (settings.temporaryOnly) throw Error('Could not restore preferences.')
      advance('converted')
    } else if (index.migration.phase === 'converted' && changed(initial, current)) {
      // Restore used a fresh native instance and checked the cartridge
      // bytes. Keep the v1 files and pinned generation even after success.
      advance('verified')
    }
    source.recheck()
    checkLegacyInputs(legacyInputs(root, game), index.migration)
    return {rollback, index, current: latest}
  } finally { source.close() }
}

// Death after staging can leave one complete, unpublished import. Reuse
// it only when every manifest field and payload can be reproduced.
function interruptedImport(lock,game,capture) {
  const dir = join(lock.dir,'generations')
  if (!exists(dir)) return
  checkPrivateDirectory(dir)
  const files = fs.readdirSync(dir)
  if (!files.length) return
  const [id] = files
  if (files.length !== 1 || !/^[a-f0-9]{32}$/.test(id)) conflict()
  const ref = {id,hash:checksum(describeGeneration(game,id,null,capture))}
  readGeneration(lock,ref)
  syncDirectory(dir)
  return ref
}

// The migration pin is the original import. Only the automatic position
// identifies the picture to restore after the user has played further.
export async function reconcileLegacy(lock, guards, rom, registered, verify, destination) {
  const game = ownedGame(lock)
  if (game.system !== 'gba' || checksum(rom) !== game.digest) conflict()
  validateGba(rom)
  const root = dirname(dirname(dirname(lock.dir)))
  const source = guardedSource(guards.migration)
  if (source.dir !== root || guards.settings.dir !== root) conflict()
  const state = classifyIndexesV2(lock)
  if (!state.empty && !state.writable) conflict()
  let index = state.current.index
  const prior = index?.migration
  const older = state.previous.index?.migration
  if (index?.automatic === 'unresolved' || (older && (!prior ||
      !isDeepStrictEqual(older.ref, prior.ref) || older.revision > prior.revision))) conflict()
  if (registered?.status === 'registered' && (!prior || prior.revision < registered.revision)) conflict()
  if (prior || registered) verifyBarrier(root,game)
  else source.fence(game)
  const inputs = legacyInputs(root,game)
  for (const copy of [registered,prior,older]) if (copy) checkLegacyInputs(inputs,copy)
  if (!inputs.checkpoint && !inputs.battery) {
    if (prior || registered || exists(join(lock.dir,'v1'))) conflict()
    return null
  }
  if (index?.revision && !prior) conflict()
  const build = destination ?? resolveSystem(game.system).defaultBuild
  const reader = positionReader(build)
  const decoded = decodeLegacy(game,inputs.checkpoint,inputs.battery,build)
  const initial = prior && readGeneration(lock,prior.ref)
  if (initial && !isDeepStrictEqual(generationSnapshot(initial,prior.ref).hashes,decoded.snapshot.hashes))
    conflict()
  const active = prior && reader.read(lock.dir,index)
  if (prior && !active) conflict()
  const snapshot = active ? generationSnapshot(active,active.ref) : decoded.snapshot
  const rollback = prior && preserve(lock,root,inputs,true)
  const recheck = () => {
    lock.assertHeld()
    guards.settings.assertHeld()
    source.recheck()
    checkLegacyInputs(legacyInputs(root,game),decoded.source)
  }
  if ((await verify(lock,rom,'migrate',snapshot))?.verified !== true) conflict()
  recheck()
  const after = classifyIndexesV2(lock)
  if (after.journal || after.uncertain || !isDeepStrictEqual(after.current,state.current) ||
      !isDeepStrictEqual(after.previous,state.previous)) conflict()
  if (prior) {
    preserve(lock,root,inputs,true)
    readGeneration(lock,prior.ref)
    reader.read(lock.dir,index)
    if (prior.phase === 'converted' && changed(initial,active))
      index = publishMigrationV2(lock,index)
    return {rollback,index,current:active.ref}
  }
  const capture = timedCapture(decoded.snapshot,{frameNumber:decoded.frameNumber,
    activeMs:decoded.activeMs,capturedAt:inputs.capturedAt})
  const staged = interruptedImport(lock,game,capture)
  index = initializeIndexV2(lock,staged)
  const copy = preserve(lock,root,inputs,!!staged)
  if (!staged) importFlatSettings(lock,guards.settings,decoded.preferences)
  const ref = staged ?? prepareGenerationV2(capture,false,game,reader)(lock)
  recheck()
  index = publishMigrationV2(lock,index,decoded.source,ref)
  return {rollback:copy,index,current:ref}
}

// An offline destination belongs to one title. A retry may finish a pending
// registration, but never redirect an existing row or change recents.
export async function migrateOffline(game, root, destination, path, verify, build) {
  const file = readGba(path,{noFollow:true})
  if (gameKey(file.identity) !== gameKey(game)) conflict()
  const copy = offlineSource(game,root,destination)
  let writer
  try {
    writer = await openWriter(copy.target)
    const {sessions,guards} = writer.claim({games:[game],locks:['migration','settings','catalog']})
    const lock = sessions.get(gameKey(game))
    function check() {
      lock.assertHeld()
      const {snapshot} = JSON.parse(readPrivate(join(writer.dir,'format.json'),16384))
      copy.verifyPrepared(verifySealedHome(writer.dir,snapshot))
      guards.catalog.assertHeld()
    }
    check()
    const catalog = guardedCatalogV2(guards.catalog,() => false)
    const [row] = catalog.entries
    if (row && (catalog.entries.length !== 1 || gameKey(row.game) !== gameKey(game) ||
        !row.legacy || row.managedCopy)) conflict()
    const result = await reconcileLegacy(lock,guards,file.rom,row?.legacy,async (...args) => {
      const proof = await verify(...args)
      check()
      return proof
    },build)
    if (!result) conflict()
    check()
    if (!row) {
      const {checkpoint,battery,revision} = result.index.migration
      const legacy = {checkpoint,battery,revision,status:'registered'}
      guardedCatalogV2(guards.catalog,data => {
        if (data.entries.length || data.revision !== catalog.revision) conflict()
        data.entries.push(libraryEntryV2(game,file.location,data.revision+1,{ordinal:1,legacy}))
      })
    }
    check()
    return {root:writer.dir,game,current:result.current}
  } finally {
    try { writer?.close({abandon:true}) } finally { copy.close() }
  }
}

export function oldPointer(root, {rollback = true} = {}) {
  const main = join(root, 'last.json')
  const offline = join(root, 'rollback')
  const path = exists(main) ? main : rollback && exists(join(offline, 'original.pid')) ? join(offline, 'last.json') : null
  if (!path || !exists(path)) return null
  const bytes = readPrivate(path, 65536)
  const target = decodeLegacyPointer(bytes)
  return {hash: checksum(bytes), target, demo: target ? null : JSON.parse(bytes).id}
}

function locateFile(game, paths) {
  for (const path of new Set(paths.filter(Boolean))) {
    try {
      const file = readGba(path)
      if (file.identity.digest === game.digest) return file
    } catch { /* Keep the old checkpoint available through Locate. */ }
  }
  return null
}

// Compare both independent records before doing any native or catalog work.
// The format fence remains in place when the short migration lock is released.
function evidence(lock, root, known) {
  const game = ownedGame(lock)
  const owner = beginMigration(root)
  try {
    owner.fence(game)
    const inputs = legacyInputs(root, game)
    const index = classifyIndexes(lock).current.index
    if (known) checkLegacyInputs(inputs, known)
    if (index?.migration) checkLegacyInputs(inputs, index.migration)
    if (known?.status === 'registered' && (!index?.migration ||
        index.migration.phase === 'staged' || index.migration.revision < known.revision)) conflict()
    if (!inputs.checkpoint && !inputs.battery) conflict()
    owner.recheck()
    return {checkpoint: inputs.checkpoint && checksum(inputs.checkpoint),
      battery: inputs.battery && checksum(inputs.battery), capturedAt: inputs.capturedAt}
  } finally { owner.close() }
}

async function register(root, game, pointer, provided, verify) {
  const key = gameKey(game)
  const lock = lockGame(game, root)
  try {
    const before = await readCatalog(root)
    const known = before.entries.find(row => gameKey(row.game) === key)
    const last = pointer?.target?.game.digest === game.digest && !before.legacyPointer
    if (known?.hidden) {
      if (last) await updateCatalog(root, data => {
        if (data.legacyPointer) return false
        data.legacyPointer = {hash: pointer.hash, disposition: 'superseded'}
      })
      return 'hidden'
    }
    const {checkpoint, battery, capturedAt} = evidence(lock, root, known?.legacy)
    if (known?.legacy?.status === 'registered' && !last) return 'registered'
    const file = locateFile(game, [known?.path, provided, last && pointer.target.path])
    const verified = file && await convertLegacy(lock, file.rom, known?.legacy, verify)
    if (file && (!verified || verified.index.migration.checkpoint !== checkpoint ||
        verified.index.migration.battery !== battery)) conflict()
    const status = verified ? 'registered' : 'locate'
    const revision = verified?.index.migration.revision ?? 0
    const legacy = {checkpoint, battery, status, revision}
    if (last && oldPointer(root)?.hash !== pointer.hash) conflict()
    await updateCatalog(root, catalog => {
      lock.assertHeld()
      let row = catalog.entries.find(item => gameKey(item.game) === key)
      if (row?.hidden) {
        if (!last || catalog.legacyPointer) return false
        catalog.legacyPointer = {hash: pointer.hash, disposition: 'superseded'}
        return
      }
      if (row?.visibility !== known?.visibility || row?.path !== known?.path)
        throw Object.assign(Error('Library changed. Retry registration.'), {code: 'ESTALE'})
      if (row?.legacy?.status === 'registered' && !verified) return false
      if (!row) {
        row = libraryEntry(game, file?.location ?? null, catalog.revision + 1)
        catalog.entries.push(row)
      }
      const consume = last && verified && !catalog.legacyPointer
      if (!consume && row.legacy?.status === status && row.legacy.revision === revision) return false
      row.legacy = legacy
      if (file) row.path = file.location
      if (consume) {
        const first = catalog.nextOrder === 1 && !catalog.target && !catalog.cleared &&
          !row.activity && !verified.index.activity
        catalog.legacyPointer = {hash: pointer.hash, disposition: first ? 'resumed' : 'superseded'}
        if (first) {
          const order = catalog.nextOrder++
          row.activity = {order, playedAt: capturedAt}
          catalog.target = {key, order}
        }
      }
    })
    return status
  } finally { lock.close({abandon: true}) }
}

// Only inspect the old flat save directory. Never search the user's disk
// for games or assign a path without verifying its complete identity.
export async function migrateLibrary(root, paths = [], verify) {
  const catalog = await readCatalog(root)
  root = fs.realpathSync(root)
  const provided = new Map()
  for (const path of paths) {
    const file = readGba(path)
    provided.set(file.identity.digest, file.location)
  }
  const results = []
  let pointer
  try { pointer = oldPointer(root) }
  catch { results.push({status: 'invalid-pointer'}) }
  if (pointer && !pointer.target && !catalog.legacyPointer) {
    await updateCatalog(root, data => {
      if (data.legacyPointer) return false
      data.legacyPointer = {hash: pointer.hash, disposition: 'demo'}
      if (typeof pointer.demo === 'string' && /^[a-f0-9]{64}$/.test(pointer.demo))
        data.legacyPointer.demoDigest = pointer.demo
    })
  }
  const titles = new Set()
  for (const name of fs.readdirSync(root).sort()) {
    const match = /^([a-f0-9]{64})\.(json|srm)$/.exec(name)
    if (match && match[1] !== pointer?.demo && match[1] !== catalog.legacyPointer?.demoDigest)
      titles.add(match[1])
  }
  for (const row of catalog.entries) if (row.legacy && !row.hidden) titles.add(row.game.digest)
  for (const digest of titles) {
    const game = {system: 'gba', digest}
    const last = pointer?.target?.game.digest === digest && !catalog.legacyPointer
    try {
      const status = await register(root, game, pointer, provided.get(digest), verify)
      results.push({game, status, last})
    } catch (error) {
      // Damage or a busy owner for one title cannot suppress another.
      results.push({game, status: 'recover', last, code: error.code ?? 'ERECOVERY'})
    }
  }
  return results
}
