import {openRunner} from '../fixtures/legacy-runner.mjs'
import {memoryPaint} from '../fixtures/presentation.mjs'
import {test} from 'node:test'
import {candidatePages, launchPagesV2, libraryActions, libraryPages} from '../../src/app/library.mjs'
import {expectedSystems, verifySystems} from '../../scripts/verify-release.mjs'
import {handheld} from '../fixtures/handhelds.mjs'
import {createRegistry, nesTrial, systems, v2Registry, hasSystem, descriptorForExtension} from '../../src/systems/registry.mjs'
import {createTestRenderer} from '@opentui/core/testing'
import {illustrations, imageBox} from '../../src/terminal/view/illustrations.mjs'
import {rendererLimit} from '../../src/terminal/video.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {storageFixture, snapshot} from '../fixtures/storage.mjs'
import {nesRom} from '../fixtures/cartridges.mjs'
import {candidatePosition} from '../../src/app/recovery.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {readGba} from '../../src/systems/identity.mjs'
import {checksum} from '../../src/contracts/records.mjs'
import {lockCatalog, lockGame} from '../../src/data/lock.mjs'
import {capture} from '../fixtures/records.mjs'
import {expectedBuild} from '../../src/systems/mgba/compat.mjs'
import {stageGeneration} from '../../src/data/storage/generation.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from '../../src/data/storage/index.mjs'
import {consoleDrawings} from '../../src/ui/console-art.mjs'
import {emptyCatalogV2, libraryEntryV2} from '../../src/data/library/catalog-records.mjs'
import {simulated,testRegistry} from '../fixtures/console.mjs'
import {gameKey, libraryEntry, peekCatalog, updateCatalog} from '../../src/data/library/catalog.mjs'
import {isManagedCopy, managedRomPath, removeManagedRom, verifyManagedCopy} from '../../src/data/library/managed.mjs'
import {removeGame} from '../../src/data/library/activity.mjs'
import {pastedPath} from '../../src/data/library/import.mjs'
import {previewAdd} from '../../src/data/preview.mjs'
import {resolveLaunch} from '../../src/app/launch.mjs'
import {openVerified} from '../../src/app/controller.mjs'
import {parseCommand} from '../../src/app/cli.mjs'
import {navigation} from '../../src/app/routes.mjs'
import {layout, menuPage, palette} from '../../src/ui/layouts/layout.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {menuShortcuts} from '../../src/ui/menu.mjs'
import {menuLine} from '../../src/ui/home-art.mjs'
import {libraryV2} from '../../src/ui/screens/library.mjs'

const {openMenu, consoleMenu, library, addGameScreen} = libraryPages

const hit = (page, name, extra = {}) => page.handle({type: 'ui', key: {name, ...extra}})
const cancel = page => page.handle({type: 'cancel'})
const paste = (page, text) => page.handle({type: 'paste', text})

test('first launch offers only Add game and leaves the library untouched', async t => {
  const f = storageFixture(t)
  const inspect = () => ({status:'missing'})
  const nav = navigation({root:f.dir, context:() => ({inspect}), changed() {},
    open:() => assert.fail('unexpected launch')})
  t.after(() => nav.dispose())
  const home = await openMenu(parseCommand([]), {root:f.dir, inspect})
  assert.equal(home.screen, 'home')
  const consoles = await nav.route(hit(home, 'return'), home)
  assert.equal(consoles.model.items[0].action, '0 games')
  const empty = await nav.route(hit(consoles, 'return'), consoles)
  t.after(() => empty.close())
  assert.equal(empty.model.kickerRight, '0 games')
  assert.deepEqual(empty.model.items.map(item => item.label), ['+ Add game'])
  assert.equal(empty.model.selected, 0)
  assert.equal(await hit(empty, 'r'), undefined)
  assert.deepEqual(await hit(empty, 'a'), {kind:'add', system:'gba'})
  const add = await nav.route(await hit(empty, 'return'), empty)
  assert.equal(add.screen, 'add')
  assert.match(add.model.description, /\.gba/)
  const back = await nav.route(cancel(add), add)
  assert.equal(back.model.items[back.model.selected].label, '+ Add game')
  back.close()
  assert.deepEqual(f.snapshot(), [])
})

test('a game with progress outside the catalog can be located or removed without saving a view', async () => {
  const root = '/test'
  const game = {system:'gba', digest:'a'.repeat(64)}
  const row = {game, key:gameKey(game), label:'Map', visibility:0,
    path:join(root, 'roms', 'gba', game.digest + '.gba'), managed:true}
  const pages = libraryActions({
    peekCatalog:() => ({views:{}, entries:[]}),
    rows(_, options) {
      assert.equal(options.root, root)
      return {rows:[row], index:0, scroll:0}
    },
    tagFor:() => row.key, readPreview:() => ({action:'Locate'}),
    list:() => [], remember:() => assert.fail('unexpected selection write'),
    locate:async (dir, identity, path, selected) => {
      assert.deepEqual([dir, identity, path, selected], [root, game, '/Map.gba', row])
      return {status:'located'}
    },
    remove:async (dir, identity, selected) => {
      assert.deepEqual([dir, identity, selected], [root, game, row])
      return {removed:true, deletedCopy:false, retainedCopy:true}
    }
  })
  assert.equal(pages.consoleMenu({root}).model.items[0].action, '1 game')
  const page = await pages.library({root, available:true})
  await page.ready
  assert.equal(page.model.items[0].action, 'Locate')
  const picker = await hit(page, 'return')
  assert.equal(picker.screen, 'locate')
  paste(picker, '/Map.gba')
  assert.equal((await hit(picker, 'return')).selected, row.key)
  const dialog = await hit(page, 'r')
  assert.match(dialog.model.consequence, /verified Tames copy/)
  hit(dialog, 'down')
  assert.equal((await hit(dialog, 'return')).notice, 'Hidden · Copy retained · Saves kept')
  assert.equal(page.model.warning, undefined)
  page.close()
})

test('Console selector uses live pane.state geometry and blocks Coming soon search loophole', async t => {
  const f = storageFixture(t)
  // Real pane.mjs shape puts columns/rows under pane.state (not top-level!).
  const widePane = {protocol: 'kitty', state: {columns: 120, rows: 36}, pixels: {width: 960, height: 576}}
  const page = consoleMenu({root: f.dir, pane: widePane})
  const wide = layout(page.model, widePane.state)
  assert.ok(wide.art && wide.art['console-0']?.image === 'gba' && wide.art['console-1']?.image === 'gbc' && wide.art['console-2']?.image === 'gb',
    'wide console deck must emit all 3 console illustrations')
  assert.match(wide.plain.join(' '), /← →/)
  assert.match(wide.plain.join(' '), /Game Boy Advance/)
  assert.match(wide.plain.join(' '), /Coming soon/)

  // Shrinking to 80x24 falls back cleanly to vertical list with ↑ ↓ hints.
  const narrow = layout(page.model, {columns: 80, rows: 24})
  assert.equal(narrow.art, undefined)
  assert.match(narrow.plain.join(' '), /↑ ↓/)

  // Selecting GBC shows a clear coming-soon notice that wraps cleanly without truncating at 80×24 and 64×20.
  hit(page, 'right')
  const attempt = hit(page, 'return')
  assert.equal(attempt.kind, 'paint')
  assert.match(page.model.notice, /coming soon/i)
  for (const size of [{columns: 80, rows: 24}, {columns: 64, rows: 20}]) {
    const compact = layout(page.model, size)
    const rendered = compact.plain.join(' ').replace(/\s+/g, ' ')
    assert.ok(rendered.includes('Game Boy Color is coming soon. Choose Game Boy Advance.'),
      `compact notice truncated at ${size.columns}x${size.rows}: ${rendered}`)
    assert.ok(!rendered.includes('…'), `unexpected ellipsis at ${size.columns}x${size.rows}`)
  }

  // Esc back to Home then '/' search must still open GBA, never GBC!
  let activePlay = null
  const nav = navigation({
    root: f.dir,
    flags: {},
    context: () => ({pane: widePane, play: activePlay}),
    open: async () => assert.fail('unexpected launch'),
    changed() {},
    refresh() {}
  })
  const back = await nav.route(cancel(page), page)
  assert.equal(back.screen, 'home')
  const searched = await nav.route(hit(back, '/'), back)
  assert.equal(searched.screen, 'library')
  assert.equal(searched.system, 'gba')
  assert.equal(searched.owner, 'field')
  assert.equal(searched.model.total, 0)
  await cancel(searched)
  assert.equal(searched.model.items[searched.model.selected].label, '+ Add game')
  searched.close()
})

