import test from 'node:test'
import assert from 'node:assert/strict'
import {parseKeypress} from '@opentui/core'
import {bindings} from '../../src/ui/controls/bindings.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {layout} from '../../src/ui/layouts/layout.mjs'
import {menuShortcuts} from '../../src/ui/menu.mjs'
import {candidatePauseMenu, pauseMenu} from '../../src/ui/screens/pause.mjs'
import {candidateSlotsMenu, libraryPositionMenu} from '../../src/ui/screens/slots.mjs'

const compact = {columns:64, rows:20}
const keys = bindings({actual:{bindings:{statusRow:'h', detach:'ctrl+d'}}})
const key = raw => parseKeypress(raw, {useKittyKeyboard:true})

function paused(snapshots = true) {
  const focus = inputFocus({source:'kitty', resolve:keys.resolve, emergencyDetach:snapshots})
  const page = candidatePauseMenu({focus, snapshots})
  focus.show(page.owner)
  function paint(screen = page, size = compact) {
    const result = layout(screen.model, size)
    const visible = focus.presented(focus.beginPaint(), result.accepts)
    screen.painted({...result, visible})
    return result
  }
  function tap(key) {
    const command = focus.route({type:'key', key}, 0)
    focus.route({type:'key', key:{...key, eventType:'release'}}, 0)
    return command
  }
  const press = raw => page.handle(tap(key(raw)))
  function choose(text) {
    press('/')
    paint()
    page.handle(focus.route({type:'paste', text}, 0))
    paint()
    return press('\r')
  }
  paint()
  return {focus, page, paint, tap, press, choose}
}

test('candidate Pause aligns three subdued badges without changing installed Pause', () => {
  const {page, paint, press} = paused()
  assert.deepEqual(page.model.items, [
    {id:'resume', label:'Resume', action:'Esc'},
    {id:'return-home', label:'Save & return home', action:'H'},
    {id:'detach', label:'Save & detach', action:'Ctrl+D'},
    {id:'slots', label:'Saves'},
    {id:'restart', label:'Restart…'},
    {id:'settings', label:'Settings'}
  ])
  const screen = paint()
  const ends = ['Esc', 'H', 'Ctrl+D'].map((badge, i) => {
    const row = screen.first + i * screen.stride
    const run = screen.lines[row].at(-1)
    assert.equal(run.text.trim(), badge)
    assert.equal(run.tone, i ? 'quiet' : 'pillAction')
    return screen.plain[row].trimEnd().length
  })
  assert.equal(new Set(ends).size, 1)
  assert.equal(press('\r').kind, 'resume')
  const installed = pauseMenu({})
  assert.deepEqual(installed.model.items.map(item => item.id), ['resume','return-home','detach','slots','settings'])
  assert.ok(installed.model.items.every(item => !item.action))
  for (const raw of ['h', '\x04', '\x1b[100;9u']) assert.equal(installed.handle({type:'ui', key:key(raw)}), undefined)
  assert.deepEqual(pauseMenu({snapshots:false}).model.items.map(item => item.id), ['resume','return-home-unsaved','leave'])
})

for (const size of [{columns:32, rows:12}, compact, {columns:80, rows:24}, {columns:209, rows:56}]) {
  test('Pause centers the title, actions and footer without rendering the frozen frame at ' +
    size.columns + ' × ' + size.rows, () => {
    const frame = {id:17}
    const page = candidatePauseMenu({frame, title:'Harbor', activeMs:3723000})
    for (const [index, item] of page.model.items.entries()) {
      const model = page.model
      const screen = layout(model, {...size, protocol:'kitty'})
      const lines = screen.plain.filter(Boolean)
      assert.equal(model.aside.frame, frame)
      assert.equal(screen.art, undefined)
      assert.equal(screen.preview, undefined)
      assert.equal(screen.count, 6)
      assert.equal(lines.length, 9)
      assert.match(lines[0].trim(), /^Ⅱ Paused +01:02:03$/)
      assert.equal(lines[0].length, lines[2].trimEnd().length)
      const header = screen.plain.indexOf(lines[0])
      assert.deepEqual(screen.lines[header].map(run => run.tone), ['detail', 'quiet'])
      assert.equal(screen.lines[header + 1][0].tone, 'title')
      assert.equal(lines[1].trim(), 'Harbor')
      assert.equal(lines.at(-1).trim(), 'Enter Select · / Search')
      assert.equal(screen.plain[screen.selectedRow], lines[index + 2])
      assert.ok(lines[index + 2].trim().startsWith('▸ ' + item.label))
      assert.equal(screen.lines[screen.selectedRow][1].tone, 'pill')
      assert.equal(screen.plain.indexOf(lines[5]) - screen.plain.indexOf(lines[4]), screen.stride + 1)
      assert.ok(Math.abs(header - (size.rows - 1 - screen.plain.indexOf(lines.at(-1)))) <= 1)
      assert.ok(Math.abs(screen.left - (size.columns - lines[index + 2].length)) <= 1)
      page.handle({type:'ui', key:{name:'down'}})
    }
  })
}

