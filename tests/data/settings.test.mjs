import assert from 'node:assert/strict'
import {test} from 'node:test'
import {gba} from '../../src/systems/profile.mjs'
import {bindingKey, editOverride, openSettings, resolveSettings, validateSettings} from '../../src/data/settings.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {game} from '../fixtures/records.mjs'
import {readGba} from '../../src/systems/identity.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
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
  for (const key of ['?', 'shift+/', 'F1', 'ctrl+d', 'meta+d', 'escape', 'ctrl+c', 'ctrl+ctrl+x', 'k\n'])
    assert.throws(() => resolveSettings({user: {bindings: {a: key}}}), {field: 'bindings.a'})
  assert.throws(() => resolveSettings({user: {bindings: {a: 'x'}}, temporary: {bindings: {a: 'v'}}}),
    {field: 'bindings.a', scope: 'user'})
  assert.throws(() => resolveSettings({user: {bindings: {a: 'alt+y'}}, game: {bindings: {b: 'alt+y'}}}),
    {field: 'bindings.b', scope: 'game'})
  const swap = resolveSettings({game: {bindings: {a: 'x', b: 'z', l: 'ctrl+x'}}})
  assert.equal(swap.actual.bindings.a, 'x')
  assert.equal(swap.actual.bindings.b, 'z')
  assert.equal(swap.actual.bindings.l, 'ctrl+x')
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

function preferences(t) {
  const {dir, snapshot} = storageFixture(t)
  const lock = lockGame(game, dir)
  t.after(() => lock.close())
  const session = openSettings({lock})
  session.edit('user', 'volume', 70)
  session.edit('game', 'smooth', true)
  const user = join(dir, 'config.json')
  const gameFile = join(lock.dir, 'settings.json')
  const files = [user, gameFile, join(dir, 'config.last-good.json'), join(lock.dir, 'settings.last-good.json')]
  for (const path of files) assert.equal(fs.statSync(path).mode & 0o777, 0o600)
  return {lock, dir, session, user, gameFile, snapshot, read: () => files.map(file => fs.readFileSync(file))}
}

for (const scope of ['user', 'game']) {
  test('corrupt ' + scope + ' settings block all writes until a confirmed backed-up reset', t => {
    const f = preferences(t)
    const bad = scope === 'user' ? f.user : f.gameFile
    fs.writeFileSync(bad, 'invalid original')
    const before = f.read()
    const session = openSettings({lock: f.lock})
    const warning = session.describe()
    assert.equal(warning.needsChoice, true)
    assert.equal(warning.errors[0].scope, scope)
    assert.ok(warning.lastGood.includes(scope))
    assert.equal(warning.actual.volume, 70)
    assert.equal(warning.actual.smooth, true)
    assert.throws(() => session.edit('user', 'volume', 40), /Choose fallback/)
    session.choose('last-good')
    session.edit('user', 'volume', 40)
    const result = session.edit('game', 'muted', true)
    assert.equal(result.actual.volume, 40)
    assert.equal(result.actual.muted, true)
    assert.equal(result.source.muted, 'temporary')
    assert.equal(result.temporaryOnly, true)
    assert.deepEqual(f.read(), before)
    const snapshot = f.snapshot()
    assert.equal(session.reset(scope).status, 'cancelled')
    assert.deepEqual(f.snapshot(), snapshot)
    const {settings, backup} = session.reset(scope, {confirmed: true})
    assert.equal(fs.readFileSync(join(backup, 'settings.json'), 'utf8'), 'invalid original')
    assert.equal(settings.actual.volume, scope === 'user' ? 60 : 70)
    assert.equal(settings.actual.smooth, scope === 'user')
    assert.equal(settings.actual.muted, false)
    assert.equal(settings.temporaryOnly, false)
    assert.deepEqual(settings, openSettings({lock: f.lock}).describe())
  })

  test('a read-only ' + scope + ' file disables even quick changes in the other scope', t => {
    const f = preferences(t)
    const file = scope === 'game' ? f.gameFile : f.user
    const before = f.read()
    fs.chmodSync(file, 0o400)
    try {
      const warned = f.session.edit(scope === 'game' ? 'user' : 'game', 'muted', true)
      assert.equal(warned.temporaryOnly, true)
      assert.equal(warned.actual.muted, true)
      assert.equal(f.session.edit('game', 'volume', 30).actual.volume, 30)
      const fresh = openSettings({lock: f.lock})
      assert.equal(fresh.describe().needsChoice, true)
      assert.equal(fresh.choose('defaults').actual.volume, 60)
      assert.deepEqual(f.read(), before)
    } finally { fs.chmodSync(file, 0o600) }
    const repaired = f.session.reload()
    assert.equal(repaired.temporaryOnly, false)
    assert.equal(repaired.actual.muted, false)
    assert.equal(repaired.actual.volume, 70)
  })
}

