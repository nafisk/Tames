import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import {join} from 'node:path'
import {storageFixture} from '../fixtures/storage.mjs'
import {readGba} from '../../src/systems/identity.mjs'
import {attach} from '../../src/diagnostics/player.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')

test('identity covers the console and every byte, independent of name', t => {
  const {root, dir} = storageFixture(t)
  const a = join(root, '-same name.GBA')
  const b = join(dir, '-same name.GBA')
  const copy = join(root, 'renamed.gba')
  const bytes = testRom()
  fs.writeFileSync(a, bytes)
  fs.copyFileSync(a, copy)
  const first = readGba(a)
  assert.deepEqual(first.identity, {system: 'gba', digest: digest(bytes)})
  assert.deepEqual(readGba(copy).identity, first.identity)
  bytes[bytes.length - 1] ^= 1
  fs.writeFileSync(b, bytes)
  assert.notDeepEqual(readGba(b).identity, first.identity)
  assert.deepEqual(readGba(b).rom, bytes)
})

test('both size limits are inclusive and reads may be short', t => {
  const path = join(storageFixture(t).root, 'limits.gba')
  fs.writeFileSync(path, testRom().subarray(0, 192))
  const read = fs.readSync
  const hook = t.mock.method(fs, 'readSync', (fd, bytes, start, size, position) =>
    read(fd, bytes, start, Math.min(17, size), position))
  assert.equal(readGba(path).rom.length, 192)
  hook.mock.restore()
  const unfixed = testRom()
  unfixed[0xb2] = 0 // Homebrew with a blank logo area is valid in the pinned core.
  fs.writeFileSync(path, unfixed)
  assert.deepEqual(readGba(path).rom, unfixed)
  fs.truncateSync(path, 32 * 1024 * 1024)
  assert.equal(readGba(path).rom.length, 32 * 1024 * 1024)
})

test('rejected files never open a session or change existing progress', t => {
  const {root, dir, snapshot} = storageFixture(t)
  const path = join(root, 'game.gba')
  fs.writeFileSync(path, testRom())
  const initial = attach(path, {dir})
  try { initial.save() } finally { initial.close() }
  const original = snapshot()
  const reject = (name, reason) => {
    assert.throws(() => attach(name, {dir}), reason)
    assert.deepEqual(snapshot(), original)
  }
  reject(join(root, 'game.zip'), /uncompressed/)
  const folder = join(root, 'folder.gba')
  fs.mkdirSync(folder)
  reject(folder, /regular/)
  const fifo = join(root, 'pipe.gba')
  execFileSync('mkfifo', [fifo])
  reject(fifo, /regular/)
  fs.truncateSync(path, 32 * 1024 * 1024 + 1)
  reject(path, /regular/)
  fs.truncateSync(path, 191)
  reject(path, /regular/)
  const bytes = Buffer.alloc(192)
  fs.writeFileSync(path, bytes)
  reject(path, /header/)
  bytes[3] = 0xea
  bytes[5] = 0xff
  fs.writeFileSync(path, bytes)
  reject(path, /header/)
  for (let index = 3; index < 28; index += 4) bytes[index] = 0xea
  bytes[0xb2] = 0x96
  fs.writeFileSync(path, bytes)
  reject(path, /firmware/)
})

test('a renamed replacement cannot substitute different bytes after opening', t => {
  const {root, dir} = storageFixture(t)
  const path = join(root, 'game.gba')
  const bytes = testRom()
  fs.writeFileSync(path, bytes)
  const changed = join(root, 'other.gba')
  fs.writeFileSync(changed, Buffer.alloc(bytes.length))
  const read = fs.readSync
  t.mock.method(fs, 'readSync', (...args) => {
    fs.renameSync(changed, path)
    return read(...args)
  }, {times: 1})
  const player = attach(path, {dir})
  try {
    assert.equal(player.id, digest(bytes))
    assert.ok(player.game)
  } finally { player.close() }
  assert.throws(() => readGba(path), /header/)
})

test('growing or truncating a file during a read aborts the open', t => {
  const path = join(storageFixture(t).root, 'game.gba')
  const read = fs.readSync
  for (const delta of [1, -1]) {
    const rom = testRom()
    fs.writeFileSync(path, rom)
    t.mock.method(fs, 'readSync', (...args) => {
      fs.truncateSync(path, rom.length + delta)
      return read(...args)
    }, {times: 1})
    assert.throws(() => readGba(path), /changed/)
  }
})
