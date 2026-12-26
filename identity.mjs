import {createHash} from 'node:crypto'
import fs from 'node:fs'
import {extname, resolve} from 'node:path'

const maxBytes = 32 * 1024 * 1024

// Mirror the pinned core's cartridge probe. An unfixed homebrew header can
// have an empty logo area. A firmware interrupt table is never a cartridge.
export function validateGba(rom) {
  if (!Buffer.isBuffer(rom) || rom.length < 192 || rom.length > maxBytes)
    throw Error('Expected an uncompressed GBA ROM up to 32 MiB.')
  if (rom[3] !== 0xea || (rom[0xb2] !== 0x96 && rom.subarray(4, 0xa0).some(Boolean)))
    throw Error('Invalid GBA header. Select an uncompressed .gba game.')
  for (let offset = 2; offset < 28; offset += 4) {
    if (rom.readUInt16LE(offset) !== 0xea00) return
  }
  throw Error('Expected a game cartridge, found a firmware image.')
}

export function readGba(path, {noFollow = false} = {}) {
  if (typeof path !== 'string' || extname(path).toLowerCase() !== '.gba')
    throw Error('Select an uncompressed .gba file.')
  const location = resolve(path)
  // O_NONBLOCK lets us inspect a named pipe without waiting for a writer.
  const fd = fs.openSync(location, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK |
    (noFollow ? fs.constants.O_NOFOLLOW : 0))
  try {
    const before = fs.fstatSync(fd, {bigint: true})
    if (!before.isFile() || before.size < 192 || before.size > maxBytes)
      throw Error('Expected a regular .gba file from 192 bytes through 32 MiB.')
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
    validateGba(rom)
    const digest = createHash('sha256').update(rom).digest('hex')
    return {location, rom, identity: {system: 'gba', digest}}
  } finally {
    fs.closeSync(fd)
  }
}
