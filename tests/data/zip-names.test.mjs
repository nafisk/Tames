import assert from 'node:assert/strict'
import test from 'node:test'
import {crc32} from 'node:zlib'
import {zipDirectory} from '../../src/data/library/zip-directory.mjs'
import {zipCandidates} from '../../src/data/library/zip-names.mjs'
import {archive} from '../fixtures/archive.mjs'
import {testRegistry as registry} from '../fixtures/console.mjs'

const game = {name: 'game.gba'}

function source({bytes}) {
  return {size: bytes.length, read: (offset, length) => bytes.subarray(offset, offset + length)}
}

function names(entries) {
  return zipCandidates(source(archive(entries))).map(candidate => candidate.name)
}

function invalid(entries, reason) {
  assert.throws(() => zipCandidates(source(archive(entries))), {code: 'EZIP'}, reason)
}

function unicodePath(name, alias) {
  const text = Buffer.from(alias)
  const field = Buffer.alloc(9 + text.length)
  field.writeUInt16LE(0x7075)
  field.writeUInt16LE(5 + text.length, 2)
  field[4] = 1
  field.writeUInt32LE(crc32(name), 5)
  text.copy(field, 9)
  return field
}

test('candidates keep central order, original indices and the matching directory records', () => {
  const {bytes, records, directory, eocd} = archive([
    {name: 'A/game.gba', data: 'a'}, {name: 'Z\\game.GBA', data: 'z', method: 8}, {name: 'readme'}
  ])
  // Move A to the end of the directory without moving its local record.
  const split = records[1].central
  const input = source({bytes: Buffer.concat([bytes.subarray(0, directory), bytes.subarray(split, eocd),
    bytes.subarray(directory, split), bytes.subarray(eocd)])})
  const entries = zipDirectory(input)
  assert.deepEqual(zipCandidates(input), [
    {index: 0, name: 'Z/game.GBA', system: 'gba', entry: entries[0]},
    {index: 2, name: 'A/game.gba', system: 'gba', entry: entries[2]}
  ])
})

test('directories, Apple metadata, unrelated files and disabled extensions yield no candidates', () => {
  assert.deepEqual(names([]), [])
  const ignored = ['folder.gba/', '__MACOSX/copy.gba', '__MACOSX\\sub\\game.gba', '._game.gba',
    'sub/._other.gba', 'sub\\._copy.gba', 'game.gba.txt', '.gba', 'game.gb', 'game.gbc', 'game.nes']
  assert.deepEqual(names(ignored.map(name => ({name}))), [])
  assert.deepEqual(names([{name: '._game.gba'}, game, {name: '__MACOSX/._game.gba'}]), ['game.gba'])
  assert.deepEqual(names([{...game, extra: unicodePath(game.name, 'sub/._game.gba')}]), [])
})

test('the selected profile narrows the enabled registry without renumbering matches', () => {
  const input = source(archive([game, {name: 'other.SiM'}]))
  const [first, second] = zipDirectory(input)
  const gba = {index: 0, name: 'game.gba', system: 'gba', entry: first}
  const simulated = {index: 1, name: 'other.SiM', system: 'simulated', entry: second}
  assert.deepEqual(zipCandidates(input), [gba])
  assert.deepEqual(zipCandidates(input, {registry}), [gba, simulated])
  assert.deepEqual(zipCandidates(input, {registry, system: 'simulated'}), [simulated])
  assert.deepEqual(zipCandidates(source(archive([game])), {registry, system: 'simulated'}), [])
})

test('UTF-8 and legacy CP437 names produce clean NFC paths', () => {
  assert.deepEqual(names([
    {name: 're\u0301tro\\\x1bA\n\u0085\u200f\u202eB\u2066C\u2069.gba', flags: 0x800},
    {name: '海/Cafe\u0301.gba'}, {name: Buffer.from('Caf\x82-\xdb-\xe0.gba', 'latin1')}
  ]), ['rétro/ABC.gba', '海/Café.gba', 'Café-█-α.gba'])
})

test('malformed flagged UTF-8 cannot fall back to CP437 or hide behind a valid alias', () => {
  const name = Buffer.from('caf\x82.gba', 'latin1')
  invalid([{name, flags: 0x800}], 'flagged CP437')
  invalid([{name, flags: 0x800, extra: unicodePath(name, 'safe.gba')}], 'masked raw name')
  invalid([game, {name: Buffer.from('\xc0\xaf.txt', 'latin1'), flags: 0x800}], 'ignored file')
})

