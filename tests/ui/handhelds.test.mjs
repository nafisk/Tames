import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {candidateSettings} from '../../src/app/graphics-settings.mjs'
import {inspectCandidateConfig} from '../../src/app/inspection.mjs'
import {candidateLibrary, launchPagesV2} from '../../src/app/library.mjs'
import {navigation} from '../../src/app/routes.mjs'
import {gbBuild as gbTestBuild} from '../../src/systems/mgba/compat.mjs'
import {checkGame} from '../../src/contracts/records.mjs'
import {editCatalogV2, gameKey, peekCatalogV2} from '../../src/data/library/catalog.mjs'
import {libraryEntryV2} from '../../src/data/library/catalog-records.mjs'
import {decodePreferenceRecord} from '../../src/data/preferences.mjs'
import {editSettingsV2, resolveSettingsV2} from '../../src/data/settings.mjs'
import {openSettingsV2} from '../../src/data/settings-writer.mjs'
import {openWriter} from '../../src/data/upgrade/replay.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {inputTimeline} from '../../src/runtime/playback.mjs'
import {gb, gbc} from '../../src/systems/gb-profile.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {createRegistry, descriptorForExtension, hasSystem, registry, v2Registry} from '../../src/systems/registry.mjs'
import {bindings} from '../../src/ui/controls/bindings.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {homeArt} from '../../src/ui/home-art.mjs'
import {layout} from '../../src/ui/layouts/layout.mjs'
import {candidatePauseMenu} from '../../src/ui/screens/pause.mjs'
import {playScreen} from '../../src/ui/screens/play.mjs'
import {handheld} from '../fixtures/handhelds.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const eightButtons = ['up', 'down', 'left', 'right', 'a', 'b', 'start', 'select']
const handheldRegistry = createRegistry([
  v2Registry.resolve('gba'),
  {profile: gbc, factory: 'mgba-gb', bridge: null, builds: [gbTestBuild]},
  {profile: gb, factory: 'mgba-gb', bridge: null, builds: [gbTestBuild]}
])

const blocksPane = {protocol: 'blocks', source: 'kitty', reason: 'Graphics unavailable',
  state: {columns: 120, rows: 36, capacity: 8323072, pixels: {width: 960, height: 576}}}
const widePane = {protocol: 'kitty', source: 'kitty',
  state: {columns: 94, rows: 22, capacity: 8323072, pixels: {width: 846, height: 396}}}

const hit = (page, name, extra = {}) => page.handle({type: 'ui', key: {name, ...extra}})
const cancel = page => page.handle({type: 'cancel'})

function pick(page, id, name = 'return') {
  const index = page.model.items.findIndex(item => item.id === id)
  assert.notEqual(index, -1, 'Missing item ' + id)
  hit(page, 'home')
  for (let i = 0; i < index; i++) hit(page, 'down')
  return hit(page, name)
}

async function preparedHome(t) {
  const f = storageFixture(t)
  const root = fs.realpathSync(f.dir)
  fs.chmodSync(root, 0o700)
  const lease = await openWriter(root)
  lease.close()
  return {...f, root}
}

function writeConfig(root, overrides) {
  const temp = join(root, 'external-config.tmp')
  fs.writeFileSync(temp, JSON.stringify({version: 2, overrides}), {mode: 0o600, flag: 'wx'})
  fs.renameSync(temp, join(root, 'config.json'))
}

function readOverrides(dir, name = 'config') {
  return decodePreferenceRecord(fs.readFileSync(join(dir, name + '.json'))).overrides
}

