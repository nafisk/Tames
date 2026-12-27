import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {storageFixture} from '../../fixtures/storage.mjs'
import {convertCatalogV1ToV2, emptyCatalogV1, encodeCatalogV2, libraryEntry}
  from '../../../src/data/library/catalog-records.mjs'
import {classifyStarter} from '../../../src/data/upgrade/starters.mjs'
import {convertLibrary} from '../../../src/data/upgrade/convert.mjs'

const river = {system: 'gba', digest: 'cdcfdfdc9ebfa9df9e9a532741d0e5c2dce6c4b39e379cd25002d0fc8980f53c'}
const night = {system: 'gba', digest: '02f94fb82f0e8c8dcbefe3e1189272619a52a32b98dc86d25ce424aa28a1331a'}

function fixture(t, game) {
  const {dir, snapshot} = storageFixture(t)
  const name = 'roms/gba/' + game.digest + '.gba'
  const entry = libraryEntry(game, join(dir, name), 1)
  const file = {name, dir: false, hash: game.digest}
  const intent = {entries: [], stores: []}
  const classify = row => classifyStarter(row, {lease: {dir}, intent})
  return {dir, entry, file, intent, classify, snapshot}
}

test('match only the recorded GBA identity, never a title, prefix or another system', () => {
  for (const [game, title] of [[river, 'Riverbend'], [night, 'Night Circuit']]) {
    for (const other of [{...game, system: 'gb'}, {...game, digest: game.digest.slice(0, 8)},
      {...game, digest: game.digest.slice(0, -1) + '0'}]) {
      const entry = {...libraryEntry(game, '/linked.gba', 1), game: other, title}
      const result = classifyStarter(entry)
      assert.equal(result.kind, 'ordinary')
      assert.equal(result.entry, entry)
    }
  }
})

test('omit untouched samples even with an empty store, but never resurrect a hidden row', t => {
  const {entry, file, intent, classify, snapshot} = fixture(t, river)
  const before = snapshot()
  const sample = {...entry, path: null, visibility: 0, builtin: true}
  assert.deepEqual(classify(sample), {kind: 'omit', entry: null})
  for (const revision of [null, 0]) {
    intent.stores = [{game: river, listed: true, revision, previous: null},
      {game: night, listed: true, revision: 4, previous: 3}]
    assert.equal(classify(entry).kind, 'omit')
  }
  const hidden = Object.freeze({...entry, hidden: true, visibility: 7})
  assert.deepEqual(classify(hidden), {kind: 'hidden', entry: hidden})
  intent.entries.push(file)
  assert.deepEqual(classify(hidden), {kind: 'hidden', entry: hidden})
  const copy = classify({...sample, coverArt: [], subtitle: 'Sample'})
  assert.deepEqual(copy, {kind: 'personal', entry: {...entry, title: 'Riverbend', visibility: 0}})
  assert.deepEqual(snapshot(), before)
})

test('both verified copies become ordinary removable entries without new deletion authority', t => {
  for (const [game, title] of [[river, 'Riverbend'], [night, 'Night Circuit']]) {
    const {entry, file, intent, classify} = fixture(t, game)
    intent.entries.push(file)
    const catalog = convertCatalogV1ToV2({...emptyCatalogV1(), revision: 1, entries: [entry]})
    const [row] = catalog.entries
    const result = classify(Object.freeze(row))
    assert.equal(result.kind, 'personal')
    assert.deepEqual(result.entry, {...row, title})
    assert.equal(result.entry.managedCopy, null)
    assert.equal(result.entry.builtin, undefined)
    assert.equal(row.title, null)
    encodeCatalogV2({...catalog, entries: [result.entry]})
  }
})

test('missing media keeps activity, legacy, indexed and flat progress available for Locate', t => {
  const {entry, intent, classify, snapshot} = fixture(t, night)
  const before = snapshot()
  const played = {...entry, title: 'My race', activity: {order: 3, playedAt: 50}}
  assert.deepEqual(classify(played), {kind: 'locate', entry: played})
  const legacy = {...entry, path: null, title: 'Night Circuit',
    legacy: {status: 'locate', revision: 0, checkpoint: null, battery: 'a'.repeat(64)}}
  assert.deepEqual(classify(legacy), {kind: 'locate', entry: legacy})
  for (const name of [night.digest + '.srm', night.digest + '.json',
    'games/gba/' + night.digest + '/generations/saved/manifest.json']) {
    intent.entries = [{name}]
    assert.equal(classify(entry).kind, 'locate')
  }
  intent.entries = []
  intent.stores.push({game: night, listed: true, revision: 2, previous: 1})
  assert.deepEqual(classify(entry), {kind: 'locate', entry: {...entry, title: 'Night Circuit'}})
  assert.deepEqual(snapshot(), before)
})

test('changed or unreadable media cannot borrow another path or trigger a replacement', t => {
  const {dir, entry, file, intent, classify, snapshot} = fixture(t, river)
  intent.stores.push({game: river, listed: true, revision: 1, previous: null})
  intent.entries.push({...file, hash: night.digest}, {...file, name: 'other.gba'})
  assert.equal(classify(entry).kind, 'locate')
  intent.entries = [file]
  const linked = {...entry, path: join(dir, 'Riverbend.gba')}
  const before = snapshot()
  assert.equal(classify(linked).kind, 'locate')
  assert.deepEqual(snapshot(), before)
  writeFileSync(linked.path, 'damaged', {mode: 0o600, flag: 'wx'})
  const damaged = snapshot()
  assert.equal(classify(linked).kind, 'locate')
  assert.deepEqual(snapshot(), damaged)
})

test('conversion retains an unlisted starter with progress and forgets unused selections', t => {
  const {dir,entry,intent,snapshot} = fixture(t, river)
  const before = snapshot()
  const old = {...emptyCatalogV1(), revision:1, entries:[entry],
    views:{library:{selected:'gba/'+river.digest, scroll:3}}}
  intent.stores.push({game:night,listed:false,revision:3,previous:2})
  const next = convertLibrary(old, {lease:{dir},intent})
  assert.equal(next.entries.length,1)
  assert.deepEqual(next.entries[0].game,night)
  assert.equal(next.entries[0].title,'Night Circuit')
  assert.equal(next.entries[0].managedCopy,null)
  assert.equal(next.views.gba.selectedKey,null)
  assert.equal(next.views.gba.scroll,0)
  encodeCatalogV2(next)
  assert.deepEqual(snapshot(),before)
})

test('a materialized copy without an old row becomes personal exactly once', t => {
  const {dir,entry,file,intent} = fixture(t, river)
  const context = {lease:{dir},intent}
  assert.deepEqual(convertLibrary(emptyCatalogV1(),context).entries,[])
  intent.entries.push(file)
  const next = convertLibrary(emptyCatalogV1(),context)
  assert.equal(next.entries.length,1)
  assert.equal(next.entries[0].path,entry.path)
  assert.equal(next.entries[0].title,'Riverbend')
  assert.equal(next.entries[0].managedCopy,null)
  const hidden = convertLibrary({...emptyCatalogV1(), revision:1,
    entries:[{...entry, hidden:true}]},context)
  assert.equal(hidden.entries.length,1)
  assert.equal(hidden.entries[0].hidden,true)
})
