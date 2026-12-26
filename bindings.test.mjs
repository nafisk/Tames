import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseKeypress} from '@opentui/core'
import {storageFixture} from './fixtures/storage.mjs'
import {lockGame} from './storage/lock.mjs'
import {bindings, chord, proposeBinding} from './ui/bindings.mjs'
import {inputFocus} from './ui/focus.mjs'
import {openSettings, resolveSettings} from './settings.mjs'

const key = raw => parseKeypress(raw, {useKittyKeyboard: true})

test('plain keys, Shift, Ctrl, Alt and Meta resolve independently on real terminal sequences', () => {
  const map = bindings(resolveSettings({user: {bindings: {a: 'x', b: 'shift+x', l: 'ctrl+x',
    r: 'alt+x', start: 'meta+x'}}}))
  for (const [raw, action] of [['x', 'a'], ['X', 'b'], ['\x18', 'l'], ['\x1bx', 'r'],
    ['\x1b[120;3u', 'r'], ['\x1b[120;33u', 'start'], ['\x1b[120;9u', 'start'],
    ['\x1b[120;6u', undefined], ['\x1b[1;2P', undefined], ['\x1bOP', 'menu'],
    ['\x1b[57364u', 'menu'], ['?', 'menu'], ['\x1b[47:63;2u', 'menu'],
    ['\x1b[61:43;2u', 'louder'], ['+', 'louder']])
    assert.equal(map.resolve(key(raw)), action, JSON.stringify(raw))
  assert.equal(chord({name: 'x', hyper: true}), null)
})

test('cancel or atomically swap only the conflicting detach alias', t => {
  const f = storageFixture(t)
  const settings = openSettings({root: f.dir})
  const original = settings.describe()
  const before = f.snapshot()
  const swap = () => proposeBinding(settings, 'user', 'a', key('d'))
  const offer = swap()
  assert.deepEqual(offer.choices, ['Swap', 'Cancel'])
  assert.equal(offer.conflict, 'detach')
  assert.deepEqual(offer.choose('Cancel'), original)
  assert.deepEqual(f.snapshot(), before)
  assert.throws(() => offer.choose('Swap'))
  const changed = swap().choose('Swap')
  assert.deepEqual(openSettings({root: f.dir}).describe().actual, changed.actual)
  for (const file of ['config.json', 'config.last-good.json']) {
    const saved = JSON.parse(readFileSync(join(f.dir, file)))
    assert.deepEqual(saved.overrides, {bindings: {a: 'd', detach: 'x'}})
  }
  const map = bindings(changed)
  assert.equal(map.resolve(key('d')), 'a')
  for (const raw of ['x', '\x04', 'q', '\x1b']) assert.equal(map.resolve(key(raw)), 'detach')
  assert.equal(map.name('a'), 'D')
  assert.match(map.hint('play'), /F1 \/ \? Menu.*X \/ Ctrl\+D \/ Q \/ Esc Detach/)
  assert.match(map.hint('capture'), /Esc Cancel/)
  assert.match(map.hint('pad'), /Esc Exit/)
  assert.match(map.hint('pause'), /Esc Close menu/)
  assert.match(map.hint('search'), /Esc Clear/)
})

test('both menu keys remain available after reconnect and cannot be captured or stolen', t => {
  const f = storageFixture(t)
  const settings = openSettings({root: f.dir})
  for (const raw of ['?', '\x1b[47:63;2u', '\x1bOP', '\x04', 'q', '\x1b'])
    assert.throws(() => proposeBinding(settings, 'user', 'a', key(raw)), {code: 'ESETTING'})
  assert.deepEqual(f.snapshot(), [])
  const pad = bindings(settings.describe())
  const focus = inputFocus({source: 'kitty', resolve: pad.resolve})
  focus.keyboard('legacy', 0)
  focus.presented(focus.status().epoch)
  assert.equal(focus.route({type: 'key', key: key('?')}, 50).data.action, 'menu')
})

test('scope swaps use inherited controls without persisting game values globally', t => {
  const f = storageFixture(t)
  const lock = lockGame({system: 'gba', digest: '1'.repeat(64)}, f.dir)
  t.after(() => lock.close())
  const settings = openSettings({lock})
  proposeBinding(settings, 'game', 'a', 'v').choose('Apply')
  const offer = proposeBinding(settings, 'user', 'a', 'd')
  const result = offer.choose('Swap')
  assert.equal(result.actual.bindings.a, 'v')
  assert.equal(result.source.bindings.a, 'game')
  assert.equal(result.actual.bindings.detach, 'x')
  assert.equal(openSettings({root: f.dir}).describe().actual.bindings.a, 'd')
  const pending = proposeBinding(settings, 'game', 'a', 'z')
  proposeBinding(settings, 'game', 'b', 'w').choose('Apply')
  assert.throws(() => pending.choose('Swap'), /changed/)
})

test('a broken saved binding falls back to fixed exits and swaps remain temporary', t => {
  const f = storageFixture(t)
  writeFileSync(join(f.dir, 'config.json'), JSON.stringify({version: 1, overrides: {bindings: {a: '?'}}}),
    {mode: 0o600})
  const before = f.snapshot()
  const settings = openSettings({root: f.dir})
  assert.equal(settings.describe().needsChoice, true)
  assert.equal(bindings(settings.describe()).resolve(key('?')), 'menu')
  settings.choose('defaults')
  const result = proposeBinding(settings, 'user', 'a', 'd').choose('Swap')
  assert.equal(result.source.bindings.a, 'temporary')
  assert.equal(result.source.bindings.detach, 'temporary')
  assert.deepEqual(f.snapshot(), before)
})
