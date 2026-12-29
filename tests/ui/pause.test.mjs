import test from 'node:test'
import assert from 'node:assert/strict'
import {parseKeypress} from '@opentui/core'
import {bindings} from '../../src/ui/controls/bindings.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {layout, menuPage, palette} from '../../src/ui/layouts/layout.mjs'
import {homeArt, homeLine, menuArt, menuLine} from '../../src/ui/home-art.mjs'
import {homeMenu, homeShortcuts} from '../../src/ui/screens/home.mjs'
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
    width:1, height:1, aspect:4/3, frame:Uint8Array.of(n,0,0,255), capturedAt:now-10000*n}))
  const slots = [1,2,3,4].map(number => number%2 ? {...autosaves[0],number,locked:number===1}
    : {number,ref:null,locked:false})
  const play = {support:{enabled:true},slots({action}) {
    assert.equal(action,'read')
    return {status:'ready',stamp:'receipt',revision:3,slots,autosaves}
  }}
  let page = await candidateSlotsMenu(play)
  assert.match(compactMenu(page),/Saves .*\[Autosaves 5\/5\] Manual slots 2\/4.*10 sec ago Latest.*50 sec ago/)
  assert.equal(page.handle({type:'ui',key:{name:'right'},repeated:true}),undefined)
  page = press(page,'left')
  assert.equal(page.model.items[0].id,1)
  page = press(page,'right')
  assert.equal(page.model.items[0].id,'autosave:1')
  press(page,'up')
  assert.equal(page.model.selected,4)
  press(page,'down')
  assert.equal(page.model.selected,0)
  press(page,'end')
  const draw = (page,columns,rows) => {
    const {screen,model} = page
    return layout({...model,shortcuts:menuShortcuts(screen,model)},{columns,rows,protocol:'kitty'})
  }
  assert.ok(draw(page,120,32).art.frame)
  assert.equal(page.model.aside.frame.pixels[0],0xff000005)
  assert.equal(page.model.aside.frame.aspect,4/3)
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
  assert.equal(page.model.aside.frame.aspect,4/3)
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

test('Pause entrance beats reveal header, primary actions and full screen at fixed positions', () => {
  const warning = 'Audio off · Retry with M.'
  const page = candidatePauseMenu({title:'Harbor', activeMs:3723000, warning})
  const fullModel = page.model

  for (const [label, render, size] of [
    ['text 64x20', layout, compact],
    ['large Kitty 200x56', menuPage, {columns:200, rows:56, protocol:'kitty'}]
  ]) {
    const full = render(fullModel, size)
    const beat0 = render({...fullModel, pauseBeat:0}, size)
    const beat1 = render({...fullModel, pauseBeat:1}, size)
    const beatUndef = render({...fullModel, pauseBeat:undefined}, size)

    assert.deepEqual(beatUndef.plain, full.plain, label)
    assert.equal(beat0.accepts, true, label)
    assert.equal(beat1.accepts, true, label)
    assert.equal(beat0.first, full.first, label)
    assert.equal(beat1.first, full.first, label)
    assert.equal(beat0.selectedRow, full.selectedRow, label)
    assert.equal(beat1.selectedRow, full.selectedRow, label)

    const text0 = beat0.plain.join('\n')
    const text1 = beat1.plain.join('\n')
    assert.match(text0, /Ⅱ Paused/)
    assert.match(text0, /Harbor/)
    assert.match(text0, /Audio off/)
    assert.match(text0, /▸ Resume/)
    assert.doesNotMatch(text0, /Save & return home|Save & detach|Saves|Restart|Settings|\/ Search/)

    assert.match(text1, /▸ Resume/)
    assert.match(text1, /Save & return home/)
    assert.match(text1, /Save & detach/)
    assert.doesNotMatch(text1, /Saves|Restart|Settings|\/ Search/)

    for (let row = 0; row < full.plain.length; row++) {
      if (beat0.plain[row]) assert.equal(beat0.plain[row], full.plain[row], `${label} beat0 row ${row}`)
      if (beat1.plain[row]) assert.equal(beat1.plain[row], full.plain[row], `${label} beat1 row ${row}`)
    }

    if (full.labels) {
      assert.ok(beat0.labels.length < beat1.labels.length && beat1.labels.length < full.labels.length)
      for (const item of beat0.labels) {
        const match = full.labels.find(entry => entry.top === item.top && entry.left === item.left)
        assert.deepEqual(item, match, `${label} beat0 label`)
        assert.ok(menuLine(item.runs, palette))
      }
      for (const item of beat1.labels) {
        const match = full.labels.find(entry => entry.top === item.top && entry.left === item.left)
        assert.deepEqual(item, match, `${label} beat1 label`)
        assert.ok(menuLine(item.runs, palette))
      }
    }
  }

  // Hidden actions stay non-actionable visually even if selected points past the visible beat.
  const hiddenFocus = layout({...fullModel, pauseBeat:0, selected:2}, compact)
  assert.doesNotMatch(hiddenFocus.plain.join('\n'), /Save & detach|Ctrl\+D/)
  assert.equal(hiddenFocus.selectedRow, undefined)

  // Search feedback stays immediate even if pauseBeat is still active.
  const searching = layout({...fullModel, pauseBeat:0, field:{before:'s', after:''}}, compact)
  assert.match(searching.plain.join('\n'), /s\|/)
  assert.match(searching.plain.join('\n'), /Settings/)
})

