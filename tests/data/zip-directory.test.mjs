import assert from 'node:assert/strict'
import test from 'node:test'
import {crc32, deflateRawSync} from 'node:zlib'
import {zipDirectory} from '../../src/data/library/zip-directory.mjs'
import {archive} from '../fixtures/archive.mjs'

const game = {name: 'game.gba', data: '123456789'}
const extra = Buffer.from([0xfe, 0xca, 2, 0, 1, 0])

function inspect({bytes}, onRead) {
  return zipDirectory({size: bytes.length, read(offset, count) {
    assert.ok(Number.isSafeInteger(offset) && Number.isSafeInteger(count))
    assert.ok(offset >= 0 && count >= 0 && count <= 128 * 1024 && offset + count <= bytes.length)
    onRead?.(offset, offset + count)
    return Buffer.from(bytes.subarray(offset, offset + count))
  }})
}

function invalid(file, reason) {
  assert.throws(() => inspect(file), {code: 'EZIP'}, reason)
}

test('stored and deflated ranges exclude local extras, descriptors and directory metadata', () => {
  const data = Buffer.alloc(4096, 7)
  const packed = deflateRawSync(data)
  const file = archive([{...game, localExtra: extra}, {name: 'sub/b.gba', method: 8,
    data, flags: 0x806, descriptor: 'signed', extra, localExtra: Buffer.alloc(0), comment: 'note'}])
  const entries = inspect(file)
  assert.equal(entries.length, 2)
  assert.partialDeepStrictEqual(entries[0], {offset: 0, start: 44, end: 53, method: 0,
    flags: 0, crc: 0xcbf43926, compressed: 9, size: 9, directory: false})
  assert.partialDeepStrictEqual(entries[1], {offset: 53, start: 92, end: file.directory - 16,
    method: 8, flags: 0x80e, crc: crc32(data), compressed: packed.length, size: data.length, directory: false})
  assert.deepEqual(file.bytes.subarray(entries[1].start, entries[1].end), packed)
})

test('a maximum comment and a directory larger than one read do not force payload scans', () => {
  const comment = Buffer.alloc(65535)
  comment.writeUInt32LE(0x06054b50, 100)
  const file = archive([{name: 'skip.bin', data: Buffer.alloc(1024 * 1024), comment},
    {name: 'notes.txt', comment}, {...game, comment}], comment)
  const [{start, end}] = file.records
  const entries = inspect(file, (from, to) => {
    assert.ok(to <= start + 128 * 1024 || from >= end - 128 * 1024, 'read inside ignored payload')
  })
  assert.equal(entries.length, 3)
  assert.equal(entries[2].end, file.directory)
})

test('structural inspection leaves DEFLATE and payload CRC verification to the selected stream', () => {
  const file = archive([{...game, method: 8, packed: Buffer.of(0xff), crc: 0}, {name: 'readme'}])
  const [entry] = inspect(file)
  assert.equal(entry.compressed, 1)
  assert.equal(entry.crc, 0)
})

test('all 256 records count, including directories, Apple metadata and unrelated files', () => {
  const members = [game, {name: 'sub/'}, {name: '__MACOSX/._game.gba'}, {name: '._game.gba'}]
  while (members.length < 256) members.push({name: members.length + '.txt'})
  assert.equal(inspect(archive(members)).length, 256)
  invalid(archive([...members, {name: '__MACOSX/._other'}]), '257 entries')
})

test('ordinary folders and regular files are distinguished before candidate filtering', () => {
  const file = archive([{name: 'one/'}, {name: 'two/', attributes: 0x10},
    {name: 'three/', mode: 0o40755}, {name: 'three/game.gba', mode: 0o100644}])
  assert.deepEqual(inspect(file).map(entry => entry.directory), [true, true, true, false])
})

