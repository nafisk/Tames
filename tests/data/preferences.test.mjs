import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {calibrationFrame, settingsMenu} from '../../src/app/preferences.mjs'
import {candidateSettings} from '../../src/app/graphics-settings.mjs'
import {layout} from '../../src/ui/layouts/layout.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {bindings} from '../../src/ui/controls/bindings.mjs'
import {menuSettings} from '../../src/app/settings-owner.mjs'
import {inspectCandidateConfig} from '../../src/app/inspection.mjs'
import {gameKey} from '../../src/data/library/catalog.mjs'
import {checkExclusion, lockGuard, lockSettings} from '../../src/data/lock.mjs'
import {runApplication} from '../../src/app/application.mjs'
import {decodePreferenceRecord, encodePreferenceRecord} from '../../src/data/preferences.mjs'
import {editSettingsV2, openSettings, resolveSettings, resolveSettingsV2} from '../../src/data/settings.mjs'
import {openSettingsV2} from '../../src/data/settings-writer.mjs'
import {openCurrentWriter, openWriter, verifyFormat} from '../../src/data/upgrade/replay.mjs'
import {gb, gbc} from '../../src/systems/gb-profile.mjs'
import {gbBuild} from '../../src/systems/mgba/compat.mjs'
import {createRegistry, registry} from '../../src/systems/registry.mjs'
import {testRegistry} from '../fixtures/console.mjs'
import {game} from '../fixtures/records.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

// Exercise the released control layouts without enabling their native cores.
const handhelds = createRegistry([registry.resolve('gba'),
  ...[gb,gbc].map(profile => ({profile,factory:'mgba-gb',bridge:null,builds:[gbBuild]}))])

function handheldSettings(options) {
  return openSettingsV2({...options, registry:handhelds, prepare:openCurrentWriter})
}

function settingsHome(t) {
  const {dir, snapshot} = storageFixture(t)
  const root = fs.realpathSync(dir)
  fs.chmodSync(root, 0o700)
  return {root, snapshot}
}

function assertPair(dir, name, overrides, version = 2) {
  for (const backup of [false, true]) {
    const file = join(dir, name + (backup ? '.last-good.json' : '.json'))
    assert.equal(fs.lstatSync(file).mode & 0o777, 0o600)
    assert.deepEqual(decodePreferenceRecord(fs.readFileSync(file), backup), {version, overrides})
  }
}

test('global review is passive and the first edit prepares a guarded v2 root', async t => {
  const {root, snapshot} = settingsHome(t)
  const before = snapshot()
  const owner = openSettingsV2({root, prepare: openWriter, system: 'gba'})
  try {
    assert.equal(owner.review().actual.volume, 60)
    assert.deepEqual(snapshot(), before)
    await owner.command({op: 'edit', scope: 'user', field: 'volume', value: 75})
    const report = owner.review()
    assert.equal(report.temporaryOnly, false)
    assert.equal(report.actual.volume, 75)
    assert.equal(report.source.volume, 'user')
  } finally { await owner.close() }
  assert.equal(verifyFormat(root), true)
  assert.equal(fs.lstatSync(join(root, 'settings.lock')).mode & 0o777, 0o400)
  assertPair(root, 'config', {volume: 75})
})

test('game edits release the settings guard and leave the session and lease with the caller', async t => {
  const {root} = settingsHome(t)
  const lease = await openWriter(root)
  try {
    const lock = lease.claim({games: [game]}).sessions.get(gameKey(game))
    const owner = openSettingsV2({root, lease, lock})
    try {
      lockGuard(lease, 'settings').close()
      await owner.command({op: 'edit', scope: 'user', field: 'volume', value: 80})
      lockGuard(lease, 'settings').close()
      await owner.command({op: 'edit', scope: 'game', field: 'volume', value: 25})
      lockGuard(lease, 'settings').close()
      const report = owner.review()
      assert.equal(report.actual.volume, 25)
      assert.equal(report.source.volume, 'game')
      assert.equal(report.choices.user.values.volume, 80)
      assertPair(root, 'config', {volume: 80})
      assertPair(lock.dir, 'settings', {volume: 25})
      await owner.command({op: 'edit', scope: 'game', field: 'volume', value: 80})
      assert.equal(owner.review().source.volume, 'user')
      assertPair(lock.dir, 'settings', {})
    } finally { await owner.close() }
    lease.assertHeld()
    lock.assertHeld()
    lockGuard(lease, 'settings').close()
    assert.equal(verifyFormat(root), true)
  } finally { lease.close() }
})

test('a damaged config uses last-good and requires confirmation and a complete backup before reset', async t => {
  const {root, snapshot} = settingsHome(t)
  const options = {root, prepare: openWriter, system: 'gba'}
  const first = openSettingsV2(options)
  try { await first.command({op: 'edit', scope: 'user', field: 'volume', value: 85}) }
  finally { await first.close() }

  const main = join(root, 'config.json')
  const good = join(root, 'config.last-good.json')
  const original = Buffer.from('{broken')
  const lastGood = fs.readFileSync(good)
  fs.writeFileSync(main, original)
  const before = snapshot()
  const owner = openSettingsV2(options)
  try {
    const review = owner.review()
    assert.equal(review.needsChoice, true)
    assert.ok(review.lastGood.includes('user'))
    assert.equal(review.actual.volume, 85)
    const reset = {op: 'reset', scope: 'user', stamp: review.choices.user.stamp}
    await assert.rejects(owner.command({...reset, confirmed: false}))
    assert.deepEqual(snapshot(), before)

    function assertBackup() {
      const names = fs.readdirSync(root).filter(name => name.startsWith('settings-backup-'))
      assert.equal(names.length, 1)
      const backup = join(root, names[0])
      assert.deepEqual(fs.readFileSync(join(backup, 'settings.json')), original)
      assert.deepEqual(fs.readFileSync(join(backup, 'last-good.json')), lastGood)
    }
    const lease = await openWriter(root)
    const rename = fs.renameSync
    let observed = false
    const observer = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === main || to === good) {
        checkExclusion(lease, 'settings')
        assertBackup()
        observed = true
      }
      return rename(from, to)
    })
    try { await owner.command({...reset, confirmed: true}) }
    finally { observer.mock.restore(); lease.close() }
    assert.ok(observed, 'Expected a guarded replacement of the damaged settings pair')
    assertBackup()
    assert.equal(owner.review().needsChoice, false)
    assert.equal(owner.review().actual.volume, 60)
    assertPair(root, 'config', {})
    assert.equal(verifyFormat(root), true)
  } finally { await owner.close() }
})

test('the live v1 settings owner still writes a v1 pair with the writable PID lock', t => {
  const {root} = settingsHome(t)
  const owner = openSettings({root})
  const report = owner.command({op: 'edit', scope: 'user', field: 'volume', value: 70})
  assert.equal(report.temporaryOnly, false)
  assertPair(root, 'config', {volume: 70}, 1)
  const path = join(root, 'settings.lock')
  assert.equal(fs.lstatSync(path).mode & 0o777, 0o600)
  assert.equal(fs.readFileSync(path, 'utf8'), process.pid + '\n')
  lockSettings(root).close()
  for (const name of ['upgrade.lock', 'upgrade.json', 'format.json'])
    assert.equal(fs.existsSync(join(root, name)), false)
})

const edit = (field, value) => ({op:'edit', scope:'user', field, value})

function external(root, overrides) {
  const temp = join(root, 'editor.tmp')
  fs.writeFileSync(temp, JSON.stringify({version:2, overrides}), {mode:0o600, flag:'wx'})
  fs.renameSync(temp, join(root, 'config.json'))
}

async function prepared(t) {
  const {root} = settingsHome(t)
  const lease = await openWriter(root)
  lease.close()
  const owner = openSettingsV2({root, prepare:openWriter})
  t.after(() => owner.close())
  return {root, owner}
}

