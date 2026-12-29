import assert from 'node:assert/strict'
import {test} from 'node:test'
import {gba} from '../../src/systems/profile.mjs'
import {bindingKey, editOverride, openSettings, resolveSettings, validateSettings,
  convertUserSettingsV1, decodeSettingsV2, editSettingsV2, resolveSettingsV2} from '../../src/data/settings.mjs'
import {decodePreferences, encodePreferenceRecord} from '../../src/data/preferences.mjs'
import {defaultTheme, themes} from '../../src/contracts/themes.mjs'
import {checksum} from '../../src/contracts/records.mjs'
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

import {calibrationFrame,settingsMenu,previewSettings} from '../../src/app/preferences.mjs'
import {padTest} from '../../src/ui/controls/controls.mjs'
import {layout} from '../../src/ui/layouts/layout.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {bindingDelta, bindings} from '../../src/ui/controls/bindings.mjs'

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
  assert.equal(page.preview.caption,'Fit · Blocks')
  assert.doesNotMatch(page.preview.caption,/\d+×\d+/)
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

test('v2 limits appearance to a known user theme and decodes retired Amber safely', () => {
  assert.equal(defaultTheme, 'riptide')
  assert.equal(Object.hasOwn(themes, 'amber'), false)
  assert.equal(resolveSettingsV2().actual.theme, 'riptide')
  for (const theme of ['amber','constructor','toString','unknown',null,['pocket'],12]) {
    assert.throws(() => resolveSettingsV2({user:{theme}}),{field:'theme',scope:'user'})
    assert.throws(() => editSettingsV2({},{scope:'user',changes:{theme}}),{field:'theme',scope:'user'})
  }
  assert.throws(() => resolveSettingsV2({game:{theme:'pocket'}}),{field:'theme',scope:'game'})
  assert.throws(() => resolveSettingsV2({user:{systems:{gba:{theme:'pocket'}}}}),{field:'theme'})
  assert.throws(() => editSettingsV2({},{scope:'game',changes:{theme:'riptide'}}),{field:'theme'})

  // Valid v2 user records with retired Amber read as default Riptide while preserving other fields.
  const stored = {volume:47, reducedMotion:true, theme:'amber', systems:{gba:{bindings:{a:'j'}}}}
  for (const backup of [false, true]) {
    const decoded = decodeSettingsV2(encodePreferenceRecord(stored, backup, 2), 'user', backup)
    assert.deepEqual(decoded, {volume:47, reducedMotion:true, systems:{gba:{bindings:{a:'j'}}}})
    const resolved = resolveSettingsV2({user:decoded})
    assert.equal(resolved.actual.theme, 'riptide')
    assert.equal(resolved.source.theme, 'built-in')
    assert.equal(resolved.actual.volume, 47)
    assert.equal(resolved.actual.reducedMotion, true)
    assert.equal(resolved.actual.bindings.a, 'j')
  }
  // Checksum, version, scope and sibling validation stay strict.
  const badBackup = JSON.parse(encodePreferenceRecord(stored, true, 2).toString())
  badBackup.checksum = '0'.repeat(64)
  assert.throws(() => decodeSettingsV2(Buffer.from(JSON.stringify(badBackup)), 'user', true), /checksum/)
  assert.throws(() => decodeSettingsV2(encodePreferenceRecord({theme:'amber'}, false, 1), 'user'), {field:'theme',scope:'user'})
  const gameAmber = decodeSettingsV2(encodePreferenceRecord({theme:'amber'}, false, 2), 'game')
  assert.throws(() => resolveSettingsV2({game:gameAmber}), {field:'theme',scope:'game'})
  const badSibling = decodeSettingsV2(encodePreferenceRecord({theme:'amber', volume:999}, false, 2), 'user')
  assert.throws(() => resolveSettingsV2({user:badSibling}), {field:'volume',scope:'user'})
  const unknown = decodeSettingsV2(encodePreferenceRecord({theme:'unknown', volume:47}, false, 2), 'user')
  assert.throws(() => resolveSettingsV2({user:unknown}), {field:'theme',scope:'user'})
})

