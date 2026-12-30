import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {candidatePages} from '../../src/app/library.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {terminalInput} from '../../src/terminal/input.mjs'
import {runApplication} from '../../src/app/application.mjs'
import {windowsPadFixture} from '../fixtures/focus.mjs'
import {inputTimeline} from '../../src/runtime/playback.mjs'
import {gameRunner} from '../../src/runtime/runner.mjs'
import {lifecycle} from '../../src/runtime/lifecycle.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {memoryPaint} from '../fixtures/presentation.mjs'
import {menuShortcuts, xboxMenu} from '../../src/ui/menu.mjs'
import {layout, menuPage} from '../../src/ui/layouts/layout.mjs'
import {libraryV2} from '../../src/ui/screens/library.mjs'
import {directoryPicker} from '../../src/ui/screens/picker.mjs'
import {recoveryMenu} from '../../src/ui/screens/recovery.mjs'
import {consoleMenu} from '../../src/ui/screens/console.mjs'
import {homeMenu, homeShortcuts} from '../../src/ui/screens/home.mjs'
import {candidatePauseMenu} from '../../src/ui/screens/pause.mjs'
import {settingsMenu} from '../../src/ui/screens/settings.mjs'
import {pathField} from '../../src/ui/decision.mjs'
import {candidateSlotsMenu} from '../../src/ui/screens/slots.mjs'
import {playScreen} from '../../src/ui/screens/play.mjs'
import {parseKeypress} from '@opentui/core'
import {storageFixture} from '../fixtures/storage.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {bindings, chord, menuAction, proposeBinding} from '../../src/ui/controls/bindings.mjs'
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
  const speed = legacy => settingsMenu({access,selected:'speedMode',legacy,project:access,previewFor:r=>r})
  assert.match((await speed(true)).model.description,/150 ms without repeats.*Toggle/)
  assert.doesNotMatch((await speed(false)).model.description,/150 ms/)
  user.speedMode = 'toggle'
  assert.match((await speed(true)).model.description,/Press once to toggle/)
})

async function menuSession(t, openMenu, pages = {}, pad) {
  const closed = Promise.withResolvers()
  const screens = []
  let input, receive, raw, report, sequence = 0
  const run = runApplication({kind:'home'}, {
    pages:{resolve:() => ({screen:'home'}), openMenu,...pages},
    pad, openPad:pad ? undefined : callback => { receive = callback },
    openSession({onInput, literalText, pane}) {
      input = onInput
      raw = terminalInput(input,{literalText})
      report = () => pane.report({epoch:1, source:'kitty', state:{columns:80, rows:24}})
      const measured = Promise.resolve().then(report)
      return {measured, closed:closed.promise, force:()=>closed.resolve({clean:false}), view:{request(type, message) {
        screens.push(message.model)
        return {...memoryPaint(message),top:0,count:12}
      }}}
    }
  })
  t.after(() => { closed.resolve({clean:true}); return run })
  await nextTurn()
  const sample = held => receive({device:1, sequence:++sequence, held})
  const staleDisconnect = () => receive({device:1, sequence, held:null})
  return {input, sample, screens, staleDisconnect, report, send:bytes => raw.push(Buffer.from(bytes))}
}