test('ignored members cannot hide nested ZIPs, links, devices or other special files', () => {
  for (const name of ['sub/inner.zip', '__MACOSX/._inner.ZiP'])
    invalid(archive([game, {name}]), name)
  for (const mode of [0o120777, 0o10644, 0o20600, 0o60600, 0o140600])
    invalid(archive([game, {name: 'skip.txt', mode}]), mode.toString(8))
  invalid(archive([game, {name: 'link/', mode: 0o120777, attributes: 0x10}]), 'link posing as folder')
  for (const attributes of [8, 0x40, 0x400])
    invalid(archive([game, {name: 'volume', attributes}]), 'DOS attributes ' + attributes)
  for (const id of [0x000d, 0x756e]) {
    const link = Buffer.alloc(18)
    link.writeUInt16LE(id)
    link.writeUInt16LE(14, 2)
    link.writeUInt16LE(0o120777, 8)
    invalid(archive([game, {name: 'hidden', extra: link}]), 'Unix link')
  }
})

test('encryption, masked or unsupported flags and unknown compression fail on any entry', () => {
  for (const flags of [1, 0x20, 0x40, 0x2000, 0x8000])
    invalid(archive([game, {name: 'skip.bin', flags}]), 'flags ' + flags)
  for (const method of [9, 12, 99])
    invalid(archive([game, {name: 'skip.bin', method}]), 'method ' + method)
  invalid(archive([{...game, size: 10}]), 'unequal stored lengths')
})

test('local signatures, flags, method, CRC, lengths and raw name must match the directory', () => {
  for (const [at, mask] of [[0, 1], [7, 8], [8, 8], [14, 1], [18, 1], [22, 1], [26, 1], [30, 1]]) {
    const file = archive([game, {name: 'skip.txt', data: 'abc'}])
    file.bytes[file.records[1].offset + at] ^= mask
    invalid(file, 'local byte ' + at)
  }
})

test('bit 3 needs a complete matching signed or unsigned descriptor for either method', () => {
  for (const descriptor of ['signed', 'unsigned']) {
    for (const method of [0, 8]) {
      const member = {...game, method, descriptor}
      const file = archive([member])
      const [entry] = inspect(file)
      assert.equal(entry.flags, 8)
      assert.equal(entry.end, file.directory - (descriptor === 'signed' ? 16 : 12))
      for (const field of [0, 4, 8]) {
        const bad = archive([member])
        bad.bytes[bad.directory - 12 + field] ^= 1
        invalid(bad, descriptor + ' descriptor field ' + field)
        const local = archive([member])
        local.bytes.writeUInt32LE(1, 14 + field)
        invalid(local, descriptor + ' conflicting local field ' + field)
      }
    }
  }
  for (const length of [0, 11]) {
    const file = archive([{...game, flags: 8, packed: Buffer.concat([Buffer.from(game.data),
      Buffer.alloc(length)]), compressed: game.data.length}])
    file.bytes.fill(0, 14, 26)
    invalid(file, 'descriptor length ' + length)
  }
})

test('a matching descriptor cannot borrow its last word from the next local header', () => {
  // One payload byte, then an unsigned descriptor with CRC 0 and compressed length 1.
  // The next header signature would complete the declared uncompressed length.
  const packed = Buffer.alloc(9)
  packed.writeUInt32LE(1, 5)
  const file = archive([{name: 'a', flags: 8, method: 8, packed, compressed: 1, size: 0x04034b50}, game])
  file.bytes.fill(0, 14, 26)
  invalid(file, 'descriptor overlaps next local header')
})

test('the end record must end at EOF and describe the exact directory', () => {
  const {bytes} = archive([game])
  for (const length of [0, 21, bytes.length - 1]) invalid({bytes: bytes.subarray(0, length)}, 'truncated')
  invalid({bytes: Buffer.concat([bytes, Buffer.of(0)])}, 'undeclared trailing byte')
  for (const at of [0, 8, 10, 12, 16, 20]) {
    const file = archive([game])
    file.bytes[file.eocd + at] ^= 1
    invalid(file, 'end record byte ' + at)
  }
  for (const count of [1, 3]) {
    const file = archive([game, {name: 'skip.bin'}])
    file.bytes.writeUInt16LE(count, file.eocd + 8)
    file.bytes.writeUInt16LE(count, file.eocd + 10)
    invalid(file, 'wrong count ' + count)
  }
})

