import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import test from 'node:test'
import {cancelSelection, chooseSelection, confirmSelection,
  inspectSelection} from '../../src/data/library/selection.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {archive} from '../fixtures/archive.mjs'
import {simulated, testRegistry} from '../fixtures/console.mjs'
import {snapshot, storageFixture} from '../fixtures/storage.mjs'

const rom = testRom()
const game = {name: 'sub/demo.GBA', data: rom, method: 8, descriptor: 'signed'}
const other = {name: 'second.SiM', data: simulated.probe('fixture.sim').rom}
const metadata = [{name: 'sub/'}, {name: 'sub/._demo.GBA'}, {name: '__MACOSX/extra.gba'}, {name: 'notes'}]
const interactive = {interactive: true}
const stale = {code: 'ESTALE'}

function fixture(t) {
  const {root} = storageFixture(t)
  function put(name, bytes) {
    const path = join(root, name)
    fs.writeFileSync(path, bytes)
    return path
  }
  return {put, zip: entries => put('games.ZiP', archive(entries).bytes), snapshot: () => snapshot(root)}
}

test('plain and single ZIP selections expose only immutable descriptions until confirmation', async t => {
  const {put, zip, snapshot} = fixture(t)
  const plain = put('Cafe\u0301\u202e\n.GBA', rom)
  const packed = zip([...metadata, game, other])
  const before = snapshot()
  const open = t.mock.method(fs, 'openSync')
  for (const [path, name, archive] of [[plain, 'Café.GBA', false], [packed, game.name, true]]) {
    const ready = await inspectSelection(path)
    assert.deepEqual(ready, {kind: 'ready', path, game: gba.identify(rom), bytes: rom.length,
      name, consoleName: gba.name, archive})
    assert.ok(Object.isFrozen(ready) && Object.isFrozen(ready.game))
    await assert.rejects(confirmSelection({...ready}), stale)
    const first = confirmSelection(ready)
    await assert.rejects(confirmSelection(ready), stale)
    assert.deepEqual(await first, {...ready, rom})
    assert.equal(cancelSelection(ready), false)
  }
  for (const {arguments: [, flags], result} of open.mock.calls) {
    assert.equal(flags, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    assert.throws(() => fs.fstatSync(result), {code: 'EBADF'})
  }
  assert.deepEqual(snapshot(), before)
})

test('empty, unsupported and wrong-console selections give only eligible formats without writes', async t => {
  const {put, zip, snapshot} = fixture(t)
  const disabled = ['title.gb', 'title.gbc', 'title.nes', 'title.sim', 'title.gba.txt']
  const files = disabled.map(name => put(name, rom))
  const empty = put('empty.zip', archive([]).bytes)
  const ignored = zip([...metadata, ...disabled.map(name => ({name, data: rom}))])
  const plain = put('demo.gba', rom)
  const single = put('one.zip', archive([game]).bytes)
  const before = snapshot()
  const unsupported = {code: 'EUNSUPPORTED',
    message: 'No supported game found. Choose a .gba file or a .zip containing one.'}
  for (const path of [...files, empty, ignored]) {
    await assert.rejects(inspectSelection(path), unsupported)
    await assert.rejects(inspectSelection(path, interactive), unsupported)
  }
  await assert.rejects(inspectSelection(empty, {registry: testRegistry}),
    {code: 'EUNSUPPORTED', message: /[.]gba or [.]sim.*[.]zip/})
  for (const path of [plain, single]) {
    await assert.rejects(inspectSelection(path, {system: 'gb'}), unsupported)
    await assert.rejects(inspectSelection(path, {system: '\x1b[2J\n'}), unsupported)
    await assert.rejects(inspectSelection(path, {registry: testRegistry, system: simulated.id}),
      {code: 'EUNSUPPORTED', message: 'No supported game found. Choose a .sim file or a .zip containing one.'})
  }
  assert.deepEqual(snapshot(), before)
})

test('direct opens use all enabled profiles and a console filter can resolve the same ZIP', async t => {
  const {put, zip} = fixture(t)
  const path = zip([game, other])
  const registry = testRegistry
  await assert.rejects(inspectSelection(path, {registry}), {code: 'EAMBIGUOUS', message: /interactive.*choose/i})
  for (const file of [put(other.name, other.data), path]) {
    const ready = await inspectSelection(file, {registry, system: simulated.id})
    assert.deepEqual(ready, {kind: 'ready', path: file, name: other.name, bytes: other.data.length,
      consoleName: simulated.name, game: simulated.identify(other.data), archive: file === path})
    assert.deepEqual((await confirmSelection(ready)).rom, other.data)
  }
  const chooser = await inspectSelection(path, {registry, interactive: true})
  assert.deepEqual(chooser.choices.map(item => item.system), [gba.id, simulated.id])
  const ready = await chooseSelection(chooser, 1)
  assert.deepEqual((await confirmSelection(ready)).rom, other.data)
})

test('the picker uses the original central index and validates only the selected payload', async t => {
  const {zip, snapshot} = fixture(t)
  const path = zip([{name: 'notes'}, {name: 'bad.gba', data: rom, crc: 0}, other, game])
  const before = snapshot()
  await assert.rejects(inspectSelection(path), {code: 'EAMBIGUOUS', message: /interactive.*choose/i})
  const chooser = await inspectSelection(path, interactive)
  assert.deepEqual(chooser, {kind: 'choose', path, choices: [
    {name: 'bad.gba', index: 1, system: gba.id}, {name: game.name, index: 3, system: gba.id}
  ]})
  assert.ok(Object.isFrozen(chooser) && Object.isFrozen(chooser.choices) && chooser.choices.every(Object.isFrozen))
  await assert.rejects(chooseSelection({...chooser}, 3), stale)
  const first = chooseSelection(chooser, 3)
  await assert.rejects(chooseSelection(chooser, 1), stale)
  const ready = await first
  assert.equal(ready.name, game.name)
  assert.deepEqual((await confirmSelection(ready)).rom, rom)
  for (const index of [0, 2, '3', 1]) {
    const next = await inspectSelection(path, interactive)
    await assert.rejects(chooseSelection(next, index), {code: index === 1 ? 'EZIP' : 'EINVAL'})
    await assert.rejects(chooseSelection(next, 3), stale)
  }
  assert.deepEqual(snapshot(), before)
})

test('cancel and abort consume only the current decision and never publish a game', async t => {
  const {put, zip, snapshot} = fixture(t)
  const path = zip([game, {...game, name: 'copy.gba'}])
  const plain = put('demo.gba', rom)
  const before = snapshot()
  const signal = AbortSignal.abort('private\nreason')
  const aborted = {name: 'AbortError', message: 'Selection cancelled.'}
  await assert.rejects(inspectSelection(path, {signal}), aborted)
  const choose = () => inspectSelection(path, interactive)
  for (const [inspect, decide] of [
    [choose, (token, options) => chooseSelection(token, 0, options)],
    [() => inspectSelection(plain), confirmSelection],
    [async () => chooseSelection(await choose(), 1), confirmSelection]
  ]) {
    const first = await inspect(), second = await inspect()
    assert.equal(cancelSelection({...first}), false)
    assert.equal(cancelSelection(first), true)
    assert.equal(cancelSelection(first), false)
    await assert.rejects(decide(first), stale)
    await assert.rejects(decide(second, {signal}), aborted)
    await assert.rejects(decide(second), stale)
  }
  const controller = new AbortController()
  const pending = chooseSelection(await choose(), 0, {signal: controller.signal})
  controller.abort(null)
  await assert.rejects(pending, aborted)
  assert.deepEqual(snapshot(), before)
})

test('replacement by identical bytes invalidates each pending stage', async t => {
  const {put, zip, snapshot} = fixture(t)
  const plain = put('demo.gba', rom)
  const path = zip([game, {...game, name: 'copy.gba'}])
  const chooser = await inspectSelection(path, interactive)
  const ready = await chooseSelection(await inspectSelection(path, interactive), 0)
  const linked = await inspectSelection(plain)
  fs.renameSync(put('new.zip', fs.readFileSync(path)), path)
  fs.renameSync(put('new.gba', rom), plain)
  const before = snapshot()
  await assert.rejects(chooseSelection(chooser, 0), stale)
  await assert.rejects(confirmSelection(ready), stale)
  await assert.rejects(confirmSelection(linked), stale)
  assert.deepEqual(snapshot(), before)
})

test('a fresh valid archive payload still has to match the inspected game digest', async t => {
  const {zip} = fixture(t)
  const entry = {name: game.name, data: rom}
  const ready = await inspectSelection(zip([entry]))
  const data = Buffer.from(rom)
  data[data.length - 1] ^= 1
  const {bytes} = archive([{...entry, data}])
  t.mock.method(fs, 'readSync', (_, buffer, at, count, offset) => bytes.copy(buffer, at, offset, offset + count))
  await assert.rejects(confirmSelection(ready), {code: 'EIDENTITY'})
  await assert.rejects(confirmSelection(ready), stale)
})

test('invalid games and arbitrary read errors cannot inject paths or terminal text into guidance', async t => {
  const {put, zip, snapshot} = fixture(t)
  const path = put('private\x1b[2J.gba', rom)
  const invalid = zip([{name: 'invalid.gba', data: Buffer.alloc(rom.length)}])
  const before = snapshot()
  await assert.rejects(inspectSelection(invalid), /valid game/)
  for (const cause of [null, 'private', {get code() { throw Error('private') }},
    {code: '__proto__'}, Object.assign(Error(path), {code: 'EACCES'})]) {
    t.mock.method(fs, 'readSync', () => { throw cause }, {times: 1})
    await assert.rejects(inspectSelection(path), error => {
      assert.ok(['EIO', 'EACCES'].includes(error.code))
      assert.doesNotMatch(error.message, /private|\p{Cc}/u)
      return true
    })
  }
  assert.deepEqual(snapshot(), before)
})