test('Pause keeps warnings and checkpoint restrictions visible together and blocks clipped warnings', () => {
  const warning = 'Audio off · Retry with M. Temporary settings in effect until the next launch.'
  const {model} = candidatePauseMenu({warning, snapshots:false})
  const screen = layout(model, compact)
  assert.ok(screen.accepts)
  assert.equal(screen.lines.flat().filter(run => run.tone === 'error').map(run => run.text.trim()).join(' '), warning)
  assert.match(screen.plain.join(' '), /cannot save checkpoints, slots or undo/)
  const small = layout({...model, warning:warning.repeat(20)}, compact)
  assert.equal(small.accepts, false)
  assert.match(small.plain.join(' '), /Enlarge/)
})

test('Pause accepts fresh H, Ctrl+D and forwarded Command+D only on active controls', () => {
  const {page, press, paint, focus} = paused()
  for (const raw of ['d', 'q', '\x1bd', '\x1b[100;3u', '\x1b[47:63;2u', '\x1bOP']) assert.equal(press(raw), undefined)
  assert.equal(page.handle({type:'paste', text:'h\x04\r'}), undefined)
  for (const raw of ['h', '\x04', '\x1b[100;9u', '/'])
    assert.equal(page.handle({type:'ui', key:key(raw), repeated:true}), undefined)
  assert.equal(press('h').kind, 'return-home')
  for (const raw of ['\x04', '\x1b[100;9u', '\x1b[100;33u']) assert.equal(press(raw).kind, 'detach')
  assert.equal(paint(page, {columns:12, rows:5}).accepts, false)
  for (const raw of ['h', '\x04', '\r']) assert.equal(press(raw), undefined)
  assert.equal(focus.status().owner, 'pause')
})

test('Pause search owns edits and paste, then Esc closes one layer at a time', () => {
  const {page, focus, paint, press, tap} = paused()
  press('/')
  paint()
  assert.ok(page.model.items.every(item => !item.action))
  assert.equal(page.model.canDetach, false)
  press('h')
  for (const raw of ['\x04', '\x1b[100;9u']) assert.equal(press(raw), undefined)
  page.handle(focus.route({type:'paste', text:'ome'}, 0))
  assert.equal(page.model.field.before, 'home')
  assert.deepEqual(page.model.items.map(item => item.id), ['return-home'])
  const held = {type:'key', key:key('h')}
  assert.equal(page.handle(focus.route(held, 0)).kind, 'paint')
  assert.equal(page.handle(focus.route(held, 1)).kind, 'paint')
  assert.equal(page.model.field.before, 'homehh')
  assert.match(paint().plain.join(' '), /No matching actions.*Esc Close search/)
  assert.equal(press('\r'), undefined)
  assert.equal(press('\x1b').kind, 'paint')
  assert.equal(page.owner, 'pause')
  paint()
  assert.equal(focus.route(held, 2), undefined)
  assert.equal(page.model.items[1].action, 'H')
  assert.deepEqual(tap(key('\x1b')), {type:'event', data:{type:'back'}})
})

test('Enter selects the filtered action and leaves Resume for the focus controller', () => {
  for (const [text, kind] of [['Start fresh','restart'], ['fresh','restart'], ['Restart','restart'],
    ['slots','slots'], ['Saves','slots'], ['settings','settings'], ['home','return-home'], ['detach','detach'], ['resume','resume']]) {
    const {focus, choose} = paused()
    assert.equal(choose(text).kind, kind)
    if (kind === 'resume') assert.equal(focus.resume().data.type, 'resume')
    assert.equal(focus.status().owner, kind === 'resume' ? 'play' : 'pause')
  }
})

test('Enter on a filtered snapshot-free exit defaults to returning to Pause', async () => {
  for (const text of ['home', 'leave']) {
    const {focus, paint, tap, choose} = paused(false)
    const confirmation = choose(text)
    assert.equal(confirmation.owner, 'confirm')
    focus.show(confirmation.owner)
    paint(confirmation)
    assert.equal((await confirmation.handle(tap(key('\r')))).kind, 'pause')
  }
})

