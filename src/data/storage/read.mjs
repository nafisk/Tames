import fs from 'node:fs'
import {inflateRawSync} from 'node:zlib'
import {join} from 'node:path'
import {ownedGame} from '../lock.mjs'
import {checkPrivateDirectory, readPrivate} from '../files.mjs'
import {checkRef, checksum, filenames, limits, manifestPart} from '../../contracts/records.mjs'
import {decodeRecord} from './schema.mjs'

export function decodePart(bytes, manifest, part) {
  const meta = manifestPart(manifest, part)
  if (bytes instanceof Uint8Array && !(bytes.buffer instanceof SharedArrayBuffer) &&
      bytes.byteLength === meta.stored && checksum(bytes) === (meta.storedHash ?? meta.hash)) {
    if (meta.encoding === 'raw') return bytes
    const {buffer, engine} = inflateRawSync(bytes, {info: true, maxOutputLength: meta.decoded})
    if (engine.bytesWritten === bytes.length && buffer.length === meta.decoded &&
        checksum(buffer) === meta.hash) return buffer
  }
  throw Error('Invalid generation payload: ' + part)
}

export function verifyGeneration(dir, game, ref) {
  checkPrivateDirectory(dir)
  const data = readPrivate(join(dir, 'manifest.json'), limits.manifest)
  if (checksum(data) !== ref.hash) throw Error('Changed generation manifest')
  const manifest = decodeRecord(data, 'manifest', game, ref.id)
  const payloads = {}
  for (const [part, meta] of Object.entries(manifest.payloads)) {
    const bytes = readPrivate(join(dir, filenames[part]), meta.stored)
    payloads[part] = decodePart(bytes, manifest, part)
  }
  if (fs.readdirSync(dir).length !== Object.keys(manifest.payloads).length + 1)
    throw Error('Unexpected generation files')
  return {manifest, payloads}
}

export function readGeneration(lock, ref) {
  const game = ownedGame(lock)
  checkRef(ref)
  const dir = join(lock.dir, 'generations')
  checkPrivateDirectory(dir)
  const result = verifyGeneration(join(dir, ref.id), game, ref)
  lock.assertHeld()
  return result
}
