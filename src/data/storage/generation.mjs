import fs from 'node:fs'
import {deflateRawSync} from 'node:zlib'
import {randomBytes} from 'node:crypto'
import {join} from 'node:path'
import {ownedGame, privateDirectory} from '../lock.mjs'
import {renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {verifyGeneration} from './read.mjs'
import {initializeIndex} from './index.mjs'
import {checkGame, checksum, filenames, limits} from '../../contracts/records.mjs'
import {encodeRecord} from './schema.mjs'
export {readGeneration} from './read.mjs'

// Copy each view once at the frame boundary, before doing any file work.
// Reject unbounded or shared backing storage rather than racing a producer.
export function ownCapture(snapshot) {
  const {payloads, ...metadata} = snapshot
  const copy = {}
  for (const [part, bytes] of Object.entries(payloads)) {
    if (!Object.hasOwn(filenames, part) || !(bytes instanceof Uint8Array) ||
        bytes.buffer instanceof SharedArrayBuffer || !bytes.length || bytes.length > limits[part])
      throw Error('Invalid capture payload')
    copy[part] = Buffer.from(bytes)
  }
  return {...structuredClone(metadata), payloads: copy}
}

export function describeGeneration(game, id, parent, capture, encoded = {}) {
  const {payloads, ...metadata} = capture
  const parts = {}
  for (const [part, bytes] of Object.entries(payloads)) {
    const packed = encoded[part]
    parts[part] = {decoded: bytes.length, hash: checksum(bytes), ...(packed ?
      {encoding: 'deflate', stored: packed.length, storedHash: checksum(packed)} :
      {encoding: 'raw', stored: bytes.length})}
  }
  return encodeRecord({...metadata, kind: 'manifest', version: 1, game, id, parent, payloads: parts})
}

export function prepareGeneration(snapshot, compress = false) {
  const capture = ownCapture(snapshot)
  // No live buffer or mutable metadata escapes this closure. A retry
  // stages the same frame without re-reading the emulator.
  return (lock, parent = null, renamed) => stageOwned(lock, capture, parent, renamed, compress)
}

export function stageGeneration(lock, snapshot, parent = null) {
  return prepareGeneration(snapshot)(lock, parent)
}

function stageOwned(lock, capture, parent, renamed, compress) {
  const game = ownedGame(lock)
  if (Object.hasOwn(capture, 'game')) checkGame(capture.game, game)
  const id = randomBytes(16).toString('hex')
  const encoded = {}
  if (compress) for (const part of ['state', 'frame']) {
    const raw = capture.payloads[part]
    const packed = deflateRawSync(raw, {level: 1})
    if (packed.length < raw.length) encoded[part] = packed
  }
  const manifest = describeGeneration(game, id, parent, capture, encoded)
  const ref = Object.freeze({id, hash: checksum(manifest)})
  initializeIndex(lock)
  const dir = privateDirectory(lock.dir, 'generations')
  syncDirectory(lock.dir)
  const temp = fs.mkdtempSync(join(dir, '.stage-'))
  try {
    for (const [part, bytes] of Object.entries(capture.payloads))
      writeNew(join(temp, filenames[part]), encoded[part] ?? bytes)
    writeNew(join(temp, 'manifest.json'), manifest)
    verifyGeneration(temp, game, ref)
    syncDirectory(temp)
    lock.assertHeld()
    renameExclusive(temp, join(dir, id))
  } catch (error) {
    fs.rmSync(temp, {force: true, recursive: true})
    throw error
  }
  // A failed directory sync can leave a complete but unreferenced copy.
  // It must never advance the checkpoint or trigger cleanup on its own.
  renamed?.(ref)
  syncDirectory(dir)
  lock.assertHeld()
  return ref
}
