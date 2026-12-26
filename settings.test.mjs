import assert from 'node:assert/strict'
import {test} from 'node:test'
import {gba} from './host/profile.mjs'
import {bindingKey, editOverride, resolveSettings, validateSettings} from './settings.mjs'
import {readGba} from './identity.mjs'
import {storageFixture} from './fixtures/storage.mjs'
import {testRom} from './test-rom.mjs'
import fs from 'node:fs'
import {join} from 'node:path'

test('built-in, console, user, game, command flags and temporary settings resolve per field', () => {
  const layers = {}
  const base = resolveSettings()
  assert.deepEqual(base.actual, base.requested)
  assert.equal(base.requested.volume, 60)
  assert.equal(base.source.volume, 'built-in')
  assert.equal(base.requested.video, 'sharp')
  assert.equal(base.requested.layout, 'fit')
  assert.equal(base.requested.smooth, false)
  assert.equal(base.requested.speedMode, 'hold')
  assert.equal(base.requested.muteFastForward, false)
  assert.equal(base.source.bindings.fastForward, 'built-in')
  for (const button of gba.buttons) {
    assert.equal(base.requested.bindings[button], gba.bindings[button])
    assert.equal(base.source.bindings[button], 'console')
  }
  for (const [index, scope] of ['user', 'game', 'flags', 'temporary'].entries()) {
    layers[scope] = {volume: index * 10, bindings: {a: 'alt+' + index}}
    const result = resolveSettings(layers)
    assert.equal(result.actual.volume, index * 10)
    assert.equal(result.source.volume, scope)
    assert.equal(result.source.bindings.a, scope)
    assert.equal(result.actual.bindings.a, 'alt+' + index)
    assert.equal(result.source.bindings.b, 'console')
  }
})

test('fallbacks and runtime 4× never turn into saved overrides', () => {
  const game = {layout: 'integer', video: 'fast', smooth: true, speedMode: 'toggle'}
  const saved = structuredClone(game)
  const resolved = resolveSettings({game}, {graphics: false, audio: false, integer: false})
  assert.equal(resolved.actual.muted, true)
  assert.equal(resolved.actual.video, 'blocks')
  assert.equal(resolved.actual.layout, 'fit')
  assert.equal(resolved.actual.smooth, false)
  for (const field of ['video', 'layout', 'smooth', 'muted']) assert.ok(resolved.reasons[field])
  assert.deepEqual(game, saved)
  assert.equal(resolveSettings({game}).actual.layout, 'integer')
  assert.equal(resolveSettings({game}).requested.smooth, true)
  assert.equal(resolveSettings({game}).actual.muted, false)
  assert.deepEqual(editOverride(game, 'volume', 90), {...saved, volume: 90})
  for (const key of ['speed', 'held', 'fastForward', 'fallback', 'palette', 'style', 'actual'])
    assert.throws(() => validateSettings({[key]: 4}), {field: key})
})

test('invalid ranges, reserved keys and cross-layer collisions fail at the responsible scope', () => {
  for (const values of [{volume: -1}, {volume: 101}, {volume: 1.2}, {volume: '60'}, {muted: 1},
    {layout: 'crop'}, {video: 'sunset'}, {bindings: []}, {speedMode: '4x'}, {bindings: {menu: 'k'}},
    JSON.parse('{"__proto__":{}}')]) {
    for (const scope of ['user', 'game', 'flags', 'temporary'])
      assert.throws(() => resolveSettings({[scope]: values}), {scope, code: 'ESETTING'})
  }
  for (const key of ['?', 'shift+/', 'F1', 'ctrl+d', 'escape', 'q', 'ctrl+c', 'ctrl+ctrl+x', 'k\n'])
    assert.throws(() => resolveSettings({user: {bindings: {a: key}}}), {field: 'bindings.a'})
  assert.throws(() => resolveSettings({user: {bindings: {a: 'd'}}, temporary: {bindings: {a: 'v'}}}),
    {field: 'bindings.a', scope: 'user'})
  assert.throws(() => resolveSettings({user: {bindings: {a: 'alt+y'}}, game: {bindings: {b: 'alt+y'}}}),
    {field: 'bindings.b', scope: 'game'})
  const swap = resolveSettings({game: {bindings: {a: 'd', detach: 'x', b: 'ctrl+x'}}})
  assert.equal(swap.actual.bindings.detach, 'x')
  assert.equal(swap.actual.bindings.b, 'ctrl+x')
  assert.equal(bindingKey('SHIFT+Alt+X'), 'alt+shift+x')
  assert.equal(bindingKey('enter'), 'return')
})

test('identity survives a rename and resetting one override leaves other scopes intact', t => {
  const {root} = storageFixture(t)
  const a = join(root, 'Old.gba'), b = join(root, 'Moved.gba')
  fs.writeFileSync(a, testRom())
  const digest = readGba(a).identity.digest
  const user = {volume: 80, muted: true}
  const games = {[digest]: {volume: 20, muted: false, bindings: {a: 'v', b: 'w'}}}
  fs.renameSync(a, b)
  const game = games[readGba(b).identity.digest]
  const edited = editOverride(editOverride(game, 'volume'), 'bindings.a')
  assert.deepEqual(edited, {muted: false, bindings: {b: 'w'}})
  const {actual, source} = resolveSettings({user, game: edited})
  assert.equal(actual.volume, 80)
  assert.equal(actual.muted, false)
  assert.equal(source.bindings.a, 'console')
  assert.equal(source.bindings.b, 'game')
  assert.equal(game.volume, 20)
})