test('Add keeps a Ghostty drop through focus return and waits for fresh Check and Add presses',async t => {
  const f = storageFixture(t)
  const file = join(f.root,"Pat's Game (USA).gba")
  writeFileSync(file,testRom())
  const add = candidatePages({settingsMenu:assert.fail}).addGameScreen({root:f.dir})
  const {send,report,screens} = await menuSession(t,()=>add)
  const focus = '\x1b[O\x1b[I'
  const enter = '\x1b[13;1:1u\x1b[13;1:3u'
  const drop = file.replace(/[ '()]/g,'\\$&')+' '
  send('\x1b[Oignored')
  send('\x1b[I'+drop+'\r\n')
  await nextTurn()
  assert.equal(add.value,'')
  report()
  await nextTurn()
  assert.equal(add.value,drop)
  assert.equal(screens.at(-1).mode,'picker')
  const rawReview = await add.handle({type:'ui',key:{name:'return'}})
  assert.equal(rawReview.model.title,"Pat's Game (USA).gba")
  rawReview.handle({type:'cancel'})
  send('\x7f')
  await nextTurn()
  assert.equal(add.value,drop.slice(0,-1))
  send('\x15')
  await nextTurn()
  send(focus+'stale\x1b[O\x1b[I')
  report()
  await nextTurn()
  assert.equal(add.value,'')
  send('Own.')
  send('gba')
  send('\r\n')
  await nextTurn()
  assert.equal(add.value,'Own.gba')
  assert.equal(screens.at(-1).mode,'picker')
  send('\x1b[D!')
  await nextTurn()
  assert.equal(add.value,'Own.gb!a')
  send('\x1b[O\x1b[200~"'+file+'" \r\x1b[201~\r')
  await nextTurn()
  assert.equal(add.value,'Own.gb!a')
  send('\x1b[I')
  report()
  await nextTurn()
  assert.equal(add.value,'"'+file+'" ')
  assert.equal(screens.at(-1).mode,'picker')
  send(enter)
  await nextTurn()
  assert.equal(screens.at(-1).mode,'confirm-game')
  assert.equal(screens.at(-1).title,"Pat's Game (USA).gba")
  assert.deepEqual(f.snapshot(),[])
})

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
  assert.match(footer(), /↑ ↓ Move.*A Open.*B Highlight Quit/)
  input({type:'key', key:{name:'up'}})
  await nextTurn()
  sample([])
  await nextTurn()
  assert.equal(screens.length, 3)
  assert.match(footer(), /Enter Open/)
  sample(['left'])
  await nextTurn()
  assert.equal(screens.length,3)
  sample([])
  sample(['down'])
  await nextTurn()
  input({type:'key', key:{name:'j'}})
  input({type:'key', key:{name:'up', eventType:'repeat'}})
  await nextTurn()
  assert.equal(screens.at(-1).selected,0)
  assert.match(footer(),/A Open.*B Highlight Quit/)
  input({type:'key', key:{name:'up', eventType:'release'}})
  staleDisconnect()
  await nextTurn()
  assert.equal(screens.length, 5)
  assert.match(footer(), /A Open.*B Highlight Quit/)
  sample(null)
  await nextTurn()
  assert.match(footer(), /Enter Open.*Esc Quit/)
})

test('Windows stick and D-pad share a single repeat and only fresh presses change Home hints', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const f = windowsPadFixture()
  const {input,screens} = await menuSession(t, () => homeMenu({},homeShortcuts), {}, f.pad)
  const check = async (ms, row, xbox) => {
    t.mock.timers.tick(ms)
    await nextTurn()
    assert.equal(screens.at(-1).selected,row)
    assert.equal(!!screens.at(-1).xbox,xbox)
  }
  input({type:'focus',focused:true})
  await check(8,0,false)
  // Adjacent raw stick values straddle the 0.55 press threshold.
  f.y = -18022
  await check(8,0,false)
  f.buttons = 2
  await check(8,1,true)
  f.y = -18023
  await check(8,1,true)
  f.buttons = 0
  await check(271,1,true)
  await check(1,2,true)
  f.y = 0
  input({type:'key',key:{name:'up'}})
  await check(8,1,false)
  f.buttons = 0x3000 // A+B must only highlight Quit.
  await check(8,2,true)
  f.buttons = 0x1000
  await check(8,2,true)
  f.failed = true
  await check(8,2,false)
  assert.equal(f.closed,1)
})

