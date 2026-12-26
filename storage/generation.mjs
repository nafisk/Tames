import fs from 'node:fs'
import {randomBytes} from 'node:crypto'
import {join} from 'node:path'
import {ownedGame, privateDirectory} from './lock.mjs'
import {checkPrivateDirectory, readPrivate, renameExclusive, syncDirectory, writeNew} from './files.mjs'
import {initializeIndex} from './index.mjs'
import {checkRef, checksum, decodeRecord, encodeRecord, filenames, limits} from './schema.mjs'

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

function describe(game, id, parent, capture) {
  const {payloads, ...metadata} = capture
  const parts = {}
  for (const [part, bytes] of Object.entries(payloads))
    parts[part] = {encoding: 'raw', stored: bytes.length, decoded: bytes.length, hash: checksum(bytes)}
  return encodeRecord({...metadata, kind: 'manifest', version: 1, game, id, parent, payloads: parts})
}

function verify(dir, game, ref) {
  checkPrivateDirectory(dir)
  const data = readPrivate(join(dir, 'manifest.json'), limits.manifest)
  if (checksum(data) !== ref.hash) throw Error('Changed generation manifest')
  const manifest = decodeRecord(data, 'manifest', game, ref.id)
  const payloads = {}
  if (fs.readdirSync(dir).length !== Object.keys(manifest.payloads).length + 1)
    throw Error('Unexpected generation files')
  for (const [part, meta] of Object.entries(manifest.payloads)) {
    const bytes = readPrivate(join(dir, filenames[part]), meta.stored)
    if (bytes.length !== meta.stored || checksum(bytes) !== meta.hash)
      throw Error('Invalid generation payload: ' + part)
    payloads[part] = bytes
  }
  return {manifest, payloads}
}

export function readGeneration(lock, ref) {
  const game = ownedGame(lock)
  checkRef(ref)
  const dir = join(lock.dir, 'generations')
  checkPrivateDirectory(dir)
  const result = verify(join(dir, ref.id), game, ref)
  lock.assertHeld()
  return result
}

export function stageGeneration(lock, snapshot, parent = null) {
  const game = ownedGame(lock)
  const capture = ownCapture(snapshot)
  const id = randomBytes(16).toString('hex')
  const manifest = describe(game, id, parent, capture)
  const ref = Object.freeze({id, hash: checksum(manifest)})
  initializeIndex(lock)
  const dir = privateDirectory(lock.dir, 'generations')
  syncDirectory(lock.dir)
  const temp = fs.mkdtempSync(join(dir, '.stage-'))
  try {
    for (const [part, bytes] of Object.entries(capture.payloads))
      writeNew(join(temp, filenames[part]), bytes)
    writeNew(join(temp, 'manifest.json'), manifest)
    verify(temp, game, ref)
    syncDirectory(temp)
    lock.assertHeld()
    renameExclusive(temp, join(dir, id))
  } catch (error) {
    fs.rmSync(temp, {force: true, recursive: true})
    throw error
  }
  // A failed directory sync can leave a complete but unreferenced copy.
  // It must never advance the checkpoint or trigger cleanup on its own.
  syncDirectory(dir)
  lock.assertHeld()
  return ref
}