test('a version 1 Unicode Path in either or both headers binds to the original name bytes', () => {
  const name = Buffer.from('caf\x82.gba', 'latin1')
  const field = unicodePath(name, 'Jeux\\E\u0301te\u0301\u202e.gba')
  const extra = Buffer.concat([Buffer.of(0xfe, 0xca, 1, 0, 7), field])
  for (const entry of [{name, extra}, {name, extra, localExtra: Buffer.alloc(0)}, {name, localExtra: extra}])
    assert.deepEqual(names([entry]), ['Jeux/Été.gba'])
  const stale = unicodePath('other.gba', 'alias.gba')
  assert.deepEqual(names([{name, extra: stale}]), ['café.gba'])
  field[4] = 2
  assert.deepEqual(names([{name, extra: field}]), ['café.gba'])
})

test('malformed UTF-8 and conflicting Unicode paths fail even in a single header', () => {
  const name = 'notes.txt'
  const bad = unicodePath(name, Buffer.of(0xff))
  invalid([game, {name, localExtra: bad}], 'local alias')
  invalid([game, {name, extra: bad, localExtra: Buffer.alloc(0)}], 'central alias')
  const a = unicodePath(name, 'first.txt'), b = unicodePath(name, 'second.txt')
  invalid([game, {name, extra: a, localExtra: b}], 'different headers')
  invalid([game, {name, extra: Buffer.concat([a, b]), localExtra: Buffer.alloc(0)}], 'two central aliases')
})

test('neither spelling can hide absolute paths, traversal or nested archives', () => {
  for (const unsafe of ['/abs.gba', '\\root.gba', '\\\\host\\share.gba', 'C:\\game.gba', 'd:game.gba',
    '../escape.gba', 'ok/../game.gba', 'ok\\..\\game.gba', '.\u202e./game.gba', 'inner.ZiP']) {
    invalid([{name: unsafe, extra: unicodePath(unsafe, 'safe.gba')}], 'raw ' + unsafe)
    const field = unicodePath(game.name, unsafe)
    invalid([{...game, extra: field, localExtra: Buffer.alloc(0)}], 'central ' + unsafe)
    invalid([{...game, localExtra: field}], 'local ' + unsafe)
  }
})

test('all members pass structural and name checks before filtering', () => {
  invalid([game, {name: 'notes.txt', flags: 1}], 'encrypted non-game')
  for (const name of ['../folder/', '__MACOSX/../copy.gba', '../._game.gba', '..\\notes.txt', '/game.gb'])
    invalid([game, {name}], name)
  const name = '__MACOSX/._game.gba'
  invalid([game, {name, localExtra: unicodePath(name, '../ignored.txt')}], 'ignored alias')
})

test('normalized paths collide across members, including filtered names and aliases', () => {
  for (const [a, b] of [['game.gba', 'game.gba'], ['café.gba', 'cafe\u0301.gba'],
    ['a\\b.gba', 'a/b.gba'], ['ga\u2066me.gba', 'game.gba'], ['sub/', 'sub\\'],
    ['__MACOSX/._file', '__MACOSX\\._file'], ['notes.txt', 'notes.txt']])
    invalid([{name: a}, {name: b}], a + ' and ' + b)
  const renamed = {...game, extra: unicodePath(game.name, 'alias.gba')}
  invalid([renamed, game], 'hidden raw name')
  invalid([renamed, {name: 'alias.gba'}], 'alias against raw name')
  invalid([{name: 'alias.gba'}, renamed], 'raw name against alias')
  invalid([renamed, {name: 'other.gba', localExtra: unicodePath('other.gba', 'alias.gba')}], 'two aliases')
  invalid([{name: 'café.gba'}, {...game, extra: unicodePath(game.name, 'cafe\u0301.gba')}], 'NFC alias')
  assert.deepEqual(names([{...game, extra: unicodePath(game.name, game.name)}]), [game.name])
})

test('long Unicode labels stay within the catalog limit and keep their extension', () => {
  const prefix = '界'.repeat(21000)
  const file = archive([{name: 'one/' + prefix + '🐬.gba'}, {name: 'two/' + prefix + '🐟.gba'}])
  const rows = zipCandidates(source(file))
  assert.deepEqual(rows.map(row => row.index), [0, 1])
  for (const {name} of rows) {
    assert.ok(Buffer.byteLength(name) <= 512)
    assert.ok(name.isWellFormed() && !name.includes('\uFFFD') && name.endsWith('.gba'))
  }
})