test('registered controls inherit shortcuts and reject shared conflicts even without a local core', async t => {
  const {root, snapshot} = settingsHome(t)
  const system = 'simulated'
  const user = {bindings:{mute:'v'}, systems:{simulated:{bindings:{jump:'q'}}, gb:{bindings:{a:'j'}}}}
  const layers = {user, game:{bindings:{jump:'w'}}, temporary:{bindings:{jump:'e'}}}
  const view = resolveSettingsV2(layers, {}, system, testRegistry)
  assert.deepEqual(view.inactiveErrors, [])
  assert.equal(view.actual.bindings.jump, 'e')
  assert.equal(view.actual.bindings.duck, 'k')
  assert.equal(view.actual.bindings.a, undefined)
  assert.equal(view.actual.bindings.mute, 'v')
  assert.equal(view.source.bindings.jump, 'temporary')
  for (const [key, field] of [['j','systems.gb.bindings.a'], ['k','systems.simulated.bindings.mute']]) {
    assert.throws(() => editSettingsV2({user}, {registry:testRegistry, scope:'shared',
      changes:{bindings:{mute:key}}}), {code:'ESETTING', field})
  }
  external(root, user)
  const before = snapshot()
  const retired = openSettingsV2({root, system:'gb', registry:testRegistry, prepare:openWriter})
  try {
    assert.equal(retired.review().actual.bindings.a, 'j')
    await assert.rejects(retired.command(edit('bindings.a','w')), {code:'EUNSUPPORTED'})
    assert.deepEqual(snapshot(), before)
  } finally { await retired.close() }
})

test('a recovery reset cannot give a registered button the key used by a game override', async t => {
  const {root, snapshot} = settingsHome(t)
  const lease = await openWriter(root)
  t.after(() => lease.close())
  const identity = {...game, system:'simulated'}
  const lock = lease.claim({games:[identity]}).sessions.get(gameKey(identity))
  const owner = openSettingsV2({root, lease, lock, registry:testRegistry})
  t.after(() => owner.close())
  await owner.command(edit('bindings.jump','q'))
  await owner.command({...edit('bindings.duck','j'), scope:'game'})
  assertPair(lock.dir,'settings',{bindings:{duck:'j'}})
  fs.writeFileSync(join(root,'config.json'), 'broken')
  const review = await owner.command({op:'reload'})
  const before = snapshot()
  await assert.rejects(owner.command({op:'reset', scope:'user', confirmed:true, stamp:review.choices.user.stamp}),
    {code:'ESETTING', scope:'game', field:'bindings.duck'})
  assert.deepEqual(snapshot(), before)
})

test('v3 seals both released files before remapping GBA and preserves other scopes through recovery', async t => {
  const {root, owner} = await prepared(t)
  const retained = {menuAudio:false, menuMusic:false, theme:'pocket', reducedMotion:true,
    bindings:{mute:'k'}, systems:{gb:{bindings:{a:'m'}}, gbc:{bindings:{a:'j'}}}}
  external(root, retained)
  try { await owner.command(edit('volume', 35)) }
  finally { await owner.close() }
  const user = {...retained, volume:40}
  external(root, user)
  const pair = dir => ['config.json','config.last-good.json'].map(name => fs.readFileSync(join(dir,name)))
  const original = pair(root)
  const options = {root, registry, prepare:dir => openWriter(dir,{version:3})}
  const writer = openSettingsV2(options)
  try {
    await assert.rejects(writer.command(edit('bindings.a','K')), {code:'ESETTING'})
    assert.equal(verifyFormat(root), true)
    assert.deepEqual(pair(root), original)
    const saved = await writer.command(edit('bindings.a','Q'))
    assert.equal(saved.source.bindings.a, 'user.systems.gba')
    assert.equal(verifyFormat(root,3), true)
    assertPair(root,'config',{...user, systems:{...retained.systems, gba:{bindings:{a:'q'}}}})
    const before = pair(root)
    await assert.rejects(writer.command(edit('bindings.a','x')), {code:'ESETTING'})
    assert.deepEqual(pair(root), before)
    await writer.command(edit('bindings.a',undefined))
  } finally { await writer.close() }

  const reopened = openSettingsV2(options)
  try {
    assert.equal(reopened.review().actual.bindings.a, 'z')
    assertPair(root,'config',user)
    await reopened.command(edit('bindings.a','q'))
    fs.writeFileSync(join(root,'config.json'), 'broken')
    const report = await reopened.command({op:'reload'})
    assert.equal(report.actual.bindings.a, 'q')
    assert.deepEqual(report.lastGood, ['user'])
    await reopened.command({op:'choose',value:'defaults'})
    const reset = await reopened.command({op:'reset', scope:'user', confirmed:true, stamp:report.choices.user.stamp})
    assert.equal(reset.needsChoice, false)
    assert.deepEqual(reset.inactiveErrors, [])
    assertPair(root,'config',retained)
  } finally { await reopened.close() }
  const {operation} = JSON.parse(fs.readFileSync(join(root,'format.json')))
  assert.deepEqual(pair(join(root,'rollback','pre-m2-'+operation)), original)
})

test('watch parent through replacement, ignore own pair, merge unrelated fields and reread on focus', async t => {
  const {root, owner} = await prepared(t)
  const observed = [], notice = Promise.withResolvers()
  const off = owner.watch(report => {
    observed.push(report.actual.volume)
    notice.resolve(report)
  })
  await owner.command(edit('volume', 70))
  await delay(100)
  assert.deepEqual(observed, [])
  external(root, {volume:80, systems:{gb:{bindings:{a:'j'}}}})
  const timeout = setTimeout(() => notice.reject(Error('No change notice')), 3000)
  try { assert.equal((await notice.promise).actual.volume, 80) }
  finally { clearTimeout(timeout); off() }
  assert.deepEqual(observed, [80])
  external(root, {volume:45, systems:{gb:{bindings:{a:'j'}}}})
  assert.equal((await owner.command({op:'focus'})).actual.volume, 45)
  external(root, {volume:42, systems:{gb:{bindings:{a:'j'}}}})
  await owner.command(edit('muted', true))
  assertPair(root, 'config', {volume:42, muted:true, systems:{gb:{bindings:{a:'j'}}}})
})

test('a swap checks both keys against the latest file and keeps unrelated edits', async t => {
  const {root, owner} = await prepared(t)
  const expected = owner.review().choices.user.values.bindings
  const swap = {op:'bindings', scope:'user', expected, entries:{a:'m', mute:'z'}}
  for (const name of ['a','mute']) {
    external(root, {systems:{gba:{bindings:{[name]:'j'}}}})
    const result = await owner.command(swap)
    assert.equal(result.conflict, name)
    assert.deepEqual(result.pending, swap)
    assert.equal(result.actual.bindings[name], 'j')
    assert.ok(!fs.existsSync(join(root, 'config.last-good.json')))
  }
  external(root, {volume:45, bindings:{detach:'q'}})
  const saved = await owner.command(swap)
  assert.equal(saved.conflict, undefined)
  assert.equal(saved.pending, undefined)
  assertPair(root, 'config', {volume:45, bindings:{detach:'q'}, systems:{gba:{bindings:swap.entries}}})
})

test('read-only edits stay temporary and never leak into a repaired file', async t => {
  const {root, owner} = await prepared(t)
  await owner.command(edit('volume', 55))
  const file = join(root, 'config.json')
  fs.chmodSync(file, 0o400)
  const before = fs.readFileSync(file)
  assert.equal((await owner.command({op:'focus'})).needsChoice, true)
  await owner.command({op:'choose', value:'last-good'})
  const result = await owner.command(edit('muted', true))
  assert.ok(result.temporaryOnly)
  assert.ok(result.actual.muted)
  assert.deepEqual(fs.readFileSync(file), before)
  fs.chmodSync(file, 0o600)
  const saved = await owner.command(edit('volume', 30))
  assert.ok(!saved.temporaryOnly && !saved.actual.muted)
  assertPair(root, 'config', {volume:30})
})