test('legacy registry stays GBA-only while GB and GBC enforce eight-button profiles and distinct dual-ROM keys', () => {
  assert.deepEqual(registry.ids, ['gba'])
  assert.equal(v2Registry.has('nes'), false)
  for (const id of ['gb', 'gbc']) {
    assert.equal(hasSystem(id), false)
    assert.equal(descriptorForExtension('.' + id), null)
  }

  const dual = handheld({model: 'dual'})
  const gbId = gb.identify(dual)
  const gbcId = gbc.identify(dual)
  assert.equal(gbId.system, 'gb')
  assert.equal(gbcId.system, 'gbc')
  assert.equal(gbId.digest, gbcId.digest)
  assert.notEqual(gameKey(gbId), gameKey(gbcId))
  assert.throws(() => checkGame(gbId, gbcId), {code: 'EIDENTITY'})

  for (const profile of [gb, gbc]) {
    assert.deepEqual([...profile.buttons], eightButtons)
    assert.equal(profile.width, 160)
    assert.equal(profile.height, 144)
    assert.equal(profile.aspect, 10 / 9)
    assert.equal(profile.extension, '.' + profile.id)
    assert.equal('l' in profile.bindings, false)
    assert.equal('r' in profile.bindings, false)
    for (const button of eightButtons) assert.equal(profile.bindings[button], gba.bindings[button])

    const report = resolveSettingsV2({}, {}, profile.id)
    assert.equal('l' in report.actual.bindings, false)
    assert.equal('r' in report.actual.bindings, false)
    const keys = bindings(report)
    assert.equal(keys.resolve({name: 'a'}), undefined)
    assert.equal(keys.resolve({name: 's'}), undefined)

    const focus = inputFocus({source: 'kitty', profile, resolve: keys.resolve})
    focus.presented(focus.status().epoch)
    assert.equal(focus.route({type: 'key', key: {name: 'a', eventType: 'press'}}, 1), undefined)
    assert.equal(focus.route({type: 'key', key: {name: 's', eventType: 'press'}}, 2), undefined)

    const timeline = inputTimeline(profile)
    for (const shoulder of ['l', 'r']) {
      assert.throws(() => timeline.post({action: shoulder, at: 10, down: true}), TypeError)
    }
    for (const [i, button] of eightButtons.entries()) {
      const keyName = profile.bindings[button]
      const down = focus.route({type: 'key', key: {name: keyName, eventType: 'press'}}, 20 + i * 2)
      assert.equal(down.data.action, button)
      assert.equal(timeline.post({...down.data, at: 20 + i * 2}), true)
      focus.route({type: 'key', key: {name: keyName, eventType: 'release'}}, 21 + i * 2)
      timeline.post({action: button, at: 21 + i * 2, down: false})
    }
  }
})

