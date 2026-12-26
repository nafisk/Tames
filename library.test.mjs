import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {testRom} from './test-rom.mjs'
import {storageFixture, snapshot} from './fixtures/storage.mjs'
import {gameKey, readCatalog, updateCatalog} from './library/catalog.mjs'
import {hideGame} from './library/activity.mjs'
import {pastedPath, previewAdd} from './library/import.mjs'
import {readGba} from './identity.mjs'

function collection(t) {
  const {root, dir} = storageFixture(t)
  const folder = join(root, 'Games here')
  fs.mkdirSync(folder)
  function put(name, variant = 0) {
    const rom = testRom()
    rom[30000] = variant
    const path = join(folder, name)
    fs.writeFileSync(path, rom)
    return path
  }
  return {dir, folder, put, add: input => previewAdd(input, {root: dir, cwd: folder})}
}

test('preview inspects one folder once, adds references in place and keeps the existing target', async t => {
  const {dir, folder, put, add} = collection(t)
  const existing = put('Existing.gba')
  await (await add(existing)).confirm()
  const key = gameKey(readGba(existing).identity)
  await updateCatalog(dir, data => {
    data.entries[0].activity = {order: 1, playedAt: 1000}
    data.target = {key, order: 1}
    data.nextOrder = 2
  })
  const first = put('- First.GBA', 2)
  put('Duplicate.gba', 2)
  put('Another.gba', 3)
  put('Unsupported.gb', 4)
  fs.writeFileSync(join(folder, 'Invalid.gba'), 'not a game')
  fs.mkdirSync(join(folder, 'Nested'))
  put('Nested/Leaf.gba', 5)
  fs.symlinkSync(first, join(folder, 'Link.gba'))
  fs.symlinkSync(join(folder, 'Nested'), join(folder, 'Linked directory'))
  const before = snapshot(folder)
  const readdir = fs.readdirSync
  const scan = t.mock.method(fs, 'readdirSync', (...args) => readdir(...args))
  const preview = await add('"' + folder + '"')
  assert.deepEqual(preview.counts, {new: 2, duplicate: 2, unsupported: 1, skipped: 4})
  assert.ok(preview.items.every(row => row.reason))
  assert.equal((await readCatalog(dir)).entries.length, 1)
  const [a, b] = await Promise.all([preview.confirm(), preview.confirm()])
  assert.deepEqual(a, b)
  assert.equal(a.count, 2)
  assert.equal(a.selected, gameKey(readGba(first).identity))
  assert.equal(scan.mock.calls.filter(call => call.arguments[0] === folder).length, 1)
  scan.mock.restore()
  const catalog = await readCatalog(dir)
  assert.equal(catalog.entries.length, 3)
  assert.equal(catalog.views.library.selected, a.selected)
  assert.deepEqual(catalog.target, {key, order: 1})
  assert.deepEqual(catalog.entries.map(row => row.path), [existing, first, join(folder, 'Another.gba')])
  assert.deepEqual(snapshot(folder), before)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['catalog.lock', 'library.backup.json', 'library.json'])
  const again = await add(folder)
  assert.equal(again.counts.new, 0)
  assert.equal((await again.confirm()).count, 0)
  assert.deepEqual(await readCatalog(dir), catalog)
})

test('a cancelled preview cannot be approved later, and replacing a game needs a new decision', async t => {
  const {dir, put, add} = collection(t)
  const path = put('Same name.gba')
  const before = await readCatalog(dir)
  const cancelled = await add(path)
  await cancelled.cancel()
  assert.equal((await cancelled.confirm()).status, 'cancelled')
  assert.deepEqual(await readCatalog(dir), before)
  const preview = await add(path)
  put('Same name.gba', 17)
  const replacement = await preview.confirm()
  assert.equal(replacement.status, 'changed')
  assert.notEqual(replacement.preview.items[0].game.digest, preview.items[0].game.digest)
  assert.deepEqual(await readCatalog(dir), before)
  await replacement.preview.confirm()
  assert.deepEqual((await readCatalog(dir)).entries[0].game, readGba(path).identity)
})

test('a concurrent hide requires fresh approval to restore a duplicate', async t => {
  const {dir, put, add} = collection(t)
  const path = put('One.gba')
  await (await add(path)).confirm()
  const copy = put('Copy.gba')
  const preview = await add(copy)
  const game = readGba(path).identity
  const hidden = await hideGame(dir, game)
  const changed = await preview.confirm()
  assert.equal(changed.status, 'changed')
  assert.deepEqual(await readCatalog(dir), hidden)
  assert.equal(changed.preview.items[0].reason, 'Restore hidden game')
  await changed.preview.confirm()
  const after = await readCatalog(dir)
  assert.equal(after.entries.length, 1)
  assert.equal(after.entries[0].hidden, false)
  assert.equal(after.entries[0].path, copy)
  assert.equal(after.target, null)
})

test('a dropped path stays text and links or new files cannot broaden the selection', async t => {
  const {dir, folder, put, add} = collection(t)
  const hostile = put('- $(touch MARKER) ; &.gba')
  assert.equal(pastedPath('"' + hostile + '"'), hostile)
  assert.equal(pastedPath('Game\\ File.gba', folder), join(folder, 'Game File.gba'))
  assert.throws(() => pastedPath('"missing quote'))
  assert.throws(() => pastedPath(''))
  await assert.rejects(add('bad path'), {input: 'bad path'})
  const preview = await add(folder)
  put('New arrival.gba', 3)
  await preview.confirm()
  assert.equal((await readCatalog(dir)).entries.length, 1)
  assert.equal(fs.existsSync(join(folder, 'MARKER')), false)
  const replacement = await add(folder)
  fs.renameSync(folder, folder + '.moved')
  fs.symlinkSync(folder + '.moved', folder)
  await assert.rejects(replacement.confirm(), /folder changed/)
  assert.equal((await add(folder)).counts.skipped, 1)
  assert.equal((await readCatalog(dir)).entries.length, 1)
})
