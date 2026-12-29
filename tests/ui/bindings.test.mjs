import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {runApplication} from '../../src/app/application.mjs'
import {memoryPaint} from '../fixtures/presentation.mjs'
import {menuShortcuts, xboxMenu} from '../../src/ui/menu.mjs'
import {layout} from '../../src/ui/layouts/layout.mjs'
import {consoleMenu} from '../../src/ui/screens/console.mjs'
import {homeMenu, homeShortcuts} from '../../src/ui/screens/home.mjs'
import {candidatePauseMenu} from '../../src/ui/screens/pause.mjs'
import {settingsMenu} from '../../src/ui/screens/settings.mjs'
import {playScreen} from '../../src/ui/screens/play.mjs'
import {parseKeypress} from '@opentui/core'
import {storageFixture} from '../fixtures/storage.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {bindings, chord, proposeBinding} from '../../src/ui/controls/bindings.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {openSettings, resolveSettings} from '../../src/data/settings.mjs'

const key = raw => parseKeypress(raw, {useKittyKeyboard: true})

test('plain keys, Shift, Ctrl, Alt and Meta resolve independently on real terminal sequences', () => {
  const map = bindings(resolveSettings({user: {bindings: {a: 'x', b: 'shift+x', l: 'ctrl+x',
    r: 'alt+x', start: 'meta+x'}}}))
  for (const [raw, action] of [['x', 'a'], ['X', 'b'], ['\x18', 'l'], ['\x1bx', 'r'],
    ['\x1b[120;3u', 'r'], ['\x1b[120;33u', 'start'], ['\x1b[120;9u', 'start'],
    ['\x1b[120;6u', undefined], ['\x1b[1;2P', undefined], ['\x1bOP', 'menu'],
    ['\x1b[57364u', 'menu'], ['?', 'menu'], ['\x1b[47:63;2u', 'menu'], ['\x1b', 'menu'],
    ['\x04', 'detach'], ['\x1b[100;9u', 'detach'],
    ['\x1b[61:43;2u', 'louder'], ['+', 'louder']])
    assert.equal(map.resolve(key(raw)), action, JSON.stringify(raw))
  assert.equal(chord({name: 'x', hyper: true}), null)
})

test('cancel or atomically swap a conflicting binding while keeping fixed exits intact', t => {
  const f = storageFixture(t)
  const settings = openSettings({root: f.dir})
  const original = settings.describe()
  const before = f.snapshot()
  const swap = () => proposeBinding(settings, 'user', 'a', key('x'))
  const offer = swap()
  assert.deepEqual(offer.choices, ['Swap', 'Cancel'])
  assert.equal(offer.conflict, 'b')
  assert.deepEqual(offer.choose('Cancel'), original)
  assert.deepEqual(f.snapshot(), before)
  assert.throws(() => offer.choose('Swap'))
  const changed = swap().choose('Swap')
  assert.deepEqual(openSettings({root: f.dir}).describe().actual, changed.actual)
  for (const file of ['config.json', 'config.last-good.json']) {
    const saved = JSON.parse(readFileSync(join(f.dir, file)))
    assert.deepEqual(saved.overrides, {bindings: {a: 'x', b: 'z'}})
  }
  const map = bindings(changed)
  assert.equal(map.resolve(key('x')), 'a')
  assert.equal(map.resolve(key('z')), 'b')
  assert.equal(map.resolve(key('d')), undefined)
  assert.equal(map.resolve(key('q')), undefined)
  assert.equal(map.resolve(key('\x1b')), 'menu')
  for (const raw of ['\x04', '\x1b[100;9u']) assert.equal(map.resolve(key(raw)), 'detach')
  assert.equal(map.name('a'), 'X')
  assert.match(map.hint('play'), /Esc Pause.*Ctrl\+D Detach/)
  assert.match(map.hint('capture'), /Esc Cancel/)
  assert.match(map.hint('pad'), /Esc Exit/)
  assert.match(map.hint('pause'), /Esc Resume/)
  assert.match(map.hint('search'), /Esc Clear/)
})

test('menu and detach keys remain available after reconnect and cannot be captured or stolen', t => {
  const f = storageFixture(t)
  const settings = openSettings({root: f.dir})
  for (const raw of ['?', '\x1b[47:63;2u', '\x1bOP', '\x04', '\x1b[100;9u', '\x1b'])
    assert.throws(() => proposeBinding(settings, 'user', 'a', key(raw)), {code: 'ESETTING'})
  assert.deepEqual(f.snapshot(), [])
  const pad = bindings(settings.describe())
  for (const raw of ['?', '\x1b']) {
    const focus = inputFocus({source: 'kitty', resolve: pad.resolve})
    focus.keyboard('legacy', 0)
    focus.presented(focus.status().epoch)
    assert.equal(focus.route({type: 'key', key: key(raw)}, 50).data.action, 'menu')
  }
})