test('backup failure never resets either original or a last-good file', t => {
  const f = preferences(t)
  fs.writeFileSync(f.user, '{broken')
  const before = f.read()
  const session = openSettings({lock: f.lock})
  const write = t.mock.method(fs, 'writeFileSync', () => { throw Error('Backup failed') })
  try { assert.throws(() => session.reset('user', {confirmed: true}), /Backup failed/) }
  finally { write.mock.restore() }
  assert.deepEqual(f.read(), before)
  assert.equal(session.describe().needsChoice, true)
})

test('failed second replacement rolls back, then edits stay temporary across scopes', t => {
  const f = preferences(t)
  const before = f.read()
  const original = fs.renameSync
  const rename = t.mock.method(fs, 'renameSync', (a, b) => {
    if (b === f.gameFile) throw Error('Injected primary failure')
    return original(a, b)
  })
  try {
    const report = f.session.edit('game', 'volume', 90)
    assert.equal(report.temporaryOnly, true)
    assert.equal(report.actual.volume, 90)
  } finally { rename.mock.restore() }
  f.session.edit('user', 'muted', true)
  assert.deepEqual(f.read(), before)
  assert.equal(f.session.reload().actual.volume, 70)
})

test('saved conflicts identify the binding and a concurrent edit cannot be overwritten', t => {
  const f = preferences(t)
  const stale = openSettings({lock: f.lock})
  f.session.edit('user', 'statusRow', false)
  const before = f.read()
  assert.equal(stale.edit('game', 'muted', true).temporaryOnly, true)
  assert.deepEqual(f.read(), before)
  fs.writeFileSync(f.user, JSON.stringify({version: 1, overrides: {bindings: {a: 'x'}}}))
  const report = f.session.reload()
  assert.equal(report.errors[0].field, 'bindings.a')
  assert.equal(report.actual.bindings.a, 'z')
  assert.equal(report.needsChoice, true)
})

test('only explicit values persist, and config inspection is passive', t => {
  const f = preferences(t)
  const before = f.snapshot()
  const read = openSettings({root: f.dir, game, flags: {video: 'fast'}, capabilities: {graphics: false}})
  assert.equal(read.describe().actual.video, 'blocks')
  assert.deepEqual(f.snapshot(), before)
  assert.deepEqual(JSON.parse(fs.readFileSync(f.user)).overrides, {volume: 70})
  assert.deepEqual(JSON.parse(fs.readFileSync(f.gameFile)).overrides, {smooth: true})
  f.session.edit('game', 'smooth', undefined)
  assert.deepEqual(JSON.parse(fs.readFileSync(f.gameFile)).overrides, {})
  assert.equal(f.session.describe().source.smooth, 'built-in')
})

import {settingsMenu,previewSettings} from '../../src/ui/screens/settings.mjs'
import {padTest} from '../../src/ui/controls/controls.mjs'
import {layout} from '../../src/ui/layouts/layout.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {bindings} from '../../src/ui/controls/bindings.mjs'

const keypress=(page,name,flags={})=>page.handle({type:'ui',key:{name,...flags}})
function pick(page,id,name='return') {
  const index=page.model.items.findIndex(item=>item.id===id)
  assert.ok(index>=0,id)
  keypress(page,'home')
  for (let i=0;i<index;++i) keypress(page,'down')
  return keypress(page,name)
}