const catalogLabels = [
  'Game Boy Advance','Game Boy Color','Game Boy','SNES','NES','Genesis/Mega Drive',
  'Master System','Game Gear','Nintendo DS','PlayStation 1','PSP','Nintendo 64',
  'Dreamcast','GameCube','PlayStation 2','Nintendo 3DS','Wii'
]

const drawnIds = ['gba','gbc','gb',...Object.keys(consoleDrawings)]
const longLineup = createRegistry(drawnIds.map((system,i) => v2Registry.has(system)
  ? v2Registry.resolve(system) : {system,label:catalogLabels[i],status:'planned',order:i}))

function candidatePicker(inspectCore = () => ({status:'ready'}), options = {}, registry = longLineup) {
  const pages = candidatePages({systems:registry, settingsMenu:() => assert.fail('unexpected settings'), inspectCore,
    peekCatalog:() => ({entries:[
      {game:{system:'gba'}}, {game:{system:'gba'},hidden:true}, {game:{system:'gbc'}}
    ]})})
  return pages.consoleMenu({pane:{protocol:'kitty'}, ...options})
}

test('candidate console drawings cannot enable a profile or change the search target', async () => {
  const probes = []
  const page = await candidatePicker(({system}) => { probes.push(system); return {status:'ready'} })
  const {items} = page.model
  assert.deepEqual(items.map(item => item.label),catalogLabels)
  assert.deepEqual(systems.map(system => system.id),['gba']) // Legacy reader.
  assert.deepEqual(v2Registry.ids,expectedSystems)
  assert.deepEqual(probes,expectedSystems)
  assert.deepEqual(items.filter(item => !item.disabled).map(item => item.id),expectedSystems)
  for (const [index,item] of items.entries()) {
    if (index) hit(page,'right')
    assert.equal(page.model.items[page.model.selected].id,item.id)
    if (expectedSystems.includes(item.id)) {
      assert.equal(item.action,item.id === 'gb' ? 'Ready · 0 games' : 'Ready · 1 game')
      assert.equal(v2Registry.forExtension('.'+item.id)?.system,item.id)
      assert.deepEqual(hit(page,'return'),{kind:'library',system:item.id})
      assert.equal(page.selectedSystem,item.id)
      continue
    }
    assert.equal(item.action,'Coming soon')
    assert.ok(item.disabled)
    assert.equal(v2Registry.has(item.id),false)
    assert.equal(v2Registry.forExtension('.'+item.id),null)
    assert.equal(hasSystem(item.id),false)
    assert.equal(descriptorForExtension('.'+item.id),null)
    assert.equal(hit(page,'/'),undefined)
    assert.equal(hit(page,'a'),undefined)
    assert.equal(hit(page,'return').kind,'paint')
    assert.ok(page.model.notice.startsWith(item.label+' is coming soon.'))
    assert.equal(page.selectedSystem,'gba')
  }
  assert.deepEqual(cancel(page),{kind:'home'})
  assert.deepEqual(probes,expectedSystems)
})

test('the live picker follows the registry and one card has no arrows or edge motion', async () => {
  const live = await candidatePicker(undefined,{},v2Registry)
  assert.deepEqual(live.model.items.map(item => item.id),v2Registry.lineup().map(entry => entry.system))
  const only = createRegistry([v2Registry.resolve('gba'),{system:'gb',label:'Inactive',status:'disabled'},
    {system:'gbc',label:'Archived',status:'retired'}])
  const probes = []
  const page = await candidatePicker(({system}) => { probes.push(system); return {status:'ready'} },
    {changed() {}},only)
  assert.deepEqual(probes,['gba'])
  for (const [columns,rows] of [[94,22],[200,56],[64,20]]) {
    const view = layout(page.model,{columns,rows})
    assert.match(view.plain.join(' '),/1 \/ 1.*Ready · 1 game/)
    assert.doesNotMatch(view.plain.join(' '),/[‹›←→↑↓]|Inactive|Archived/)
    if (view.wide) assert.deepEqual(Object.values(view.art).map(card => card.image),['gba'])
  }
  hit(page,'right')
  assert.equal(page.animating,false)
  assert.deepEqual(hit(page,'return'),{kind:'library',system:'gba'})
})

test('regular graphics panes keep the GBA and GBA plus NES catalogs navigable', async () => {
  const gba = v2Registry.resolve('gba')
  for (const registry of [createRegistry([gba]), createRegistry([gba, nesTrial])]) {
    const page = await candidatePicker(undefined, {}, registry)
    hit(page,'right')
    const model = page.model
    const item = model.items.at(-1)
    model.shortcuts = menuShortcuts('console', model)
    for (const protocol of ['kitty','sixel']) for (const rows of [22,24]) {
      const pane = {columns:80,rows,protocol}
      const view = menuPage(model,pane)
      assert.deepEqual(Object.values(view.art).map(card => card.image),registry.ids)
      assert.ok(view.lines[view.selectedRow].some(run => run.tone === 'selected' && run.text.trim() === item.label))
      assert.ok(view.plain[view.selectedRow+1].includes(item.action))
      assert.match(view.plain[view.markRow],/━/)
      const footer = view.plain.slice(view.markRow+1).join(' ')
      assert.match(footer,/Enter Open .*Esc Back/)
      assert.equal(footer.includes('← → Move'),registry.ids.length > 1)
      assert.equal(menuPage({...model,color:false},pane).art,undefined)
      assert.equal(menuPage({...model,warning:'Check library'},pane).art,undefined)
    }
    assert.deepEqual(hit(page,'return'),{kind:'library',system:registry.ids.at(-1)})
  }
})

