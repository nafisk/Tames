import {crc32, deflateRawSync} from 'node:zlib'

// Names may be raw bytes. Keep physical offsets independent of declared sizes
// so tests can also build misleading headers and damaged payloads.
export function archive(entries, comment = '') {
  const members = [], headers = [], records = []
  let directory = 0, length = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '')
    const extra = Buffer.from(entry.extra ?? '')
    const localExtra = Buffer.from(entry.localExtra ?? extra)
    const note = Buffer.from(entry.comment ?? '')
    const method = entry.method ?? 0
    const packed = entry.packed ?? (method === 8 ? deflateRawSync(data) : data)
    const flags = (entry.flags ?? 0) | (entry.descriptor ? 8 : 0)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(entry.crc ?? crc32(data), 14)
    local.writeUInt32LE(entry.compressed ?? packed.length, 18)
    local.writeUInt32LE(entry.size ?? data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(localExtra.length, 28)

    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50)
    header.writeUInt16LE(entry.mode === undefined ? 20 : 0x0314, 4)
    local.copy(header, 6, 4, 28)
    header.writeUInt16LE(extra.length, 30)
    header.writeUInt16LE(note.length, 32)
    header.writeUInt32LE((entry.mode ?? 0) * 65536 + (entry.attributes ?? 0), 38)
    header.writeUInt32LE(directory, 42)

    const descriptor = Buffer.alloc(entry.descriptor ? (entry.descriptor === 'signed' ? 16 : 12) : 0)
    if (entry.descriptor) {
      if (descriptor.length === 16) descriptor.writeUInt32LE(0x08074b50)
      local.copy(descriptor, descriptor.length - 12, 14, 26)
      local.fill(0, 14, 26)
    }
    const start = directory + local.length + name.length + localExtra.length
    const end = start + packed.length
    records.push({offset: directory, start, end, central: length})
    members.push(local, name, localExtra, packed, descriptor)
    headers.push(header, name, extra, note)
    directory = end + descriptor.length
    length += header.length + name.length + extra.length + note.length
  }

  for (const record of records) record.central += directory
  const tail = Buffer.from(comment)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(length, 12)
  end.writeUInt32LE(directory, 16)
  end.writeUInt16LE(tail.length, 20)
  const bytes = Buffer.concat([...members, ...headers, end, tail])
  return {bytes, records, directory, eocd: directory + length}
}