test('without checkpoints both destinations require a visible loss confirmation with Cancel selected', async () => {
  for (const [raw, kind] of [['h','return-home-unsaved'], ['\x04','leave'], ['\x1b[100;9u','leave']]) {
    const {page, focus, paint, tap, press} = paused(false)
    assert.deepEqual(page.model.items.map(item => item.label), ['Resume','Return home','Leave without saving','Settings'])
    assert.match(page.model.description, /cannot save checkpoints/)
    assert.equal(page.model.canDetach, false)
    const confirmation = press(raw)
    assert.equal(confirmation.owner, 'confirm')
    focus.show(confirmation.owner)
    assert.equal(confirmation.handle(tap(key('\r'))), undefined)
    const screen = paint(confirmation)
    assert.match(screen.plain[screen.selectedRow], /Cancel/)
    assert.match(screen.plain.join(' ').replace(/\s+/g, ' '), /Leaving loses this session/)
    confirmation.handle(tap({name:'down'}))
    paint(confirmation)
    assert.equal((await confirmation.handle(tap(key('\r')))).kind, kind)
  }
})

function compactMenu(page) {
  const {model, screen} = page
  const result = layout({...model, shortcuts:menuShortcuts(screen, model)}, compact)
  assert.ok(result.accepts)
  assert.equal(result.count, model.items.length)
  const text = result.plain.join(' ').replace(/\s+/g, ' ')
  assert.doesNotMatch(text, /…|Invalid Date|Enlarge/)
  if (page.owner === 'confirm') {
    assert.match(result.plain[result.selectedRow], /Cancel/)
    assert.match(text, /Enter Cancel · Esc Cancel/)
  }
  return text
}

const press = (page, name) => page.handle({type:'ui', key:{name}})
const escape = page => page.handle({type:'cancel'})
function accept(page) {
  assert.equal(page.owner, 'confirm')
  compactMenu(page)
  press(page, 'end')
  return press(page, 'return')
}

function positions() {
  const prior = {ref:{id:'prior'}, capturedAt:Date.UTC(2026,6,9,15,20)}
  const state = {revision:8, automatic:{id:'now'}, preReset:prior, undo:{...prior, ref:{id:'undo'}},
    slots:[null, {...prior, name:'Pier', locked:true}, null, null]}
  const calls = []
  const back = {kind:'library'}
  const open = target => libraryPositionMenu(state, target, command => {
    calls.push(command)
    return {kind:'done'}
  }, () => back)
  return {state, open, calls, back}
}

test('Library load confirms the numbered slot even when locked and distinguishes the first automatic save', async () => {
  const {state, open, calls, back} = positions()
  state.slots[1].name = 'x'.repeat(128)
  assert.match(compactMenu(open(2)), /Load Slot 2\?.*replaces the previous undo/)
  assert.equal(await escape(open(2)), back)
  state.automatic = null
  assert.equal(open('reset'), back)
  delete state.slots[1].capturedAt
  assert.match(compactMenu(open(2)), /automatic position.*Undo Load stay intact/)
  assert.equal(await press(open(2), 'return'), back)
  assert.deepEqual(calls, [])
  assert.equal((await accept(open(2))).kind, 'done')
  assert.deepEqual(calls, [{action:'load', confirmed:'load', number:2}])
})

test('empty, damaged and incompatible Library slots cannot request a load', () => {
  const {state, open, calls, back} = positions()
  state.slots[2] = {...state.slots[1], damaged:true}
  state.slots[3] = {...state.slots[1], incompatible:true}
  for (const number of [1,3,4]) assert.equal(open(number), back)
  assert.deepEqual(calls, [])
})

test('Library undo and reset backups review both actions and cancel one level at a time', async () => {
  for (const [target, action, move] of [['undo','undo','home'], ['undo','dismiss','end'],
    ['preReset','restore','home'], ['preReset','dismiss-reset','end']]) {
    const {open, calls, back} = positions()
    const page = open(target)
    assert.match(compactMenu(page), /Enter Review · Esc Back/)
    press(page, move)
    const decision = press(page, 'return')
    compactMenu(decision)
    const previous = await escape(decision)
    assert.equal(escape(previous), back)
    assert.deepEqual(calls, [])
    await accept(press(page, 'return'))
    assert.deepEqual(calls, [{action, confirmed:action}])
  }
})

test('Library Start fresh offers only empty destinations and confirms the copy or replacement', async () => {
  const {state, open, calls, back} = positions()
  const page = open('reset')
  assert.match(compactMenu(page), /keeps your in-game saves.*automatic position replaces the backup/)
  assert.deepEqual(page.model.items.map(item => item.id), ['cancel',1,3,4,'replace'])
  assert.equal(press(page, 'return'), back)
  press(page, 'down')
  const previous = await escape(press(page, 'return'))
  assert.equal(escape(previous), back)
  assert.deepEqual(calls, [])
  await accept(press(page, 'return'))
  press(page, 'end')
  await accept(press(page, 'return'))
  state.preReset = null
  await accept(open('reset'))
  assert.deepEqual(calls, [{action:'reset', confirmed:'reset', copyTo:1},
    {action:'reset', confirmed:'reset', replaceBackup:true}, {action:'reset', confirmed:'reset'}])
})