test('a replace race retries once, then preserves the latest bytes and the pending choice', async t => {
  const {root, owner} = await prepared(t)
  await owner.command(edit('volume', 39))
  const rename = fs.renameSync
  const good = join(root, 'config.last-good.json')
  for (const limit of [1,2]) {
    let count = 0
    const request = edit('layout', limit === 1 ? 'integer' : 'fill')
    const mock = t.mock.method(fs, 'renameSync', (from, to) => {
      const result = rename(from, to)
      if (to === good && decodePreferenceRecord(fs.readFileSync(good), true).overrides.layout === request.value &&
          ++count <= limit) external(root, {volume:40 + count})
      return result
    })
    let saved
    try { saved = await owner.command(request) }
    finally { mock.mock.restore() }
    assert.equal(count, 2)
    if (limit === 1) {
      assert.equal(saved.actual.volume, 41)
      assertPair(root, 'config', {volume:41, layout:'integer'})
    } else {
      assert.equal(saved.temporaryOnly, true)
      assert.deepEqual(saved.pending, request)
      assert.equal(saved.actual.layout, 'fill')
      const current = decodePreferenceRecord(fs.readFileSync(join(root, 'config.json')))
      assert.deepEqual(current.overrides, {volume:42})
    }
  }
})

test('menu acknowledgments cannot repaint an older edit and close drains queued commands', async t => {
  const {root} = settingsHome(t)
  const painted = []
  const owner = menuSettings({root, system:'gba'}, report => painted.push(report.actual.volume))
  t.after(() => owner.close())
  const first = owner.command(edit('volume', 10))
  const second = owner.command(edit('volume', 20))
  assert.equal((await first).current, false)
  assert.equal((await second).current, true)
  assert.deepEqual(painted, [20])
  const third = owner.command(edit('muted', true))
  const closed = owner.close()
  assert.equal((await third).actual.muted, true)
  await closed
  await assert.rejects(owner.command(edit('volume', 90)))
  assertPair(root, 'config', {volume:20, muted:true})
})

test('a damaged v1 config remains in rollback and can be backed up before reset without trapping conversion', async t => {
  const {root} = settingsHome(t)
  openSettings({root}).edit('user','volume',53)
  const config = join(root,'config.json')
  fs.writeFileSync(config, 'broken')
  const owner = openSettingsV2({root, prepare:openWriter})
  t.after(() => owner.close())
  const before = owner.review()
  assert.equal(before.needsChoice, true)
  assert.equal(before.actual.volume, 53)
  const reviewed = before.choices.user.stamp
  const result = await owner.command({op:'reset', scope:'user', stamp:reviewed, confirmed:true})
  assert.equal(result.needsChoice, false)
  assert.equal(fs.readFileSync(join(root,'rollback/config-v1/config.json'),'utf8'), 'broken')
  assert.ok(!fs.existsSync(join(root,'upgrade.json')))
  assertPair(root,'config',{})
})

test('a busy guard does not pin temporary edits after it is released', async t => {
  const {root, owner} = await prepared(t)
  const lease = await openWriter(root)
  try {
    lease.claim({locks:['settings']})
    const report = await owner.command(edit('volume', 22))
    assert.ok(report.temporaryOnly)
    assert.equal(report.actual.volume, 22)
    assert.equal(report.pending.value, 22)
    await assert.rejects(owner.command({op:'choose',value:'defaults'}))
    assert.equal((await owner.command({op:'reload'})).temporaryOnly, false)
    assert.equal((await owner.command(edit('volume', 24))).temporaryOnly, true)
  } finally { lease.close() }
  const saved = await owner.command(edit('muted', true))
  assert.equal(saved.temporaryOnly, false)
  assert.equal(saved.actual.volume, 60)
  assertPair(root,'config',{muted:true})
})

test('a stale reset confirmation cannot back up or replace a newer file', async t => {
  const {root, owner} = await prepared(t)
  fs.writeFileSync(join(root,'config.json'),'invalid',{mode:0o600})
  const {choices} = await owner.command({op:'focus'})
  external(root, {volume:24})
  await assert.rejects(owner.command({op:'reset', scope:'user', confirmed:true, stamp:choices.user.stamp}))
  assert.equal(owner.review().actual.volume,24)
  assert.equal(fs.readdirSync(root).some(name => name.startsWith('settings-backup-')), false)
})

test('a delayed guard rechecks both swapped keys and keeps an external edit', async t => {
  const {root} = await prepared(t)
  const enter = Promise.withResolvers(), resume = Promise.withResolvers()
  const owner = openSettingsV2({root, async prepare(dir) {
    enter.resolve()
    await resume.promise
    return openWriter(dir)
  }})
  t.after(() => owner.close())
  const expected = owner.review().choices.user.values.bindings
  const request = {op:'bindings', scope:'user', entries:{a:'m', mute:'z'}, expected}
  const result = owner.command(request)
  await enter.promise
  external(root, {bindings:{mute:'j'}, volume:45})
  resume.resolve()
  const report = await result
  assert.equal(report.conflict, 'mute')
  assert.equal(report.actual.bindings.a, 'z')
  assert.equal(report.actual.volume, 45)
  assert.deepEqual(report.pending, request)
})

test('rollback leaves an identical pair member installed by another editor alone', async t => {
  const {root, owner} = await prepared(t)
  await owner.command(edit('volume', 42))
  const main = join(root,'config.json'), good = join(root,'config.last-good.json')
  const rename = fs.renameSync
  const mock = t.mock.method(fs, 'renameSync', (from,to) => {
    if (to === main) {
      const temp = join(root,'editor.tmp')
      fs.copyFileSync(good, temp)
      rename(temp,good)
      throw Object.assign(Error('Full disk'), {code:'ENOSPC'})
    }
    return rename(from,to)
  })
  try { assert.ok((await owner.command(edit('volume', 32))).temporaryOnly) }
  finally { mock.mock.restore() }
  assert.equal(decodePreferenceRecord(fs.readFileSync(good), true).overrides.volume,32)
  assert.equal(decodePreferenceRecord(fs.readFileSync(main)).overrides.volume,42)
})

test('a different file installed during the directory sync triggers a fresh merge', async t => {
  const {root, owner} = await prepared(t)
  await owner.command(edit('volume', 42))
  const file = join(root,'config.json')
  const rename = fs.renameSync
  let count = 0
  const mock = t.mock.method(fs, 'renameSync', (from,to) => {
    rename(from,to)
    if (to === file && ++count === 1) {
      const temp = join(root,'editor.tmp')
      fs.writeFileSync(temp, JSON.stringify({version:2, overrides:{volume:41}}), {mode:0o600, flag:'wx'})
      rename(temp,file)
    }
  })
  try { assert.equal((await owner.command(edit('layout','integer'))).temporaryOnly, false) }
  finally { mock.mock.restore() }
  assert.equal(count,2)
  assertPair(root,'config',{volume:41,layout:'integer'})
})

function key(page, name) {
  return page.handle({type:'ui',key:{name}})
}

function select(page, id, name = 'return') {
  const index = page.model.items.findIndex(item => item.id === id)
  assert.notEqual(index,-1,id)
  key(page,'home')
  for (let i=0; i<index; ++i) key(page,'down')
  return key(page,name)
}

const measured = {protocol:'kitty', state:{columns:120, rows:36, capacity:8323072,
  pixels:{width:960,height:576}}}
const denied = {...measured, protocol:'blocks', reason:'Graphics unavailable'}

