import fs from 'node:fs'
import {extname, resolve} from 'node:path'
import {checksum} from '../contracts/records.mjs'

export const gbaMinBytes = 192
export const gbaMaxBytes = 32 * 1024 * 1024
export const gbaLimits = Object.freeze({minBytes: gbaMinBytes, maxBytes: gbaMaxBytes})

function gbaBytes(rom) {
  if (!(rom instanceof Uint8Array) || rom.buffer instanceof SharedArrayBuffer)
    throw Error('Expected an uncompressed GBA ROM up to 32 MiB.')
  return Buffer.isBuffer(rom) ? rom : Buffer.from(rom.buffer, rom.byteOffset, rom.byteLength)
}

// Mirror the pinned core's cartridge probe. An unfixed homebrew header can
// have an empty logo area. A firmware interrupt table is never a cartridge.
export function validateGba(rom) {
  const bytes = gbaBytes(rom)
  if (bytes.length < gbaMinBytes || bytes.length > gbaMaxBytes)
    throw Error('Expected an uncompressed GBA ROM up to 32 MiB.')
  if (bytes[3] !== 0xea || (bytes[0xb2] !== 0x96 && bytes.subarray(4, 0xa0).some(Boolean)))
    throw Error('Invalid GBA header. Select an uncompressed .gba game.')
  for (let offset = 2; offset < 28; offset += 4) {
    if (bytes.readUInt16LE(offset) !== 0xea00) return
  }
  throw Error('Expected a game cartridge, found a firmware image.')
}

export function identifyGba(rom) {
  const bytes = gbaBytes(rom)
  validateGba(bytes)
  return Object.freeze({system: 'gba', digest: checksum(bytes)})
}

export function readGba(path, options) {
  return readCartridge(path, {extension: '.gba', ...gbaLimits, identify: identifyGba},
    '192 bytes through 32 MiB', options)
}

export function readCartridge(path, {extension, minBytes, maxBytes, identify}, range, {noFollow = false} = {}) {
  if (typeof path !== 'string' || !path || path.includes('\0') || !path.isWellFormed() ||
      extname(path).toLowerCase() !== extension)
    throw Error('Select an uncompressed ' + extension + ' file.')
  const location = resolve(path)
  // O_NONBLOCK lets us inspect a named pipe without waiting for a writer.
  const fd = fs.openSync(location, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK |
    (noFollow ? fs.constants.O_NOFOLLOW : 0))
  try {
    const before = fs.fstatSync(fd, {bigint: true})
    if (!before.isFile() || before.size < minBytes || before.size > maxBytes)
      throw Error('Expected a regular ' + extension + ' file from ' + range + '.')
    const rom = Buffer.alloc(Number(before.size))
    const changed = 'The game changed while being read. Retry the open.'
    let offset = 0
    while (offset < rom.length) {
      const count = fs.readSync(fd, rom, offset, rom.length - offset, offset)
      if (!count) throw Error(changed)
      offset += count
    }
    const after = fs.fstatSync(fd, {bigint: true})
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs)
      throw Error(changed)
    const identity = identify(rom)
    return {location, rom, identity}
  } finally {
    fs.closeSync(fd)
  }
}