test('reordered consoles drive the carousel, search, counts, labels and file suggestions', async t => {
  const {dir:root} = storageFixture(t)
  const registry = createRegistry([
    {system:'gb',label:'Offline',status:'disabled'},
    {system:'gbc',label:'Archived',status:'retired'},
    {system:'nes',label:'Later',status:'planned',order:2},
    {system:'snes',label:'Later too',status:'planned',order:3},
    {profile:simulated,builds:testRegistry.resolve(simulated.id).builds,factory:simulated.id,
      bridge:null,label:'Test machine'}, v2Registry.resolve('gba')
  ])
  const catalog = emptyCatalogV2()
  catalog.lastPlayableSystem = 'gb'
  catalog.entries = ['simulated','simulated','gba','gb','gbc','nes','simulated'].map((system,i) =>
    libraryEntryV2({system,digest:String(i).repeat(64)},join(root,i+'.sim'),1,
      {ordinal:i+1,title:i === 1 ? 'River' : 'Map',hidden:i === 6}))
  const probes = []
  const pages = launchPagesV2({systems:registry,settingsMenu:assert.fail,
    inspectCore:({system}) => { probes.push(system); return {status:'ready'} }})
  const picker = await candidatePages({systems:registry,settingsMenu:assert.fail,peekCatalog:() => catalog,
    inspectCore:({system}) => { probes.push(system); return {status:'ready'} }}).consoleMenu({root,pane:{protocol:'kitty'}})
  assert.deepEqual(picker.model.items.map(({id,label,action,art}) => [id,label,action,art]),[
    ['simulated','Test machine','Ready · 2 games',undefined],['gba','Game Boy Advance','Ready · 1 game','gba'],
    ['nes','Later','Coming soon','nes'],['snes','Later too','Coming soon','snes']])
  assert.deepEqual(probes,['simulated','gba'])
  hit(picker,'end')
  const view = layout(picker.model,{columns:100,rows:24})
  assert.equal(view.top,1)
  assert.deepEqual(Object.values(view.art).map(card => card.image),['gba','nes','snes'])
  assert.equal(hit(picker,'return').kind,'paint')
  assert.equal(picker.selectedSystem,'simulated')
  const nav = navigation({root,pages,context:() => ({}),changed(){},open:assert.fail})
  const home = await pages.openMenu({kind:'home'},{root,initial:{screen:'home',catalog}})
  assert.equal(home.selectedSystem,'simulated')
  const search = await nav.initial({kind:'search'},{screen:'library',system:home.selectedSystem,catalog,search:true})
  assert.equal(search.model.title,'Test machine')
  assert.equal(search.model.total,2)
  await paste(search,'Map')
  assert.equal(search.model.total,1)
  assert.match(search.selected,/^simulated\//)
  search.close()
  const add = await pages.addGameScreen({root,cwd:root})
  await add.ready
  assert.deepEqual(add.model.extensions,['.sim','.zip'])
  assert.equal(add.model.title,'Add to Test machine')
  const path = join(root,'Example.sim')
  fs.writeFileSync(path,simulated.probe('fixture.sim').rom)
  await paste(add,path)
  const confirmation = await hit(add,'return')
  assert.match(confirmation.model.subtitle,/Test machine/)
  assert.equal(confirmation.model.aside.art,undefined)
  await cancel(confirmation)
  add.close()
  assert.equal(pages.pauseMenu({system:simulated.id,frame:{}}).model.aside.label,'Test machine')
  assert.ok(probes.every(system => registry.has(system)))
})

test('missing and broken enabled cores give contextual repair without exposing diagnostics', async () => {
  for (const status of ['missing','incompatible','failed']) {
    const page = await candidatePicker(() => {
      if (status === 'failed') throw Error('/private/build')
      return {status}
    })
    for (const system of expectedSystems) {
      assert.equal(page.model.items[page.model.selected].action,status === 'missing' ? 'Core not installed' : 'Core incompatible')
      assert.match(page.model.notice,new RegExp(system.toUpperCase()+' emulator.*npm run core'))
      assert.doesNotMatch(page.model.notice,/coming soon|private/i)
      for (const [columns,rows] of [[94,22],[80,24],[64,20]]) {
        const output = layout(page.model,{columns,rows}).plain.join(' ').replace(/\s+/g,' ')
        assert.ok(output.includes(page.model.notice),output)
      }
      assert.equal(hit(page,'return').kind,system === 'gb' ? 'paint' : 'library')
      hit(page,'right')
    }
    assert.equal(hit(page,'return').kind,'paint')
    assert.doesNotMatch(page.model.notice,/core/)
  }
})

test('a separately supplied emulator uses the same repair advice before play and save changes', async t => {
  const {dir:root,root:parent} = storageFixture(t)
  const systems = createRegistry([v2Registry.resolve('gba'),nesTrial])
  const path = join(parent,'Pulse.nes')
  fs.writeFileSync(path,nesRom())
  const game = nesTrial.profile.probe(path).identity
  for (const status of ['missing','incompatible']) {
    const inspect = () => ({status,system:'gba',message:'/private/build',libretro:false})
    const pages = launchPagesV2({systems,settingsMenu:assert.fail,inspectCore:inspect})
    const result = await pages.resolve({kind:'open',path},{root,interactive:false})
    assert.equal(result.screen,'setup')
    assert.equal(result.report.status,status)
    const picker = await pages.consoleMenu({root,selectedSystem:game.system,pane:{protocol:'kitty'}})
    assert.equal(picker.model.items[picker.model.selected].action,status === 'missing' ? 'Core not installed' : 'Core incompatible')
    const rendered = layout(picker.model,{columns:94,rows:22}).plain.join(' ').replace(/\s+/g,' ')
    assert.ok(rendered.includes(picker.model.notice),rendered)
    const library = await pages.library({root,system:game.system,catalog:emptyCatalogV2()})
    assert.equal(library.model.notice,picker.model.notice)
    library.close()
    const add = await pages.addGameScreen({root,system:game.system})
    const change = await candidatePosition({entry:{game},command:{action:'undo'}},{root,systems,inspect})
    for (const text of [result.message,picker.model.notice,add.model.warning,change.notice]) {
      assert.match(text,/Restore this Tames build with its original emulator and retry\./)
      assert.doesNotMatch(text,/npm run core|private|GBA/)
    }
  }
})

test('only three console images are placed, proportional and centered over their labels', async () => {
  const {homeArt} = await import('../../src/ui/home-art.mjs')
  const page = await candidatePicker()
  const pane = {columns:94,rows:22,pixels:{width:846,height:396}}
  const images = new Set()
  for (let i=0; i<catalogLabels.length; i++) {
    const screen = layout(page.model,pane)
    const cards = Object.values(screen.art)
    assert.equal(cards.length,3)
    assert.ok(cards.some(card => card.image === page.model.items[i].art))
    for (const card of cards) {
      const image = homeArt[card.image]
      assert.equal(image.id, card.image)
      assert.equal(image.pixels.length,image.width*image.height)
      assert.ok(new Set(image.pixels).size >= 6,card.image)
      const box = imageBox(image,card,pane)
      assert.ok(Math.abs(box.width*9 - box.height*18*image.width/image.height) <=
        Math.max(9,18*image.width/image.height),card.image)
      const item = page.model.items.find(item => item.art === card.image)
      const start = card.x + Math.floor((card.width-item.label.length)/2)
      assert.equal(screen.plain[screen.selectedRow].slice(start,start+item.label.length),item.label)
      if (item.disabled) {
        const sub = screen.lines[screen.selectedRow+1]
        assert.ok(sub.some(run => run.text.trim() === 'Coming soon' && run.tone === 'muted'))
      }
      images.add(checksum(image.pixels))
    }
    hit(page,'right')
  }
  assert.equal(images.size,17)
  assert.equal(layout(page.model,{columns:79,rows:24}).art,undefined)
})

test('the console window clamps, slides once and keeps count and focus across resize',async () => {
  const page = await candidatePicker(undefined,{pane:{protocol:'blocks'}})
  const wide = {columns:80,rows:22,protocol:'kitty'}
  function check(i) {
    assert.equal(page.model.selected,i)
    const start = Math.max(0,Math.min(14,i-1))
    const window = layout(page.model,wide)
    assert.equal(window.top,start)
    const line = window.plain.join('\n')
    assert.equal(line.includes('‹'),start>0)
    assert.equal(line.includes('›'),start<14)
    assert.ok(line.includes((i+1)+' / 17'))
    assert.ok(window.lines[window.selectedRow].some(run => run.tone === 'selected' && run.text.trim() === catalogLabels[i]))
    assert.ok(window.lines[window.markRow].some(run => run.tone === 'selected' && /━+/.test(run.text)))
    assert.deepEqual(Object.values(window.art).map(card => card.image),
      page.model.items.slice(start,start+3).map(item => item.id))
    assert.ok(layout(page.model,{...wide,protocol:'sixel'}).art)
    for (const [columns,rows,protocol='kitty'] of [[79,22],[94,21],[120,36,'blocks'],[80,24,'blocks'],[64,20]]) {
      const list = layout(page.model,{columns,rows,protocol})
      assert.equal(list.art,undefined)
      assert.ok(list.plain[list.selectedRow].includes('▸ '+catalogLabels[i]))
      const head = list.plain.find(text => text.includes('Select console'))
      assert.equal(head.trim().length,columns >= 74 ? 50 : 46)
      assert.ok(head.endsWith((i+1)+' / 17'))
      assert.equal(list.plain.filter(text => text.includes('/ 17')).length,1)
      page.painted({...list,visible:true})
    }
    assert.equal(page.model.selected,i)
    assert.deepEqual(layout(page.model,wide).art,window.art)
  }
  assert.equal(hit(page,'left'),undefined)
  check(0)
  for (let i=1; i<17; i++) { hit(page,'right'); check(i) }
  assert.equal(hit(page,'down',{repeated:true}),undefined)
  assert.equal(hit(page,'right'),undefined)
  for (let i=15; i>=0; i--) { hit(page,'up'); check(i) }
  hit(page,'end')
  check(16)
  const top = page.model.top
  page.painted({visible:false,accepts:true,top:0})
  assert.equal(page.model.top,top)
  hit(page,'home')
  check(0)
})

test('disabled notices stay complete and keep the selected row and count',async () => {
  const page = await candidatePicker()
  for (const name of catalogLabels.slice(1)) {
    hit(page,'down')
    if (expectedSystems.includes(page.model.items[page.model.selected].id)) continue
    hit(page,'return')
    for (const [columns,rows] of [[94,22],[64,20],[40,18]]) {
      const screen = layout(page.model,{columns,rows})
      const text = screen.plain.join(' ').replace(/\s+/g,' ')
      assert.ok(text.includes(page.model.notice),text)
      if (screen.wide) {
        assert.ok(screen.lines[screen.selectedRow].some(run => run.tone === 'selected' && run.text.trim() === name))
        assert.ok(screen.lines[screen.markRow].some(run => run.tone === 'selected' && /━+/.test(run.text)))
      } else {
        assert.ok(screen.plain[screen.selectedRow].includes('▸ '+name))
      }
      assert.ok(text.includes(page.model.kickerRight))
      assert.ok(text.includes('Esc Back'))
    }
  }
})

for (const protocol of ['kitty','sixel']) {
  test('the candidate picker keeps three visible OpenTUI surfaces on '+protocol, async () => {
    const pane = {columns:94,rows:22,pixels:{width:846,height:396},protocol,capacity:rendererLimit}
    let time = 0
    const page = await candidatePicker(undefined,{pane, now:()=>time, changed() {}})
    const view = await createTestRenderer({width:pane.columns,height:pane.rows})
    const {renderer} = view
    const caps = {kitty_graphics:protocol === 'kitty',sixel:protocol === 'sixel',
      multiplexer:'none',terminal:{name:'rex'}}
    Object.defineProperty(renderer,'resolution',{get:() => pane.pixels})
    Object.defineProperty(renderer,'capabilities',{get:() => caps})
    const art = illustrations(renderer)
    try {
      assert.equal(await art.place(layout(page.model,pane),{...pane,capacity:200_000}),false)
      assert.equal(renderer.root.getChildren().length,0)
      let previous = new Map()
      for (const label of catalogLabels) {
        const model = page.model
        assert.equal(model.items[model.selected].label,label)
        const screen = layout(model,pane)
        assert.ok(await art.place(screen,pane))
        await view.renderOnce()
        art.finish(true)
        const surfaces = renderer.root.getChildren()
        assert.equal(surfaces.length,3)
        assert.ok(surfaces.every(s => s.visible && s.image && s.effectiveProtocol === protocol))
        const current = new Map()
        const cards = Object.values(screen.art)
        for (const [i,surface] of [...surfaces].sort((a,b) => a.left-b.left).entries()) {
          const id = cards[i].image
          const prior = previous.get(id)
          if (prior) {
            assert.equal(surface,prior.surface)
            assert.equal(surface.image,prior.image)
          }
          current.set(id,{surface,image:surface.image})
        }
        previous = current
        assert.equal(art.failed,false)
        hit(page,'right')
        if (label === 'Game Boy Color') {
          time += 50
          const mid = layout(page.model,pane)
          const cards = Object.values(mid.art)
          assert.deepEqual(cards.map(a=>a.image),['gba','gbc','gb','snes'])
          const gbc = cards[1]
          for (const [row,text] of [[mid.selectedRow,label],[mid.selectedRow+1,model.items[1].action]])
            assert.equal(mid.plain[row].slice(gbc.x,gbc.x+gbc.width).trim(),text)
          assert.ok(await art.place(mid,pane))
          await view.renderOnce()
          art.finish(true)
          const moving = renderer.root.getChildren()
          for (const id of ['gbc','gb']) {
            const {surface,image} = current.get(id)
            assert.ok(moving.includes(surface))
            assert.equal(surface.image,image)
          }
          assert.ok(moving.every(s=>s.left>=mid.left && s.left+s.width<=pane.columns-mid.left))
          const zoom = menuPage(page.model,{columns:209,rows:56,protocol:'kitty'})
          const mark = zoom.labels.find(l=>l.runs.some(r=>r.text.includes('━')))
          assert.ok(menuLine(mark.runs,palette))
        }
        time += 215
      }
    } finally {
      page.close()
      art.clear()
      await view.dispose()
    }
  })
}

test('Add game handles errors inline, copies & verifies ROMs, survives moving original and safely removes', async t => {
  const f = storageFixture(t)
  const sourceDir = join(f.root, 'Downloads')
  fs.mkdirSync(sourceDir)
  const romBytes = testRom()
  const sourcePath = join(sourceDir, 'Emerald Version.gba')
  fs.writeFileSync(sourcePath, romBytes)
  const identity = readGba(sourcePath).identity

  // Missing path must show an inline warning without crashing or leaving files behind.
  const add = addGameScreen({root: f.dir, system: 'gba', cwd: sourceDir})
  paste(add, join(sourceDir, 'does-not-exist.gba'))
  const missing = await hit(add, 'return')
  assert.equal(missing.kind, 'paint')
  assert.match(add.model.warning, /File not found/)
  assert.equal(add.value, join(sourceDir, 'does-not-exist.gba'))

  // Unsupported extension shows an inline warning.
  const gbcPath = join(sourceDir, 'Crystal.gbc')
  fs.writeFileSync(gbcPath, Buffer.alloc(1024))
  hit(add, 'u', {ctrl: true})
  paste(add, gbcPath)
  const wrongExt = await hit(add, 'return')
  assert.equal(wrongExt.kind, 'paint')
  assert.match(add.model.warning, /\.gba/)

  // Valid quoted path reviews, copies into <root>/roms/gba/<digest>.gba, and preserves original.
  hit(add, 'u', {ctrl: true})
  paste(add, '"' + sourcePath + '"')
  const confirm = await hit(add, 'return')
  assert.equal(confirm.screen, 'add-confirm')
  assert.match(confirm.model.title, /Emerald Version/)
  const added = await hit(confirm, 'return')
  assert.equal(added.kind, 'library')
  assert.equal(added.notice, 'Game added')

  const entry = peekCatalog(f.dir).entries[0]
  assert.equal(entry.title, 'Emerald Version')
  assert.ok(isManagedCopy(f.dir, identity, entry.path))
  assert.ok(verifyManagedCopy(f.dir, identity, entry.path))
  assert.equal(entry.path, managedRomPath(f.dir, identity))
  assert.equal(fs.existsSync(sourcePath), true)

  // Moving/deleting the original file does NOT break the managed copy!
  const movedPath = join(sourceDir, 'Moved Elsewhere.gba')
  fs.renameSync(sourcePath, movedPath)
  assert.ok(fs.existsSync(entry.path))

  // Adding the moved identical bytes detects a duplicate and selects the existing entry.
  const dupScreen = addGameScreen({root: f.dir, system: 'gba', cwd: sourceDir})
  paste(dupScreen, movedPath)
  const dup = await hit(dupScreen, 'return')
  assert.equal(dup.kind, 'library')
  assert.equal(dup.notice, 'Already in your library')

  // Quoted ~/ path expands cleanly.
  assert.ok(pastedPath('"~/Games/My Game.gba"').endsWith('/Games/My Game.gba'))

  // Active game lock blocks removal with EBUSY.
  const lock = lockGame(identity, f.dir)
  try {
    await assert.rejects(() => removeGame(f.dir, identity), {code: 'EBUSY'})
    assert.ok(fs.existsSync(entry.path))
  } finally { lock.close() }

  // Catalog lock contention must NOT delete the managed ROM or leave a broken visible entry!
  const catLock = lockCatalog(f.dir)
  try {
    await assert.rejects(() => removeGame(f.dir, identity), error => error.code === 'EBUSY' && error.lock === 'catalog')
    assert.ok(fs.existsSync(entry.path), 'managed ROM must survive failed catalog publication')
    assert.equal(peekCatalog(f.dir).entries[0].hidden, false)
  } finally { catLock.close() }

  // Tampering with managed copy bytes prevents unsafe deletion via verifyManagedCopy.
  const copyBytes = fs.readFileSync(entry.path)
  fs.writeFileSync(entry.path, Buffer.from('tampered'))
  assert.equal(verifyManagedCopy(f.dir, identity, entry.path), false)
  assert.equal(removeManagedRom(f.dir, identity, entry.path), false)
  assert.ok(fs.existsSync(entry.path))
  fs.writeFileSync(entry.path, copyBytes)

  const page = await library({root:f.dir, system:'gba', available:true, selected:added.selected})
  await page.ready
  assert.equal(consoleMenu({root:f.dir}).model.items[0].action, '1 game')
  assert.equal(page.model.kickerRight, '1 game')
  assert.deepEqual(page.model.items.map(item => item.label), ['Emerald Version', '+ Add game'])
  assert.equal(page.model.items[0].action, 'Play')
  assert.deepEqual(page.model.aside, {art:'cartGBA', label:'Ready to play · Imported'})
  assert.ok(page.model.footer.some(item => item.key === 'R'))
  const dialog = await hit(page, 'r')
  page.close()
  assert.equal(dialog.model.items[dialog.model.selected].label, 'Cancel')
  assert.equal(dialog.model.items[1].label, 'Remove copy')
  const gamesBefore = snapshot(join(f.dir, 'games'))
  hit(dialog, 'down')
  const removed = await hit(dialog, 'return')
  assert.equal(removed.notice, 'Copy removed · Saves kept')
  assert.equal(consoleMenu({root:f.dir}).model.items[0].action, '0 games')
  assert.equal(fs.existsSync(entry.path), false)
  assert.equal(fs.existsSync(movedPath), true)
  assert.deepEqual(snapshot(join(f.dir, 'games')), gamesBefore)

  // Re-adding a never-played removed game does NOT falsely promise "Save restored".
  const readd = addGameScreen({root: f.dir, system: 'gba', cwd: sourceDir})
  paste(readd, movedPath)
  const reconfirm = await hit(readd, 'return')
  assert.doesNotMatch(reconfirm.model.description, /Restores verified saved progress/)
  const readded = await hit(reconfirm, 'return')
  assert.equal(readded.notice, 'Game added')
  assert.equal(readded.selected, added.selected)
  assert.equal(consoleMenu({root:f.dir}).model.items[0].action, '1 game')

  // Positive + negative control for verified save restoration under expectedBuild:
  // 1) Intact checkpoint MUST report "Restores verified saved progress" & "Added · Save restored".
  const saveLock = lockGame(identity, f.dir)
  let genRef
  try {
    const base = initializeIndex(saveLock)
    const position = {...capture(14), build: expectedBuild}
    genRef = stageGeneration(saveLock, position)
    publishIndex(saveLock, base, checkpointIndex(base, expectedBuild, genRef))
  } finally { saveLock.close() }
  await removeGame(f.dir, identity)
  const intactReadd = addGameScreen({root: f.dir, system: 'gba', cwd: sourceDir})
  paste(intactReadd, movedPath)
  const intactConfirm = await hit(intactReadd, 'return')
  assert.match(intactConfirm.model.description, /Restores verified saved progress/)
  const intactResult = await hit(intactConfirm, 'return')
  assert.equal(intactResult.notice, 'Added · Save restored')
  const saved = await library({root:f.dir, available:true})
  await saved.ready
  assert.equal(saved.model.aside.art, 'frame')
  assert.equal(saved.model.aside.frame.id, genRef.hash)
  assert.match(saved.model.aside.label, /^Played .* · Imported$/)
  saved.close()

  // 2) Removing again and deleting state.bin while keeping game.json intact MUST NOT claim verified restoration!
  await removeGame(f.dir, identity)
  fs.unlinkSync(join(f.dir, 'games', 'gba', identity.digest, 'generations', genRef.id, 'state.bin'))
  const damagedReadd = addGameScreen({root: f.dir, system: 'gba', cwd: sourceDir})
  paste(damagedReadd, movedPath)
  const damagedConfirm = await hit(damagedReadd, 'return')
  assert.doesNotMatch(damagedConfirm.model.description, /Restores verified saved progress/)
  const damagedResult = await hit(damagedConfirm, 'return')
  assert.equal(damagedResult.notice, 'Game added')

  // Locate destination for a raw catalog entry (without .label) must display its title, never 'undefined'.
  const rawEntry = peekCatalog(f.dir).entries[0]
  assert.equal(rawEntry.label, undefined)
  const nav = navigation({
    root: f.dir,
    flags: {},
    context: () => ({pane: {protocol: 'blocks', state: {columns: 80, rows: 24}}}),
    open: async () => assert.fail('unexpected open'),
    changed() {},
    refresh() {}
  })
  const locatePage = await nav.initial({kind: 'auto'}, {screen: 'locate', entry: rawEntry})
  assert.match(locatePage.model.warning, /Emerald Version/)
  assert.doesNotMatch(locatePage.model.warning, /undefined/)
})

test('Older linked external game upgrades cleanly into a managed copy via Add game', async t => {
  const f = storageFixture(t)
  const extPath = join(f.root, 'Legacy Linked.gba')
  fs.writeFileSync(extPath, testRom())
  const identity = readGba(extPath).identity
  await updateCatalog(f.dir, data => {
    data.entries.push(libraryEntry(identity, extPath, 1))
  })
  const preview = await previewAdd(extPath, {root: f.dir})
  assert.equal(preview.counts.new, 1)
  assert.equal(preview.items[0].upgradeLinked, true)
  const result = await preview.confirm()
  assert.equal(result.upgraded, true)
  const updated = peekCatalog(f.dir).entries[0]
  assert.ok(isManagedCopy(f.dir, identity, updated.path))
  assert.ok(fs.existsSync(extPath))
})

async function importGame(f, name, variant) {
  const file = join(f.root, name + '.gba')
  const rom = testRom()
  rom[30000] = variant
  fs.writeFileSync(file, rom)
  const preview = await previewAdd(file, {root:f.dir})
  assert.equal((await preview.confirm()).count, 1)
  return preview.items[0].game
}

test('Per-game sessions stay independent and Save & return home vs Save & detach manage target properly', async t => {
  const f = storageFixture(t)
  const first = await importGame(f, 'Map', 1)
  const second = await importGame(f, 'Sprint', 2)
  assert.equal(consoleMenu({root:f.dir}).model.items[0].action, '2 games')
  const view = {async request(type, req) {
    assert.equal(type, 'frame')
    return memoryPaint(req)
  }}
  const opts = {openRunner,root: f.dir, pane: {epoch: 1}, view, audioSink: 'silent', scripted: true}

  // Save and return home before the game owner releases its lock.
  const firstRun = await openVerified({kind: 'play', id: 'gba:' + first.digest, flags: {}}, opts)
  assert.equal(firstRun.screen, 'game')
  const firstStep = await firstRun.runner.request('advance', {}, 120)
  const firstOrder = peekCatalog(f.dir).target.order
  assert.equal((await firstRun.runner.close({destination:'home'})).code, 0)
  assert.equal(peekCatalog(f.dir).cleared, firstOrder)
  assert.equal(peekCatalog(f.dir).target, null)

  // Explicit resume can still find the first game after returning Home.
  assert.equal((await resolveLaunch(parseCommand([]), {root: f.dir})).screen, 'home')
  const explicitResume = await resolveLaunch(parseCommand(['--resume']), {root: f.dir})
  assert.equal(explicitResume.screen, 'ready')
  assert.equal(explicitResume.entry.game.digest, first.digest)

  // Detaching keeps the original launch order.
  const secondRun = await openVerified({kind: 'play', id: 'gba:' + second.digest, flags: {}}, opts)
  assert.equal(secondRun.screen, 'game')
  const secondStep = await secondRun.runner.request('advance', {}, 240)
  const order = peekCatalog(f.dir).nextOrder
  assert.equal((await secondRun.runner.close()).code, 0)
  assert.equal(peekCatalog(f.dir).nextOrder,order)
  assert.equal(peekCatalog(f.dir).target.key, gameKey(second))

  // Auto-launch reattaches to the second game at its exact frame.
  const reattached = await openVerified(parseCommand([]), opts)
  assert.equal(reattached.screen, 'game')
  assert.equal(reattached.game.digest, second.digest)
  assert.equal(reattached.first.status.frameNumber, secondStep.status.frameNumber)
  assert.equal((await reattached.runner.close()).code, 0)

  // The first game still has its own checkpoint.
  const reopened = await openVerified({kind: 'play', id: 'gba:' + first.digest, flags: {}}, opts)
  assert.equal(reopened.screen, 'game')
  assert.equal(reopened.first.status.frameNumber, firstStep.status.frameNumber)
  assert.equal((await reopened.runner.close()).code, 0)
})

test('Library search from + Add game clamps selection and Settings resets game scope after returning Home', async t => {
  const f = storageFixture(t)
  const game = await importGame(f, 'Map', 1)
  const lib = await library({root: f.dir, system: 'gba', available: true})
  t.after(() => lib.close())
  await lib.ready
  await hit(lib, 'end')
  assert.equal(lib.model.items.at(-1).label, '+ Add game')
  assert.equal(lib.model.selected, 1)
  await hit(lib, '/')
  assert.equal(lib.model.selected, 0, 'selection must clamp to first game when + Add game hides during search')
  const play = await hit(lib, 'return')
  assert.equal(play.kind, 'play')
  assert.equal(play.id, 'gba:' + game.digest)

  // Settings opened during play ('game' scope) must safely reset to 'user' scope once returned Home.
  const lock = lockGame(game, f.dir)
  t.after(() => lock.close())
  const {openSettings} = await import('../../src/data/settings.mjs')
  const prefs = openSettings({lock})
  let livePlay = {
    preferences: prefs.command,
    pause: async () => ({model: {aside: {}}})
  }
  const nav = navigation({
    root: f.dir,
    flags: {},
    context: () => ({pane: {protocol: 'blocks', source: 'kitty', state: {columns: 80, rows: 24}}, play: livePlay}),
    open: async () => assert.fail('unexpected open'),
    changed() {},
    refresh() {}
  })
  const inGameSettings = await nav.route({kind: 'settings'})
  assert.equal(inGameSettings.scope, 'game')
  livePlay = undefined
  const homeSettings = await nav.route({kind: 'settings'})
  assert.equal(homeSettings.scope, 'user')
  // Pressing Right on the first setting must NOT crash with undefined scope!
  const adjusted = await hit(homeSettings, 'right')
  assert.equal(adjusted.screen, 'settings')
  assert.equal(adjusted.scope, 'user')
})

for (const system of expectedSystems) test(system+' Add game returns to its original folder and console',async t => {
  const f = storageFixture(t)
  const cwd = fs.realpathSync.native(f.root)
  const name = 'Test.'+system
  fs.writeFileSync(join(cwd,name),system === 'gba' ? testRom() : handheld({model:'dual'}))
  const review = Promise.withResolvers()
  const pages = candidatePages({systems:v2Registry, settingsMenu:() => assert.fail()})
  const nav = navigation({root:f.dir,pages,context:() => ({}),open:() => assert.fail(),
    changed(page,next) { if (next) review.resolve(next) }})
  const page = await nav.route({kind:'add',system,cwd})
  await page.ready
  paste(page,name)
  assert.equal(hit(page,'return').kind,'paint')
  const preview = await review.promise
  assert.equal(preview.screen,'import')
  assert.equal(preview.model.mode,'confirm-game')
  assert.equal(preview.model.title,name)
  assert.deepEqual(preview.model.items,[{id:'confirm',label:'Add game'}])
  page.close()
  const again = await nav.route(await cancel(preview),preview)
  await again.ready
  assert.equal(again.system,system)
  assert.equal(again.model.directory,cwd)
  assert.equal(again.value,name)
  assert.deepEqual(f.snapshot(),[])
  again.close()
  await nav.dispose()
})

test('the release recipe rejects missing, additional and reordered systems', () => {
  verifySystems()
  const other = expectedSystems.length === 1 ? ['gba','gbc','gb'] : ['gba']
  for (const ids of [other, [], [...expectedSystems, 'nes'], ['gb','gbc','gba']])
    assert.throws(() => verifySystems(ids), /release recipe/)
})

test('taps and holds slide from the visible position, reverse and stop without a queue',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const pane = {columns:100,rows:24,protocol:'kitty'}
  let paints = 0
  const page = await candidatePicker(undefined,{pane,now:Date.now,changed(){ paints++ }})
  const frame = () => layout(page.model,pane)
  const advance = ms => t.mock.timers.tick(ms)
  const start = frame()
  hit(page,'right')
  advance(40)
  const mid = frame()
  assert.ok(mid.plain[mid.markRow].indexOf('━') > start.plain[start.markRow].indexOf('━'))
  advance(175)
  assert.equal(page.animating,false)
  assert.equal(frame().slot,1)
  hit(page,'right')
  advance(50)
  const pos = frame().offset
  assert.ok(pos > .5 && pos < 1)
  hit(page,'left')
  assert.equal(frame().offset,pos)
  advance(50)
  assert.ok(frame().offset < pos)
  const focus = inputFocus({owner:'menu',source:'kitty',resolve:()=>undefined})
  focus.presented(focus.beginPaint())
  const arrow = eventType => focus.route({type:'key',key:{name:'right',eventType}},Date.now(),true)
  page.handle(arrow('press'))
  focus.beginPaint(true)
  page.handle(arrow('repeat'))
  assert.equal(page.model.selected,3)
  advance(121)
  assert.equal(page.animating,true)
  advance(1)
  assert.equal(frame().offset,2)
  const settled = paints
  assert.ok(settled>0)
  advance(500)
  assert.equal(paints,settled)
  page.close()
})