test('Appearance previews without writing, applies for every system and resets only the theme', async t => {
  const {root} = settingsHome(t)
  openSettings({root}).edit('user','volume',47)
  const settings = await candidateSettings({root,pane:denied})
  t.after(() => settings.close())
  const first = await select(settings,'appearance')
  const order = ['moonrise','riptide','cherry-rush','pocket','sakura',
    'blueprint','mint-circuit','bubblegum','laser-lime']
  assert.equal(first.model.theme,'riptide')
  assert.deepEqual(first.model.items.map(item => item.id), order)
  assert.equal(first.model.items[0].label, '1  Moonrise')
  assert.equal(first.model.items[1].label, '2  Riptide (default)')
  assert.equal(first.model.items[1].action, 'Applied')
  assert.equal(first.model.items[8].label, '9  Laser Lime')
  for (let i = 0; i < order.length; i++) {
    const shortcut = key(first, String(i + 1))
    assert.equal(shortcut.model.theme, order[i])
    const page = layout(shortcut.model,{columns:40,rows:12})
    assert.match(page.plain[page.selectedRow],/▸/)
    assert.match(page.plain.join(' '),/Enter Apply.*Esc Cancel/)
    assert.equal(settings.report.actual.theme,'riptide')
  }
  assert.equal(first.handle({type:'cancel'}),settings)
  assert.equal(settings.model.theme,'riptide')
  assertPair(root,'config',{volume:47},1)
  const preview = key(await key(settings,'return'),'5')
  assert.equal(preview.model.theme,'sakura')
  assert.equal(preview.handle({type:'ui',key:{name:'return'},repeated:true}),undefined)
  assert.equal(await key(preview,'return'),settings)
  await settings.close()
  assertPair(root,'config',{volume:47,theme:'sakura'})

  const reopened = await candidateSettings({root,pane:measured,system:'gbc',
    registry:handhelds,create:handheldSettings})
  t.after(() => reopened.close())
  assert.equal(reopened.report.source.theme,'user')
  assert.equal(reopened.model.theme,'sakura')
  const reset = key(await select(reopened,'appearance'),'backspace')
  assert.equal(reset.model.theme,'riptide')
  assert.equal(reset.model.items[reset.model.selected].id,'riptide')
  assert.equal(reset.handle({type:'cancel'}).model.theme,'sakura')
  assertPair(root,'config',{volume:47,theme:'sakura'})
  await key(key(await key(reopened,'return'),'backspace'),'return')
  await reopened.close()
  assert.equal(reopened.report.source.theme,'built-in')
  assert.equal(reopened.report.actual.theme,'riptide')
  assertPair(root,'config',{volume:47})
})

test('Saved Amber reads as Riptide across startup and last-good without rewriting files', async t => {
  async function startupTheme(root) {
    const painted = []
    const done = Promise.withResolvers()
    const pane = {epoch:1, protocol:'blocks', source:'kitty', state:{columns:80, rows:24}}
    const session = {
      measured: Promise.resolve(),
      closed: done.promise,
      view: {
        async request(type, data) {
          if (type === 'screen') {
            painted.push(data.model.theme)
            done.resolve({code:0})
          }
          return {submitted:true, accepts:true, tiny:false, columns:80, rows:24}
        }
      },
      pane: {async refresh() {}},
      setRunner() {},
      async close() { done.resolve({code:0}); return {closed:true} },
      async force() { done.resolve({code:0}) }
    }
    const pages = {
      systems: handhelds,
      async resolve() { return {screen:'home'} },
      async openMenu() { return {screen:'home', model:{title:'Home', items:[{id:'play', label:'Play'}]}, handle() {}} }
    }
    await runApplication({kind:'menu'}, {
      root, pages, scripted:true,
      openSession({pane:hooks}) {
        queueMicrotask(() => hooks.report(pane))
        return Promise.resolve(session)
      }
    })
    return painted[0]
  }

  function writeRaw(root, overrides, version = 2) {
    const main = encodePreferenceRecord(overrides, false, version)
    const good = encodePreferenceRecord(overrides, true, version)
    fs.writeFileSync(join(root,'config.json'), main, {mode:0o600})
    fs.writeFileSync(join(root,'config.last-good.json'), good, {mode:0o600})
    return [main, good]
  }

  // Fresh home starts with Riptide without writing files.
  const fresh = settingsHome(t)
  assert.equal(await startupTheme(fresh.root), 'riptide')
  assert.deepEqual(fresh.snapshot(), [])

  // Saved alternate theme is preserved on startup and in Settings.
  const alternate = settingsHome(t)
  writeRaw(alternate.root, {volume:47, theme:'pocket'})
  assert.equal(await startupTheme(alternate.root), 'pocket')
  const altSettings = await candidateSettings({root:alternate.root, pane:denied})
  t.after(() => altSettings.close())
  assert.equal(altSettings.model.theme, 'pocket')
  assert.equal(altSettings.report.source.theme, 'user')

  // Saved retired Amber reads as Riptide without rewriting files and preserves unrelated settings.
  const legacy = settingsHome(t)
  ;(await openCurrentWriter(legacy.root)).close()
  const stored = {volume:47, menuMusic:false, theme:'amber'}
  const raw = writeRaw(legacy.root, stored)
  assert.equal(await startupTheme(legacy.root), 'riptide')
  assert.deepEqual(['config.json','config.last-good.json'].map(name => fs.readFileSync(join(legacy.root,name))), raw)
  assert.equal(inspectCandidateConfig({kind:'config', operation:'check'}, {root:legacy.root, registry:handhelds}).out, 'Configuration OK.')
  const shown = inspectCandidateConfig({kind:'config', operation:'show'}, {root:legacy.root, registry:handhelds}).out
  assert.match(shown, /theme\s+riptide \(built-in\)/)
  const settings = await candidateSettings({root:legacy.root, pane:denied})
  t.after(() => settings.close())
  assert.equal(settings.model.theme, 'riptide')
  assert.equal(settings.report.actual.volume, 47)
  assert.equal(settings.report.actual.menuMusic, false)
  const preview = await select(settings, 'appearance')
  assert.equal(preview.model.theme, 'riptide')
  assert.equal(preview.model.items[preview.model.selected].action, 'Applied')
  assert.equal(key(preview, '5').model.theme, 'sakura')
  assert.equal(preview.handle({type:'cancel'}), settings)
  await settings.close()
  assert.deepEqual(['config.json','config.last-good.json'].map(name => fs.readFileSync(join(legacy.root,name))), raw)

  // Last-good reader validates checksum, decodes retired Amber as Riptide and keeps unrelated preferences.
  fs.writeFileSync(join(legacy.root,'config.json'), '{broken', {mode:0o600})
  const owner = openSettingsV2({root:legacy.root, prepare:openCurrentWriter, registry:handhelds})
  t.after(() => owner.close())
  const damaged = owner.review()
  assert.equal(damaged.needsChoice, true)
  assert.deepEqual(damaged.lastGood, ['user'])
  assert.equal(damaged.actual.theme, 'riptide')
  assert.equal(damaged.actual.volume, 47)
  assert.equal(damaged.actual.menuMusic, false)
  const chosen = await owner.command({op:'choose', value:'last-good'})
  assert.equal(chosen.actual.theme, 'riptide')
  assert.equal(chosen.actual.volume, 47)
  assert.equal(chosen.actual.menuMusic, false)
  const reset = await owner.command({op:'reset', scope:'user', confirmed:true, stamp:chosen.choices.user.stamp})
  assert.equal(reset.needsChoice, false)
  assert.equal(reset.actual.theme, 'riptide')
  assert.equal(reset.actual.menuMusic, false)
  assertPair(legacy.root, 'config', {menuMusic:false})

  // Tampered last-good checksum with Amber is rejected.
  const tampered = settingsHome(t)
  const badGood = JSON.parse(encodePreferenceRecord(stored, true, 2).toString())
  badGood.checksum = '0'.repeat(64)
  fs.writeFileSync(join(tampered.root,'config.json'), '{broken', {mode:0o600})
  fs.writeFileSync(join(tampered.root,'config.last-good.json'), JSON.stringify(badGood), {mode:0o600})
  const badOwner = openSettingsV2({root:tampered.root, prepare:openCurrentWriter, registry:handhelds})
  t.after(() => badOwner.close())
  assert.deepEqual(badOwner.review().lastGood, [])

  // Unknown themes stay rejected and startup falls back to Riptide.
  const unknown = settingsHome(t)
  writeRaw(unknown.root, {volume:47, theme:'unknown'})
  assert.equal(await startupTheme(unknown.root), 'riptide')
  const unknownOwner = openSettingsV2({root:unknown.root, prepare:openCurrentWriter, registry:handhelds})
  t.after(() => unknownOwner.close())
  const report = unknownOwner.review()
  assert.equal(report.needsChoice, true)
  assert.ok(report.errors.some(error => error.scope === 'user' && error.field === 'theme' && error.code === 'invalid'))
})