test('GB Mute on A, GBA A/Mute and shoulder swaps stay isolated across Home, Pause and both circuits', async t => {
  const {root} = await preparedHome(t)
  const dual = handheld({model: 'dual'})
  const gbGame = gb.identify(dual)
  const gbaGame = gba.identify(testRom())

  // 1. Swap GBA A and Mute in Home Controls, then verify GBA shoulder swap conflict handling.
  let page = await candidateSettings({root, pane: blocksPane, system: 'gba'})
  assert.ok(page.model.aside.pairs.some(([label]) => label === 'L / R'))
  let list = pick(page, 'controls')
  assert.equal(list.model.subtitle, 'All games on GBA')
  assert.ok(list.model.items.some(item => item.id === 'l'))
  assert.ok(list.model.items.some(item => item.id === 'r'))

  const offer = hit(pick(list, 'a'), 'm')
  assert.equal(offer.screen, 'swap')
  assert.equal(pick(offer, 'cancel').kind, 'controls')
  assert.equal(fs.existsSync(join(root, 'config.json')), false)
  list = await pick(hit(pick(list, 'a'), 'm'), 'swap')
  assert.equal(list.model.items.find(row => row.id === 'a').action, 'M')
  assert.equal(list.model.items.find(row => row.id === 'mute').action, 'Z')

  // Concurrent edit on one side of a GBA shoulder swap triggers conflict and keeps unrelated edits.
  const shoulderOffer = hit(pick(list, 'l'), 's')
  writeConfig(root, {volume: 43, systems: {gba: {bindings: {a: 'm', mute: 'z', r: 'v'}}}})
  list = await pick(shoulderOffer, 'swap')
  assert.match(list.model.warning, /Controls changed/)
  list = await pick(hit(pick(list, 'l'), 'v'), 'swap')
  assert.equal(list.model.items.find(row => row.id === 'l').action, 'V')
  assert.equal(list.model.items.find(row => row.id === 'r').action, 'A')
  // Restore GBA L on A and R on S while keeping volume 43 and GBA A/Mute swap.
  list = await pick(hit(pick(list, 'l'), 'a'), 'swap')
  list = await hit(pick(list, 'r'), 's')
  await page.close()

  assert.deepEqual(readOverrides(root, 'config'), {
    volume: 43,
    systems: {gba: {bindings: {a: 'm', mute: 'z'}}}
  })

  // 2. Map GB Mute to A from Pause (both This game and All games on GB) and verify live play + Pause UI.
  const lease = await openWriter(root)
  t.after(() => lease.close())
  const gbLock = lease.claim({games: [gbGame]}).sessions.get(gameKey(gbGame))
  const gbOwner = openSettingsV2({root, lease, lock: gbLock})
  t.after(() => gbOwner.close())

  const gbPauseSettings = await candidateSettings({
    root, pane: blocksPane, system: 'gb', play: {preferences: gbOwner.command}
  })
  t.after(() => gbPauseSettings.close())
  assert.equal(gbPauseSettings.scope, 'game')
  assert.equal(gbPauseSettings.model.aside.pairs.some(([label]) => label === 'L / R'), false)

  let gbControls = pick(gbPauseSettings, 'controls')
  assert.equal(gbControls.model.subtitle, 'This game')
  assert.equal(gbControls.model.items.some(item => item.id === 'l' || item.id === 'r'), false)
  // On GB, key A is free (no L shoulder), so binding Mute to A applies directly without a swap dialog.
  gbControls = await hit(pick(gbControls, 'mute'), 'a')
  assert.equal(gbControls.screen, 'controls')
  assert.equal(gbControls.model.items.find(row => row.id === 'mute').action, 'A')
  assert.deepEqual(readOverrides(gbLock.dir, 'settings'), {bindings: {mute: 'a'}})

  // Pad test on GB confirms A -> Mute and S -> Unassigned (no shoulders).
  const pad = pick(gbControls, 'pad')
  const padFocus = inputFocus({owner: 'pad', source: 'kitty', resolve: () => undefined})
  padFocus.presented(padFocus.status().epoch)
  pad.handle(padFocus.route({type: 'key', key: {name: 'a', eventType: 'press'}}, 0))
  pad.handle(padFocus.route({type: 'key', key: {name: 's', eventType: 'press'}}, 1))
  assert.deepEqual(pad.model.items.map(item => item.label), ['Mute (a)', 'Unassigned (s)'])

  // Live playScreen on GB uses Mute on A, omits shoulders, and names Game Boy on Pause.
  const sent = []
  const gbFrame = {width: 160, height: 144, aspect: 10 / 9, pixels: new Uint32Array(160 * 144)}
  const play = playScreen({
    title: 'Dual Edition',
    info: {system: 'gb', buttons: gb.buttons, snapshots: true},
    snapshots: true,
    resumed: false,
    first: {
      presented: true,
      status: {reasons: [], speed: 1, paused: false, activeMs: 5000},
      audio: {failed: true, muted: true, volume: 43},
      picture: {geometry: 1, epoch: 1}
    },
    settings: gbOwner.review(),
    pane: {epoch: 1, source: 'legacy', protocol: 'blocks', state: {columns: 80, rows: 24}},
    now: () => 1000,
    videoFor: () => ({video: 'Blocks', layout: 'Fit', smooth: false, hideHud: false}),
    changed() {},
    pauseMenu: candidatePauseMenu,
    controls: {
      now: () => 1000,
      preferences: gbOwner.command,
      slots: () => ({status: 'ready'}),
      picture: async () => ({sequence: 2, result: gbFrame}),
      input: async (type, data) => {
        sent.push({type, data})
        return {sequence: sent.length, result: 'control',
          status: {reasons: [], speed: 1, paused: false, activeMs: 5000},
          audio: {failed: false, muted: false, volume: 43}}
      }
    },
    frames: {id: n => 's-' + n, bind() {}, pull: async () => ({}), isCurrentPicture: () => true, invalidate() {}}
  })
  assert.match(play.picture().label, /Audio off · A Retry/)
  assert.equal(await play.input({type: 'key', key: {name: 's', eventType: 'press'}}, 10), undefined)
  await play.input({type: 'key', key: {name: 'a', eventType: 'press'}}, 20)
  // Legacy repeat on Mute must not re-fire, while legacy repeat on button A extends the hold.
  assert.equal(await play.input({type: 'key', key: {name: 'a', eventType: 'press'}}, 30), undefined)
  await play.input({type: 'key', key: {name: 'z', eventType: 'press'}}, 40)
  await play.input({type: 'key', key: {name: 'z', eventType: 'press'}}, 80)
  assert.deepEqual(sent.map(entry => [entry.data.action, entry.data.repeated]), [
    ['mute', false], ['a', false], ['a', true]
  ])
  const paused = await play.pause()
  assert.equal(paused.model.aside.label, 'Game Boy')
  assert.equal(candidatePauseMenu({system: 'gbc', frame: gbFrame}).model.aside.label, 'Game Boy Color')
  assert.equal(candidatePauseMenu({system: 'gba', frame: gbFrame}).model.aside.label, 'Game Boy Advance')

  // Switch GB Pause scope to All games and map GB user Mute to A as well.
  const sharedScope = pick(gbPauseSettings, 'scope')
  let gbUserControls = pick(sharedScope, 'controls')
  assert.equal(gbUserControls.model.subtitle, 'All games on GB')
  gbUserControls = await hit(pick(gbUserControls, 'mute'), 'a')
  assert.equal(gbUserControls.model.items.find(row => row.id === 'mute').action, 'A')

  // 3. Reopen across both circuits (GBA -> GBC -> GB -> GBA and GBA -> GB -> GBC -> GBA).
  for (const system of ['gba', 'gbc', 'gb', 'gba', 'gb', 'gbc', 'gba']) {
    const reopened = openSettingsV2({root, system, prepare: openWriter})
    try {
      const {volume, bindings: map} = reopened.review().actual
      assert.equal(volume, 43)
      if (system === 'gba') {
        assert.equal(map.a, 'm')
        assert.equal(map.mute, 'z')
        assert.equal(map.l, 'a')
        assert.equal(map.r, 's')
      } else {
        assert.equal('l' in map, false)
        assert.equal('r' in map, false)
        assert.equal(map.a, 'z')
        assert.equal(map.mute, system === 'gb' ? 'a' : 'm')
      }
    } finally { await reopened.close() }
  }

  // 4. config check and config show match the scoped maps for all three handhelds.
  const options = {root, systems: ['gba', 'gb', 'gbc']}
  assert.deepEqual(inspectCandidateConfig({kind: 'config', operation: 'check'}, options),
    {out: 'Configuration OK.'})
  const shown = inspectCandidateConfig({kind: 'config', operation: 'show'}, options)
  const [sharedOut, gbaOut, gbOut, gbcOut] = shown.out.split('\n\n')
  assert.match(sharedOut, /^\[Shared\]/)
  assert.match(gbaOut, /^\[GBA\]/)
  assert.match(gbOut, /^\[GB\]/)
  assert.match(gbcOut, /^\[GBC\]/)
  assert.match(gbaOut, /bindings\.a\s+m \(user\.systems\.gba\)/)
  assert.match(gbaOut, /bindings\.mute\s+z \(user\.systems\.gba\)/)
  assert.match(gbaOut, /bindings\.l\s+a \(console\)/)
  assert.match(gbOut, /bindings\.a\s+z \(console\)/)
  assert.match(gbOut, /bindings\.mute\s+a \(user\.systems\.gb\)/)
  assert.match(gbcOut, /bindings\.a\s+z \(console\)/)
  assert.match(gbcOut, /bindings\.mute\s+m \(built-in\)/)
  for (const group of [sharedOut, gbOut, gbcOut]) assert.doesNotMatch(group, /bindings\.[lr]\s/)

  const gbGameShow = inspectCandidateConfig({kind: 'config', operation: 'show'}, {...options, game: gbGame})
  const [, , gbGameSection] = gbGameShow.out.split('\n\n')
  assert.match(gbGameSection, /bindings\.mute\s+a \(game\)/)
  // Another game on GBA stays untouched by GB's game-level settings.json.
  const gbaGameShow = inspectCandidateConfig({kind: 'config', operation: 'show'}, {...options, game: gbaGame})
  assert.doesNotMatch(gbaGameShow.out, /\(game\)/)
})