test('Enter uses the destination during a slide and never enables a disabled console',async () => {
  let time = 0
  const options = {now:()=>time,changed(){}}
  const page = await candidatePicker(undefined,options)
  hit(page,'right')
  time += 215
  hit(page,'left')
  time += 20
  assert.equal(page.animating,true)
  assert.deepEqual(hit(page,'return'),{kind:'library',system:'gba'})
  assert.equal(page.animating,false)
  const other = await candidatePicker(undefined,options)
  for (let i=0;i<3;i++) hit(other,'right')
  assert.equal(other.animating,true)
  assert.equal(hit(other,'return').kind,'paint')
  assert.match(other.model.notice,/SNES is coming soon/)
  assert.equal(other.animating,false)
  other.close()
})

test('resize ends motion and compact or reduced motion navigation is immediate',async () => {
  const options = {changed(){},now:()=>0}
  const page = await candidatePicker(undefined,options)
  hit(page,'right')
  assert.ok(page.animating)
  page.clear()
  assert.equal(page.animating,false)
  hit(page,'right')
  page.painted({...layout(page.model,{columns:70,rows:20}),visible:true})
  assert.equal(page.animating,false)
  hit(page,'left')
  assert.equal(page.animating,false)
  const reduced = await candidatePicker(undefined,{...options,reducedMotion:true})
  hit(reduced,'right')
  assert.equal(reduced.animating,false)
  assert.equal(reduced.model.selected,1)
})