test('Pause caret nudge shifts only the caret while preserving pill geometry and Kitty menu art', () => {
  const page = candidatePauseMenu({title:'Harbor', activeMs:60000})
  for (const selected of [0, 3]) {
    const baseModel = {...page.model, selected}
    const rest = layout(baseModel, compact)
    const nudged = layout({...baseModel, nudge:true}, compact)
    assert.equal(nudged.selectedRow, rest.selectedRow)
    assert.equal(nudged.plain[nudged.selectedRow].length, rest.plain[rest.selectedRow].length)
    assert.equal(rest.plain[rest.selectedRow].indexOf('▸'), rest.left + 1)
    assert.equal(nudged.plain[nudged.selectedRow].indexOf('▸'), rest.left + 2)
    const label = baseModel.items[selected].label
    assert.equal(nudged.plain[nudged.selectedRow].indexOf(label), rest.plain[rest.selectedRow].indexOf(label))
    if (baseModel.items[selected].action) {
      const action = baseModel.items[selected].action
      assert.equal(nudged.plain[nudged.selectedRow].lastIndexOf(action), rest.plain[rest.selectedRow].lastIndexOf(action))
    }

    const kitty = {columns:200, rows:56, protocol:'kitty'}
    const restKitty = menuPage(baseModel, kitty)
    const nudgedKitty = menuPage({...baseModel, nudge:true}, kitty)
    const restLabel = restKitty.labels.find(entry => entry.top === restKitty.selectedRow)
    const nudgedLabel = nudgedKitty.labels.find(entry => entry.top === nudgedKitty.selectedRow)
    assert.equal(nudgedLabel.left, restLabel.left)
    assert.equal(nudgedLabel.top, restLabel.top)
    assert.equal(nudgedLabel.width, restLabel.width)
    assert.equal(nudgedLabel.height, restLabel.height)
    const restImg = menuLine(restLabel.runs, palette)
    const nudgedImg = menuLine(nudgedLabel.runs, palette)
    assert.equal(nudgedImg.width, restImg.width)
    assert.equal(nudgedImg.height, restImg.height)
    assert.notDeepEqual(nudgedImg.pixels, restImg.pixels)
  }
})