test('full Pause and Library prompts explain how to make room without offering a slot overwrite', async () => {
  for (const locked of [true, false]) {
    const {state, open, calls, back} = positions()
    state.slots = [1,2,3,4].map(number => ({...state.slots[1], number, locked}))
    const play = {support:{enabled:true},
      slots:() => ({...state, status:'ready', stamp:'shown', automatic:{ref:state.automatic}})}
    const list = press(await candidateSlotsMenu(play),'right')
    assert.match(compactMenu(list), locked ? /locked.*Unlock/ : /full.*unlocked slot.*Replace/)
    for (const page of [await candidateSlotsMenu(play, {restart:true}), open('reset')]) {
      assert.match(compactMenu(page), locked ? /locked.*Saves.*unlock/ : /full.*Saves.*Delete/)
      assert.deepEqual(page.model.items.map(item => item.label), ['Cancel','Replace backup only'])
    }
    assert.equal(await escape(open('reset')), back)
    assert.deepEqual(calls, [])
    await accept(open('reset'))
    assert.deepEqual(calls, [{action:'reset', confirmed:'reset', replaceBackup:true}])
  }
})

test('Saves shows the selected capture, counted tabs and safe actions through compact resizes', async t => {
  const now = Date.UTC(2026,11,28,14,20)
  t.mock.method(Date,'now',()=>now)
  const autosaves = [1,2,3,4,5].map(n => ({number:'autosave:'+n, ref:{hash:'image'+n},
    width:1, height:1, frame:Uint8Array.of(n,0,0,255), capturedAt:now-10000*n}))
  const slots = [1,2,3,4].map(number => number%2 ? {...autosaves[0],number,locked:number===1}
    : {number,ref:null,locked:false})
  const play = {support:{enabled:true},slots({action}) {
    assert.equal(action,'read')
    return {status:'ready',stamp:'receipt',revision:3,slots,autosaves}
  }}
  let page = await candidateSlotsMenu(play)
  assert.match(compactMenu(page),/Saves .*\[Autosaves 5\/5\] Manual slots 2\/4.*10 sec ago Latest.*50 sec ago/)
  assert.equal(page.handle({type:'ui',key:{name:'right'},repeated:true}),undefined)
  press(page,'end')
  const draw = (page,columns,rows) => {
    const {screen,model} = page
    return layout({...model,shortcuts:menuShortcuts(screen,model)},{columns,rows,protocol:'kitty'})
  }
  assert.ok(draw(page,120,32).art.frame)
  assert.equal(page.model.aside.frame.pixels[0],0xff000005)
  assert.equal(page.model.subtitle,new Date(now-50000).toLocaleString())
  for (const columns of [40,32]) {
    const pane = draw(page,columns,12)
    assert.ok(pane.accepts)
    assert.match(pane.plain[pane.selectedRow],/50 sec ago/)
    assert.match(pane.plain.join(' '),/←→ Tab · Enter Open · Esc Back/)
  }
  const actions = press(page,'return')
  const confirm = press(actions,'return')
  assert.equal(confirm.model.aside.frame.id,'image5')
  assert.match(compactMenu(confirm),/Load autosave\?.*Undo Load.*Cancel/)
  assert.equal(draw(confirm,40,12).accepts,true)
  assert.equal(draw(confirm,20,8).accepts,false)
  assert.equal((await escape(confirm)).model.selected,4)
  press(actions,'down')
  const copy = press(actions,'return')
  assert.deepEqual(copy.model.items.map(row=>row.id),[2,4,'cancel'])
  assert.equal(escape(copy).model.title,'Autosave')
  page = press(page,'right')
  assert.match(compactMenu(page),/Autosaves 5\/5 \[Manual slots 2\/4\].*Slot 1 Locked.*Slot 2 Empty/)
  press(page,'down')
  assert.equal(page.model.aside,undefined)
  assert.equal(press(page,'return').screen,'slot-name')
  assert.equal(escape(press(page,'left')).kind,'pause')
  for (const slot of slots) slot.ref ??= {hash:'occupied'+slot.number}
  assert.deepEqual(press(await candidateSlotsMenu(play),'return').model.items.map(row=>row.id),['load','cancel'])
  autosaves[0] = {number:'autosave:1',ref:autosaves[0].ref,damaged:true}
  page = await candidateSlotsMenu(play)
  assert.equal(page.model.aside,undefined)
  assert.match((await press(page,'return')).model.warning,/Could not verify this autosave/)
  autosaves.length = 0
  page = await candidateSlotsMenu(play)
  assert.match(compactMenu(page),/Every 10 seconds.*Autosaves 0\/5.*No autosaves yet/)
  assert.equal(press(page,'return'),undefined)
  assert.equal(press(page,'left').model.items[0].id,1)
})