test('focused console art lifts by one row when vertical space allows and stays flat at 94x22', async () => {
  const page = await candidatePicker(undefined, {reducedMotion:true})
  const tight = layout(page.model, {columns:94, rows:22, protocol:'kitty'})
  const tightCards = Object.values(tight.art)
  assert.equal(tightCards[0].y, tightCards[1].y)
  assert.equal(tightCards[1].y, tightCards[2].y)

  for (const [columns, rows] of [[100, 24], [120, 34], [200, 56]]) {
    hit(page, 'home')
    const at0 = layout(page.model, {columns, rows, protocol:'kitty'})
    const cards0 = Object.values(at0.art)
    const titleRow = at0.plain.findIndex(line => line.includes('Select console'))
    assert.equal(cards0[0].y, cards0[1].y - 1, `${columns}x${rows} card 0 lifted`)
    assert.equal(cards0[1].y, cards0[2].y, `${columns}x${rows} unfocused aligned`)
    assert.ok(cards0[0].y >= titleRow + 2, `${columns}x${rows} leaves blank row under header`)

    hit(page, 'right')
    const at1 = layout(page.model, {columns, rows, protocol:'kitty'})
    const cards1 = Object.values(at1.art)
    assert.equal(cards1[1].y, cards1[0].y - 1, `${columns}x${rows} card 1 lifted`)
    assert.equal(cards1[0].y, cards1[2].y)
  }

  hit(page, 'home')
  const zoomed = menuPage(page.model, {columns:209, rows:56, protocol:'kitty'})
  const zCards = Object.values(zoomed.art)
  assert.ok(zCards[0].y < zCards[1].y)
  assert.equal(zCards[1].y, zCards[2].y)
  page.close()
})