test('Reduced motion defaults off and accepts only global user booleans', () => {
  const base = resolveSettingsV2()
  assert.equal(base.actual.reducedMotion, false)
  assert.equal(base.source.reducedMotion, 'built-in')
  const changes = {reducedMotion: true}
  const user = editSettingsV2({}, {scope: 'user', changes})
  assert.deepEqual(user, changes)
  for (const system of ['gba', 'gb', 'gbc']) {
    const report = resolveSettingsV2({user}, {}, system)
    assert.equal(report.requested.reducedMotion, true)
    assert.equal(report.actual.reducedMotion, true)
    assert.equal(report.source.reducedMotion, 'user')
  }
  assert.deepEqual(editSettingsV2({user}, {scope:'user', changes:{reducedMotion:false}}), {})
  for (const reducedMotion of [0, 1, null, 'false', [], {}])
    assert.throws(() => resolveSettingsV2({user:{reducedMotion}}), {field:'reducedMotion', scope:'user'})
  assert.throws(() => resolveSettingsV2({user:{systems:{gba:changes}}}), {field:'reducedMotion'})
  assert.throws(() => resolveSettingsV2({game:changes}), {field:'reducedMotion', scope:'game'})
  assert.throws(() => editSettingsV2({}, {scope:'game', changes}), {field:'reducedMotion'})
})

test('only explicit All games audio limits constrain louder requests and stale unmute overrides', () => {
  const game = {volume:90, muted:false}
  const limited = resolveSettingsV2({user:{volume:20, muted:true}, game})
  assert.equal(limited.actual.volume, 20)
  assert.equal(limited.actual.muted, true)
  assert.equal(limited.requested.volume, 90)
  assert.equal(limited.requested.muted, false)
  assert.equal(limited.source.volume, 'game')
  assert.match(limited.reasons.volume, /All games/)
  assert.match(limited.reasons.muted, /All games/)
  const quiet = resolveSettingsV2({user:{volume:60}, game:{volume:20, muted:true}})
  assert.equal(quiet.actual.volume, 20)
  assert.equal(quiet.actual.muted, true)
  const user = editSettingsV2({}, {scope:'user', changes:{volume:60}})
  assert.equal(resolveSettingsV2({user, game}).actual.volume, 60)
  const reset = editSettingsV2({user}, {scope:'user', changes:{volume:undefined}})
  assert.equal(resolveSettingsV2({user:reset, game}).actual.volume, 90)
  assert.deepEqual(game, {volume:90, muted:false})
})

test('v2 resolves six layers with shared then console-specific user values and exact sources', () => {
  const base = resolveSettingsV2()
  assert.equal(base.requested.menuAudio, true)
  assert.equal(base.source.bindings.mute, 'built-in')
  assert.equal(base.actual.bindings.mute, 'm')
  assert.equal(base.source.bindings.a, 'console')
  assert.equal(base.actual.bindings.a, 'z')
  for (const key of ['d', 'q']) assert.equal(bindings(base).resolve({name: key}), undefined)
  const user = {menuAudio: false, volume: 70, bindings: {mute: 'k', detach: 'D'},
    systems: {gba: {volume: 80, bindings: {mute: 'v', a: 'j'}}}}
  const layers = {user}
  const first = resolveSettingsV2(layers)
  assert.equal(first.requested.volume, 80)
  assert.equal(first.actual.volume, 70)
  assert.equal(first.source.volume, 'user.systems.gba')
  assert.equal(first.actual.bindings.a, 'j')
  assert.equal(first.actual.bindings.mute, 'v')
  assert.equal(first.source.bindings.mute, 'user.systems.gba')
  assert.equal(first.source.bindings.detach, 'user')
  for (const [index, scope] of ['game', 'flags', 'temporary'].entries()) {
    layers[scope] = {volume: 10 * index, bindings: {a: 'alt+' + index}}
    const result = resolveSettingsV2(layers)
    assert.equal(result.actual.volume, 10 * index)
    assert.equal(result.source.volume, scope)
    assert.equal(result.actual.bindings.a, 'alt+' + index)
    assert.equal(result.source.bindings.a, scope)
    assert.equal(result.source.bindings.b, 'console')
    assert.equal(result.actual.menuAudio, false)
    assert.equal(result.source.menuAudio, 'user')
  }
  for (const system of ['gb', 'gbc']) {
    const result = resolveSettingsV2({user}, {}, system)
    assert.equal(result.actual.volume, 70)
    assert.equal(result.actual.bindings.mute, 'k')
    assert.equal(result.actual.bindings.a, 'z')
    assert.equal(result.source.bindings.mute, 'user')
    assert.deepEqual(gba.buttons.filter(button => button in result.actual.bindings),
      ['up', 'down', 'left', 'right', 'a', 'b', 'start', 'select'])
  }
})