test('scope swaps use inherited controls without persisting game values globally', t => {
  const f = storageFixture(t)
  const lock = lockGame({system: 'gba', digest: '1'.repeat(64)}, f.dir)
  t.after(() => lock.close())
  const settings = openSettings({lock})
  proposeBinding(settings, 'game', 'a', 'v').choose('Apply')
  const offer = proposeBinding(settings, 'user', 'a', 'x')
  const result = offer.choose('Swap')
  assert.equal(result.actual.bindings.a, 'v')
  assert.equal(result.source.bindings.a, 'game')
  assert.equal(result.actual.bindings.b, 'z')
  assert.equal(openSettings({root: f.dir}).describe().actual.bindings.a, 'x')
  const pending = proposeBinding(settings, 'game', 'a', 's')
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
  const result = proposeBinding(settings, 'user', 'a', 'x').choose('Swap')
  assert.equal(result.source.bindings.a, 'temporary')
  assert.equal(result.source.bindings.b, 'temporary')
  assert.deepEqual(f.snapshot(), before)
})

test('Home wraps fresh arrows and holds stop until release', () => {
  const page = homeMenu({},homeShortcuts)
  const focus = inputFocus({owner:'menu',source:'kitty'})
  focus.presented(focus.beginPaint())
  const send = (name,eventType) => page.handle(focus.route({type:'key',key:{name,eventType}},0))
  for (const [name,edge,opposite] of [['up',0,2],['down',2,0]]) {
    send(name,'press')
    assert.equal(page.model.selected,opposite)
    send(name,'repeat')
    assert.equal(page.model.selected,1)
    send(name,'repeat')
    send(name,'repeat')
    assert.equal(page.model.selected,edge)
    send(name,'release')
    send(name,'press')
    assert.equal(page.model.selected,opposite)
    send(name,'release')
  }
})

test('discrete settings wrap in both directions and zero volume stays at zero', async () => {
  const user = {volume:0,layout:'fit'}
  const edits = []
  function access({op,field,value}) {
    if (op === 'edit') {
      edits.push([field,value])
      user[field] = value
    }
    const report = resolveSettings({user})
    return {...report,choices:{user:{values:report.actual}},errors:[]}
  }
  const open = selected => settingsMenu({access,selected,previewFor:report => report})
  const volume = await open('volume')
  assert.equal(volume.handle({type:'ui',key:{name:'left'}}),undefined)
  assert.equal(volume.model.items[volume.model.selected].action,'0%')
  const layout = await open('layout')
  const last = await layout.handle({type:'ui',key:{name:'left'}})
  assert.equal(last.handle({type:'ui',key:{name:'right'},repeated:true}),undefined)
  await last.handle({type:'ui',key:{name:'right'}})
  assert.deepEqual(edits,[['layout','integer'],['layout','fit']])
})

async function menuSession(t, openMenu) {
  const closed = Promise.withResolvers()
  const screens = []
  let input, receive, sequence = 0
  const run = runApplication({kind:'home'}, {
    pages:{resolve:() => ({screen:'home'}), openMenu},
    openPad:callback => { receive = callback },
    openSession({onInput, pane}) {
      input = onInput
      const measured = Promise.resolve().then(() => pane.report({epoch:1, source:'kitty', state:{columns:80, rows:24}}))
      return {measured, closed:closed.promise, view:{request(type, message) {
        screens.push(message.model)
        return memoryPaint(message)
      }}}
    }
  })
  t.after(() => { closed.resolve({clean:true}); return run })
  await nextTurn()
  const sample = held => receive({device:1, sequence:++sequence, held})
  const staleDisconnect = () => receive({device:1, sequence, held:null})
  return {input, sample, screens, staleDisconnect}
}