test('Home settings explain downgrades and reset only the selected value',async t=>{
  const {dir}=storageFixture(t)
  let page=await settingsMenu({root:dir})
  assert.match(page.preview.caption,/240×160.*cells/)
  assert.equal(page.preview.actual.video,'blocks')
  assert.equal(page.report.requested.video,'sharp')
  assert.ok(page.preview.reasons.video)
  page=await pick(page,'volume','right')
  page=await pick(page,'speedMode')
  assert.equal(page.report.actual.volume,70)
  assert.equal(page.report.actual.speedMode,'toggle')
  page=await pick(page,'volume','backspace')
  assert.equal(page.report.actual.volume,60)
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir,'config.json'))).overrides,{speedMode:'toggle'})
  const report=resolveSettings({game:{layout:'integer',statusRow:false}})
  const result=previewSettings(report,{state:{columns:120,rows:40,capacity:8323072,
    pixels:{width:960,height:640}},protocol:'kitty'})
  assert.equal(result.size,'960×640')
  assert.equal(result.box.zoom,4)
  assert.equal(result.actual.layout,'integer')
})

for (const scope of ['user','game']) test('invalid '+scope+' prompts show controls and back up only by confirmation',async t=>{
  const f=preferences(t)
  const file=scope==='game'?f.gameFile:f.user
  fs.writeFileSync(file,JSON.stringify({version:1,overrides:{bindings:{a:'x'}}}))
  const snapshot=f.snapshot()
  const page=await settingsMenu({preferences:openSettings({lock:f.lock}),scope})
  assert.equal(page.screen,'settings-choice')
  const view=layout(page.model,{columns:80,rows:24})
  assert.ok(view.accepts)
  const words=view.plain.join(' ').replace(/\s+/g,' ')
  assert.match(words,/bindings.a/)
  assert.match(words,/Esc/)
  assert.match(words,/A Z/)
  assert.equal(page.handle({type:'cancel'}).kind,'home')
  assert.equal(pick(pick(page,'reset'),'cancel').kind,'settings-choice')
  assert.deepEqual(f.snapshot(),snapshot)
  const fallback=await pick(page,'last-good')
  assert.equal(fallback.report.actual.volume,70)
  const temporary=await pick(fallback,'volume','right')
  assert.equal(temporary.report.actual.volume,80)
  assert.match(temporary.model.warning,/Temporary/)
  assert.deepEqual(f.snapshot(),snapshot)
  const recovered=await pick(pick(temporary,'reset-'+scope),'reset')
  assert.equal(recovered.report.temporaryOnly,false)
  assert.equal(recovered.report.actual.volume,scope==='user'?60:70)
  assert.ok(f.snapshot().some(([path,data])=>path.includes('backup') && data?.toString().includes('"a":"x"')))
})

test('capture previews both sides of a swap and tests the new keys without sending them to a game',async t=>{
  const {dir}=storageFixture(t)
  const page=await settingsMenu({root:dir})
  let list=page.controls()
  const capture=pick(list,'a')
  keypress(capture,'?')
  assert.match(capture.model.warning,/Reserved/)
  const prompt=keypress(capture,'x')
  assert.equal(prompt.screen,'swap')
  assert.equal(pick(prompt,'cancel').kind,'controls')
  assert.equal(fs.existsSync(join(dir,'config.json')),false)
  list=await pick(keypress(pick(list,'a'),'x'),'swap')
  assert.equal(list.model.items.find(row=>row.id==='b').action,'Z')
  list=await keypress(pick(list,'b'),'w',{ctrl:true})
  const report=openSettings({root:dir}).review()
  assert.equal(report.actual.bindings.b,'ctrl+w')
  const pad=pick(list,'pad')
  const focus=inputFocus({owner:'pad',source:'kitty',resolve:bindings(report).resolve})
  focus.presented(focus.status().epoch)
  const send=(name,eventType='press',ctrl=false)=>pad.handle(focus.route({type:'key',key:{name,eventType,ctrl}},0))
  send('w','press',true)
  send('x')
  assert.deepEqual(pad.model.items.map(item=>item.label),['B (ctrl+w)','A (x)'])
  send('x','release')
  send('w','release')
  send('w')
  assert.match(pad.model.items[0].label,/Unassigned/)
  assert.equal(send('escape').kind,'controls')
  let now=0
  const legacy=padTest(report,{legacy:true,now:()=>now})
  legacy.handle({type:'pad',key:{name:'x'},down:true})
  now=150
  assert.equal(legacy.model.items[0].label,'Press a button')
})