for (const speedMode of ['hold','toggle']) test('Windows RT '+speedMode+' across pause, blur and held reconnect', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const f = windowsPadFixture(), done = Promise.withResolvers()
  let input, play, report, muted, held, time = 0, sequence = 0
  const now = () => time
  const runner = gameRunner({describe:() => gba, step:buttons => { held = buttons }},
    {now,input:inputTimeline(gba,{speedMode})})
  const life = lifecycle(runner,{resetAudio:value => { muted = value }})
  const ready = {session:'game',branch:'live',info:{...gba,snapshots:true}}
  const picture = {width:1,height:1,aspect:1,pixels:new Uint32Array(1)}
  function request(action,data,at = time) {
    const result = action === 'picture' ? picture : action === 'key' ? life.key({...data,at}) : life.event(data.type,{...data,at})
    return {...ready,sequence:++sequence,type:'result',action,geometry:data.geometry,result,status:life.status(),audio:{}}
  }
  const run = runApplication({kind:'open'}, {
    pad:f.pad, resolve:() => ({screen:'ready',settings:resolveSettings({user:{speedMode}})}),
    openRunner:() => ({ready,request,now}), observe:active => { play = active.play },
    openSession({onInput,pane}) {
      input = onInput
      report = () => pane.report({epoch:1,source:'kitty',state:{columns:80,rows:24}})
      return {measured:Promise.resolve().then(report),closed:done.promise,force:done.resolve,setRunner(){},
        view:{request:(_,message) => memoryPaint(message)}}
    }
  })
  t.after(() => { done.resolve({clean:true}); return run })
  async function sample(buttons,trigger = 0,ms = 8) {
    Object.assign(f,{buttons,trigger})
    t.mock.timers.tick(ms)
    await nextTurn()
    await runner.advance(time += 20)
  }
  function check(paused,speed = 1) {
    assert.equal(life.status().paused,paused)
    assert.equal(life.status().speed,speed)
    assert.equal(muted,paused)
  }
  const pane = focused => input({type:'focus',focused})
  const a = 0x1000, stickClick = 0x40, right = 8
  async function accelerate() {
    await play.draw()
    await sample(0)
    await sample(right,255)
    check(false,4)
    assert.deepEqual(held,['right'])
  }
  await nextTurn()
  // RT starts down. The first new-generation sample is in the hysteresis band.
  f.trigger = 255
  pane(true)
  await sample(0,100)
  await sample(a,141)
  check(false)
  assert.deepEqual(held,[])
  await sample(0,89)
  await sample(0x3330,141) // A, B, LB, RB, Menu and View
  check(false,4)
  assert.deepEqual(held,['a','b','l','r','start','select'])
  await sample(0,90)
  check(false,4)
  await sample(0,89)
  check(false,speedMode === 'hold' ? 1 : 4)
  await sample(stickClick,255)
  check(true)
  await sample(a,255)
  check(true)
  await sample(0)
  await sample(a)
  check(false)
  await accelerate()
  pane(false)
  check(true)
  pane(true)
  report()
  await nextTurn()
  await play.draw()
  await sample(right,255)
  check(true)
  await sample(0)
  await sample(stickClick,255)
  check(false)
  assert.deepEqual(held,[])
  await accelerate()
  pane(false)
  f.proof = 15 // Slot loss is observed on the first poll after blur.
  pane(true)
  report()
  await nextTurn()
  check(true)
  assert.equal(play.focus.status().owner,'pause')
  f.proof = 31
  await sample(a,255,500)
  await sample(a)
  check(true)
  await sample(0)
  check(true)
  await sample(a)
  check(false)
  await accelerate()
  f.failed = true
  await sample(right,255)
  check(true)
  input({type:'key',key:{name:'return'}})
  await nextTurn()
  check(false)
  await play.draw()
  input({type:'key',key:{name:'z'}})
  await runner.advance(time += 20)
  assert.deepEqual(held,['a'])
})

function xboxModel(page) {
  const model = {...page.model}
  model.shortcuts ??= menuShortcuts(page.screen,model)
  xboxMenu(page,model)
  return model
}