test('v2 reads verified flat preferences, keeps local swaps and shares independent host keys', () => {
  for (const key of ['D', 'Q']) {
    const overrides = {volume: 83, bindings: {a: 'm', mute: 'z', l: 's', r: 'a', detach: key}}
    const record = {version: 1, overrides, checksum: checksum(JSON.stringify(overrides))}
    const bytes = Buffer.from(JSON.stringify(record))
    const user = decodeSettingsV2(bytes, 'user', true)
    assert.deepEqual(user, {volume: 83, bindings: {detach: key.toLowerCase()},
      systems: {gba: {bindings: {a: 'm', mute: 'z', l: 's', r: 'a'}}}})
    assert.deepEqual(decodePreferences(bytes, true), overrides)
    assert.deepEqual(decodeSettingsV2(bytes, 'game', true), overrides)
    const converted = Buffer.from(JSON.stringify({version: 2, overrides: user}))
    assert.deepEqual(decodeSettingsV2(converted, 'user'), user)
    assert.throws(() => decodePreferences(converted), /version/)
    record.overrides.volume = 84
    assert.throws(() => decodeSettingsV2(Buffer.from(JSON.stringify(record)), 'user', true), /checksum/)
    for (const system of ['gba', 'gb', 'gbc']) {
      const result = resolveSettingsV2({user}, {}, system)
      assert.deepEqual(result.inactiveErrors, [])
      assert.equal(result.actual.bindings.a, system === 'gba' ? 'm' : 'z')
      assert.equal(result.actual.bindings.mute, system === 'gba' ? 'z' : 'm')
      const map = bindings(result)
      assert.equal(map.resolve({name: key.toLowerCase()}), 'detach')
      assert.equal(map.resolve({name: 'd', ctrl: true}), 'detach')
      assert.equal(map.resolve({name: 'd', super: true}), 'detach')
    }
  }
  assert.deepEqual(convertUserSettingsV1({volume: 60, bindings: {a: 'Z', mute: 'M', statusRow: 'v'}}),
    {bindings: {statusRow: 'v'}})
  const hostSwap = {bindings: {mute: 'h', statusRow: 'm'}}
  assert.deepEqual(convertUserSettingsV1(hostSwap), hostSwap)
  const shoulderSwap = {bindings: {l: 'm', mute: 'a'}}
  assert.deepEqual(convertUserSettingsV1(shoulderSwap), {systems: {gba: shoulderSwap}})
  for (const [button, key] of [['l', 'a'], ['r', 's']]) {
    const cycle = {bindings: {[button]: 'm', mute: 'h', statusRow: key}}
    const user = convertUserSettingsV1({...cycle, bindings: {...cycle.bindings, detach: 'q'}})
    assert.deepEqual(user, {bindings:{detach:'q'}, systems:{gba:cycle}})
    for (const system of ['gb', 'gbc']) {
      const {bindings} = resolveSettingsV2({user}, {}, system).actual
      assert.equal(bindings.mute, 'm')
      assert.equal(bindings.statusRow, 'h')
    }
  }
  const chain = {bindings: {a: 'm', mute: 'h', statusRow: 'z'}}
  assert.deepEqual(convertUserSettingsV1(chain), {systems: {gba: chain}})
  assert.throws(() => convertUserSettingsV1({bindings: {mute: 'z'}}), {field: 'bindings.mute'})
})