test('Pause applies Appearance to the user while retaining the game scope and frozen frame', async t => {
  const {root} = settingsHome(t)
  const lease = await openWriter(root)
  t.after(() => lease.close())
  const lock = lease.claim({games:[game]}).sessions.get(gameKey(game))
  const owner = openSettingsV2({root,lease,lock})
  await owner.command({op:'edit',scope:'game',field:'volume',value:25})
  const frame = {width:240,height:160,pixels:new Uint32Array(240*160).fill(0xffffc269)}
  const page = await candidateSettings({root,pane:measured,play:{preferences:owner.command},frame})
  const preview = await select(page,'appearance')
  key(preview,'down')
  await key(preview,'return')
  await page.close()
  await owner.close()
  assert.equal(page.scope,'game')
  assert.equal(page.model.aside.frame,frame)
  assert.equal(page.model.theme,'cherry-rush')
  assertPair(root,'config',{theme:'cherry-rush'})
  assertPair(lock.dir,'settings',{volume:25})
})

test('Reduced motion persists across consoles and resets from Pause without changing game settings', async t => {
  const {root} = settingsHome(t)
  openSettings({root}).edit('user','volume',47)
  const page = await candidateSettings({root,pane:measured,system:'gbc',
    registry:handhelds,create:handheldSettings})
  t.after(() => page.close())
  const row = page.model.items.find(item => item.id === 'reducedMotion')
  assert.equal(row.label,'Reduced motion')
  assert.equal(row.action,'Off')
  assertPair(root,'config',{volume:47},1)
  await select(page,'reducedMotion','right')
  assert.equal(row.action,'On')
  assert.equal(page.report.actual.reducedMotion,true)
  await page.close()
  assertPair(root,'config',{volume:47,reducedMotion:true})

  const lease = await openCurrentWriter(root)
  t.after(() => lease.close())
  const lock = lease.claim({games:[game]}).sessions.get(gameKey(game))
  const owner = openSettingsV2({root,lease,lock})
  t.after(() => owner.close())
  await owner.command({op:'edit',scope:'game',field:'volume',value:25})
  const paused = await candidateSettings({root,pane:denied,play:{preferences:owner.command}})
  t.after(() => paused.close())
  assert.equal(paused.report.actual.reducedMotion,true)
  assert.equal(paused.model.items.find(item => item.id === 'reducedMotion').label,'Reduced motion · All games')
  await select(paused,'reducedMotion','backspace')
  await paused.drain()
  assert.equal(paused.scope,'game')
  assert.equal(paused.report.actual.reducedMotion,false)
  assert.equal(paused.report.source.reducedMotion,'built-in')
  assertPair(root,'config',{volume:47})
  assertPair(lock.dir,'settings',{volume:25})
})

test('Game picture suggests Integer only when it works in the current pane', async t => {
  const {root} = settingsHome(t)
  const page = await candidateSettings({root,pane:measured})
  t.after(() => page.close())
  const focusRow = id => {
    const index = page.model.items.findIndex(item => item.id === id)
    key(page,'home')
    for (let i = 0; i < index; i++) key(page,'down')
  }
  focusRow('layout')
  assert.match(page.model.description,/Integer keeps edges crisp/)
  key(page,'down')
  assert.doesNotMatch(page.model.description,/crisp edges|edges crisp/)
  focusRow('layout')
  await page.recheck(denied)
  assert.doesNotMatch(page.model.description,/crisp/)
  await page.recheck({...measured,state:{...measured.state,pixels:{width:961,height:576}}})
  assert.doesNotMatch(page.model.description,/crisp/)
  await key(page,'left')
  assert.match(page.model.description,/Active: Fit .*whole-pixel grid/)
  assert.doesNotMatch(page.model.description,/crisp/)
  await page.drain()
  assertPair(root,'config',{layout:'integer'})
})

test('Settings shows active fallback beside the saved choice and clears it when graphics return', async t => {
  const {root} = settingsHome(t)
  external(root,{layout:'integer',smooth:true})
  const page = await candidateSettings({root,pane:{protocol:'blocks',state:{columns:204,rows:32}}})
  t.after(() => page.close())
  const text = () => layout(page.model,{columns:135,rows:29}).plain.join('\n')
  assert.match(text(),/Graphics mode · now Blocks +< Sharp >/)
  assert.match(text(),/Game picture · now Fit +< Integer >/)
  assert.match(text(),/Edge smoothing · now Off +On/)
  await page.recheck(measured)
  assert.match(text(),/Graphics mode +< Sharp >/)
  assert.match(text(),/Game picture +< Integer >/)
  assert.match(text(),/Edge smoothing +On/)
  assert.deepEqual(JSON.parse(fs.readFileSync(join(root,'config.json'))).overrides,{layout:'integer',smooth:true})
})

test('Settings paints consecutive requests before disk and drains accepted changes on exit', async t => {
  const {root, owner} = await prepared(t)
  const gate = Promise.withResolvers(), received = [], paints = []
  const page = await candidateSettings({root, pane:denied, redraw:(_,next) => paints.push(next),
    create:() => ({close:owner.close, async command(request) {
      if (request.op === 'edit') {
        received.push(request.value)
        await gate.promise
      }
      return owner.command(request)
    }})})
  const row = page.model.items.find(item => item.id === 'video')
  assert.equal(await select(page,'video','right'),page)
  assert.equal(row.action,'< Fast >')
  assert.match(page.model.description,/Using text blocks because graphics are unavailable\./)
  assert.equal(await key(page,'right'),page)
  assert.equal(row.action,'< Blocks >')
  assert.equal(await key(page,'left'),page)
  assert.equal(page.model.items[page.model.selected],row)
  assert.equal(row.action,'< Fast >')
  assert.deepEqual(received,['fast'])
  assert.deepEqual(paints,[])
  const done = page.close()
  gate.resolve()
  await done
  assert.deepEqual(received,['fast','blocks','fast'])
  assertPair(root,'config',{video:'fast'})
  assert.deepEqual(paints,[])
})

test('A confirmed Settings edit keeps Esc available unless its visible result changes', async t => {
  const {root,owner} = await prepared(t)
  const focus = inputFocus({owner:'menu',source:'kitty',resolve:bindings(resolveSettings()).resolve})
  let receipt, gate
  const page = await candidateSettings({root,pane:denied,redraw:() => { receipt = focus.beginPaint() },
    create:() => ({close:owner.close, async command(request) {
      if (request.op === 'edit') await gate.promise
      return owner.command(request)
    }})})
  t.after(() => page.close())
  const escape = () => {
    const send = eventType => focus.route({type:'key',key:{name:'escape',eventType}},performance.now())
    const intent = send('press')
    send('release')
    return intent?.type
  }
  const edit = async () => {
    gate = Promise.withResolvers()
    assert.equal(await select(page,'layout','right'),page)
    assert.ok(focus.presented(focus.beginPaint()))
  }
  const stamp = page.report.choices.user.stamp
  await edit()
  gate.resolve()
  await page.drain()
  assertPair(root,'config',{layout:'fill'})
  assert.notEqual(page.report.choices.user.stamp,stamp)
  assert.equal(escape(),'cancel')
  assert.equal(receipt,undefined)

  await edit()
  external(root,{volume:42})
  gate.resolve()
  await page.drain()
  assert.equal(page.report.requested.volume,42)
  assert.equal(escape(),undefined)
  assert.ok(focus.presented(receipt))
  assert.equal(escape(),'cancel')

  await edit()
  gate.reject(Error('Write failed'))
  await page.drain()
  assert.match(page.model.warning,/Could not save/)
  assert.ok(focus.presented(receipt))
  assert.equal(escape(),'cancel')
})

