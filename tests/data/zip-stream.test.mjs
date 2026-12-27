import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import test from 'node:test'
import {crc32, deflateRawSync} from 'node:zlib'
import {withSource} from '../../src/data/library/source.mjs'
import {readZipGame} from '../../src/data/library/zip-stream.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {testRegistry} from '../fixtures/console.mjs'
import {archive} from '../fixtures/archive.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const rom = testRom()
const game = {name: 'sub/game.gba', data: rom}
const damaged = {code: 'EZIP'}

function source({bytes}, onRead) {
  return {size: bytes.length, read(at, length) {
    assert.ok(length <= 128 * 1024 && at >= 0 && at + length <= bytes.length)
    onRead?.(at, length)
    return bytes.subarray(at, at + length)
  }}
}

test('read exactly the selected game through the inspected descriptor', async t => {
  const path = join(storageFixture(t).root, 'test.zip')
  for (const method of [0, 8]) {
    for (const descriptor of [false, 'signed', 'unsigned']) {
      const file = archive([{name: 'notes'}, {name: 'bad.gba', data: rom, crc: 0}, {...game, method, descriptor}])
      fs.writeFileSync(path, file.bytes)
      const result = await withSource(path, input => readZipGame(input, 2))
      assert.equal(result.name, game.name)
      assert.deepEqual(result.rom, rom)
      assert.deepEqual(result.game, gba.identify(rom))
      assert.deepEqual(fs.readFileSync(path), file.bytes)
    }
  }
})

test('the index must belong to an enabled game in the requested console', async () => {
  const input = source(archive([{name: 'notes'}, game, {name: 'test.nes'}]))
  for (const index of [undefined, -1, 0, 1.5, '1', 2, 3, {index: 1}])
    await assert.rejects(readZipGame(input, index), damaged)
  await assert.rejects(readZipGame(input, 1, {registry: testRegistry, system: 'simulated'}), damaged)
})

test('the selected game needs a valid header, exact CRC and a valid size', async () => {
  for (const method of [0, 8]) {
    const read = entry => readZipGame(source(archive([{...game, method, ...entry}])), 0)
    await assert.rejects(read({data: Buffer.alloc(rom.length)}), /header/i)
    await assert.rejects(read({crc: (crc32(rom) ^ 1) >>> 0}), damaged)
    await assert.rejects(read({data: rom.subarray(0, gba.minBytes - 1)}), damaged)
    const minimum = rom.subarray(0, gba.minBytes)
    assert.deepEqual((await read({data: minimum})).game, gba.identify(minimum))
  }
})

test('raw DEFLATE must consume exactly the declared input and produce exactly the declared output', async () => {
  const bytes = deflateRawSync(rom)
  for (const packed of [Buffer.of(7), bytes.subarray(0, -1), Buffer.concat([bytes, Buffer.of(0)]),
    Buffer.concat([bytes, bytes])]) {
    await assert.rejects(readZipGame(source(archive([{...game, method: 8, packed}])), 0), damaged)
  }
  for (const size of [rom.length - 1, rom.length + 1, gba.maxBytes + 1]) {
    await assert.rejects(readZipGame(source(archive([{...game, method: 8, size}])), 0), damaged)
  }
})

test('high compression is valid and excess output fails without reading the entire member', async () => {
  const data = Buffer.alloc(2 * 1024 * 1024)
  rom.copy(data)
  const file = archive([{...game, data, method: 8}])
  assert.ok(data.length > 100 * file.bytes.length)
  assert.deepEqual((await readZipGame(source(file), 0)).game, gba.identify(data))
  const packed = deflateRawSync(data, {level: 0})
  const falseSize = archive([{...game, method: 8, packed}])
  const [{start}] = falseSize.records
  let touchedMiddle = false
  const input = source(falseSize, at => {
    if (at >= start + packed.length / 3 && at < start + packed.length * 2 / 3) touchedMiddle = true
  })
  await assert.rejects(readZipGame(input, 0), damaged)
  assert.equal(touchedMiddle, false)
})

test('cancelled reads and I/O errors stop both methods without returning partial bytes', async () => {
  for (const method of [0, 8]) {
    const data = Buffer.alloc(512 * 1024)
    rom.copy(data)
    const packed = method ? deflateRawSync(data, {level: 0}) : data
    const file = archive([{...game, method, data, packed}])
    const [{start}] = file.records
    const controller = new AbortController()
    const input = source(file, (at, length) => { if (at === start && length) controller.abort() })
    await assert.rejects(readZipGame(input, 0, {signal: controller.signal}), {name: 'AbortError'})
    const stale = Object.assign(Error('Changed source'), {code: 'ESTALE'})
    const failed = source(file, (at, length) => { if (at === start && length) throw stale })
    await assert.rejects(readZipGame(failed, 0), error => error === stale)
  }
})