test('a held deck direction repeats after 280 ms then every 90 ms and opens only the final system', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const profiles = new Map(['gba','nes','gb','gbc','snes'].map(id => [id,{count:1}]))
  const deck = consoleMenu({profiles, reducedMotion:true})
  const opened = []
  const {input,sample,screens} = await menuSession(t, request => {
    if (request.kind === 'home') return deck
    opened.push(request.system)
    return homeMenu({},homeShortcuts)
  })
  const check = async (ms, index) => {
    t.mock.timers.tick(ms)
    await nextTurn()
    assert.equal(screens.at(-1).selected,index)
  }
  input({type:'focus',focused:true})
  sample([])
  sample(['right'])
  await check(0,1)
  await check(279,1)
  await check(1,2)
  await check(89,2)
  await check(1,3)
  sample(['left'])
  await check(0,2)
  await check(279,2)
  await check(1,1)
  // Release before an already queued repeat reaches the page.
  t.mock.timers.tick(90)
  sample([])
  await check(500,1)
  sample(['south'])
  await check(0,0)
  await check(1000,0)
  assert.deepEqual(opened,['nes'])
})

test('list repeat stops at the edge and only a fresh press wraps', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const {input,sample,screens} = await menuSession(t, () => homeMenu({},homeShortcuts))
  input({type:'focus',focused:true})
  sample([])
  sample(['down'])
  await nextTurn()
  t.mock.timers.tick(280)
  await nextTurn()
  assert.equal(screens.at(-1).selected,2)
  const paints = screens.length
  t.mock.timers.tick(500)
  await nextTurn()
  assert.equal(screens.length,paints)
  sample([])
  sample(['down'])
  await nextTurn()
  assert.equal(screens.at(-1).selected,0)
  input({type:'key',key:{name:'down'}})
  await nextTurn()
  t.mock.timers.tick(500)
  await nextTurn()
  assert.equal(screens.at(-1).selected,1)
  assert.equal(screens.at(-1).xbox,undefined)
})

function focusedPad(owner) {
  const focus = inputFocus({owner})
  let sequence = 0
  const sample = held => focus.gamepad({device:1, sequence:++sequence, held})
  focus.route({type:'focus',focused:true})
  focus.presented(focus.beginPaint())
  sample([])
  return {focus,sample}
}

test('pad repeat excludes activation, edits, confirmations, controller tests and play', t => {
  t.mock.timers.enable({apis:['setTimeout']})
  for (const [owner,screen,button] of [
    ['menu','home','south'], ['menu','settings','right'], ['field','path','left'],
    ['field','slot-name','down'], ['confirm','confirm','down'], ['menu','add-confirm','down'],
    ['pad','pad','down'], ['play','play','down']
  ]) {
    const {focus,sample} = focusedPad(owner)
    const [command] = sample([button])
    const page = {screen, model:{selected:1,total:3}}
    focus.repeat(command,page,() => assert.fail(screen))
    t.mock.timers.tick(500)
  }
})

test('pad repeat cannot follow a release, conflict, interruption or change of owner', t => {
  t.mock.timers.enable({apis:['setTimeout']})
  for (const stop of [
    ({sample}) => sample([]),
    ({sample}) => { sample(['down','up']); sample(['down']) },
    ({sample}) => sample(null),
    ({focus}) => focus.route({type:'focus',focused:false}),
    ({focus}) => focus.show('menu'),
    ({focus}) => focus.replace({owner:'play'}),
    ({focus}) => focus.interrupt(),
    ({focus}) => focus.stopRepeat()
  ]) {
    const {focus,sample} = focusedPad('menu')
    const page = homeMenu({},homeShortcuts)
    const [command] = sample(['down'])
    page.handle(command)
    focus.repeat(command,page,() => assert.fail('stale repeat'))
    t.mock.timers.tick(279)
    stop({focus,sample})
    assert.equal(focus.holding(command),false)
    focus.route({type:'focus',focused:true})
    focus.presented(focus.beginPaint())
    t.mock.timers.tick(500)
  }
})

test('Xbox hints follow accepted presses, ignore idle samples and reset on disconnect', async t => {
  const {input,sample,screens,staleDisconnect} = await menuSession(t, () => homeMenu({}, homeShortcuts))
  const footer = () => layout(screens.at(-1), {columns:64, rows:20}).plain.join('\n')
  sample([])
  sample(['down'])
  input({type:'focus', focused:true})
  sample([])
  sample(['rightTrigger'])
  sample([])
  await nextTurn()
  assert.equal(screens.length, 1)
  assert.match(footer(), /Enter Open.*Esc Quit/)
  sample(['down'])
  await nextTurn()
  assert.equal(screens.length, 2)
  assert.match(footer(), /D-pad\/LS Move.*A Open.*B Quit/)
  input({type:'key', key:{name:'up'}})
  await nextTurn()
  sample([])
  await nextTurn()
  assert.equal(screens.length, 3)
  assert.match(footer(), /Enter Open/)
  sample(['left']) // Accepted direction, no selection change.
  await nextTurn()
  input({type:'key', key:{name:'up', eventType:'release'}})
  staleDisconnect()
  await nextTurn()
  assert.equal(screens.length, 4)
  assert.match(footer(), /A Open.*B Quit/)
  sample(null)
  await nextTurn()
  assert.match(footer(), /Enter Open.*Esc Quit/)
})