test('Settings watches external edits, recovers after graphics denial and offers safe defaults on damage', async t => {
  const {root} = settingsHome(t)
  const lease = await openCurrentWriter(root)
  lease.close()
  const changed = Promise.withResolvers()
  let latest
  const page = await candidateSettings({root, pane:denied, redraw(previous,next) {
    latest = next
    if (next.report?.requested.volume === 42) changed.resolve()
  }})
  t.after(() => page.close())
  external(root,{volume:42,smooth:true})
  await Promise.race([changed.promise, delay(2500,null,{ref:false}).then(() => assert.fail('no external reload'))])
  assert.equal(latest,page)
  assert.equal(page.preview.actual.smooth,false)
  assert.equal(page.report.requested.smooth,true)
  await page.recheck(measured)
  assert.equal(page.preview.actual.smooth,true)
  assert.equal(page.model.aside.frame.id,'settings-calibration')
  await select(page,'volume','right')
  await page.drain()
  assertPair(root,'config',{volume:52,smooth:true})
  const file = join(root,'config.json')
  fs.writeFileSync(file,'broken')
  await page.recheck(denied)
  assert.equal(latest.screen,'settings-choice')
  const safe = await select(latest,'defaults')
  assert.equal(safe.screen,'settings')
  assert.equal(safe.report.temporaryOnly,true)
  assert.ok(safe.close)
  assert.equal(fs.readFileSync(file,'utf8'),'broken')
})

test('Pause Settings uses the frozen image and respects flags while saving a scoped preference', async t => {
  const {root, owner} = await prepared(t)
  const flags = {video:'sharp'}
  const frame = {id:'paused', width:160,height:144, pixels:new Uint32Array(160*144)}
  const session = openSettingsV2({root,prepare:openWriter,flags})
  t.after(() => session.close())
  const page = await candidateSettings({root, pane:measured, play:{preferences:session.command},
    frame, flags, create:() => assert.fail('unexpected writer')})
  await select(page,'video','right')
  assert.equal(page.report.requested.video,'sharp')
  assert.equal(page.report.choices.user.values.video,'fast')
  assert.match(page.model.description,/Command line/)
  assert.equal(page.model.aside.frame,frame)
  await page.recheck(denied)
  assert.equal(page.preview.plan.video,'Blocks')
  assert.equal(page.model.aside.frame,undefined)
  await page.recheck(measured)
  assert.equal(page.model.aside.frame,frame)
  await page.close()
  assert.equal((await session.command({op:'read'})).actual.video,'sharp')
  assert.equal((await owner.command({op:'read'})).actual.video,'fast')
})

test('Pause shows the selected volume and explains a lower All games limit', async t => {
  const {root} = settingsHome(t)
  const lease = await openWriter(root)
  t.after(() => lease.close())
  const lock = lease.claim({games:[game]}).sessions.get(gameKey(game))
  const owner = openSettingsV2({root,lease,lock})
  t.after(() => owner.close())
  await owner.command({op:'edit',scope:'game',field:'volume',value:80})
  await owner.command(edit('volume',20))
  const page = await candidateSettings({root,pane:denied,play:{preferences:owner.command}})
  t.after(() => page.close())
  const volume = () => page.model.items.find(item => item.id === 'volume').action
  assert.equal(volume(), '80%')
  await select(page, 'volume', 'left')
  assert.equal(volume(), '70%')
  assert.match(page.model.description, /20%.*All games/)
  await select(page, 'scope')
  assert.equal(volume(), '20%')
  await select(page, 'volume', 'right')
  assert.equal(volume(), '30%')
  await page.drain()
  assert.equal(page.report.actual.volume, 30)
  assertPair(lock.dir, 'settings', {volume:70})
  assertPair(root, 'config', {volume:30})
})

test('Menu audio edits and resets All games while Pause stays on This game', async t => {
  const {root} = settingsHome(t)
  const lease = await openWriter(root)
  try {
    const lock = lease.claim({games:[game]}).sessions.get(gameKey(game))
    const owner = openSettingsV2({root,lease,lock})
    try {
      await owner.command(edit('volume',80))
      await owner.command({op:'edit',scope:'game',field:'volume',value:25})
      const page = await candidateSettings({root,pane:denied,play:{preferences:owner.command}})
      await select(page,'menuMusic','right')
      await page.drain()
      assertPair(root,'config',{volume:80,menuMusic:false})
      assert.equal(page.report.actual.menuAudio,true)
      await key(page,'backspace')
      await page.drain()
      const row = page.model.items.find(item => item.id === 'menuAudio')
      assert.equal(page.scope,'game')
      assert.equal(row.label,'Menu sounds · All games')
      assert.equal(row.action,'On')

      const toggle = select(page,'menuAudio','right')
      assert.equal(row.action,'Off')
      assert.equal(page.report.actual.menuAudio,false)
      assert.equal(owner.review().actual.menuAudio,true)
      assert.equal(await toggle,page)
      await page.drain()
      assert.equal(page.report.source.menuAudio,'user')
      assertPair(root,'config',{volume:80,menuAudio:false})
      assertPair(lock.dir,'settings',{volume:25})

      await key(page,'backspace')
      assert.equal(row.action,'On')
      await page.close()
      assert.equal(page.scope,'game')
      assert.equal(page.report.source.menuAudio,'built-in')
      assert.equal(page.report.actual.volume,25)
      assertPair(root,'config',{volume:80})
      assertPair(lock.dir,'settings',{volume:25})
    } finally { await owner.close() }
  } finally { lease.close() }
})

test('installed Home and Pause keep the original Settings order and Pause opens Controls', async t => {
  const {root} = settingsHome(t)
  const rows = ['layout','video','smooth','statusRow','volume','muted','speedMode','muteFastForward',
    'controls','setup','reload']
  const home = await settingsMenu({root})
  const pause = await settingsMenu({play:{preferences:openSettings({root,game}).command}})
  assert.deepEqual(home.model.items.map(item => item.id),rows)
  assert.deepEqual(pause.model.items.map(item => item.id),['scope',...rows])
  assert.equal(select(pause,'controls').screen,'controls')
})

function checkPad(list, first, second) {
  const pad = select(list,'pad')
  const focus = inputFocus({owner:'pad', source:'kitty', resolve:bindings(resolveSettings()).resolve})
  focus.presented(focus.status().epoch)
  const send = (name, eventType) => pad.handle(focus.route({type:'key',key:{name,eventType}}, 0))
  for (const name of [first,second]) send(name,'press')
  assert.deepEqual(pad.model.items.map(item => item.label), ['A ('+first+')','Mute ('+second+')'])
  for (const name of [first,second]) send(name,'release')
  assert.equal(pad.model.items[0].label, 'Press a button')
  assert.equal(send('escape','press').kind,'controls')
}