test('Home tagline cursor blink and caret nudge preserve layout positions across Kitty and text', () => {
  const home = homeMenu({art:true}, homeShortcuts)
  const kitty = {columns:200, rows:56, protocol:'kitty'}

  const restKitty = layout(home.model, kitty)
  const cursorOff = layout({...home.model, cursorHidden:true}, kitty)
  assert.equal(restKitty.art.banner.image, 'banner')
  assert.equal(cursorOff.art.banner.image, 'bannerNoCursor')
  assert.equal(cursorOff.art.banner.x, restKitty.art.banner.x)
  assert.equal(cursorOff.art.banner.y, restKitty.art.banner.y)
  assert.equal(cursorOff.art.banner.width, restKitty.art.banner.width)
  assert.equal(cursorOff.art.banner.height, restKitty.art.banner.height)
  assert.deepEqual(cursorOff.plain, restKitty.plain)

  // Default Riptide and themed banners differ only in the tagline cursor pixels.
  for (const activePalette of [palette, layout({...home.model, theme:'pocket'}, kitty).palette]) {
    const on = menuArt('banner', activePalette)
    const off = menuArt('bannerNoCursor', activePalette)
    assert.equal(off.width, on.width)
    assert.equal(off.height, on.height)
    assert.notEqual(off.id, on.id)
    const baseInk = 0xff000000 + Number.parseInt(activePalette.base.slice(1), 16)
    const diffs = []
    for (let i = 0; i < on.pixels.length; i++) {
      if (on.pixels[i] !== off.pixels[i]) {
        assert.equal(off.pixels[i], baseInk)
        diffs.push(Math.floor(i / on.width))
      }
    }
    assert.ok(diffs.length >= 4 && new Set(diffs).size === 1)
  }
  assert.equal(homeArt.bannerNoCursor.width, homeArt.banner.width)
  assert.equal(homeArt.bannerNoCursor.height, homeArt.banner.height)

  // Large Kitty Home caret nudge keeps pill bounds and label columns identical.
  const nudgedKitty = layout({...home.model, nudge:true}, kitty)
  assert.equal(nudgedKitty.selectedRow, restKitty.selectedRow)
  assert.equal(nudgedKitty.plain[nudgedKitty.selectedRow].indexOf('▸'), restKitty.left + 2)
  assert.equal(
    nudgedKitty.plain[nudgedKitty.selectedRow].indexOf('Select console'),
    restKitty.plain[restKitty.selectedRow].indexOf('Select console')
  )
  const box = restKitty.lettering[0]
  const size = {width:box.width * 8, height:box.height * 16}
  const restRowImg = homeLine(restKitty.lines[box.row], size, false)
  const nudgedRowImg = homeLine(nudgedKitty.lines[box.row], size, false)
  assert.equal(nudgedRowImg.width, restRowImg.width)
  assert.equal(nudgedRowImg.height, restRowImg.height)
  assert.notEqual(nudgedRowImg.id, restRowImg.id)
  const pillCaretMinX = img => {
    let pillLeft = img.width, pillRight = 0, pillTop = img.height, pillBottom = 0
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        if (img.pixels[y * img.width + x] === 0xff47dfff) {
          if (x < pillLeft) pillLeft = x
          if (x > pillRight) pillRight = x
          if (y < pillTop) pillTop = y
          if (y > pillBottom) pillBottom = y
        }
      }
    }
    let min = pillRight
    for (let y = pillTop; y <= pillBottom; y++) {
      for (let x = pillLeft; x <= pillRight; x++) {
        if (img.pixels[y * img.width + x] === 0xff001c34 && x < min) min = x
      }
    }
    return min
  }
  assert.ok(pillCaretMinX(nudgedRowImg) > pillCaretMinX(restRowImg), 'expected caret pixels to move right during nudge')

  // Compact text Home caret nudge keeps label position fixed without clipping.
  const restText = layout(home.model, {columns:80, rows:24})
  const nudgedText = layout({...home.model, nudge:true}, {columns:80, rows:24})
  assert.equal(restText.plain[restText.selectedRow].indexOf('▸'), restText.left)
  assert.equal(nudgedText.plain[nudgedText.selectedRow].indexOf('▸'), restText.left + 1)
  assert.equal(
    nudgedText.plain[nudgedText.selectedRow].indexOf('Select console'),
    restText.plain[restText.selectedRow].indexOf('Select console')
  )
})
