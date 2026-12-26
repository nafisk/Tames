import fs from 'node:fs'
import {dirname, join} from 'node:path'
import {mgba, nativeBuild} from '../mgba.mjs'
import {generationSnapshot} from '../host/snapshot.mjs'
import {openSettings} from '../settings.mjs'
import {validateGba} from '../identity.mjs'
import {ownedGame} from './lock.mjs'
import {beginMigration, checkLegacyInputs, decodeLegacy, legacyInputs} from './legacy.mjs'
import {checkPrivateDirectory, readPrivate, renameExclusive, syncDirectory, writeNew} from './files.mjs'
import {checkpointIndex, classifyIndexes, initializeIndex, publishIndex} from './index.mjs'
import {readGeneration, stageGeneration} from './generation.mjs'
import {checksum, fingerprintId} from './schema.mjs'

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

function reopen(rom, snapshot) {
  const player = mgba.open(rom)
  try { player.restore(snapshot) }
  finally { player.close() }
}

function changed(initial, current) {
  const before = initial.manifest.payloads, after = current.manifest.payloads
  if (before.battery)
    return !!after.battery && before.battery.hash !== after.battery.hash
  return !after.battery && before.state.hash !== after.state.hash && before.frame.hash !== after.frame.hash
}

// Caller retains game ownership. No legacy progress is ever written over
// an existing history. Only the first publication creates a checkpoint.
export function convertLegacy(lock, rom) {
  const game = ownedGame(lock)
  validateGba(rom)
  if (checksum(rom) !== game.digest) throw Object.assign(Error('Wrong game.'), {code: 'EIDENTITY'})
  const root = dirname(dirname(dirname(lock.dir)))
  const source = beginMigration(root)
  try {
    source.fence(game)
    const inputs = legacyInputs(root, game)
    const prior = classifyIndexes(lock).current.index?.migration
    if (prior) checkLegacyInputs(inputs, prior)
    if (!inputs.checkpoint && !inputs.battery) {
      if (exists(join(lock.dir, 'v1'))) conflict()
      return null
    }
    const build = nativeBuild()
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
    reopen(rom, generationSnapshot(current, latest))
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
