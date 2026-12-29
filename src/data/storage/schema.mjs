import {isAbsolute, join} from 'node:path'
import {decodeGbClock} from '../../systems/mgba/gb-clock.mjs'
import {checkPrivateDirectory, readPrivate} from '../files.mjs'
import {checkGame, checkId, checkRef, checksum, expect, fields, filenames, hash, limits,
  manifestCodecFor, manifestPart, number, recordCodec, text} from '../../contracts/records.mjs'
import {saveProfile} from '../../systems/mgba/compat.mjs'

export function emptyIndex(game) {
  checkGame(game)
  return {kind: 'index', version: 1, game: {...game}, revision: 0, activity: null,
    histories: [], slots: [null, null, null], undo: null, pins: [], migration: null}
}

export function emptyIndexV2(game) {
  return {...emptyIndex(game), version: 2, slots: [null, null, null, null], preReset: null, automatic: 'empty'}
}

const indexFields = ['kind', 'version', 'game', 'revision', 'activity', 'histories', 'slots',
  'undo', 'pins', 'migration']
const activityFields = ['order', 'path', 'playedAt']
const historyLimit = 64

// Refuse an unsupported destination before opening or staging. Never
// discard another build's history to make room for a new writer.
export function requireHistoryRoom(index, destination) {
  if (index.histories.length >= historyLimit &&
      !index.histories.some(row => row.fingerprint === destination))
    throw Object.assign(Error('No space for another build history.'), {code:'EHISTORY'})
}

function validateAutomatic(index) {
  const {automatic, histories} = index
  if (automatic === 'empty') {
    // A manual-only index may still protect Undo Load. Evidence of a lost
    // checkpoint must never be converted to permission to start a new game.
    expect(!histories.length && !index.activity && !index.migration && !index.preReset &&
      !index.pins.length && (!index.undo || index.slots.some(Boolean)), 'empty automatic position')
    return
  }
  const currents = new Map(histories.map(row => [row.current.id, row]))
  expect(currents.size === histories.length, 'duplicate current generation')
  if (automatic === 'unresolved') {
    expect(histories.length > 1, 'unresolved automatic position')
    return
  }
  fields(automatic, ['fingerprint', 'ref'])
  hash(automatic.fingerprint)
  checkRef(automatic.ref)
  const match = currents.get(automatic.ref.id)
  expect(match?.fingerprint === automatic.fingerprint && match.current.hash === automatic.ref.hash,
    'automatic position')
}

function validateIndex(index) {
  const v2 = index.version === 2
  const hasFallback = v2 && Object.hasOwn(index, 'fallback')
  const extra = hasFallback ? ['fallback'] : []
  const hasAutosaves = v2 && Object.hasOwn(index, 'autosaves')
  if (hasAutosaves) extra.push('autosaves')
  fields(index, v2 ? [...indexFields, 'automatic', 'preReset', ...extra] : indexFields)
  number(index.revision)
  const {activity, migration} = index
  if (activity !== null) {
    fields(activity, v2 ? [...activityFields, 'visibility'] : activityFields)
    if (v2 && activity.visibility !== null) number(activity.visibility)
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
  expect(Array.isArray(index.histories) && index.histories.length <= historyLimit, 'histories')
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
  expect(Array.isArray(index.slots) && index.slots.length === (v2 ? 4 : 3), 'slots')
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
  if (v2) {
    if (index.preReset !== null) visit(index.preReset)
    validateAutomatic(index)
    // Older v2 copies omit the list. Keep their exact encoding until the
    // first timed checkpoint, including when replaying an older journal.
    if (hasAutosaves) {
      const entries = index.autosaves
      expect(index.automatic?.ref && Array.isArray(entries) && entries.length > 0 && entries.length <= 5,
        'autosaves')
      const ids = new Set()
      for (const entry of entries) {
        fields(entry, ['fingerprint', 'ref'])
        visit(entry.ref)
        expect(builds.has(entry.fingerprint) && !ids.has(entry.ref.id), 'autosave position')
        ids.add(entry.ref.id)
      }
    }
    if (hasFallback) {
      const prior = index.fallback
      fields(prior, ['fingerprint', 'ref'])
      hash(prior.fingerprint)
      visit(prior.ref)
      const row = index.histories.find(entry => entry.fingerprint === prior.fingerprint)
      expect(index.automatic?.ref && prior.ref.id !== index.automatic.ref.id &&
        row && (row.current.id === prior.ref.id || row.previous?.id === prior.ref.id), 'automatic fallback')
    }
  }
  if (!index.revision) expect(!seen.size && activity === null, 'initial index')
}

// The installed index codec stays on v1 independently of the manifest.
// A caller must choose the v2 decoder explicitly, even for a previous copy.
export const indexV1Codec = recordCodec('index', validateIndex)
export const indexV2Codec = recordCodec('index', validateIndex, 2)

export function encodeRecord(value, lookup = saveProfile) {
  if (value.kind === 'index') return indexV1Codec.encode(value)
  if (value.kind === 'manifest') return manifestCodecFor(lookup).encode(value)
  throw Error('Unknown save kind')
}

export function decodeRecord(bytes, kind, game, id, lookup = saveProfile) {
  expect(kind === 'index' || kind === 'manifest', 'record size')
  return (kind === 'index' ? indexV1Codec : manifestCodecFor(lookup)).decode(bytes, game, id)
}

export function readGenerationPart(dir, id, part, manifest, lookup = saveProfile) {
  checkId(id)
  expect(part === 'manifest' || Object.hasOwn(filenames, part), 'payload name')
  const folder = join(dir, 'generations', id)
  for (const path of [dir, join(dir, 'generations'), folder]) checkPrivateDirectory(path)
  if (part === 'manifest') return readPrivate(join(folder, 'manifest.json'), limits.manifest)
  expect(manifest?.id === id, 'generation identity')
  const meta = manifestPart(manifest, part, lookup)
  const bytes = readPrivate(join(folder, filenames[part]), meta.stored)
  if (part === 'clock' && manifest.game.system !== 'gba') {
    expect(checksum(bytes) === meta.hash, 'clock checksum')
    decodeGbClock(manifest.game.system, bytes)
  }
  return bytes
}