const render = (model, columns=64) => layout(model,{columns,rows:20}).plain.join('\n')

test('Home B highlights Quit even in a chord and only a fresh A activates it', () => {
  const page = homeMenu({damaged:true},homeShortcuts)
  const {sample,focus} = focusedPad('menu')
  const pad = held => page.handle(sample(held)[0])
  assert.equal(pad(['south','east']).kind,'paint')
  assert.equal(page.model.items[page.model.selected].id,'quit')
  assert.match(render(xboxModel(page),20),/A Quit/)
  assert.doesNotMatch(render(xboxModel(page)),/B Quit|Key |D-pad\/LS/)
  assert.equal(pad(['south']),undefined)
  pad([])
  assert.equal(pad(['east']).kind,'paint')
  assert.equal(pad(['east','south']),undefined)
  pad([])
  assert.equal(pad(['south']).kind,'quit')
  for (const name of ['escape','q']) assert.equal(page.handle(focus.route({type:'key',key:{name}},0)).kind,'quit')
})

test('the displayed selection and Back work on keyboard and Xbox in Library and Pause', async () => {
  for (const xbox of [false,true]) {
    const {focus,sample} = focusedPad('menu')
    const send = (page,name,button) => {
      const command = xbox ? sample([button])[0] : focus.route({type:'key',key:{name}},0)
      if (xbox) sample([])
      else focus.route({type:'key',key:{name,eventType:'release'}},1)
      return page.handle(command)
    }
    const view = page => render(xbox ? xboxModel(page) : page.model,32)
    const game = {system:'gba',digest:'a'.repeat(64)}
    const library = libraryV2({system:'gba',query:()=>({rows:[{game,key:'lake',label:'Lake'}],
      index:0,sort:'last-played',scroll:0}),read:()=>({action:'Resume',ref:{id:1},frame:{capturedAt:1}})})
    await library.ready
    assert.match(view(library),xbox ? /A Resume.*B Back/ : /Enter Resume.*Esc Back/)
    assert.match(render(xboxModel(library)),/A Resume · → Saves · X Actions · Y Search · B Back/)
    assert.doesNotMatch(render(xboxModel(library)),/Key |D-pad\/LS|Add game|Sort/)
    assert.equal((await send(library,'right','right')).kind,'paint')
    assert.match(view(library),xbox ? /B Close/ : /Esc Close/)
    await send(library,'escape','east')
    assert.equal((await send(library,'return','south')).kind,'play')
    library.close()
    focus.replace({owner:'play',paused:true})
    focus.presented(focus.beginPaint())
    const pause = candidatePauseMenu({title:'Lake',focus})
    assert.match(view(pause),xbox ? /A Select.*B Resume/ : /Esc[\s\S]*Enter Select/)
    if (xbox) assert.doesNotMatch(view(pause), /Esc|Ctrl\+D|Enter|home +H|Key /)
    send(pause,'down','down')
    assert.equal(send(pause,'return','south').kind,'return-home')
    const back = xbox ? sample(['east'])[0] : focus.route({type:'key',key:{name:'escape'}},2)
    assert.deepEqual(back,{type:'event',data:{type:'back'}})
  }
})

test('a failed library view save offers only Retry and Leave anyway on both devices', async () => {
  const rows = ['Lake','Hill'].map(key => ({key,label:key}))
  let attempts = 0
  const page = libraryV2({system:'gba',query:()=>({rows,index:0,sort:'last-played',scroll:0}),
    read:()=>({action:'Play'}), rememberView() { attempts++; throw Error('Unavailable') }})
  const press = name => page.handle({type:'ui',key:{name}})
  await press('down')
  await page.ready
  await press('return')
  assert.match(render(page.model),/Enter Retry · Esc Leave anyway/)
  assert.match(render(xboxModel(page)),/A Retry · B Leave anyway/)
  for (const key of ['a','s','/','up','right']) assert.equal(await press(key),undefined)
  assert.equal(page.selected,'Hill')
  const {sample} = focusedPad('menu')
  await page.handle(sample(['south'])[0])
  assert.equal(attempts,2)
  sample([])
  assert.equal((await page.handle(sample(['east'])[0])).kind,'console')
  page.close()
})