for (const system of ['gba','gb','gbc']) test(system+' Home and Pause edit, reset and test the selected map', async t => {
  const {root} = settingsHome(t)
  const home = system === 'gba' ? menuSettings({root,system}) : handheldSettings({root,system})
  try {
    const page = await settingsMenu({root,preferences:home})
    const shoulders = system === 'gba'
    assert.equal(page.model.aside.pairs.some(([name]) => name === 'L / R'), shoulders)
    let list = select(page,'controls')
    assert.equal(list.model.subtitle, 'All games on '+system.toUpperCase())
    for (const id of ['l','r']) assert.equal(list.model.items.some(item => item.id === id), shoulders)
    const prompt = () => key(select(list,'a'),'m')
    assert.equal(select(prompt(),'cancel').kind,'controls')
    assert.equal(fs.existsSync(join(root,'config.json')), false)
    list = await select(prompt(),'swap')
    assert.equal(list.model.description, 'A · '+system.toUpperCase()+' override · M')
    for (const [columns,rows] of [[64,20],[80,24],[209,56]]) {
      const screen = layout(list.model, {columns,rows,widthMethod:'wcwidth'}).plain.join('\n')
      assert.ok(screen.includes('All games on '+system.toUpperCase()))
      assert.ok(screen.includes(list.model.description))
    }
    checkPad(list,'m','z')
    list = await select(list,'a','backspace')
    assert.match(list.model.warning, /conflict/)
    checkPad(list,'m','z')
    list = await key(select(list,'b'),'w')
    list = await select(list,'b','backspace')
    assert.equal(list.model.items.find(item => item.id === 'b').action,'X')
  } finally { await home.close() }
  const user = {systems:{[system]:{bindings:{a:'m',mute:'z'}}}}
  assertPair(root,'config',user)

  const lease = await openCurrentWriter(root)
  try {
    const identity = {...game,system}
    const lock = lease.claim({games:[identity]}).sessions.get(system+'/'+game.digest)
    const owner = openSettingsV2({root,lease,lock,registry:handhelds})
    try {
      const page = await settingsMenu({play:{preferences:owner.command}})
      let list = select(page,'controls')
      assert.equal(list.model.subtitle,'This game')
      checkPad(list,'m','z')
      const prompt = () => key(select(list,'a'),'z')
      assert.equal(select(prompt(),'cancel').kind,'controls')
      assert.equal(fs.existsSync(join(lock.dir,'settings.json')),false)
      list = await select(prompt(),'swap')
      checkPad(list,'z','m')
      const request = {kind:'config',operation:'show'}
      const options = {root,systems:[system],registry:handhelds}
      const homeMap = inspectCandidateConfig(request, options)
      const gameMap = inspectCandidateConfig(request, {...options,game:identity})
      assert.match(homeMap.out, new RegExp('bindings[.]a\\s+m \\(user[.]systems[.]'+system+'\\)'))
      assert.match(gameMap.out, /bindings\.a\s+z \(game\)/)
      assert.match(gameMap.out, /bindings\.mute\s+m \(game\)/)
      list = await key(select(list,'b'),'j')
      list = await select(list,'b','backspace')
      assert.equal(list.model.items.find(item => item.id === 'b').action,'X')
      assertPair(lock.dir,'settings',{bindings:{a:'z',mute:'m'}})
      const shared = select(page,'scope')
      assert.equal(shared.model.kickerRight,'All games')
      list = select(shared,'controls')
      assert.equal(list.model.subtitle, 'All games on '+system.toUpperCase())
      checkPad(list,'m','z')
      assertPair(root,'config',user)
    } finally { await owner.close() }
  } finally { lease.close() }
})

test('a stale Controls prompt shows the changed assignment instead of confirming an obsolete swap', async t => {
  const {root, owner} = await prepared(t)
  const page = await settingsMenu({root,preferences:owner})
  const prompt = key(select(page.controls(),'a'),'m')
  external(root, {bindings:{mute:'j'}})
  const list = await select(prompt,'swap')
  assert.match(list.model.warning, /Controls changed/)
  checkPad(list,'z','j')
})

test('GBA shoulder swap survives a GB shortcut on the same key in either reopen order', async t => {
  const {root, owner} = await prepared(t)
  const controls = async manager => (await settingsMenu({root,preferences:manager})).controls()
  const list = await controls(owner)
  const offer = key(select(list,'l'),'m')
  external(root, {volume:43, systems:{gba:{bindings:{l:'j'}}}})
  const changed = await select(offer,'swap')
  assert.match(changed.model.warning, /Controls changed/)
  const swapped = await select(key(select(changed,'l'),'m'),'swap')
  assert.equal(swapped.model.items.find(row => row.id === 'l').action,'M')
  await owner.close()
  const gb = openSettingsV2({root,prepare:openWriter,system:'gb',registry:handhelds})
  try { await key(select(await controls(gb),'mute'),'a') }
  finally { await gb.close() }
  for (const system of ['gba','gbc','gb','gba','gb','gbc','gba']) {
    const current = openSettingsV2({root,system,prepare:openWriter,registry:handhelds})
    try {
      const {volume,bindings} = current.review().actual
      assert.equal(volume,43)
      assert.equal(bindings.l,system === 'gba' ? 'm' : undefined)
      assert.equal(bindings.mute,{gb:'a',gbc:'m',gba:'j'}[system])
    } finally { await current.close() }
  }
})