test('v2 swaps use one sparse scope and resets cannot leave a duplicate key', () => {
  const original = {volume: 75, bindings: {mute: 'k', detach: 'q'},
    systems: {gb: {bindings: {mute: 'a'}}}}
  const before = structuredClone(original)
  const map = resolveSettingsV2({user: original}).actual.bindings
  const swap = bindingDelta(map, 'user', 'a', {name: 'k'})
  assert.equal(swap.conflict, 'mute')
  const user = editSettingsV2({user: original}, {scope: 'user', changes: {bindings: swap.entries}})
  assert.deepEqual(user, {...before, systems: {...before.systems, gba: {bindings: {a: 'k', mute: 'z'}}}})
  assert.deepEqual(original, before)
  assert.equal(resolveSettingsV2({user}, {}, 'gb').actual.bindings.mute, 'a')
  assert.equal(resolveSettingsV2({user}, {}, 'gbc').actual.bindings.mute, 'k')
  const play = resolveSettingsV2({user}).actual.bindings
  const gameSwap = bindingDelta(play, 'game', 'detach', 'k')
  const game = editSettingsV2({user}, {scope: 'game', changes: {volume: 75, bindings: gameSwap.entries}})
  assert.deepEqual(game, {bindings: {detach: 'k', a: 'q'}})
  assert.equal(resolveSettingsV2({user, game}).source.bindings.detach, 'game')
  const shoulder = editSettingsV2({user, game}, {scope: 'game', changes: {bindings: {l: 'v'}}})
  assert.deepEqual(resolveSettingsV2({user, game: shoulder}).inactiveErrors, [])
  assert.deepEqual(editSettingsV2({user, game: shoulder}, {scope: 'game', changes: {bindings: {l: undefined}}}), game)
  assert.equal(resolveSettingsV2({user}).actual.bindings.detach, 'q')
  assert.throws(() => editSettingsV2({user, game}, {scope: 'game', changes: {bindings: {a: undefined}}}),
    {scope: 'game', code: 'ESETTING'})
  assert.deepEqual(editSettingsV2({user, game}, {scope: 'game', changes: {bindings: {a: 'k', detach: 'Q'}}}), {})
  assert.deepEqual(editSettingsV2({user}, {scope: 'user', changes: {bindings: {a: 'z', mute: 'k'}}}), before)
  assert.deepEqual(editSettingsV2({}, {scope: 'user', changes: {bindings: {a: 'z'}, volume: 60}}), {volume: 60})
  const layers = {user: {video: 'fast'}, game: {smooth: true}, flags: {volume: 45}, temporary: {muted: true}}
  assert.equal(resolveSettingsV2(layers, {graphics: false}).actual.video, 'blocks')
  assert.deepEqual(editSettingsV2(layers, {scope: 'game', changes: {volume: 45}}), {smooth: true, volume: 45})
})