test('a narrow picker only offers live inputs and A previews the highlighted file', async () => {
  const browser = {start:async()=>({kind:'listing',directory:'/',entries:[{name:'Lake.gba'}]}),close(){}}
  const page = directoryPicker({browser,extensions:['.gba'],resolve:join,display:x=>x,review:({path}) => ({path})})
  await page.ready
  const {sample} = focusedPad('field')
  const view = render(xboxModel(page),24)
  assert.match(view,/X Actions[\s\S]*A Preview · B Back/)
  assert.doesNotMatch(view,/Key |D-pad\/LS|Places|Paste|Enter|Esc|Review folder/)
  assert.doesNotMatch(render(page.model),/P Places/)
  assert.deepEqual(await page.handle(sample(['south'])[0]),{path:'/Lake.gba'})
  page.close()
})

test('Xbox prompts preserve recovery safeguards and contextual actions', () => {
  const setup = xboxModel({screen:'setup',model:{items:[{label:'Save folder'}]}})
  assert.match(render(setup), /↑ ↓ Details.*A Retry checks.*B Back/)
  const page = recoveryMenu({report:{actions:['retry','confirm-exit'],explanation:'Save failed'},live:{}})
  const view = render(xboxModel(page),28)
  assert.match(view,/A Retry/)
  assert.doesNotMatch(view,/B Back|B Cancel|Esc|Key /)
  assert.equal(page.handle(focusedPad('recovery').sample(['east'])[0]),undefined)
  page.handle({type:'ui',key:{name:'down'}})
  assert.match(render(xboxModel(page),28),/A Review/)
  assert.doesNotMatch(layout(xboxModel(page),{columns:17,rows:6}).plain.join(' '),/Esc|B Back/)
  const confirm = xboxModel({screen:'import', model:{mode:'confirm-game', title:'Lake', description:'Keep a copy.',
    items:[{label:'Add game'}], footer:[menuAction('select','Add game'),menuAction('back','Back')]}})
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
    assert.equal(model.items.find(item => item.id === 'mute').action, undefined)
    const page = list.handle({type:'ui',key:{name:'return'}})
    list.handle({type:'ui',key:{name:'down'}})
    const capture = list.handle({type:'ui',key:{name:'return'}})
    assert.match(render(xboxModel(capture)), /B Cancel/)
    assert.equal(capture.handle({type:'cancel'}).kind, 'controls')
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
    const play = playScreen({settings:report, info:{speeds}, first:{status:{reasons:['wake']},audio:{failed:true}},
      pane:{source:'kitty'}, now:() => 0, videoFor:() => ({})})
    const {label, shortLabel} = play.picture(true)
    for (const line of [label, shortLabel]) {
      assert.match(line, /Press A to resume.*LS click Pause/)
      assert.equal(line.includes('RT 4×'), speeds.includes(4))
    }
    assert.match(label, /Menu Start.*View Select/)
    assert.match(label,/Audio off · Pause to retry/)
    assert.equal(play.picture(true).retryKey,null)
    assert.match(play.picture(false).label, /Press a key to resume.*Esc Pause/)
  }
})

test('Xbox Actions preserves the chosen library row through Remove and Locate', async () => {
  const {sample} = focusedPad('menu')
  const rows = ['Hill','Lake'].map(key => ({key,label:key}))
  const page = libraryV2({system:'gba',query:()=>({rows,index:1,sort:'last-played',scroll:0}),
    read:()=>({action:'Locate'}),remove:assert.fail,locate:entry=>({kind:'locate',entry})})
  await page.ready
  const press = button => {
    const [command] = sample([button])
    if (button === 'west') assert.equal(command.type,'actions')
    sample([])
    return page.handle(command)
  }
  await press('west')
  assert.deepEqual(page.model.items.map(item=>item.label),['Add game','Saves','Sort','Search','Locate','Remove'])
  await press('up')
  await press('south')
  assert.equal(page.model.items[page.model.selected].id,'cancel')
  await press('east')
  assert.equal(page.selected,'Lake')
  await press('west')
  await press('up')
  await press('up')
  assert.deepEqual(await press('south'),{kind:'locate',entry:rows[1]})
  page.close()
})