test('malformed inactive maps are reported and preserved without affecting healthy consoles', async t => {
  const {root} = await preparedHome(t)
  const cases = [
    {label: 'shoulder on GBC', badSystem: 'gbc', healthy: ['gba', 'gb'],
      block: {bindings: {l: 'v'}}, pattern: /GBC · bindings\.l/},
    {label: 'collision on GB', badSystem: 'gb', healthy: ['gba', 'gbc'],
      block: {bindings: {a: 'x'}}, pattern: /GB · bindings\.a/},
    {label: 'unknown system NES', badSystem: 'nes', healthy: ['gba', 'gb', 'gbc'],
      block: {}, pattern: /unknown system/},
    {label: 'non-object GBC block', badSystem: 'gbc', healthy: ['gba', 'gb'],
      block: null, pattern: /GBC · unknown setting/}
  ]

  for (const entry of cases) {
    const initial = {
      volume: 65,
      systems: {
        gba: {bindings: {a: 'm', mute: 'z'}},
        gb: {bindings: {mute: 'a'}},
        [entry.badSystem]: entry.block
      }
    }
    writeConfig(root, initial)

    // config check and config show fail and identify the broken system without writing.
    const rawBefore = fs.readFileSync(join(root, 'config.json'))
    for (const operation of ['check', 'show']) {
      const inspected = inspectCandidateConfig({kind: 'config', operation}, {root, systems: ['gba', 'gb', 'gbc']})
      assert.equal(inspected.out, undefined, entry.label)
      assert.match(inspected.error, entry.pattern, entry.label)
    }
    assert.deepEqual(fs.readFileSync(join(root, 'config.json')), rawBefore)

    // Shared edits refuse writing across a malformed inactive block.
    assert.throws(() => editSettingsV2({user: initial}, {scope: 'shared', changes: {bindings: {mute: 'k'}}}),
      {code: 'ESETTING'})

    // Healthy consoles stay editable and preserve the malformed inactive block untouched.
    for (const system of entry.healthy) {
      const page = await candidateSettings({root, pane: blocksPane, system})
      try {
        assert.equal(page.report.needsChoice, false, entry.label + ' on ' + system)
        assert.equal(page.report.temporaryOnly, false, entry.label + ' on ' + system)
        assert.ok(page.report.inactiveErrors.some(err => err.system === entry.badSystem), entry.label)
        assert.equal(page.report.actual.bindings.a, system === 'gba' ? 'm' : 'z')
        if (system === 'gba') {
          await pick(page, 'volume', 'right')
          await page.drain()
        }
      } finally { await page.close() }
    }
    const saved = readOverrides(root, 'config')
    assert.equal(saved.volume, 75)
    assert.deepEqual(saved.systems[entry.badSystem], entry.block)

    // Opening Settings for the malformed handheld itself enters C3 recovery with 8-button defaults.
    if (entry.badSystem === 'gbc' || entry.badSystem === 'gb') {
      const broken = await candidateSettings({root, pane: blocksPane, system: entry.badSystem})
      try {
        assert.equal(broken.screen, 'settings-choice')
        const rendered = layout(broken.model, {columns: 80, rows: 24}).plain.join(' ')
        assert.doesNotMatch(rendered, /\bL A\b|\bR S\b/)
        const afterBefore = fs.readFileSync(join(root, 'config.json'))
        const fallback = await pick(broken, 'defaults')
        assert.equal(fallback.screen, 'settings')
        assert.equal(fallback.report.temporaryOnly, true)
        assert.deepEqual(fs.readFileSync(join(root, 'config.json')), afterBefore)
      } finally { await broken.close?.() }
    }
  }
})

