import fs from 'node:fs'
import {deflateRawSync} from 'node:zlib'
import {randomBytes} from 'node:crypto'
import {join} from 'node:path'
import {ownedGame, privateDirectory} from '../lock.mjs'
import {openWindowsFile} from '../../systems/identity.mjs'
import {createPrivateDirectory, publishWindowsDirectory, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {verifyGeneration} from './read.mjs'
import {checkSaveOwner, initializeIndex, initializeIndexV2, ownedIndexesV2} from './index.mjs'
import {checkGame, checkGenerationCapture, checksum, filenames} from '../../contracts/records.mjs'
import {saveProfile} from '../../systems/mgba/compat.mjs'
import {encodeRecord} from './schema.mjs'
export {readGeneration} from './read.mjs'

// Copy each view once at the frame boundary, before doing any file work.
// Reject unbounded or shared backing storage rather than racing a producer.
export function ownCapture(snapshot, game = snapshot.game, lookup = saveProfile) {
  const views = checkGenerationCapture(snapshot, game, lookup)
  const {payloads, ...metadata} = snapshot
  const copy = {}
  for (const [part, bytes] of Object.entries(views)) copy[part] = Buffer.from(bytes)
  return {...structuredClone(metadata), payloads: copy}
}

export function describeGeneration(game, id, parent, capture, encoded = {}, lookup = saveProfile) {
  const payloads = checkGenerationCapture(capture, game, lookup)
  const {payloads: _, ...metadata} = capture
  encoded = {...encoded}
  for (const [part, packed] of Object.entries(encoded)) {
    if (!['state', 'frame'].includes(part) || !(packed instanceof Uint8Array) ||
        packed.buffer instanceof SharedArrayBuffer || !packed.length || packed.length >= payloads[part].length)
      throw Error('Invalid compressed capture payload')
  }
  const parts = {}
  for (const [part, bytes] of Object.entries(payloads)) {
    const packed = encoded[part]
    parts[part] = {decoded: bytes.length, hash: checksum(bytes), ...(packed ?
      {encoding: 'deflate', stored: packed.length, storedHash: checksum(packed)} :
      {encoding: 'raw', stored: bytes.length})}
  }
  const version = Object.hasOwn(metadata, 'aspect') ? 2 : 1
  return encodeRecord({...metadata, kind: 'manifest', version, game, id, parent, payloads: parts}, lookup)
}

export function prepareGeneration(snapshot, compress = false, game = snapshot.game) {
  return prepare(snapshot, compress, game, initializeIndex)
}

export function prepareGenerationV2(snapshot, compress, game, positions) {
  if (!positions?.destination) throw Error('Missing save destination.')
  return prepare(snapshot, compress, game, initializeIndexV2, positions)
}

// A trial may need a new build's serialization before the active pointer
// can be resolved. Never initialize or replace an index while staging it.
export function stageHistoryV2(lock, snapshot, positions, source) {
  const game = ownedGame(lock)
  function checked() {
    const {current} = ownedIndexesV2(lock)
    const row = current.histories.find(item => item.fingerprint === source.source)
    if (!positions.destination || source.revision !== current.revision + 1 ||
        ![row?.current,row?.previous].some(ref => ref?.id === source.ref.id && ref.hash === source.ref.hash))
      throw Error('The selected history changed.')
  }
  return prepare(snapshot, true, game, checked, positions)(lock,source.ref.id)
}

function prepare(snapshot, compress, game, initialize, positions) {
  const lookup = positions?.saveProfile ?? saveProfile
  const capture = ownCapture(snapshot, game, lookup)
  const expected = capture.game ?? {...game}
  if (positions) {
    const {payloads, ...manifest} = capture
    positions.check({game}, {manifest:{...manifest, game}, payloads}, positions.destination)
  }
  // No live buffer or mutable metadata escapes this closure. A retry
  // stages the same frame without re-reading the emulator.
  return (lock, parent = null, renamed) => stageOwned(lock, capture, parent, renamed, compress, expected, initialize, lookup)
}

export function stageGeneration(lock, snapshot, parent = null) {
  return prepareGeneration(snapshot, false, ownedGame(lock))(lock, parent)
}

function stageOwned(lock, capture, parent, renamed, compress, expected, initialize, lookup) {
  const game = ownedGame(lock)
  checkGame(expected, game)
  const id = randomBytes(16).toString('hex')
  const encoded = {}
  if (compress) for (const part of ['state', 'frame']) {
    const raw = capture.payloads[part]
    try {
      const packed = deflateRawSync(raw, {level: 1, maxOutputLength: raw.length})
      if (packed.length < raw.length) encoded[part] = packed
    } catch (error) {
      // Incompressible data is already valid in the raw representation.
      if (error.code !== 'ERR_BUFFER_TOO_LARGE') throw error
    }
  }
  const manifest = describeGeneration(game, id, parent, capture, encoded, lookup)
  const ref = Object.freeze({id, hash: checksum(manifest)})
  checkSaveOwner(lock)
  initialize(lock)
  const dir = privateDirectory(lock.dir, 'generations')
  const windows = process.platform === 'win32'
  if (!windows) syncDirectory(lock.dir)
  const temp = windows ? join(dir, '.stage-' + id) : fs.mkdtempSync(join(dir, '.stage-'))
  if (windows) createPrivateDirectory(temp)
  try {
    for (const [part, bytes] of Object.entries(capture.payloads))
      writeNew(join(temp, filenames[part]), encoded[part] ?? bytes)
    writeNew(join(temp, 'manifest.json'), manifest)
    if (windows) {
      publishWindowsDirectory(lock, temp, join(dir, id), stage => {
        verifyGeneration(stage, game, ref, lookup)
        checkSaveOwner(lock)
        return true
      })
    } else {
      verifyGeneration(temp, game, ref, lookup)
      syncDirectory(temp)
      checkSaveOwner(lock)
      renameExclusive(temp, join(dir, id))
    }
  } catch (error) {
    if (!windows) fs.rmSync(temp, {force: true, recursive: true})
    else if (error.code !== 'EUNCERTAIN') {
      // Never recursively remove an unknown child or a moved stage.
      const folder = openWindowsFile(temp, 'directory')
      try {
        checkSaveOwner(lock)
        for (const part of Object.keys(capture.payloads)) fs.rmSync(join(temp, filenames[part]), {force:true})
        fs.rmSync(join(temp, 'manifest.json'), {force:true})
      } finally { folder.close() }
      fs.rmdirSync(temp)
    }
    throw error
  }
  // A failed directory sync can leave a complete but unreferenced copy.
  // It must never advance the checkpoint or trigger cleanup on its own.
  renamed?.(ref)
  if (!windows) syncDirectory(dir)
  lock.assertHeld()
  return ref
}
