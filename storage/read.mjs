import fs from 'node:fs'
import {join} from 'node:path'
import {ownedGame} from './lock.mjs'
import {checkPrivateDirectory, readPrivate} from './files.mjs'
import {checkRef, checksum, decodeRecord, filenames, limits} from './schema.mjs'

export function verifyGeneration(dir, game, ref) {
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
  const result = verifyGeneration(join(dir, ref.id), game, ref)
  lock.assertHeld()
  return result
}