test('v2 rejects fixed shortcuts, incomplete swaps and hidden damage at their own layer', () => {
  for (const key of ['escape', 'F1', '?', 'shift+/', 'ctrl+d', 'meta+d']) {
    const block = {bindings: {a: key}}
    assert.throws(() => convertUserSettingsV1(block), {code: 'ESETTING', field: 'bindings.a'})
    assert.throws(() => resolveSettingsV2({user: {systems: {gba: block}}}), {scope: 'user'})
    for (const scope of ['game', 'flags', 'temporary'])
      assert.throws(() => resolveSettingsV2({[scope]: block}), {scope, field: 'bindings.a'})
  }
  const reverse = bindingDelta(resolveSettingsV2().actual.bindings, 'user', 'detach', 'z')
  assert.throws(() => editSettingsV2({}, {scope: 'user', changes: {bindings: reverse.entries}}),
    {field: 'bindings.a', code: 'ESETTING'})
  const broken = {user: {systems: {gba: {bindings: {a: 'x'}}}}}
  assert.throws(() => resolveSettingsV2({...broken, temporary: {bindings: {a: 'v'}}}),
    {scope: 'user', field: 'bindings.a'})
  assert.throws(() => editSettingsV2(broken, {scope: 'user', changes: {bindings: {a: 'v'}}}),
    {scope: 'user', field: 'bindings.a'})
  assert.throws(() => resolveSettingsV2({game: {bindings: {l: 'v'}}}, {}, 'gb'), {field: 'bindings.l'})
  assert.throws(() => resolveSettingsV2({user: {bindings: {a: 'v'}}}), {field: 'bindings.a'})
  assert.throws(() => resolveSettingsV2({user: {systems: {gba: {menuAudio: true}}}}), {field: 'menuAudio'})
  assert.throws(() => resolveSettingsV2({game: {menuAudio: false}}), {scope: 'game'})
  assert.throws(() => resolveSettingsV2({}, {}, 'nes'), {code: 'ESETTING'})
})

test('v2 reports and preserves bad inactive blocks, checking shared edits on all three maps', () => {
  const healthy = {bindings: {detach: 'q'}, systems: {gba: {bindings: {l: 's', r: 'a'}}}}
  const user = structuredClone(healthy)
  user.systems.gb = {bindings: {l: 'v'}}
  user.systems.gbc = {bindings: {a: 'q'}}
  const before = structuredClone(user)
  const result = resolveSettingsV2({user})
  assert.deepEqual(result.actual, resolveSettingsV2({user: healthy}).actual)
  assert.deepEqual(result.inactiveErrors, [
    {scope: 'user', system: 'gb', field: 'bindings.l', code: 'invalid'},
    {scope: 'user', system: 'gbc', field: 'bindings.a', code: 'invalid'}
  ])
  assert.throws(() => resolveSettingsV2({user}, {}, 'gb'), {scope: 'user', field: 'bindings.l'})
  const edited = editSettingsV2({user}, {scope: 'user', changes: {volume: 30}})
  assert.deepEqual(edited, {...before, volume: 30})
  assert.deepEqual(user, before)
  const valid = {systems: {gbc: {bindings: {a: 'v'}}}}
  const shared = key => editSettingsV2({user: valid}, {scope: 'shared', changes: {bindings: {mute: key}}})
  assert.throws(() => shared('v'), {code: 'ESETTING', scope: 'user'})
  assert.deepEqual(shared('k'), {...valid, bindings: {mute: 'k'}})
  assert.throws(() => editSettingsV2({}, {system: 'gb', scope: 'shared', changes: {bindings: {mute: 'a'}}}),
    {code: 'ESETTING', scope: 'user'})
  const malformed = resolveSettingsV2({user: {systems: {gb: null, nes: {}}}})
  assert.deepEqual(malformed.inactiveErrors.map(error => error.system), ['gb', 'nes'])
  for (const [id, block] of [['gb', null], ['nes', {}]]) {
    const user = {systems: {[id]: block}}
    assert.throws(() => editSettingsV2({user}, {scope: 'shared', changes: {bindings: {mute: 'k'}}}),
      {field: 'systems.' + id})
  }
})

test('v2 uses keys freed by inherited user controls when reading and editing a flat game', () => {
  const legacy = (scope, bindings) => decodeSettingsV2(
    Buffer.from(JSON.stringify({version: 1, overrides: {bindings}})), scope)
  const user = legacy('user', {a: 'v', mute: 'k', detach: 'D'})
  const game = legacy('game', {a: 'm', b: 'Z', detach: 'Q'})
  const {actual, source} = resolveSettingsV2({user, game})
  assert.equal(actual.bindings.a, 'm')
  assert.equal(actual.bindings.b, 'z')
  assert.equal(actual.bindings.detach, 'q')
  assert.equal(source.bindings.detach, 'game')
  assert.deepEqual(editSettingsV2({user, game}, {scope: 'game', changes: {bindings: {a: 'V', detach: 'd'}}}),
    {bindings: {b: 'Z'}})
  assert.equal(resolveSettingsV2({user}).actual.bindings.detach, 'd')
})