test('console picker, routes, settings targeting and library views stay independent across GBA, GBC and GB', async t => {
  const {root} = await preparedHome(t)
  const dual = handheld({model: 'dual'})
  const gbaA = gba.identify(testRom())
  const gbaBBytes = Buffer.from(testRom())
  gbaBBytes[30000] ^= 1
  const gbaB = gba.identify(gbaBBytes)
  const gbcDual = gbc.identify(dual)
  const gbcOther = gbc.identify(handheld({model: 'cgb'}))
  const gbDual = gb.identify(dual)
  const gbOther = gb.identify(handheld({model: 'dmg'}))

  await (async () => {
    const lease = await openWriter(root)
    try {
      await editCatalogV2(lease, data => {
        data.nextOrder = 4
        data.entries = [
          libraryEntryV2(gbaA, '/games/Sprint.gba', 1, {ordinal: 1, title: 'Sprint', addedAt: 100, activity: {order: 2, playedAt: 200}}),
          libraryEntryV2(gbaB, '/games/Map.gba', 1, {ordinal: 2, title: 'Map', addedAt: 200}),
          libraryEntryV2(gbcDual, '/games/Dual Edition.gbc', 1, {ordinal: 3, title: 'Dual Edition', addedAt: 300}),
          libraryEntryV2(gbcOther, '/games/Amber Isles.gbc', 1, {ordinal: 4, title: 'Amber Isles', addedAt: 400, activity: {order: 1, playedAt: 150}}),
          libraryEntryV2(gbDual, '/games/Dual Edition.gb', 1, {ordinal: 5, title: 'Dual Edition', addedAt: 500}),
          libraryEntryV2(gbOther, '/games/Beacon Bay.gb', 1, {ordinal: 6, title: 'Beacon Bay', addedAt: 600}),
          libraryEntryV2({system: 'gb', digest: '9'.repeat(64)}, '/games/Hidden.gb', 1, {ordinal: 7, title: 'Hidden', hidden: true})
        ]
        data.target = {key: gameKey(gbaA), order: 2}
      }, {registry: handheldRegistry})
    } finally { lease.close() }
  })()

  let coreStatus = {gba: 'ready', gbc: 'ready', gb: 'ready'}
  const frame = {width: 160, height: 144, aspect: 10 / 9, capturedAt: Date.UTC(2026, 6, 1, 12, 0), activeMs: 12000}
  function makeNav() {
    const pages = launchPagesV2({
      systems: handheldRegistry,
      settingsMenu: candidateSettings,
      inspectCore: async ({system}) => ({status: coreStatus[system] ?? 'missing'})
    })
    const baseLibrary = pages.library
    pages.library = async options => {
      const page = await baseLibrary(options)
      if (page.screen !== 'library') return page
      page.close()
      return candidateLibrary({
        ...options,
        systems: handheldRegistry,
        read: row => row.key === gameKey(gbDual)
          ? {action: 'Resume', revision: 4, ref: {id: 'gb1'}, frame, slots: [null, null, null, null]}
          : {action: 'Play'},
        remove: async row => {
          const lease = await openWriter(root)
          try {
            await editCatalogV2(lease, data => {
              const target = data.entries.find(e => gameKey(e.game) === row.key)
              if (!target || target.hidden) return false
              target.hidden = true
              target.visibility = data.revision + 1
              const view = data.views[row.game.system]
              if (view?.selectedKey === row.key) view.selectedKey = null
            }, {registry: handheldRegistry})
          } finally { lease.close() }
          return {removed: true, deletedCopy: false, retainedCopy: false}
        }
      })
    }
    const nav = navigation({
      root, pages,
      context: () => ({pane: widePane}),
      open: () => assert.fail('unexpected launch'),
      changed() {}, refresh() {}
    })
    return {nav, pages}
  }

  const {nav, pages} = makeNav()
  t.after(() => nav.dispose())

  // 1. Select console enables only GBA, GBC and GB with accurate counts, leaving 14 Coming soon.
  const home = await pages.openMenu({kind: 'home'}, {root, pane: widePane})
  const picker = await nav.route(hit(home, 'return'), home)
  assert.equal(picker.model.items.length, 17)
  assert.deepEqual(picker.model.items.slice(0, 4).map(item => [item.id, item.action, item.disabled]), [
    ['gba', '2 games', false],
    ['gbc', '2 games', false],
    ['gb', '2 games', false],
    ['snes', 'Coming soon', true]
  ])
  assert.ok(picker.model.items.slice(3).every(item => item.disabled && item.action === 'Coming soon'))

  // Selecting a Coming soon console stays on the picker and never leaks to Home Settings or Search.
  hit(picker, 'right') // gbc
  hit(picker, 'right') // gb
  hit(picker, 'right') // snes
  assert.equal(hit(picker, 'return').kind, 'paint')
  assert.match(picker.model.notice, /SNES is coming soon/)
  assert.equal(picker.selectedSystem, 'gba')

  // 2. Open GBC library, sort A to Z, select Dual Edition, and confirm Home Settings targets GBC.
  hit(picker, 'left') // gb
  hit(picker, 'left') // gbc
  const gbcLib = await nav.route(hit(picker, 'return'), picker)
  await gbcLib.ready
  assert.equal(gbcLib.system, 'gbc')
  assert.equal(gbcLib.model.title, 'Game Boy Color')
  assert.equal(gbcLib.model.aside.art, 'cartGBC') // Amber Isles is first in Last played (Play)
  await hit(gbcLib, 's')
  await hit(gbcLib, 'end')
  await hit(gbcLib, 'return') // A to Z: Amber Isles, Dual Edition
  await hit(gbcLib, 'down')
  await gbcLib.ready
  assert.equal(gbcLib.selected, gameKey(gbcDual))
  assert.equal(gbcLib.model.kickerRight, 'A to Z')
  // Identical dual-ROM bytes on GBC have no GB progress: Play + cartGBC, Right cannot invent a branch.
  assert.equal(gbcLib.model.aside.art, 'cartGBC')
  assert.equal(gbcLib.model.items[gbcLib.model.selected].action, 'Play')
  await hit(gbcLib, 'right')
  assert.equal(gbcLib.model.items.length, 2)
  assert.equal(peekCatalogV2(root, {registry: handheldRegistry}).lastPlayableSystem, 'gbc')

  // Add game from GBC library exposes only .gbc and .zip, and Esc returns to GBC library.
  const gbcAdd = await nav.route(await hit(gbcLib, 'a'), gbcLib)
  gbcLib.close()
  await gbcAdd.ready
  assert.deepEqual(gbcAdd.model.extensions, ['.gbc', '.zip'])
  const gbcLibAfterAdd = await nav.route(cancel(gbcAdd), gbcAdd)
  gbcAdd.close()
  await gbcLibAfterAdd.ready
  assert.equal(gbcLibAfterAdd.system, 'gbc')
  assert.equal(gbcLibAfterAdd.selected, gameKey(gbcDual))

  // Return to Home via console and confirm Home -> Settings -> Controls opens All games on GBC.
  const backToConsole = await nav.route(await cancel(gbcLibAfterAdd), gbcLibAfterAdd)
  gbcLibAfterAdd.close()
  assert.equal(backToConsole.selectedSystem, 'gbc')
  const backHome = await nav.route(cancel(backToConsole), backToConsole)
  const gbcSettings = await nav.route({kind: 'settings'}, backHome)
  const gbcControls = gbcSettings.controls()
  assert.equal(gbcControls.model.subtitle, 'All games on GBC')
  assert.equal(gbcControls.model.items.some(item => item.id === 'l' || item.id === 'r'), false)
  await gbcSettings.close()

  // 3. Open GB library, sort Recently added, check Add extensions (.gb, .zip) and Restart intent isolation.
  const console2 = await nav.route({kind: 'console'}, backHome)
  assert.equal(console2.model.items[console2.model.selected].id, 'gbc')
  hit(console2, 'right') // gb
  const gbLib = await nav.route(hit(console2, 'return'), console2)
  await gbLib.ready
  assert.equal(gbLib.system, 'gb')
  assert.equal(gbLib.model.title, 'Game Boy')
  assert.equal(gbLib.model.aside.art, 'cartGB') // Beacon Bay (Play)
  await hit(gbLib, 's')
  await hit(gbLib, 'down')
  await hit(gbLib, 'return') // Recently added: Beacon Bay (600), Dual Edition (500)
  await hit(gbLib, 'down')
  await gbLib.ready
  assert.equal(gbLib.selected, gameKey(gbDual))

  // Expand Dual Edition on GB and verify Start fresh targets only gb/<digest>.
  await hit(gbLib, 'right')
  await hit(gbLib, 'down') // Automatic
  await hit(gbLib, 'down') // Start fresh
  await hit(gbLib, 'return') // confirmation dialog
  await hit(gbLib, 'down') // Start fresh confirm
  const resetIntent = await hit(gbLib, 'return')
  assert.equal(resetIntent.kind, 'position')
  assert.equal(resetIntent.entry.key, gameKey(gbDual))
  assert.equal(resetIntent.command.action, 'reset')
  await hit(gbLib, 'left') // collapse

  // Add game from GB library exposes only .gb and .zip, and Esc returns to GB library.
  const gbAdd = await nav.route(await hit(gbLib, 'a'), gbLib)
  gbLib.close()
  await gbAdd.ready
  assert.deepEqual(gbAdd.model.extensions, ['.gb', '.zip'])
  const gbLibBack = await nav.route(cancel(gbAdd), gbAdd)
  gbAdd.close()
  await gbLibBack.ready
  assert.equal(gbLibBack.system, 'gb')
  assert.equal(gbLibBack.selected, gameKey(gbDual))
  assert.equal(gbLibBack.model.kickerRight, 'Recently added')

  // 4. Open GBA library and verify independent Last played view and cartGBA art.
  const console3 = await nav.route(await cancel(gbLibBack), gbLibBack)
  gbLibBack.close()
  hit(console3, 'home') // gba
  const gbaLib = await nav.route(hit(console3, 'return'), console3)
  await gbaLib.ready
  assert.equal(gbaLib.system, 'gba')
  assert.equal(gbaLib.model.kickerRight, 'Last played')
  assert.equal(gbaLib.selected, gameKey(gbaA))
  assert.equal(gbaLib.model.aside.art, 'cartGBA')
  assert.ok(homeArt.cartGB.pixels.length > 0 && homeArt.cartGBC.pixels.length > 0)
  const gbaAdd = await nav.route(await hit(gbaLib, 'a'), gbaLib)
  gbaLib.close()
  await gbaAdd.ready
  assert.deepEqual(gbaAdd.model.extensions, ['.gba', '.zip'])
  const gbaLibAfterAdd = await nav.route(cancel(gbaAdd), gbaAdd)
  gbaAdd.close()
  await gbaLibAfterAdd.ready
  assert.equal(gbaLibAfterAdd.system, 'gba')
  await cancel(gbaLibAfterAdd)
  gbaLibAfterAdd.close()

  // Reverse switching circuit (GBA -> GB -> GBC -> GBA) preserves each console's Settings target and view.
  for (const [system, label, sort, hasShoulders] of [
    ['gb', 'All games on GB', 'Recently added', false],
    ['gbc', 'All games on GBC', 'A to Z', false],
    ['gba', 'All games on GBA', 'Last played', true]
  ]) {
    const lib = await nav.route({kind: 'library', system})
    await lib.ready
    assert.equal(lib.system, system)
    assert.equal(lib.model.kickerRight, sort)
    const c = await nav.route(await cancel(lib), lib)
    lib.close()
    assert.equal(c.selectedSystem, system)
    const h = await nav.route(cancel(c), c)
    const s = await nav.route({kind: 'settings'}, h)
    const ctrls = s.controls()
    assert.equal(ctrls.model.subtitle, label)
    assert.equal(ctrls.model.items.some(item => item.id === 'l' || item.id === 'r'), hasShoulders)
    await s.close()
  }

  // Restore lastPlayableSystem to GBC before verifying persisted views and fresh-startup landing.
  const backGbc = await nav.route({kind: 'library', system: 'gbc'})
  await backGbc.ready
  backGbc.close()

  // Verify persisted catalog views are completely independent and did not mutate activity/target.
  const persisted = peekCatalogV2(root, {registry: handheldRegistry})
  assert.equal(persisted.views.gbc.sort, 'alphabetical')
  assert.equal(persisted.views.gbc.selectedKey, gameKey(gbcDual))
  assert.equal(persisted.views.gb.sort, 'recently-added')
  assert.equal(persisted.views.gb.selectedKey, gameKey(gbDual))
  assert.deepEqual(persisted.target, {key: gameKey(gbaA), order: 2})
  assert.equal(persisted.nextOrder, 4)

  // 5. Removing Dual Edition on GB leaves Dual Edition on GBC visible and intact.
  const gbForRemove = await nav.route({kind: 'library', system: 'gb'})
  await gbForRemove.ready
  assert.equal(gbForRemove.selected, gameKey(gbDual))
  await hit(gbForRemove, 'r')
  await hit(gbForRemove, 'down')
  const afterRemove = await nav.route(await hit(gbForRemove, 'return'), gbForRemove)
  gbForRemove.close()
  await afterRemove.ready
  assert.equal(afterRemove.system, 'gb')
  assert.equal(afterRemove.model.total, 1)
  afterRemove.close()

  const gbcStillIntact = await nav.route({kind: 'library', system: 'gbc'})
  await gbcStillIntact.ready
  assert.equal(gbcStillIntact.model.total, 2)
  assert.equal(gbcStillIntact.selected, gameKey(gbcDual))
  gbcStillIntact.close()

  // 6. Fresh controller startup lands returning player on lastPlayableSystem ('gbc') in Select console and Search.
  const second = makeNav()
  t.after(() => second.nav.dispose())
  const freshHome = await second.pages.openMenu({kind: 'home'}, {root, pane: widePane})
  const landing = await second.nav.route(hit(freshHome, 'return'), freshHome)
  assert.equal(landing.model.items[landing.model.selected].id, 'gbc')
  const search = await second.nav.route(hit(freshHome, '/'), freshHome)
  assert.equal(search.system, 'gbc')
  assert.equal(search.owner, 'field')
  search.close()

  // 7. Missing one bridge diagnoses only that console and leaves the other consoles playable.
  coreStatus = {gba: 'ready', gbc: 'missing', gb: 'missing'}
  const brokenGb = makeNav()
  t.after(() => brokenGb.nav.dispose())
  const redirected = await brokenGb.nav.route({kind: 'library', system: 'gb'})
  assert.equal(redirected.screen, 'console')
  assert.equal(redirected.model.items[redirected.model.selected].id, 'gb')
  assert.equal(redirected.model.items[redirected.model.selected].action, 'Unavailable')
  hit(redirected, 'return')
  assert.match(redirected.model.notice, /GB emulator is missing/)
  assert.doesNotMatch(redirected.model.notice, /GBA emulator/)
  assert.equal(redirected.selectedSystem, 'gba')

  coreStatus = {gba: 'missing', gbc: 'ready', gb: 'ready'}
  const brokenGba = makeNav()
  t.after(() => brokenGba.nav.dispose())
  const gbaDown = await brokenGba.pages.consoleMenu({root, pane: widePane, selectedSystem: 'nes'})
  assert.equal(gbaDown.model.items[gbaDown.model.selected].id, 'gbc')
  assert.equal(gbaDown.model.items[0].action, 'Unavailable')
  assert.equal(gbaDown.model.items[2].action, '1 game')
})