test('Menu size previews immediately, cancels cleanly, persists globally, inspects and recovers via last-good', async t => {
  t.mock.property(process, 'env', {...process.env, NO_COLOR:''})
  const {root} = settingsHome(t)
  openSettings({root}).edit('user','volume',47)
  const roomy = {protocol:'kitty', state:{columns:200, rows:56, capacity:8323072, pixels:{width:1600, height:896}}}
  const small = {protocol:'kitty', state:{columns:80, rows:24, capacity:8323072, pixels:{width:640, height:384}}}
  // Preview immediately, refresh help on pane resize while open, and cancel without writing.
  const redraws = []
  const settings = await candidateSettings({root, pane:roomy, redraw:(prev, next) => redraws.push([prev, next])})
  t.after(() => settings.close())

  const picker = await select(settings, 'menuSize')
  assert.deepEqual(picker.model.items.map(item => item.id), ['auto','compact','standard','large'])
  assert.equal(picker.model.items[2].label, '3  Standard (default)')
  assert.equal(picker.model.selected, 2)
  const largePick = key(picker, '4')
  assert.equal(largePick.model.menuSize, 'large')
  assert.match(largePick.model.description, /Makes menus easier to read\. Games stay the same size\./)
  await largePick.recheck(small)
  assert.equal(largePick.model.selected, 3)
  assert.equal(largePick.model.menuSize, 'large')
  assert.match(largePick.model.description, /Active: Standard .*smaller text until the window is larger/)
  assert.deepEqual(redraws.at(-1), [largePick, largePick])
  assertPair(root, 'config', {volume:47}, 1)
  assert.equal(largePick.handle({type:'cancel'}), settings)
  assert.equal(settings.model.menuSize, 'standard')
  assert.equal(settings.preview.size, '552×368')
  assertPair(root, 'config', {volume:47}, 1)

  // Refresh while open on text-only pane, then Apply writes once and updates parent Settings.
  const applyPick = key(await select(settings, 'menuSize'), '4')
  await applyPick.recheck(denied)
  assert.equal(applyPick.model.selected, 3)
  assert.match(applyPick.model.description, /Text-only terminal cannot enlarge fonts/)
  assertPair(root, 'config', {volume:47}, 1)
  await key(applyPick, 'return')
  assert.match(settings.model.items.find(item => item.id === 'menuSize').label, /Menu size · now Standard/)
  assert.match(settings.preview.reasons.menuSize, /Text-only terminal cannot enlarge fonts/)
  await settings.close()
  assertPair(root, 'config', {volume:47, menuSize:'large'})
  assert.match(inspectCandidateConfig({kind:'config', operation:'show'}, {root, registry:handhelds}).out, /menuSize\s+large \(user\)/)

  async function startupMenuSize(homeRoot) {
    let seen
    const done = Promise.withResolvers()
    const pane = {epoch:1, protocol:'blocks', source:'kitty', state:{columns:80, rows:24}}
    await runApplication({kind:'menu'}, {
      root:homeRoot, scripted:true,
      pages:{systems:handhelds, async resolve() { return {screen:'home'} },
        async openMenu() { return {screen:'home', model:{title:'Home', items:[{id:'play', label:'Play'}]}, handle() {}} }},
      openSession({pane:hooks}) {
        queueMicrotask(() => hooks.report(pane))
        return Promise.resolve({
          measured:Promise.resolve(), closed:done.promise, pane:{async refresh() {}}, setRunner() {},
          async close() { done.resolve({code:0}); return {closed:true} }, async force() { done.resolve({code:0}) },
          view:{async request(type, data) {
            if (type === 'screen') { seen = data.model.menuSize; done.resolve({code:0}) }
            return {submitted:true, accepts:true, tiny:false, columns:80, rows:24}
          }}
        })
      }
    })
    return seen
  }
  assert.equal(await startupMenuSize(root), 'large')

  // Resize and text-only fallbacks preserve requested Large and clear when roomy Kitty returns.
  const reopened = await candidateSettings({root, pane:small, system:'gbc', registry:handhelds, create:handheldSettings})
  t.after(() => reopened.close())
  assert.match(reopened.model.items.find(item => item.id === 'menuSize').label, /Menu size · now Standard/)
  await reopened.recheck(denied)
  assert.match(reopened.preview.reasons.menuSize, /Text-only terminal cannot enlarge fonts/)
  await reopened.recheck(roomy)
  assert.equal(reopened.preview.actual.menuSize, 'large')
  assert.equal(reopened.preview.reasons.menuSize, undefined)

  // Pause Settings edits and resets global Menu size without changing game settings.
  const lease = await openCurrentWriter(root)
  t.after(() => lease.close())
  const lock = lease.claim({games:[game]}).sessions.get(gameKey(game))
  const owner = openSettingsV2({root, lease, lock})
  t.after(() => owner.close())
  await owner.command({op:'edit', scope:'game', field:'volume', value:25})
  const frame = {width:240, height:160, pixels:new Uint32Array(240*160).fill(0xffffc269)}
  const paused = await candidateSettings({root, pane:roomy, play:{preferences:owner.command}, frame})
  t.after(() => paused.close())
  assert.equal(paused.model.items.find(item => item.id === 'menuSize').label, 'Menu size · All games')
  await key(key(await select(paused, 'menuSize'), '1'), 'return')
  await paused.drain()
  assertPair(root, 'config', {volume:47, menuSize:'auto'})
  await key(key(await select(paused, 'menuSize'), '2'), 'return')
  await paused.drain()
  assert.equal(paused.scope, 'game')
  assert.equal(paused.model.aside.frame, frame)
  assertPair(root, 'config', {volume:47, menuSize:'compact'})
  await select(paused, 'menuSize', 'backspace')
  await paused.drain()
  assert.equal(paused.report.actual.menuSize, 'standard')
  assert.equal(paused.report.source.menuSize, 'built-in')
  assertPair(root, 'config', {volume:47})
  assertPair(lock.dir, 'settings', {volume:25})
  await paused.close()

  // Last-good recovers valid menuSize; invalid config reports menuSize without leaking input.
  const recovery = settingsHome(t)
  ;(await openCurrentWriter(recovery.root)).close()
  fs.writeFileSync(join(recovery.root, 'config.json'), '{broken', {mode:0o600})
  fs.writeFileSync(join(recovery.root, 'config.last-good.json'), encodePreferenceRecord({volume:47, menuSize:'large'}, true, 2), {mode:0o600})
  const recOwner = openSettingsV2({root:recovery.root, prepare:openCurrentWriter, registry:handhelds})
  t.after(() => recOwner.close())
  const chosenGood = await recOwner.command({op:'choose', value:'last-good'})
  assert.equal(chosenGood.actual.menuSize, 'large')
  const reset = await recOwner.command({op:'reset', scope:'user', confirmed:true, stamp:chosenGood.choices.user.stamp})
  assert.equal(reset.actual.menuSize, 'large')
  assertPair(recovery.root, 'config', {menuSize:'large'})

  const bad = settingsHome(t)
  fs.writeFileSync(join(bad.root, 'config.json'), encodePreferenceRecord({menuSize:'SECRET'}, false, 2), {mode:0o600})
  const inspected = inspectCandidateConfig({kind:'config', operation:'check'}, {root:bad.root, registry:handhelds})
  assert.match(inspected.error, /menuSize · invalid/)
  assert.doesNotMatch(inspected.error, /SECRET/)
  assert.equal(await startupMenuSize(bad.root), 'standard')
})

test('Settings orders common options first, keeps preview fixed and prioritizes warnings', async t => {
  t.mock.property(process, 'env', {...process.env, NO_COLOR:''})
  const {root} = settingsHome(t)
  const expected = [
    'appearance', 'menuSize', 'volume', 'muted', 'menuAudio', 'menuMusic',
    'reducedMotion', 'controls', 'speedMode', 'muteFastForward',
    'layout', 'video', 'smooth', 'statusRow'
  ]
  const roomy = {...measured, state:{...measured.state, columns:160, rows:44, pixels:{width:1280, height:704}}}
  const home = await candidateSettings({root, pane:roomy, olderGames:true})
  t.after(() => home.close())
  assert.deepEqual(home.model.items.map(item => item.id), [...expected, 'older-games'])
  assert.deepEqual(home.model.items.slice(0, 3).map(item => item.label), ['Appearance', 'Menu size', 'Volume'])
  assert.doesNotMatch(home.preview.caption, /\d+×\d+/)

  // A group separator scrolls out of view in this shorter pane.
  let baseline
  for (let i = 0; i < home.model.items.length; i++) {
    if (i) key(home, 'down')
    assert.ok(home.model.description && !/\d+×\d+/.test(home.model.description), home.model.items[i].id)
    const wide = layout(home.model, {columns:120, rows:26, protocol:'kitty'})
    assert.equal(wide.accepts, true)
    assert.equal(layout(home.model, {columns:80, rows:24, protocol:'kitty'}).accepts, true)
    baseline ??= [wide.preview, wide.art.frame]
    assert.deepEqual([wide.preview, wide.art.frame], baseline)
  }

  // Value-specific help updates cleanly for sound, picture, graphics and text-only fallback.
  await select(home, 'layout', 'right')
  assert.match(home.model.description, /Fills the window/)
  await key(home, 'right')
  assert.match(home.model.description, /whole steps.*crisp edges/)
  await select(home, 'video', 'right')
  assert.match(home.model.description, /smaller image/)
  await home.drain()
  await home.recheck(denied)
  assert.match(home.model.description, /text blocks.*graphics are unavailable/)
  assert.doesNotMatch(home.preview.caption, /\d+×\d+/)
  assert.equal(layout(home.model, {columns:120, rows:36, protocol:'blocks'}).accepts, true)

  // Pause keeps scope selector first, marks global rows, omits unsupported speeds, and prioritizes warnings.
  const lease = await openCurrentWriter(root)
  t.after(() => lease.close())
  const lock = lease.claim({games:[game]}).sessions.get(gameKey(game))
  const owner = openSettingsV2({root, lease, lock})
  t.after(() => owner.close())
  let failWrite = false
  const paused = await candidateSettings({
    root, pane:roomy, frame:calibrationFrame(),
    play:{info:{speeds:[1]}, preferences:req => failWrite && req.op === 'edit' ? Promise.reject(Error('disk full')) : owner.command(req)}
  })
  t.after(() => paused.close())
  assert.deepEqual(paused.model.items.map(item => item.id),
    ['scope', ...expected.filter(id => id !== 'speedMode' && id !== 'muteFastForward')])
  for (const id of ['appearance', 'menuSize', 'menuAudio', 'menuMusic', 'reducedMotion'])
    assert.match(paused.model.items.find(item => item.id === id).label, / · All games$/)
  assert.match(paused.model.description, /only to this game/)

  failWrite = true
  await select(paused, 'volume', 'right')
  await paused.drain()
  assert.match(paused.model.warning, /Could not save/)
  const warnView = layout(paused.model, {columns:120, rows:36, protocol:'kitty'})
  assert.equal(warnView.accepts, true)
  assert.match(warnView.plain.join(' '), /Could not save/)
  assert.doesNotMatch(warnView.plain.join(' '), /game audio and menu sounds/)
})
