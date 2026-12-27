// ZIP32 only. Offsets refer to the same open source, never to extracted paths.
const sentinel = 0xffffffff
const invalid = () => { throw Object.assign(Error('Unsupported or damaged ZIP archive.'), {code: 'EZIP'}) }

function range(source, offset, length, limit) {
  if (offset > limit - length) invalid()
  return source.read(offset, length)
}

function directoryBounds(source) {
  if (source.size < 22 || source.size >= sentinel) invalid()
  const length = Math.min(source.size, 22 + 0xffff)
  const tail = source.read(source.size - length, length)
  let result
  for (let i = length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== 0x06054b50 || i + 22 + tail.readUInt16LE(i + 20) !== length) continue
    const count = tail.readUInt16LE(i + 10)
    const start = tail.readUInt32LE(i + 16)
    const end = source.size - length + i
    // A second plausible end record makes the member list ambiguous.
    if (result || tail.readUInt32LE(i + 4) !== 0 || count !== tail.readUInt16LE(i + 8) ||
        count > 256 || start + tail.readUInt32LE(i + 12) !== end) invalid()
    result = {start, end, count}
  }
  // The directory must occupy the complete span up to the end record,
  // leaving no room for a ZIP64 locator, even for an empty archive.
  if (!result || (result.count === 0 && result.start !== 0)) invalid()
  return result
}

function special(mode) {
  const type = mode & 0xf000
  return type && type !== 0x8000 && type !== 0x4000
}

function checkExtra(fields, offset, directory) {
  let unicode
  for (let i = 0; i < fields.length;) {
    if (i + 4 > fields.length) invalid()
    const id = fields.readUInt16LE(i)
    const length = fields.readUInt16LE(i + 2)
    i += 4
    // ZIP64, encryption, and Unix extensions encoding links or devices.
    if (i + length > fields.length || id === 1 || id === 0x9901 || id === 0x0017 ||
        (id === 0x000d && length !== 12)) invalid()
    if (id === 0x756e) {
      if (length !== 14 || fields.readUInt32LE(i + 6)) invalid()
      const mode = fields.readUInt16LE(i + 4)
      if (special(mode) || ((mode & 0xf000) && !!(mode & 0x4000) !== directory)) invalid()
    }
    if (id === 0x7075) {
      if (unicode || !length) invalid()
      unicode = {offset: offset + i, length}
    }
    i += length
  }
  return unicode
}

function checkDescriptor(source, entry, limit) {
  const {end, crc, compressed, size} = entry
  const bytes = range(source, end, 12, limit)
  const first = bytes.readUInt32LE(0)
  const second = bytes.readUInt32LE(4)
  const third = bytes.readUInt32LE(8)
  // The optional signature is also a possible CRC.
  if (limit === end + 12 && first === crc && second === compressed && third === size) return
  if (limit !== end + 16 || first !== 0x08074b50 || second !== crc || third !== compressed ||
      range(source, end + 12, 4, limit).readUInt32LE(0) !== size) invalid()
}

function member(source, header, nameOffset, limit) {
  const flags = header.readUInt16LE(8)
  const method = header.readUInt16LE(10)
  const crc = header.readUInt32LE(16)
  const compressed = header.readUInt32LE(20)
  const size = header.readUInt32LE(24)
  const nameLength = header.readUInt16LE(28)
  const extraLength = header.readUInt16LE(30)
  const attributes = header.readUInt16LE(38)
  const mode = header.readUInt16LE(40)
  const offset = header.readUInt32LE(42)
  // Permit UTF-8, data descriptors and the two DEFLATE option bits.
  const allowedFlags = 0x0808 | (method === 8 ? 6 : 0)
  const specialAttributes = 0x0008 | 0x0040 | 0x0400 // volume, device, reparse point
  if (header.readUInt16LE(34) || !nameLength || header[6] >= 45 ||
      compressed === sentinel || size === sentinel || (method !== 0 && method !== 8) ||
      (flags & ~allowedFlags) || (!method && compressed !== size) ||
      (attributes & specialAttributes) || special(mode)) invalid()

  const local = range(source, offset, 30, limit)
  if (local.readUInt32LE(0) !== 0x04034b50 || local[4] >= 45 ||
      !local.subarray(6, 10).equals(header.subarray(8, 12)) ||
      local.readUInt16LE(26) !== nameLength) invalid()
  for (const field of [14, 18, 22]) {
    const value = local.readUInt32LE(field)
    if (value !== header.readUInt32LE(field + 2) && !((flags & 8) && value === 0)) invalid()
  }
  const localExtraLength = local.readUInt16LE(28)
  const localExtraOffset = offset + 30 + nameLength
  const start = localExtraOffset + localExtraLength
  const end = start + compressed
  if (end > limit) invalid()
  const name = source.read(nameOffset, nameLength)
  if (!name.equals(source.read(offset + 30, nameLength))) invalid()
  const directory = name.at(-1) === 47 || name.at(-1) === 92
  const extraOffset = nameOffset + nameLength
  const unicode = extraLength ? checkExtra(source.read(extraOffset, extraLength), extraOffset, directory) : undefined
  const localUnicode = localExtraLength
    ? checkExtra(source.read(localExtraOffset, localExtraLength), localExtraOffset, directory) : undefined
  if (directory ? (size || crc || (mode & 0xf000) === 0x8000)
    : ((attributes & 16) || (mode & 0xf000) === 0x4000 || /\.zip$/i.test(name.subarray(-4).toString('latin1')))) invalid()

  return {offset, start, end, flags, method, crc, compressed, size, directory,
    nameOffset, nameLength, unicode, localUnicode}
}

export function zipDirectory(source) {
  const {start, end, count} = directoryBounds(source)
  const entries = []
  let cursor = start
  for (let i = 0; i < count; i++) {
    const header = range(source, cursor, 46, end)
    if (header.readUInt32LE(0) !== 0x02014b50) invalid()
    const nameOffset = cursor + 46
    cursor = nameOffset + header.readUInt16LE(28) + header.readUInt16LE(30) + header.readUInt16LE(32)
    if (cursor > end) invalid()
    entries.push(member(source, header, nameOffset, start))
  }
  if (cursor !== end) invalid()

  // Directory order need not match the order on disk. Include local headers
  // and optional descriptors in the overlap check, even for ignored entries.
  let next = start
  for (const entry of entries.toSorted((a, b) => b.offset - a.offset)) {
    if (entry.flags & 8) checkDescriptor(source, entry, next)
    else if (entry.end !== next) invalid()
    next = entry.offset
  }
  if (next !== 0) invalid()
  return entries
}