test('v2 identifies the colliding console override in either host shortcut order', () => {
  for (const [shared, local] of [['statusRow', 'mute'], ['mute', 'statusRow']]) {
    const systems = {gb: {bindings: {[local]: 'k'}}}
    const bindings = {[shared]: 'K'}
    const user = {systems, bindings}
    assert.deepEqual(resolveSettingsV2({user}).inactiveErrors, [
      {scope: 'user', system: 'gb', field: 'bindings.' + local, code: 'invalid'}
    ])
    assert.throws(() => resolveSettingsV2({user}, {}, 'gb'), {field: 'bindings.' + local})
    assert.throws(() => editSettingsV2({user: {systems}}, {scope: 'shared', changes: {bindings}}),
      {field: 'systems.gb.bindings.' + local})
  }
})

test('Settings reuses the original chart and recovers Sharp after a new measurement', () => {
  const frame = calibrationFrame()
  assert.equal(calibrationFrame(), frame)
  assert.ok(frame.id && frame.pixels instanceof Uint32Array)
  assert.deepEqual([frame.width, frame.height, frame.aspect, frame.pixels.length], [240, 160, 1.5, 38400])
  assert.ok(new Set(frame.pixels).size >= 16)
  const user = {layout:'integer', smooth:true, statusRow:false}
  const report = resolveSettingsV2({user}, {graphics:false, integer:false})
  const state = {columns:120, rows:34, capacity:8323072, pixels:{width:1200, height:714}}
  const preview = previewSettings(report, {protocol:'kitty', state}, frame)
  assert.equal(preview.size, '960×640')
  assert.equal(preview.box.pixelHeight, 651)
  assert.deepEqual(preview.actual, {...report.requested, menuSize:'compact'})
  assert.deepEqual(Object.keys(preview.reasons), ['menuSize'])
  assert.equal(report.actual.video, 'blocks')
})

test('only a renderer fallback reserves a hidden status row, including in Blocks', () => {
  const state = {columns:80, rows:24, capacity:400000, pixels:{width:640, height:384}}
  const user = {layout:'integer', smooth:true, statusRow:false}
  const report = resolveSettingsV2({user})
  const fast = previewSettings(report, {protocol:'kitty', state})
  assert.deepEqual([fast.actual.video, fast.actual.layout, fast.actual.smooth, fast.actual.statusRow],
    ['fast', 'fit', false, true])
  assert.equal(fast.size, '552×368')
  assert.match(fast.reasons.smooth, /enlarged Sharp/)
  assert.match(fast.reasons.layout, /exact pixel/)
  assert.ok(fast.reasons.video && fast.reasons.statusRow)
  const pane = {protocol:'blocks', state, reason:'Graphics unconfirmed · Blocks · G retry'}
  const fallback = previewSettings(report, pane)
  assert.equal(fallback.size, '69×23 cells')
  assert.equal(fallback.reasons.video, 'Graphics unconfirmed')
  assert.equal(report.requested.statusRow, false)
  const chosen = previewSettings(resolveSettingsV2({user:{...user, video:'blocks'}}), pane)
  assert.equal(chosen.size, '72×24 cells')
  assert.equal(chosen.reasons.video, undefined)
  assert.equal(chosen.actual.statusRow, true)
  assert.equal(chosen.reasons.statusRow, chosen.reasons.layout)
})

