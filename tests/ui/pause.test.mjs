import test from 'node:test'
import assert from 'node:assert/strict'
import {parseKeypress} from '@opentui/core'
import {bindings} from '../../src/ui/controls/bindings.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {layout} from '../../src/ui/layouts/layout.mjs'
import {candidatePauseMenu, pauseMenu} from '../../src/ui/screens/pause.mjs'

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

test('candidate Pause adds Start fresh and aligns three subdued badges without changing installed Pause', () => {
  const {page, paint, press} = paused()
  assert.deepEqual(page.model.items, [
    {id:'resume', label:'Resume', action:'Esc'},
    {id:'return-home', label:'Save & return home', action:'H'},
    {id:'detach', label:'Save & detach', action:'Ctrl+D'},
    {id:'slots', label:'Save slots'},
    {id:'restart', label:'Restart / Start fresh'},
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
  assert.equal(press('\r'), undefined)
  assert.equal(press('\x1b').kind, 'paint')
  assert.equal(page.owner, 'pause')
  paint()
  assert.equal(focus.route(held, 2), undefined)
  assert.equal(page.model.items[1].action, 'H')
  assert.deepEqual(tap(key('\x1b')), {type:'event', data:{type:'back'}})
})

test('Enter selects the filtered action and leaves Resume for the focus controller', () => {
  for (const [text, kind] of [['fresh','restart'], ['slots','slots'], ['settings','settings'],
    ['home','return-home'], ['detach','detach'], ['resume','resume']]) {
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