function xboxModel(page) {
  const model = {...page.model}
  model.shortcuts ??= menuShortcuts(page.screen,model)
  xboxMenu(page,model)
  return model
}

test('Xbox prompts preserve contextual actions and distinguish keyboard-only shortcuts', () => {
  const pause = candidatePauseMenu({title:'Lake'})
  const render = (model, columns=64) => layout(model,{columns, rows:20}).plain.join('\n')
  const setup = xboxModel({screen:'setup',model:{items:[{label:'Save folder'}]}})
  assert.match(render(setup), /D-pad\/LS Details.*A Retry checks.*B Back/)
  const text = render(xboxModel(pause))
  assert.match(text, /A Select.*B Resume/)
  assert.doesNotMatch(text, /Esc|Ctrl\+D|Enter|home +H/)
  assert.match(render(pause.model), /Esc/)
  const footer = [{key:'Enter',label:'Resume'}, {key:'A',label:'Add game'}, {key:'B',label:'Saves'}, {key:'Esc',label:'Back'}]
  const library = xboxModel({screen:'library', model:{items:[{label:'Lake'}], libraryPreview:true,
    shortcuts:{full:footer,short:footer,minimal:footer}}})
  assert.match(render(library,90), /A Resume.*Key A Add game.*Key B Saves.*B Back/)
  assert.match(render(library,26), /A Resume.*B Back/)
  const confirm = xboxModel({screen:'import', model:{mode:'confirm-game', title:'Lake', description:'Keep a copy.',
    items:[{label:'Add game'}], footer:[{key:'Enter',label:'Add game'},{key:'Esc',label:'Back'}]}})
  assert.match(render(confirm), /A Add game.*B Back/)
})

test('Xbox controls and status show only supported mappings and name physical holds', async () => {
  const report = resolveSettings()
  report.choices = {user:{values:report.actual}}
  report.errors = []
  for (const speeds of [[1],[1,4]]) {
    const settings = await settingsMenu({access:() => report, previewFor:() => report, speeds})
    const reference = Object.fromEntries(xboxModel(settings).aside.pairs)
    const blocks = await settingsMenu({access:() => report, project:() => report, speeds,
      previewFor:() => ({...report, caption:'Blocks'})})
    assert.equal(xboxModel(blocks).aside.label, 'Blocks')
    assert.equal(reference['Start / Select'], 'Menu / View')
    assert.equal(reference.Pause, 'LS click')
    assert.equal(reference['Fast-forward'], speeds.includes(4) ? 'RT' : undefined)
    const list = settings.controls()
    const model = xboxModel(list)
    assert.match(model.description, /D-pad or left stick.*A confirms.*B goes back.*Menu for Start.*View for Select.*LS click/)
    assert.equal(model.description.includes('RT'), speeds.includes(4))
    assert.equal(model.items.find(item => item.id === 'mute').action, 'Key M')
    const page = list.handle({type:'ui',key:{name:'return'}})
    const focus = inputFocus({owner:'pad'})
    focus.route({type:'focus',focused:true})
    focus.presented(focus.status().epoch)
    const press = {type:'key',key:{name:'up'}}
    assert.equal(focus.route(press,0).repeated, false)
    assert.equal(focus.route(press,50).repeated, true)
    focus.gamepad({device:1, sequence:1, held:[]})
    for (const edge of focus.gamepad({device:1, sequence:2, held:['options','leftStick','rightTrigger']})) page.handle(edge)
    const held = xboxModel(page)
    assert.deepEqual(held.items.map(item => item.label), ['Select (View)','Pause (LS click)',
      speeds.includes(4) ? '4× speed (RT)' : 'Unassigned (RT)'])
    assert.deepEqual(held.shortcuts.full, [{key:'B',label:'Exit test'}])
    const play = playScreen({settings:report, info:{speeds}, first:{status:{reasons:['wake']},audio:{}},
      pane:{source:'kitty'}, now:() => 0, videoFor:() => ({})})
    const {label, shortLabel} = play.picture(true)
    for (const line of [label, shortLabel]) {
      assert.match(line, /Press A to resume.*LS click Pause/)
      assert.equal(line.includes('RT 4×'), speeds.includes(4))
    }
    assert.match(label, /Menu Start.*View Select/)
    assert.match(play.picture(false).label, /Press a key to resume.*Esc Pause/)
  }
})