test('Settings Actions resets only the selected value and preview resets wait for Apply', async () => {
  const report = resolveSettings()
  report.choices = {user:{values:report.actual},game:{values:report.actual}}
  report.errors = []
  const edits = []
  const open = selected => settingsMenu({playing:true,selected,previewFor:r=>r,project:()=>report,
    access:command=>{ if (command.op==='edit') edits.push(command); return report }})
  const key = name => ({type:'ui',key:{name}})
  const x = () => focusedPad('menu').sample(['west'])[0]
  const page = await open('volume')
  assert.match(render(xboxModel(page)),/X Actions/)
  assert.equal(page.handle(x()).handle({type:'cancel'}),page)
  assert.equal((await open('scope')).handle(x()),undefined)
  for (const id of ['appearance','menuSize']) {
    const picker = (await open(id)).handle(key('return'))
    picker.handle(key('down'))
    const preview = picker.handle(x()).handle(key('return'))
    assert.match(preview.model.items[preview.model.selected].label,/default/)
  }
  assert.deepEqual(edits,[])
  await page.handle(key('tab')).handle(key('return'))
  await page.drain()
  assert.deepEqual(edits,[{op:'edit',scope:'game',field:'volume'}])
})

test('Pause retries only failed outputs without sending gameplay keys or changing preferences', async () => {
  const settings = resolveSettings()
  const status = {reasons:['menu'],paused:true,speed:1}
  const input = []
  const play = playScreen({settings,info:{system:'gba'},snapshots:true,pauseMenu:candidatePauseMenu,
    first:{status,audio:{failed:true},picture:{protocol:'blocks',reason:'Upload failed'}},
    pane:{source:'kitty'},frames:{id:n=>n},controls:{picture:()=>({sequence:1}),
      input(type){ input.push(type); return {status,sequence:2,audio:{failed:false}} }}})
  const page = await play.pause()
  const key = name => page.handle({type:'ui',key:{name}})
  key('up')
  assert.equal(key('return').kind,'retry-video')
  key('up')
  assert.equal(key('return').kind,'retry-audio')
  assert.ok(!(await play.retryAudio()).model.items.some(row=>row.id==='retry-audio'))
  await play.retryAudio()
  assert.deepEqual(input,['retry-audio'])
  assert.ok(!(await play.retryVideo()).model.items.some(row=>row.id.startsWith('retry-')))
  assert.equal(play.settings,settings)
})

test('Y filters the library on Done and a separate A opens the result', async t => {
  let selected
  const rows = ['Hill','Lake'].map(key=>({key,label:key}))
  const page = libraryV2({system:'gba',query:({search=''})=>({
    rows:rows.filter(r=>r.key.includes(search)),index:0,sort:'last-played',scroll:0}),
    read:()=>({action:'Locate'}),rememberView(){},locate:row=>{ selected=row.key; return {kind:'paint'} }})
  const {input,sample,screens} = await menuSession(t,()=>page)
  input({type:'focus',focused:true})
  sample([])
  const press = async button => { sample([button]); sample([]); await nextTurn(); return screens.at(-1) }
  const editor = await press('north')
  assert.equal(editor.mode,'editor')
  const draw = (columns,rows) => menuPage({...editor,menuSize:'large'},{columns,rows,protocol:'kitty'})
  const compact = draw(24,10)
  assert.ok(compact.accepts)
  const text = compact.plain.join(' ')
  assert.match(text,/\[a\].*ABC.*Space.*Delete.*Done.*Clear.*Cancel.*A Select · B Cancel/)
  assert.doesNotMatch(text,/Hill|Lake/)
  assert.ok(!draw(23,10).accepts)
  assert.doesNotMatch(draw(23,10).plain.join(' '),/Esc|Cancel/)
  assert.equal((await press('south')).field.before,'a')
  await press('up')
  const result = await press('south')
  assert.deepEqual(result.items.map(item=>item.label),['Lake'])
  assert.match(render(result),/Y Edit/)
  await press('north')
  await press('south')
  assert.deepEqual((await press('east')).field,{before:'a',after:''})
  assert.equal(selected,undefined)
  await press('south')
  assert.equal(selected,'Lake')
})