test('console 90ms end bump avoids needless redraws, respects reducedMotion and preserves rapid input', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const pane = {columns:100, rows:24, protocol:'kitty'}
  let paints = 0
  const page = await candidatePicker(undefined, {pane, now:Date.now, changed() { paints++ }})
  const frame = () => layout(page.model, pane)
  const rest = frame()
  const restMark = rest.plain[rest.markRow].indexOf('━')

  // Left-edge bump starts immediately, stays in bounds, settles at 90ms with minimal redraws.
  assert.deepEqual(hit(page, 'left'), {kind:'paint'})
  assert.equal(page.animating, true)
  const startBump = frame()
  assert.ok(startBump.plain[startBump.markRow].indexOf('━') < restMark)
  assert.ok(Object.values(startBump.art).every(c => c.x >= startBump.left && c.x + c.width <= pane.columns - startBump.left))
  t.mock.timers.tick(32)
  const peak = frame()
  assert.ok(peak.plain[peak.markRow].indexOf('━') < restMark)
  t.mock.timers.tick(57)
  assert.equal(page.animating, true)
  t.mock.timers.tick(1)
  assert.equal(page.animating, false)
  assert.equal(frame().plain[rest.markRow].indexOf('━'), restMark)
  assert.ok(paints > 0 && paints <= 4, `expected <=4 redraws for 90ms bump, got ${paints}`)
  const afterLeft = paints
  t.mock.timers.tick(200)
  assert.equal(paints, afterLeft)

  // Repeated key at edge and Home at 0 do not re-trigger bump.
  assert.equal(page.handle({type:'ui', key:{name:'left'}, repeated:true}), undefined)
  assert.equal(page.animating, false)
  assert.equal(hit(page, 'home'), undefined)
  assert.equal(page.animating, false)

  // Rapid reversal during left bump cancels bump and slides cleanly to index 1.
  assert.deepEqual(hit(page, 'left'), {kind:'paint'})
  assert.equal(page.animating, true)
  t.mock.timers.tick(20)
  assert.deepEqual(hit(page, 'right'), {kind:'paint'})
  assert.equal(page.model.selected, 1)
  assert.equal(page.model.carousel.bump, undefined)
  const beforeSlide = paints
  t.mock.timers.tick(215)
  assert.equal(page.animating, false)
  const slidePaints = paints - beforeSlide
  assert.ok(slidePaints > 0 && slidePaints < 14, `expected tail redraws skipped on slide, got ${slidePaints}`)

  // Right-edge bump at Wii (index 16) nudges right within bounds and settles on Return.
  hit(page, 'end')
  assert.equal(page.animating, false)
  const endRest = frame()
  const endMark = endRest.plain[endRest.markRow].indexOf('━')
  assert.deepEqual(hit(page, 'right'), {kind:'paint'})
  assert.equal(page.animating, true)
  assert.ok(frame().plain[endRest.markRow].indexOf('━') > endMark)
  assert.deepEqual(hit(page, 'return'), {kind:'paint'})
  assert.equal(page.animating, false)
  assert.match(page.model.notice, /Wii is coming soon/)
  page.close()

  // Reduced motion skips the end bump completely.
  const reduced = await candidatePicker(undefined, {pane, now:Date.now, reducedMotion:true, changed() { paints++ }})
  assert.equal(hit(reduced, 'left'), undefined)
  assert.equal(reduced.animating, false)
  hit(reduced, 'end')
  assert.equal(hit(reduced, 'right'), undefined)
  assert.equal(reduced.animating, false)
  reduced.close()
})

