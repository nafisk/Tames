import {isAbsolute, join} from 'node:path'
import {checkPrivateDirectory, readPrivate} from '../files.mjs'
import {checkGame, checkId, checkRef, expect, fields, filenames, hash, limits, manifestCodec, manifestPart,
  number, recordCodec, text} from '../../contracts/records.mjs'

export function emptyIndex(game) {
  checkGame(game)
  return {kind: 'index', version: 1, game: {...game}, revision: 0, activity: null,
    histories: [], slots: [null, null, null], undo: null, pins: [], migration: null}
}

function validateIndex(index) {
  fields(index, ['kind', 'version', 'game', 'revision', 'activity', 'histories', 'slots',
    'undo', 'pins', 'migration'])
  number(index.revision)
  const {activity, migration} = index
  if (activity !== null) {
    fields(activity, ['order', 'path', 'playedAt'])
    number(activity.order, 1)
    number(activity.playedAt, 0, 8640000000000000)
    // External ROM location only. Never use this as a storage reference.
    text(activity.path, 4096)
    expect(isAbsolute(activity.path), 'game location')
  }
  const seen = new Map()
  function visit(ref) {
    checkRef(ref)
    expect(!seen.has(ref.id) || seen.get(ref.id) === ref.hash, 'conflicting references')
    seen.set(ref.id, ref.hash)
  }
  expect(Array.isArray(index.histories) && index.histories.length <= 64, 'histories')
  const builds = new Set()
  for (const entry of index.histories) {
    fields(entry, ['fingerprint', 'current', 'previous'])
    hash(entry.fingerprint)
    expect(!builds.has(entry.fingerprint), 'duplicate history')
    builds.add(entry.fingerprint)
    visit(entry.current)
    if (entry.previous !== null) {
      visit(entry.previous)
      expect(entry.previous.id !== entry.current.id, 'previous checkpoint')
    }
  }
  expect(Array.isArray(index.slots) && index.slots.length === 3, 'slots')
  for (const slot of index.slots) {
    if (slot === null) continue
    fields(slot, ['name', 'locked', 'ref'])
    text(slot.name, 128, 0)
    expect(typeof slot.locked === 'boolean', 'slot lock')
    visit(slot.ref)
  }
  if (index.undo !== null) visit(index.undo)
  expect(Array.isArray(index.pins) && index.pins.length <= 128, 'recovery copies')
  for (const pin of index.pins) visit(pin)
  if (migration !== null) {
    fields(migration, ['digest', 'checkpoint', 'battery', 'phase', 'revision', 'ref'])
    expect(migration.digest === index.game.digest, 'migration identity')
    expect(migration.checkpoint !== null || migration.battery !== null, 'migration evidence')
    if (migration.checkpoint !== null) hash(migration.checkpoint)
    if (migration.battery !== null) hash(migration.battery)
    expect(['staged', 'converted', 'verified'].includes(migration.phase), 'migration phase')
    number(migration.revision, 1, index.revision)
    visit(migration.ref)
  }
  if (!index.revision) expect(!seen.size && activity === null, 'initial index')
}

const indexCodec = recordCodec('index', validateIndex)

export function encodeRecord(value) {
  if (value.kind === 'index') return indexCodec.encode(value)
  if (value.kind === 'manifest') return manifestCodec.encode(value)
  throw Error('Unknown save kind')
}

export function decodeRecord(bytes, kind, game, id) {
  expect(kind === 'index' || kind === 'manifest', 'record size')
  return (kind === 'index' ? indexCodec : manifestCodec).decode(bytes, game, id)
}

export function readGenerationPart(dir, id, part, manifest) {
  checkId(id)
  expect(part === 'manifest' || Object.hasOwn(filenames, part), 'payload name')
  const folder = join(dir, 'generations', id)
  for (const path of [dir, join(dir, 'generations'), folder]) checkPrivateDirectory(path)
  if (part === 'manifest') return readPrivate(join(folder, 'manifest.json'), limits.manifest)
  expect(manifest?.id === id, 'generation identity')
  return readPrivate(join(folder, filenames[part]), manifestPart(manifest, part).stored)
}