test('split archives and ZIP64 markers are refused in every record', () => {
  for (const [record, at, value] of [
    ['eocd', 4, 1], ['eocd', 6, 1], ['directory', 34, 1],
    ['eocd', 10, 0xffff], ['eocd', 12], ['eocd', 16],
    ['directory', 20], ['directory', 24], ['directory', 42], ['local', 18], ['local', 22]
  ]) {
    const file = archive([game])
    const offset = (record === 'local' ? 0 : file[record]) + at
    if (value === undefined) file.bytes.writeUInt32LE(0xffffffff, offset)
    else file.bytes.writeUInt16LE(value, offset)
    invalid(file, record + ' field ' + at)
  }
})

test('both extra areas reject malformed fields and ZIP64 even after an unknown field', () => {
  const zip64 = Buffer.concat([extra, Buffer.of(1, 0, 8, 0), Buffer.alloc(8)])
  for (const field of [zip64, Buffer.of(2, 0, 0), Buffer.of(2, 0, 1, 0)]) {
    invalid(archive([{...game, extra: field, localExtra: extra}]), 'directory extra')
    invalid(archive([{...game, extra, localExtra: field}]), 'local extra')
  }
})

test('truncated headers, variable fields and payloads cannot run into the next record', () => {
  for (const at of [0, 28, 30, 32, 42]) {
    const file = archive([game])
    if (at === 0) file.bytes[file.directory] ^= 1
    else if (at === 42) file.bytes.writeUInt32LE(file.directory - 1, file.directory + at)
    else file.bytes.writeUInt16LE(65535, file.directory + at)
    invalid(file, 'directory byte ' + at)
  }
  const local = archive([game])
  local.bytes.writeUInt16LE(65535, 28)
  invalid(local, 'truncated local extra')
  const overrun = {...game, size: 10, compressed: 10}
  invalid(archive([overrun]), 'payload overlaps directory')
  invalid(archive([overrun, {name: 'next'}]), 'payload overlaps next local header')
  const duplicate = archive([game, game])
  duplicate.bytes.writeUInt32LE(0, duplicate.records[1].central + 42)
  invalid(duplicate, 'two records refer to the same local header')
})

test('the end signature cannot be confused with a payload or comment', () => {
  const note = Buffer.alloc(20)
  note.writeUInt32LE(0x07064b50)
  assert.equal(inspect(archive([{...game, comment: note}])).length, 1)
  assert.deepEqual(inspect(archive([])), [])
  const empty = archive([])
  empty.bytes.writeUInt32LE(note.length, 16)
  invalid({bytes: Buffer.concat([note, empty.bytes])}, 'empty ZIP with a ZIP64 locator')
})

test('descriptor CRC equal to the optional signature does not consume the next header', () => {
  for (const descriptor of ['signed', 'unsigned']) {
    const file = archive([{...game, descriptor, crc: 0x08074b50}, {name: 'other'}])
    assert.equal(inspect(file).length, 2)
  }
})

test('the order on disk need not be central directory order', () => {
  const file = archive([game, {...game, name: 'test.gba', descriptor: 'unsigned'}])
  const [a, b] = file.records
  const first = file.bytes.slice(a.central, b.central)
  const second = file.bytes.slice(b.central, file.eocd)
  const bytes = Buffer.concat([file.bytes.subarray(0, file.directory), second, first, file.bytes.subarray(file.eocd)])
  assert.deepEqual(inspect({bytes}).map(e => e.offset), [b.offset, a.offset])
})

test('reject extra ZIP64 descriptor words even when the ZIP32 prefix matches', () => {
  for (const descriptor of ['signed', 'unsigned']) {
    const {bytes, directory, eocd} = archive([{name:'empty', descriptor}])
    bytes.writeUInt32LE(directory + 8, eocd + 16)
    invalid({bytes:Buffer.concat([bytes.subarray(0,directory),Buffer.alloc(8),bytes.subarray(directory)])})
  }
})

test('ZIP32 version hints can differ between writers without accepting ZIP64', () => {
  const file = archive([game])
  file.bytes.writeUInt16LE(10, 4)
  assert.equal(inspect(file).length, 1)
  file.bytes.writeUInt16LE(45, 4)
  invalid(file)
})