test('libraryV2 avoids cartridge flashes between previews without showing wrong game', async () => {
  const mkFrame = id => ({id, width:240, height:160, capturedAt:Date.UTC(2026,5,4,13,45), activeMs:60000})
  const rows = [
    {key:'gba/a', label:'Alpha', path:'/a.gba', game:{system:'gba', digest:'a'.repeat(64)}},
    {key:'gba/b', label:'Beta', path:'/b.gba', game:{system:'gba', digest:'b'.repeat(64)}},
    {key:'gba/c', label:'Gamma', path:'/c.gba', game:{system:'gba', digest:'c'.repeat(64)}},
    {key:'gba/d', label:'Delta', path:'/d.gba', game:{system:'gba', digest:'d'.repeat(64)}}
  ]
  const reads = []
  const page = libraryV2({
    system:'gba',
    query:({selectedKey, previousIndex = 0, scroll = 0}) => {
      const idx = selectedKey ? Math.max(0, rows.findIndex(r => r.key === selectedKey)) : previousIndex
      return {rows, sort:'last-played', index:idx, scroll}
    },
    rememberView() {},
    changed() {},
    read(row, tag, signal) {
      const next = Promise.withResolvers()
      reads.push({...next, row, signal})
      return next.promise
    }
  })
  const wide = () => layout(page.model, {columns:110, rows:28, protocol:'kitty'})

  // Initial pending load reserves wide preview without flashing cartridge art.
  const initial = wide()
  assert.equal(initial.wide, true)
  assert.equal(initial.art, undefined)
  assert.equal(page.model.items[0].action, 'Checking…')

  const frameA = mkFrame('A')
  reads[0].resolve({action:'Resume', ref:{id:'a'}, revision:1, frame:frameA})
  await page.ready
  const settledA = wide()
  assert.equal(settledA.art.frame.image, 'frame')
  assert.equal(page.model.aside.frame, frameA)

  // Moving to Beta updates selection immediately, clears Alpha's frame, and does not flash cartGBA.
  await hit(page, 'down')
  assert.equal(page.selected, 'gba/b')
  assert.equal(page.model.items[1].action, 'Checking…')
  assert.equal(page.model.aside.frame, undefined)
  const pendingB = wide()
  assert.equal(pendingB.wide, true)
  assert.deepEqual(pendingB.preview, settledA.preview)
  assert.equal(pendingB.art, undefined)

  // Resolving Beta shows Beta's frame cleanly.
  const frameB = mkFrame('B')
  reads[1].resolve({action:'Resume', ref:{id:'b'}, revision:2, frame:frameB})
  await page.ready
  assert.equal(page.model.aside.frame, frameB)
  assert.equal(wide().art.frame.image, 'frame')

  // Moving to unplayed Gamma suppresses cartridge while pending, then renders cartGBA when Play resolves.
  await hit(page, 'down')
  assert.equal(wide().art, undefined)
  assert.equal(page.model.aside.frame, undefined)
  reads[2].resolve({action:'Play'})
  await page.ready
  assert.equal(wide().art.cartGBA.image, 'cartGBA')

  // Moving from Play (cartridge already visible) to Delta keeps cartridge steady without blanking.
  await hit(page, 'down')
  assert.equal(wide().art.cartGBA.image, 'cartGBA')
  reads[3].resolve({action:'Play'})
  await page.ready
  assert.equal(wide().art.cartGBA.image, 'cartGBA')
  page.close()
})

