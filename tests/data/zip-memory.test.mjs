import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {hash} from 'node:crypto'
import fs from 'node:fs'
import {join} from 'node:path'
import test from 'node:test'
import {crc32, deflateRawSync} from 'node:zlib'
import {withSource} from '../../src/data/library/source.mjs'
import {readZipGame} from '../../src/data/library/zip-stream.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {archive} from '../fixtures/archive.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const MiB = 1024 * 1024
const limit = 32 * MiB
const name = 'game.gba'

function measure(t, label, path, env, expected) {
  const output = execFileSync(process.execPath, [import.meta.filename, 'measure', path, expected],
    {env, encoding: 'utf8', timeout: 15000})
  const {idle, peak} = JSON.parse(output)
  const growth = (peak - idle) * 1024
  t.diagnostic(label + ' peak above idle ' + (growth / MiB).toFixed(2) + ' MiB')
  assert.ok(idle > 0 && peak >= idle && growth <= 2 * limit + 32 * MiB,
    label + ' RSS in KiB ' + output)
}

if (process.argv[2] === 'measure') {
  // Each child starts with modules loaded and no fixture allocations.
  const [path, expected] = process.argv.slice(3)
  const idle = process.resourceUsage().maxRSS
  const read = withSource(path, source => readZipGame(source, 0))
  if (expected === 'EZIP') await assert.rejects(read, {code: 'EZIP'})
  else {
    const {game, rom} = await read
    assert.equal(game.digest, expected)
    assert.equal(hash('sha256', rom), expected)
  }
  process.stdout.write(JSON.stringify({idle, peak: process.resourceUsage().maxRSS}))
} else {
  test('a small stored game stays within the RSS budget alone and beside 512 MiB', t => {
    const {root, env} = storageFixture(t)
    const path = join(root, 'small.zip')
    const game = {name, data: testRom()}
    const digest = hash('sha256', game.data)
    fs.writeFileSync(path, archive([game]).bytes)
    measure(t, 'Small game', path, env, digest)

    const size = 512 * MiB
    const zeros = Buffer.alloc(MiB)
    let crc = 0
    for (let i = 0; i < size; i += zeros.length) crc = crc32(zeros, crc)
    const ignored = {name: 'notes.bin', size, compressed: size, crc}
    const {bytes, directory, eocd} = archive([game, ignored])
    // The last local header ends at the original directory. Leave a sparse
    // hole for its stored data and move only the directory and end record.
    bytes.writeUInt32LE(directory + size, eocd + 16)
    fs.writeFileSync(path, bytes.subarray(0, directory))
    fs.truncateSync(path, directory + size)
    fs.appendFileSync(path, bytes.subarray(directory))
    measure(t, 'With 512 MiB neighbor', path, env, digest)
  })

  test('raw DEFLATE stays within the RSS budget at 32 MiB and one byte over', t => {
    const {root, env} = storageFixture(t)
    const path = join(root, 'padded.zip')
    const small = testRom()
    const excess = Buffer.alloc(limit + 1)
    small.copy(excess)
    const padded = excess.subarray(0, limit)
    const digest = hash('sha256', padded)
    fs.writeFileSync(path, archive([{name, data: padded}]).bytes)
    measure(t, 'Stored game at limit', path, env, digest)
    const file = archive([{name, data: padded, method: 8}])
    const [{start, end}] = file.records
    assert.ok(padded.length > 100 * (end - start))
    fs.writeFileSync(path, file.bytes)
    measure(t, 'Padded game', path, env, digest)
    const uncompressed = deflateRawSync(padded, {level: 0})
    fs.writeFileSync(path, archive([{name, method: 8, size: limit, crc: crc32(padded), packed: uncompressed}]).bytes)
    measure(t, 'Large DEFLATE input at limit', path, env, digest)

    // Both headers carry the size and CRC of a valid prefix. Silently
    // truncating the expanded data would pass those checks.
    const packed = deflateRawSync(excess)
    for (const data of [small, padded]) {
      fs.writeFileSync(path, archive([{name, data, method: 8, packed}]).bytes)
      measure(t, 'Excess claiming ' + data.length + ' bytes', path, env, 'EZIP')
    }
  })
}
