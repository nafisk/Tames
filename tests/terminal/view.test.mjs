import test from 'node:test'
import assert from 'node:assert/strict'
import {closeSync,openSync,readFileSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {storageFixture} from '../fixtures/storage.mjs'
import {terminalEnvironment} from '../fixtures/presentation.mjs'
import {openView} from '../../src/app/view-channel.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {textField} from '../../src/ui/field.mjs'
import {rgbToHex} from '@opentui/core'
import {createTestRenderer} from '@opentui/core/testing'
import {illustrations} from '../../src/terminal/view/illustrations.mjs'
import {layout} from '../../src/ui/layouts/layout.mjs'
import {themePalette} from '../../src/contracts/themes.mjs'
import {screenRows} from '../../src/terminal/view/view.mjs'
import {paintScreen} from '../../src/ui/screen.mjs'
import {consoleDrawings} from '../../src/ui/console-art.mjs'
import {menuShortcuts} from '../../src/ui/menu.mjs'
import {consoleMenu} from '../../src/ui/screens/console.mjs'

test('picker drops superseded paints without clearing the screen or restarting the view',async t => {
  const path = join(storageFixture(t).root,'picker')
  const fd = openSync(path,'w')
  const view = await openView({fd}).finally(() => closeSync(fd))
  t.after(() => view.disconnect())
  const {pid} = view
  const focus = inputFocus({owner:'menu',resolve:()=>undefined})
  const ids = ['gba','gbc','gb',...Object.keys(consoleDrawings)]
  const page = consoleMenu({profiles:new Map(ids.map(id => [id,{
    label:id === 'wii' ? 'Wii' : id,status:id === 'gba' ? 'ready' : 'planned',count:0
  }]))})
  const pending = Promise.withResolvers()
  const sent = []
  const output = {async request(type,data) {
    sent.push(data.model.selected)
    if (sent.length === 2) await pending.promise
    return view.request(type,data)
  }}
  async function draw() {
    const result = await paintScreen(output,focus,{...page.model,color:false})
    page.painted(result)
    return result
  }
  assert.equal((await draw()).visible,true)
  const start = statSync(path).size
  const burst = Array.from({length:16},(_,i) => {
    assert.equal(page.handle({type:'ui',key:{name:'down'},repeated:i>0}).kind,'paint')
    return draw()
  })
  assert.deepEqual(sent,[0,1])
  assert.equal(focus.route({type:'key',key:{name:'return'}},1),undefined)
  pending.resolve()
  const replies = await Promise.all(burst)
  assert.deepEqual(sent,[0,1,16])
  assert.deepEqual(replies.filter(r => r.visible),[replies.at(-1)])
  // A matching letter in the prior row is not sent again. Replay cursor
  // writes to check the actual label after the last acknowledged paint.
  const bytes = readFileSync(path)
  const changes = bytes.subarray(start).toString()
  const row = []
  let y, x
  for (const [part,r,c] of bytes.toString().matchAll(/\x1b\[(?:(\d+);(\d+)H|[0-?]*[ -/]*[@-~])|[^\x00-\x1f]/gu)) {
    if (r) { y = Number(r)-1; x = Number(c)-1 }
    else if (y === replies.at(-1).selectedRow && part.length === 1) row[x++] = part
  }
  assert.match(row.join(''),/▸ Wii/)
  assert.doesNotMatch(changes,/\x1b\[(?:[23]J|\?(?:47|1047|1049)[hl])/)
  assert.equal(view.pid,pid)
  assert.equal((await view.close()).code,0)
})

test('one view preserves accepted edits and acknowledges an unchanged field',async t => {
  const path = join(storageFixture(t).root,'capture')
  const fd = openSync(path,'w')
  const view = await openView({fd}).finally(() => closeSync(fd))
  t.after(() => view.disconnect())
  const {pid} = view
  const focus = inputFocus({owner:'field',resolve:()=>undefined})
  const field = textField()
  const paint = () => paintScreen(view,focus,{title:'Search',color:false,
    field:field.cursor,items:[{label:'Continue'}]})
  const first = await paint()
  assert.equal(first.visible,true)
  const start = statSync(path).size

  // Replay only the cursor-addressed ASCII edits after the empty field.
  function visibleField() {
    const rows = new Map()
    const bytes = readFileSync(path).subarray(start).toString()
    let row, x
    for (const [token,y,col] of bytes.matchAll(/\x1b\[(?:(\d+);(\d+)H|[0-?]*[ -/]*[@-~])|[ -~]/g)) {
      if (y) {
        if (!rows.has(y)) rows.set(y,Array(80).fill(' '))
        row = rows.get(y)
        x = Number(col)-1
      } else if (row && token.length===1) row[x++] = token
    }
    return [...rows.values()].map(line=>line.join('').trim()).find(line=>line.includes('|'))
  }

  async function burst(names,expected) {
    // Accept the whole batch while the previous paint still owns input.
    const edits = names.map(name=>focus.route({type:'key',key:{name}},0))
    const results = await Promise.all(edits.map(edit=>{
      assert.equal(field.handle(edit),true)
      return paint()
    }))
    assert.deepEqual(results.filter(r=>r.visible),[results.at(-1)])
    assert.equal(results.at(-1).epoch,focus.status().epoch)
    assert.equal(field.value,expected)
    assert.equal(visibleField(),expected+'|')
    return results.at(-1)
  }
  await burst([...'bookkeeper'],'bookkeeper')
  const short = await burst(Array(6).fill('backspace'),'book')
  const same = await paint()
  assert.equal(same.visible,true)
  assert.equal(same.epoch,short.epoch+1)
  assert.ok(same.sequence>short.sequence)
  assert.equal(visibleField(),'book|')
  assert.equal(focus.route({type:'key',key:{name:'return'}},1)?.owner,'field')
  assert.equal(view.pid,pid)
  assert.equal((await view.close()).code,0)
})

test('editing one row leaves the others in place and erases stale cells', async t => {
  const view = await createTestRenderer({width:42, height:6})
  t.after(() => view.dispose())
  const menu = screenRows(view.renderer)
  const [layer] = view.renderer.root.getChildren()
  const draw = async (value, tone = 'text', color = true) => {
    const plain = ['', 'Settings', '', value, '', 'Esc Back']
    const lines = plain.map((text, y) => text ? [{text, tone:y === 3 ? tone : 'title'}] : [])
    menu.draw({columns:42, lines, plain}, color)
    await view.renderOnce()
    assert.deepEqual(view.captureCharFrame().split('\n').slice(0, 6).map(row => row.trimEnd()), plain)
    return layer.getChildren().map(node => node.content)
  }
  const original = await draw('Size  < Integer >')
  assert.equal(rgbToHex(layer.backgroundColor), '#001c34')
  assert.equal(original.length, 3)
  const shorter = await draw('Size  < Fit >')
  assert.equal(shorter[0], original[0])
  assert.notEqual(shorter[1], original[1])
  assert.equal(shorter[2], original[2])
  const same = await draw('Size  < Fit >')
  same.forEach((row, i) => assert.equal(row, shorter[i]))
  const styled = await draw('Size  < Fit >', 'error')
  assert.notEqual(styled[1], same[1])
  await draw('Size  < Fit >', 'error', false)
  assert.equal((await draw('')).length, 2)
  menu.clear()
  await view.renderOnce()
  assert.equal(view.captureCharFrame().trim(), '')
})

test('terminal view starts first paint with the Riptide background', async t => {
  terminalEnvironment(t)
  process.env.COLORTERM = 'truecolor'
  const path = join(storageFixture(t).root, 'first-paint')
  const fd = openSync(path, 'w')
  const view = await openView({fd}).finally(() => closeSync(fd))
  t.after(() => view.disconnect())
  const focus = inputFocus({owner:'menu', resolve:()=>undefined})
  const result = await paintScreen(view, focus, {title:'Home', items:[{label:'Play'}]})
  assert.equal(result.visible, true)
  const output = readFileSync(path, 'utf8')
  assert.match(output, /\x1b\[48;2;0;28;52m/)
  assert.doesNotMatch(output, /\x1b\[48;2;14;23;30m/)
  assert.equal((await view.close()).code, 0)
})

test('Blocks draws both consoles with native labels, then drops the art when space or color is lost', async t => {
  terminalEnvironment(t,'Apple_Terminal')
  const path = join(storageFixture(t).root, 'deck')
  const fd = openSync(path,'w')
  const view = await openView({fd}).finally(() => closeSync(fd))
  t.after(() => view.disconnect())
  const deck = consoleMenu({profiles:new Map([
    ['gba',{label:'Game Boy Advance',count:1}],
    ['nes',{label:'Nintendo Entertainment System',count:0}]
  ])})
  const focus = inputFocus({owner:'menu',resolve:()=>undefined})
  const paint = (color = true) => paintScreen(view,focus,{...deck.model,graphics:false,color})
  const start = statSync(path).size
  const first = await paint()
  assert.ok(first.visible && first.art)
  const output = readFileSync(path).subarray(start).toString()
  assert.match(output, /Game Boy Advance/)
  assert.match(output, /Nintendo Entertainment System/)
  assert.match(output, /[▀▖▗▘▝]/)
  assert.doesNotMatch(output, /\x1b_G|\x1bP[0-9;]*q/)
  assert.equal((await paint(false)).art,false)
  await view.request('resize',{width:64,height:20})
  assert.equal((await paint()).art,false)
  await view.request('resize',{width:160,height:44})
  assert.equal((await paint()).art,true)
  await paintScreen(view,focus,{title:'Settings',color:false,items:[{label:'Controls'}],
    aside:{pairs:[['Fast-forward','Space']]}})
  assert.ok(readFileSync(path,'utf8').includes('Fast-forward'), 'keep the text-only controls reference')
  assert.equal((await view.close()).code,0)
})

test('Blocks magnifies both console sprites using only half blocks and solid cells', async t => {
  const pane = {columns:161,rows:32,protocol:'blocks'}
  const view = await createTestRenderer({width:pane.columns,height:pane.rows})
  t.after(() => view.dispose())
  const art = illustrations(view.renderer)
  const palette = themePalette('sakura')
  assert.ok(await art.place({palette,art:{
    'console-0':{image:'gba',x:0,y:0,width:65,height:32},
    'console-1':{image:'nes',x:65,y:0,width:96,height:32}
  }},pane))
  await view.renderOnce()
  art.finish(true)
  assert.match(view.captureCharFrame(),/^[ ▀\n]+$/u)
  const colors = view.captureSpans().lines.flatMap(row => row.spans.flatMap(s => [rgbToHex(s.bg),rgbToHex(s.fg)]))
  for (const ink of [palette.base,'#ff586f','#ff393f']) assert.ok(colors.includes(ink.toLowerCase()))
})

test('Blocks enlarges console headings and centers live controls on one native row', async t => {
  const deck = consoleMenu({profiles:new Map([
    ['gba',{label:'Game Boy Advance',count:1}],
    ['nes',{label:'Nintendo Entertainment System',count:0}]
  ])})
  for (const [columns,rows] of [[164,46],[252,63]]) {
    const pane = {columns,rows,protocol:'blocks'}
    const view = await createTestRenderer({width:columns,height:rows})
    t.after(() => view.dispose())
    const menu = screenRows(view.renderer)
    const art = illustrations(view.renderer)
    for (const menuSize of ['standard','auto','large']) for (const xbox of [false,true]) {
      const model = {...deck.model,menuSize,xbox,theme:'sakura',notice:'Check library'}
      model.shortcuts = menuShortcuts('console',model,xbox)
      const page = layout(model,pane)
      assert.ok(await art.place(page,pane))
      menu.draw(page,true)
      await view.renderOnce()
      art.finish(true)
      const lines = view.captureCharFrame().split('\n')
      const [gba,nes] = page.lettering
      assert.deepEqual(page.lettering.map(box => box.runs[0].text),['GBA','NES'])
      for (const box of page.lettering) {
        const pixels = lines.slice(box.top,box.top+box.height).map(row => row.slice(box.left,box.left+box.width))
        assert.ok(pixels.filter(row => row.includes('▀')).length >= 3)
      }
      const selected = view.captureSpans().lines[gba.top].spans.flatMap(({text,bg}) => Array(text.length).fill(rgbToHex(bg)))
      const card = [gba,nes][model.selected]
      assert.ok(selected.slice(card.left,card.left+card.width).includes(page.palette.selected.toLowerCase()))
      assert.match(lines[page.selectedRow],/Game Boy Advance.*Nintendo Entertainment System/)
      assert.match(lines[page.selectedRow+1],/Ready · 1 game.*Ready · 0 games/)
      assert.match(lines[page.markRow],/━/)
      const footer = lines.findIndex(line => line.includes('Move'))
      assert.ok(footer > page.markRow && footer < rows - 1)
      assert.match(lines.slice(page.markRow+1,footer).join(''),/Check library/)
      const hints = xbox ? '← → Move · A Open · B Back' : '← → Move · Enter Open · Esc Back'
      assert.equal(lines[footer].trimEnd(), ' '.repeat(Math.floor((columns - hints.length) / 2)) + hints)
      assert.deepEqual(page.lines[footer].map(run => run.tone),
        ['keycap','hint','muted','keycap','hint','muted','keycap','hint'])
      deck.handle({type:'ui',key:{name:'right'}})
    }
  }
})

test('Blocks reuses the deck cells and clears them for the themed Home logo', async t => {
  const view = await createTestRenderer({width:80,height:24})
  t.after(() => view.dispose())
  const pane = {columns:80,rows:24,protocol:'blocks'}
  const menu = screenRows(view.renderer)
  const art = illustrations(view.renderer)
  const draw = async page => {
    assert.ok(await art.place(page,pane))
    menu.draw(page,true)
    await view.renderOnce()
    art.finish(true)
    return view.renderer.root.getChildren().slice(1)
  }
  const deck = consoleMenu({profiles:new Map([['gba',{count:1}],['nes',{count:0}]])})
  const first = await draw(layout(deck.model,pane))
  assert.equal(first.length,2)
  const lines = view.captureCharFrame().split('\n')
  for (const surface of first) {
    const pixels = lines.slice(surface.top,surface.top+surface.height).map(line=>line.slice(surface.left,surface.left+surface.width))
    assert.ok(pixels.filter(row=>row.trim()).length >= 6)
  }
  deck.handle({type:'ui',key:{name:'right'}})
  const moved = await draw(layout(deck.model,pane))
  first.forEach((surface,i) => assert.equal(moved[i],surface))
  const palette = themePalette('sakura')
  const home = layout({title:'',items:[]},pane)
  const logo = await draw({...home,palette,art:{banner:{image:'logo',x:0,y:1,width:80,height:6}}})
  assert.ok(first.every(surface => surface.isDestroyed))
  assert.equal(logo.length,1)
  const colors = view.captureSpans().lines.slice(1,7).flatMap(row => row.spans.flatMap(s => [rgbToHex(s.bg),rgbToHex(s.fg)]))
  for (const ink of [palette.base,palette.brandT,palette.brandRest]) assert.ok(colors.includes(ink.toLowerCase()))
  await draw(home)
  assert.ok(logo[0].isDestroyed)
})