test('libraryV2 80ms inline saves opening effect skips on input, clear, close and reducedMotion', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const frame = {id:'f1', width:240, height:160, capturedAt:Date.UTC(2026,5,4,13,45), activeMs:60000}
  const slot = n => ({ref:{id:'m'+n}, name:'Slot '+n, capturedAt:frame.capturedAt})
  const savedPreview = {
    action:'Resume', ref:{id:'auto'}, revision:5, frame,
    slots:[slot(1), slot(2), slot(3), slot(4)], undo:slot(5), preReset:slot(6)
  }
  const rows = [
    {key:'gba/a', label:'Alpha', path:'/a.gba', game:{system:'gba', digest:'a'.repeat(64)}},
    {key:'gba/b', label:'Beta', path:'/b.gba', game:{system:'gba', digest:'b'.repeat(64)}}
  ]
  const makeLib = (extra = {}) => libraryV2({
    system:'gba',
    query:({selectedKey, previousIndex = 0, scroll = 0}) => {
      const idx = selectedKey ? Math.max(0, rows.findIndex(r => r.key === selectedKey)) : previousIndex
      return {rows, sort:'last-played', index:idx, scroll}
    },
    rememberView() {},
    read:() => savedPreview,
    now:Date.now,
    ...extra
  })

  // Unfolds over 80ms when changed is provided and reducedMotion is false.
  let paints = 0
  const page = makeLib({changed() { paints++ }})
  await page.ready
  const before = paints
  assert.deepEqual(await hit(page, 'right'), {kind:'paint'})
  assert.equal(page.animating, true)
  assert.equal(page.model.items.filter(i => i.target !== undefined).length, 1)
  t.mock.timers.tick(40)
  const midCount = page.model.items.filter(i => i.target !== undefined).length
  assert.ok(midCount > 1 && midCount < 8, `expected partial reveal at 40ms, got ${midCount}`)
  t.mock.timers.tick(39)
  assert.equal(page.animating, true)
  t.mock.timers.tick(1)
  assert.equal(page.animating, false)
  assert.equal(page.model.items.filter(i => i.target !== undefined).length, 8)
  const settled = paints
  assert.ok(settled > before)
  t.mock.timers.tick(200)
  assert.equal(paints, settled)

  // Any input during the 80ms opening skips straight to full reveal and executes immediately.
  await hit(page, 'left')
  await hit(page, 'right')
  assert.equal(page.animating, true)
  assert.equal(page.model.items.filter(i => i.target !== undefined).length, 1)
  assert.deepEqual(await hit(page, 'down'), {kind:'paint'})
  assert.equal(page.animating, false)
  assert.equal(page.model.items.filter(i => i.target !== undefined).length, 8)
  assert.equal(page.model.items[page.model.selected].target, 'automatic')

  // clear() and close() stop active opening animation cleanly.
  await hit(page, 'left')
  await hit(page, 'right')
  assert.equal(page.animating, true)
  page.clear()
  assert.equal(page.animating, false)
  assert.equal(page.model.items.filter(i => i.target !== undefined).length, 8)
  page.close()

  // reducedMotion reveals all inline saves immediately without animating.
  let reducedPaints = 0
  const reduced = makeLib({reducedMotion:true, changed() { reducedPaints++ }})
  await reduced.ready
  const rBefore = reducedPaints
  assert.deepEqual(await hit(reduced, 'right'), {kind:'paint'})
  assert.equal(reduced.animating, false)
  assert.equal(reduced.model.items.filter(i => i.target !== undefined).length, 8)
  t.mock.timers.tick(200)
  assert.equal(reducedPaints, rBefore)
  reduced.close()
})