test('Home Y carries both cursor halves and pending typing across an asynchronous catalog read', async t => {
  const ready = Promise.withResolvers()
  const home = homeMenu({},homeShortcuts)
  const {input,sample,screens} = await menuSession(t,request=>request.kind==='home' ? home : ready.promise,
    {library:({search})=>libraryV2({system:'gba',search,
      query:()=>({rows:[],index:0,sort:'last-played',scroll:0})})})
  input({type:'focus',focused:true})
  sample([])
  const press = async button => { sample([button]); sample([]); await nextTurn() }
  await press('north')
  await press('east')
  assert.equal(screens.at(-1).mode,'home')
  await press('north')
  await press('south')
  input({type:'paste',text:'bc'})
  input({type:'key',key:{name:'left'}})
  await nextTurn()
  assert.match(render(screens.at(-1)),/Enter Done · Esc Cancel/)
  await press('up')
  await press('south')
  input({type:'key',key:{name:'x'}})
  ready.resolve({screen:'library',system:'gba'})
  await nextTurn()
  assert.deepEqual(screens.at(-1).field,{before:'abx',after:'c'})
})

test('controller text cancels a path, edits a slot and filters Pause without submitting', async () => {
  const y = {type:'search'}
  const pad = (editor,action) => editor.handle({type:'grid',action})
  const enter = {type:'ui',key:{name:'return'}}
  const path = pathField({title:'Backup',initial:'abc',parse:assert.fail,submit:assert.fail,cancel:assert.fail})
  await path.handle({type:'ui',key:{name:'left'}})
  const edit = await path.handle(y)
  pad(edit,'select')
  pad(edit,'up')
  pad(edit,'left')
  assert.equal(pad(edit,'select').kind,'end-edit')
  assert.deepEqual(path.model.field,{before:'ab',after:'c'})

  const slots = [1,2,3,4].map(number=>({number,ref:null}))
  const writes = []
  const list = await candidateSlotsMenu({support:{enabled:true},slots(command) {
    if (command.action!=='read') { writes.push(command); return {status:'committed'} }
    return {status:'ready',revision:1,stamp:'stamp',slots}
  }},{manual:true})
  const name = list.handle(enter)
  const editor = name.handle(y)
  for (const key of ['up','up','select','down','down','select']) pad(editor,key)
  assert.equal(editor.model.field.before,'A')
  editor.handle({type:'paste',text:'bc'})
  editor.handle({type:'ui',key:{name:'d'}})
  assert.equal(editor.handle(enter).kind,'end-edit')
  assert.deepEqual(writes,[])
  await name.handle(enter)
  assert.equal(writes[0].name,'Abcd')
  const pause = candidatePauseMenu({focus:inputFocus({paused:true})})
  assert.match(render(xboxModel(pause)),/Y Search/)
  const search = pause.handle(y)
  search.handle({type:'paste',text:'resume'})
  assert.equal(search.handle(enter).kind,'end-edit')
  assert.equal(pause.owner,'field')
  assert.deepEqual(pause.model.items.map(item=>item.id),['resume'])
  assert.equal(pause.handle(enter).kind,'resume')
})