test('smoothing needs enlargement on both axes and unmeasured output uses cells', () => {
  const report = resolveSettingsV2({user:{layout:'fill', smooth:true, statusRow:false}})
  const state = {columns:40, rows:12, capacity:8323072, pixels:{width:320, height:144}}
  const frame = {width:160, height:144, aspect:10/9}
  const native = previewSettings(report, {protocol:'kitty', state}, frame)
  assert.equal(native.size, '320×144')
  assert.equal(native.actual.smooth, false)
  assert.equal(native.actual.statusRow, false)
  const unknown = previewSettings(report, {protocol:'kitty', state:{...state, pixels:null}}, frame)
  assert.equal(unknown.size, '40×11 cells')
})

test('Menu size validates globally, omits Standard, preserves game picture and explains fallbacks', t => {
  t.mock.property(process, 'env', {...process.env, NO_COLOR:''})
  const base = resolveSettingsV2()
  assert.equal(base.actual.menuSize, 'standard')
  assert.equal(base.source.menuSize, 'built-in')
  for (const menuSize of ['auto', 'compact', 'large']) {
    const user = editSettingsV2({}, {scope:'user', changes:{menuSize}})
    assert.deepEqual(user, {menuSize})
    assert.equal(resolveSettingsV2({user}, {}, 'gb').actual.menuSize, menuSize)
    assert.deepEqual(editSettingsV2({user}, {scope:'user', changes:{menuSize:'standard'}}), {})
  }
  for (const menuSize of ['huge', null, 2])
    assert.throws(() => resolveSettingsV2({user:{menuSize}}), {field:'menuSize', scope:'user'})
  assert.throws(() => resolveSettingsV2({user:{systems:{gba:{menuSize:'large'}}}}), {field:'menuSize'})
  assert.throws(() => editSettingsV2({}, {scope:'game', changes:{menuSize:'large'}}), {field:'menuSize'})
  assert.throws(() => editSettingsV2({}, {scope:'shared', changes:{menuSize:'large'}}), {field:'menuSize'})

  const frame = calibrationFrame()
  const roomy = {protocol:'kitty', state:{columns:200, rows:56, capacity:8323072, pixels:{width:1600, height:896}}}
  const basePreview = previewSettings(base, roomy, frame)
  assert.equal(basePreview.actual.menuSize, 'standard')
  assert.equal(basePreview.reasons.menuSize, undefined)
  for (const menuSize of ['auto', 'compact', 'large']) {
    const next = previewSettings(resolveSettingsV2({user:{menuSize}}), roomy, frame)
    assert.deepEqual([next.box, next.plan, next.size, next.caption], [basePreview.box, basePreview.plan, basePreview.size, basePreview.caption])
    assert.equal(next.actual.menuSize, menuSize)
    assert.equal(next.reasons.menuSize, undefined)
  }

  const smallKitty = {protocol:'kitty', state:{columns:80, rows:24, capacity:8323072, pixels:{width:640, height:384}}}
  const smallStandard = previewSettings(base, smallKitty, frame)
  assert.equal(smallStandard.actual.menuSize, 'compact')
  assert.match(smallStandard.reasons.menuSize, /smaller text until the window is larger/)
  const blocksStandard = previewSettings(base, {protocol:'blocks', state:{columns:200, rows:56}}, frame)
  assert.equal(blocksStandard.actual.menuSize, 'compact')
  assert.match(blocksStandard.reasons.menuSize, /Text-only terminal cannot enlarge fonts.*standard spacing/)

  const large = resolveSettingsV2({user:{menuSize:'large'}})
  assert.match(previewSettings(large, smallKitty, frame).reasons.menuSize,
    /smaller text until the window is larger/)
  assert.match(previewSettings(large, {protocol:'blocks', state:{columns:200, rows:56}}, frame).reasons.menuSize,
    /Text-only terminal cannot enlarge fonts.*roomier spacing/)
  assert.match(previewSettings(large, {protocol:'blocks', state:{columns:60, rows:16}}, frame).reasons.menuSize,
    /Text-only terminal cannot enlarge fonts.*No size increase fits/)
  assert.match(previewSettings(large, {protocol:'sixel', state:roomy.state}, frame).reasons.menuSize,
    /cannot enlarge menu fonts.*roomier spacing/)
})
