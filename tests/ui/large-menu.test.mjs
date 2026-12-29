import test from 'node:test'
import assert from 'node:assert/strict'
import {rgbToHex} from '@opentui/core'
import {createTestRenderer} from '@opentui/core/testing'
import {xboxMenu} from '../../src/ui/menu.mjs'
import {homeMenu, homeShortcuts} from '../../src/ui/screens/home.mjs'
import {consoleDrawings} from '../../src/ui/console-art.mjs'
import {consoleMenu} from '../../src/ui/screens/console.mjs'
import {layout, cellTools, screenText, menuPage, palette} from '../../src/ui/layouts/layout.mjs'
import {candidatePauseMenu} from '../../src/ui/screens/pause.mjs'
import {homeArt, homeLine, menuArt, menuLine} from '../../src/ui/home-art.mjs'
import {illustrations, imageBox} from '../../src/terminal/view/illustrations.mjs'
import {imageBudget, imageBytes, rendererLimit} from '../../src/terminal/video.mjs'

const hit = (page, name) => page.handle({type:'ui', key:{name}})
const cancel = page => page.handle({type:'cancel'})

const largePane = (protocol = 'kitty') => ({
  columns: 200,
  rows: 56,
  pixels: {width: 1600, height: 896},
  protocol,
  capacity: rendererLimit
})

function makeCatalogDeck(protocol = 'kitty') {
  const labels = ['Game Boy Advance','Game Boy Color','Game Boy','SNES','NES','Genesis/Mega Drive',
    'Master System','Game Gear','Nintendo DS','PlayStation 1','PSP','Nintendo 64',
    'Dreamcast','GameCube','PlayStation 2','Nintendo 3DS','Wii']
  const profiles = new Map(['gba','gbc','gb',...Object.keys(consoleDrawings)].map((id,i) =>
    [id,{label:labels[i],status:i < 3 ? 'ready' : 'planned',count:[3,1,0][i]}]))
  return consoleMenu({pane: {protocol}, profiles})
}

function assertFitsPane(page, columns, rows) {
  const {width} = cellTools()
  assert.equal(page.accepts, true)
  assert.equal(page.plain.length, rows)
  assert.ok(page.selectedRow >= 0 && page.selectedRow < rows)
  for (const row of page.plain) assert.ok(width(row) <= columns, `row wider than ${columns}: ${row}`)
  for (const area of Object.values(page.art ?? {})) {
    assert.ok(area.x >= 0 && area.y >= 0)
    assert.ok(area.x + area.width <= columns)
    assert.ok(area.y + area.height <= rows)
  }
}

test('Home banner scales responsively up to 72x14 at 200x56 and gives choices pill weight', () => {
  const home = homeMenu({art: true}, homeShortcuts)
  const pane = largePane('kitty')
  const page = layout(home.model, pane)
  assertFitsPane(page, pane.columns, pane.rows)
  assert.deepEqual(Object.keys(page.art), ['banner'])
  assert.equal(page.art.banner.width, 72)
  assert.equal(page.art.banner.height, 14)
  assert.equal(page.art.banner.x, Math.floor((pane.columns - 72) / 2))
  assert.ok(page.art.banner.y + page.art.banner.height < page.first)
  assert.equal(page.stride, 3)

  // Proportional physical scaling at 1600x896 (8x16 cells).
  const box = imageBox(homeArt.banner, page.art.banner, pane)
  assert.equal(box.width, 71)
  assert.equal(box.height, 14)
  assert.ok(imageBytes('kitty', box.size.width, box.size.height) <= imageBudget(pane).available)

  // Selected choice uses a wide pill while preserving all choices and navigation.
  const selectedRuns = page.lines[page.selectedRow]
  const pill = selectedRuns.find(run => run.tone === 'pill')
  assert.ok(pill && pill.text.length >= 30, 'expected wide pill for selected Home choice')
  assert.match(page.plain[page.selectedRow], /▸ Select console/)
  assert.equal(hit(home, 'return').kind, 'console')
  hit(home, 'down')
  assert.equal(hit(home, 'return').kind, 'settings')
  hit(home, 'down')
  const last = layout(home.model, pane)
  assert.match(last.plain[last.selectedRow], /▸ Quit/)
  assert.ok(last.lines[last.selectedRow].some(run => run.tone === 'pill'))
  assert.equal(hit(home, 'return').kind, 'quit')
  assert.equal(cancel(home).kind, 'quit')
  assert.deepEqual(hit(home, '/'), {kind:'search', view:'library'})

  // Damaged library adds Repair library and still fits cleanly.
  const damaged = homeMenu({damaged: true, art: true}, homeShortcuts)
  const damagedPage = layout(damaged.model, pane)
  assertFitsPane(damagedPage, pane.columns, pane.rows)
  assert.equal(damagedPage.count, 4)
  assert.match(damagedPage.plain.join('\n'), /Repair library/)
})

test('Home scales smoothly across intermediate sizes and stays compact in small panes', () => {
  const home = homeMenu({art: true}, homeShortcuts)
  const sizes = [
    [80, 22, 36, 7],
    [80, 24, 36, 7],
    [94, 22, 36, 7],
    [120, 36, 51, 10],
    [160, 44, 62, 12],
    [200, 56, 72, 14]
  ]
  let prevW = 0, prevH = 0
  for (const [columns, rows, expectedW, expectedH] of sizes) {
    const page = layout(home.model, {columns, rows, protocol: 'kitty'})
    assertFitsPane(page, columns, rows)
    assert.equal(page.art.banner.width, expectedW, `${columns}x${rows} width`)
    assert.equal(page.art.banner.height, expectedH, `${columns}x${rows} height`)
    assert.ok(page.art.banner.width >= prevW && page.art.banner.height >= prevH)
    prevW = page.art.banner.width
    prevH = page.art.banner.height
  }

  // Text-only at 200x56 omits art while keeping pill weight; no-color omits art and pills.
  const blocksHome = homeMenu({art: false}, homeShortcuts)
  const blocksPage = layout(blocksHome.model, {columns: 200, rows: 56})
  assertFitsPane(blocksPage, 200, 56)
  assert.equal(blocksPage.art, undefined)
  assert.match(blocksPage.plain.join('\n'), /Tames/)
  assert.ok(blocksPage.lines[blocksPage.selectedRow].some(run => run.tone === 'pill'))

  const plainPage = layout({...home.model, color: false}, largePane('kitty'))
  assertFitsPane(plainPage, 200, 56)
  assert.equal(plainPage.art, undefined)
  assert.ok(plainPage.lines[plainPage.selectedRow].every(run => run.tone !== 'pill'))
  assert.doesNotMatch(screenText(plainPage, false), /\x1b/)

  const pane = {columns:80, rows:24, protocol:'sixel'}
  const regular = menuPage(home.model, pane)
  assert.ok(regular.art.banner.y + regular.art.banner.height < regular.first)
  assert.ok(regular.lines[regular.selectedRow].some(run => run.tone === 'pill'))
  assert.match(regular.plain.join(' '), /↑ ↓ Move .*Enter Open .*Esc Quit/)
  for (const page of [layout(blocksHome.model, pane),
    layout({...home.model, color:false}, pane), layout({...home.model, warning:'Check library'}, pane)]) {
    assert.equal(page.art, undefined)
    assert.match(page.plain.join(' '), /Tames/)
    assert.ok(page.lines[page.selectedRow].every(run => run.tone !== 'pill'))
  }

  // Compact panes stay compact without art or pill bloat.
  for (const [columns, rows] of [[79, 24], [80, 21], [64, 20], [40, 14], [12, 5]]) {
    const compact = layout(home.model, {columns, rows, protocol: 'kitty'})
    assertFitsPane(compact, columns, rows)
    assert.equal(compact.art, undefined)
    assert.ok(compact.lines[compact.selectedRow].every(run => run.tone !== 'pill'))
    assert.match(compact.plain[compact.selectedRow], /▸ (Select console|Consoles)/)
  }
})

test('Blocks Home keeps readable shortcuts and adapts the wordmark to the grid', () => {
  const {model} = homeMenu({art:true}, homeShortcuts)
  const normal = {columns:80, rows:24, protocol:'blocks'}
  const large = {columns:240, rows:60, protocol:'blocks'}
  for (const [pane, aside] of [[normal, model.aside], [large, undefined]]) {
    const page = layout({...model,aside},pane)
    assertFitsPane(page, pane.columns, pane.rows)
    assert.equal(page.art, undefined)
    assert.match(page.plain.join('\n'), /▀▀█▀▀[\s\S]*Games for your Terminal/)
    assert.ok(page.lines[page.selectedRow].some(run => run.tone === 'pill'))
    assert.match(page.plain.join(' '), /↑ ↓ Move .*Enter Open .*Esc Quit/)
  }
  for (const [pane, overrides] of [[large, {color:false}], [normal, {warning:'Check library'}],
    [{...normal,columns:79}, {}], [{...normal,rows:21}, {}]]) {
    const page = layout({...model,...overrides},pane)
    assertFitsPane(page, pane.columns, pane.rows)
    assert.equal(page.art, undefined)
    assert.match(page.plain.join(' '), /Tames.*▸ Select console/)
    assert.ok(page.lines[page.selectedRow].every(run => run.tone !== 'pill'))
  }
  let previous = 0
  for (const menuSize of ['compact','standard','large','auto']) {
    const page = menuPage({...model,menuSize},large)
    assertFitsPane(page, large.columns, large.rows)
    const {image,x,y,width,height} = page.art.banner
    assert.equal(image,'logo')
    assert.equal(x, Math.floor((large.columns - width) / 2))
    assert.ok(menuSize === 'auto' ? width === previous : width > previous)
    previous = width
    assert.match(page.plain[y + height + 1], /Games for your Terminal/)
    assert.ok(page.lines[page.selectedRow].some(run => run.tone === 'pill'))
  }
})

test('Blocks Home paints multirow letters and moves the filled selection with focus', async t => {
  const pane = {columns:252, rows:63, protocol:'blocks'}
  const view = await createTestRenderer({width:pane.columns, height:pane.rows})
  t.after(() => view.dispose())
  const art = illustrations(view.renderer)
  const home = homeMenu({art:true}, homeShortcuts)
  for (const menuSize of ['standard','large','auto']) {
    const model = {...home.model, menuSize}
    if (menuSize === 'large') xboxMenu(home, model)
    const page = layout(model, pane)
    assert.ok(await art.place(page, pane))
    await view.renderOnce()
    art.finish(true)
    const lines = view.captureSpans().lines
    assert.equal(page.selectedRow, page.first + model.selected * page.stride)
    const left = (pane.columns - 104) / 2
    for (const [i, item] of model.items.entries()) {
      const row = page.first + i * page.stride
      const active = row === page.selectedRow
      assert.ok(page.plain[row].includes((active ? '▸ ' : '') + item.label))
      const paper = (active ? palette.pillBg : palette.base).toLowerCase()
      const ink = (active ? palette.pillInk : palette.title).toLowerCase()
      // Decode each half cell and read the first letter and caret independently.
      const pixels = lines.slice(row - 3, row + 4).flatMap(({spans}) => [0,1].map(half =>
        spans.flatMap(({text,fg,bg}) => Array.from(text, ch => rgbToHex(ch === '▀' && !half ? fg : bg)))
          .slice(left,left + 104)))
      assert.ok(pixels.slice(0,13).every(line => line[0] === paper && line.at(-1) === paper))
      const strokes = (x, width) => pixels.slice(3,10).map(line =>
        line.slice(x,x + width).reduce((bits, color) => bits * 2 + Number(color === ink), 0))
      assert.deepEqual(strokes(14,5), item.id === 'quit' ? [14,17,17,17,21,18,13] : [15,16,16,14,1,1,30])
      assert.deepEqual(strokes(5,4), active ? [0,8,12,14,12,8,0] : [0,0,0,0,0,0,0])
    }
    hit(home, 'down')
  }
})

test('Home enlarges the glyphs, focus and shortcuts together while keeping the keyboard layout', () => {
  const menu = homeMenu({art:true, damaged:true}, homeShortcuts)
  for (const [columns, rows, button, hint, cellH = 16] of [
    [120,45,21,14,18],[160,44,21,14],[200,56,21,14],[425,110,35,21]
  ]) {
    const pane = {columns,rows,protocol:'kitty'}
    hit(menu, 'home')
    for (const focus of ['Select console','Repair library','Settings','Quit']) {
      const page = layout({...menu.model, menuSize:'auto'}, pane)
      assertFitsPane(page, columns, rows)
      assert.ok(page.plain[page.selectedRow].includes('▸ ' + focus))
      assert.equal(page.lettering.length, 5)
      let last = page.art.banner.y + page.art.banner.height
      for (const box of page.lettering) {
        assert.ok(box.top >= last && box.top + box.height <= rows)
        assert.ok(box.left >= 0 && box.left + box.width <= columns)
        last = box.top + box.height
        const size = {width:box.width * 8, height:box.height * cellH}
        const {pixels, width} = homeLine(page.lines[box.row], size, box.footer)
        if (box.footer) {
          const model = {...menu.model, menuSize:'auto'}
          xboxMenu(menu, model)
          const xbox = layout(model, pane)
          assert.match(xbox.plain[box.row], /↑ ↓ Move .*B Highlight Quit/)
          assert.ok(homeLine(xbox.lines[box.row], size, true))
        }
        const active = box.row === page.selectedRow
        assert.equal(pixels.includes(0xff47dfff), active)
        // Count actual letter rows, independently of the surrounding button.
        if (!active && (box.footer || box.row === page.first)) {
          const ink = new Set()
          pixels.forEach((c, i) => {
            if (c === 0xffedfcff) ink.add(Math.floor(i / width))
          })
          assert.equal(ink.size, box.footer ? hint : button)
        }
      }
      hit(menu,'down')
    }
  }
  for (const [columns,rows,protocol] of [[80,24,'kitty'],[120,36,'kitty'],[425,110,'sixel']]) {
    const page = layout(menu.model,{columns,rows,protocol})
    assert.ok(!page.lettering)
    assert.match(page.plain.join(' '),/Select console/)
  }
  assert.equal(homeLine([{text:'π',tone:'text'}],{width:360,height:48}),undefined)
})

test('Blocks console cards grow only when both pane dimensions allow it', () => {
  const profiles = new Map([['gba',{label:'Game Boy Advance',count:1}],['nes',{label:'NES',count:0}]])
  const {model} = consoleMenu({profiles, pane:{protocol:'blocks'}})
  for (const [columns, rows, minW, maxW, minH, maxH] of [
    [164, 47, 68, 74, 23, 25],
    [252, 63, 96, 110, 32, 36],
    [252, 24, 26, 40, 9, 13],
    [80, 63, 32, 38, 11, 14]
  ]) {
    const pane = {columns,rows,protocol:'blocks'}
    for (const menuSize of ['standard','large','auto','compact']) {
      const page = menuPage({...model,menuSize},pane)
      assertFitsPane(page, columns, rows)
      const [first, last] = Object.values(page.art)
      assert.ok(Math.abs(first.x - (columns - last.x - last.width)) <= 1)
      assert.ok(first.x + first.width < last.x)
      for (const card of [first,last]) {
        const box = imageBox(menuArt(card.image,page.palette,false,true),card,pane)
        assert.ok(box.top + box.height <= page.selectedRow)
        if (menuSize === 'compact') {
          assert.ok(card.width <= 40 && card.height <= 14)
        } else {
          assert.ok(box.width >= minW && box.width <= maxW)
          assert.ok(box.height >= minH && box.height <= maxH)
        }
      }
    }
  }
})

test('Console deck scales cards up at 200x56, preserves all 17 proportions, labels and notices', () => {
  const deck = makeCatalogDeck('kitty')
  const pane = largePane('kitty')
  const first = layout(deck.model, pane)
  assertFitsPane(first, pane.columns, pane.rows)
  const firstCards = Object.values(first.art)
  assert.equal(firstCards.length, 3)
  assert.equal(firstCards[0].width, 52)
  assert.equal(firstCards[0].height, 20)
  // Gutter is wider than the compact 2-cell gutter.
  assert.equal(firstCards[1].x - (firstCards[0].x + firstCards[0].width), 6)

  for (let i = 0; i < deck.model.items.length; i++) {
    const page = layout(deck.model, pane)
    assertFitsPane(page, pane.columns, pane.rows)
    const item = deck.model.items[i]
    const cards = Object.values(page.art)
    assert.equal(cards.length, 3)
    const selectedRuns = page.lines[page.selectedRow].filter(run => run.tone === 'selected')
    assert.ok(selectedRuns.some(run => run.text.trim() === item.label), item.label)
    assert.ok(page.lines[page.markRow].some(run => run.tone === 'selected' && /━+/.test(run.text)),
      'expected short accent underline under selected console')
    for (const card of cards) {
      const image = homeArt[card.image]
      const box = imageBox(image, card, pane)
      const cw = pane.pixels.width / pane.columns
      const ch = pane.pixels.height / pane.rows
      assert.ok(Math.abs(box.width * cw - box.height * ch * image.width / image.height) <=
        Math.max(cw, ch * image.width / image.height), card.image)
      const entry = deck.model.items.find(row => row.art === card.image)
      const start = card.x + Math.floor((card.width - entry.label.length) / 2)
      assert.equal(page.plain[page.selectedRow].slice(start, start + entry.label.length), entry.label)
    }
    if (item.disabled) {
      assert.equal(hit(deck, 'return').kind, 'paint')
      const withNotice = layout(deck.model, pane)
      assertFitsPane(withNotice, pane.columns, pane.rows)
      assert.ok(withNotice.plain.join(' ').replace(/\s+/g, ' ').includes(deck.model.notice))
    }
    hit(deck, 'right')
  }
})

test('Console deck scales monotonically with pane size and falls back cleanly in compact panes', () => {
  const deck = makeCatalogDeck('kitty')
  hit(deck, 'right')
  hit(deck, 'right')
  let prevW = 0, prevH = 0
  for (const [columns, rows] of [[80, 22], [94, 22], [108, 28], [120, 34], [120, 36], [160, 44], [200, 56]]) {
    const page = layout(deck.model, {columns, rows, protocol: 'kitty'})
    assertFitsPane(page, columns, rows)
    const card = page.art['console-0']
    assert.ok(card.width >= prevW, `colW dropped at ${columns}x${rows}: ${card.width} < ${prevW}`)
    assert.ok(card.height >= prevH, `artH dropped at ${columns}x${rows}: ${card.height} < ${prevH}`)
    prevW = card.width
    prevH = card.height
    const text = page.plain.join('\n')
    assert.ok(text.includes('‹') && text.includes('›'))
  }

  for (const [columns, rows] of [[79, 24], [80, 21], [64, 20], [40, 18]]) {
    const compact = layout(deck.model, {columns, rows, protocol: 'kitty'})
    assertFitsPane(compact, columns, rows)
    assert.equal(compact.art, undefined)
    assert.match(compact.plain.join(' '), /↑ ↓/)
  }
})

for (const protocol of ['kitty', 'sixel']) {
  test(`OpenTUI places scaled Home banner and Console deck within budget on ${protocol} at 200x56`, async () => {
    const pane = largePane(protocol)
    const view = await createTestRenderer({width: pane.columns, height: pane.rows})
    const {renderer} = view
    const caps = {
      kitty_graphics: protocol === 'kitty',
      sixel: protocol === 'sixel',
      multiplexer: 'none',
      terminal: {name: 'rex'}
    }
    Object.defineProperty(renderer, 'resolution', {get: () => pane.pixels})
    Object.defineProperty(renderer, 'capabilities', {get: () => caps})
    const art = illustrations(renderer)
    try {
      const home = homeMenu({art: true}, homeShortcuts)
      const homePage = layout(home.model, pane)
      assert.equal(await art.place(homePage, pane), true)
      await view.renderOnce()
      art.finish(true)
      const homeSurfaces = renderer.root.getChildren()
      assert.equal(homeSurfaces.length, protocol === 'kitty' ? 5 : 1)
      assert.equal(homeSurfaces[0].effectiveProtocol, protocol)
      if (protocol === 'kitty') {
        assert.equal(homeSurfaces[0].width, 71)
        assert.equal(homeSurfaces[0].height, 14)
        const base = imageBudget(pane).reserve + imageBytes('kitty',568,224)
        const tight = {...pane, capacity:base + imageBytes('kitty',360,48)}
        // Incomplete lettering fails before placement so view.mjs retries smaller layouts, then native.
        assert.equal(await art.place(homePage, tight), false)
        assert.equal(renderer.root.getChildren().length, 5)
        assert.equal(await art.place(layout(home.model, {...pane, scale:1, maxScale:1}), tight), true)
        await view.renderOnce()
        art.finish(true)
        assert.deepEqual(renderer.root.getChildren(), [homeSurfaces[0]])

        // Large Home fails over budget before placement, steps down to Standard lettering, and fails on missing glyphs.
        const largeModel = {...home.model, menuSize:'large'}
        const largePage = menuPage(largeModel, pane)
        const stdRetry = menuPage(largeModel, {...pane, maxScale:2})
        assert.equal(largePage.menuScale, 3)
        assert.equal(stdRetry.menuScale, 2)
        assert.equal(stdRetry.art.banner.height, 14)
        assert.equal(stdRetry.stride, 3)
        const stdCost = imageBudget(pane).reserve + imageBytes('kitty', 568, 224) +
          stdRetry.lettering.reduce((sum, box) => sum + imageBytes('kitty', box.width * 8, box.height * 16), 0)
        const stdPane = {...pane, capacity:stdCost}
        assert.equal(await art.place(largePage, stdPane), false)
        assert.equal(await art.place(stdRetry, stdPane), true)
        await view.renderOnce()
        art.finish(true)
        assert.equal(renderer.root.getChildren().length, 5)
        assert.equal(renderer.root.getChildren()[0].height, 14)

        const badGlyph = {...home.model, items:[{id:'console', label:'Play π'}, {id:'quit', label:'Quit'}]}
        assert.equal(await art.place(menuPage(badGlyph, pane), pane), false)
        assert.equal(await art.place(layout(badGlyph, {...pane, scale:1, maxScale:1}), pane), true)
        await view.renderOnce()
        art.finish(true)
        assert.equal(renderer.root.getChildren().length, 1)
      }
      assert.equal(art.failed, false)

      const deck = makeCatalogDeck(protocol)
      let background
      Object.defineProperty(renderer, 'paletteDetectionStatus', {get: () => background ? 'cached' : 'idle'})
      renderer.getPalette = async () => ({defaultBackground:background})
      for (const [theme, menuSize, terminal, corner] of [
        ['riptide', 'auto', undefined, [0,28,52,255]],
        ['riptide', 'auto', '#001c34', [0,0,0,0]],
        ['riptide', 'auto', '#1a1a1a', [0,28,52,255]],
        ['sakura', 'auto', '#1a1a1a', [255,241,246,255]],
        ['sakura', 'compact', '#fff1f6', [0,0,0,0]]
      ]) {
        background = terminal
        if (menuSize === 'compact') {
          hit(deck, 'right')
          hit(deck, 'right')
        }
        const deckPage = layout({...deck.model, theme, menuSize}, pane)
        assert.equal(await art.place(deckPage, pane), true)
        await view.renderOnce()
        art.finish(true)
        const deckSurfaces = renderer.root.getChildren()
        assert.equal(deckSurfaces.length, 3)
        for (const surface of deckSurfaces) {
          assert.ok(surface.visible && surface.image && surface.effectiveProtocol === protocol)
          if (protocol === 'kitty' && menuSize === 'auto') {
            assert.equal(surface.width, 52)
            assert.equal(surface.height, 19)
          }
          const {data, width, height} = surface.image.raw()
          const center = Math.floor(height / 2) * width + Math.floor(width / 2)
          assert.deepEqual([...data.subarray(0, 4)], corner)
          assert.deepEqual([...data.subarray(-4)], corner)
          assert.equal(data[center * 4 + 3], 255)
        }
        assert.equal(art.failed, false)
      }
    } finally {
      art.clear()
      await view.dispose()
    }
  })
}

test('macOS Ghostty uses Display P3 menu canvases and compares transparency in cell colors', async t => {
  const pane = {columns:120, rows:45, pixels:{width:960,height:810}, protocol:'kitty', capacity:rendererLimit}
  const view = await createTestRenderer({width:pane.columns, height:pane.rows})
  const {renderer} = view
  const caps = {kitty_graphics:true, multiplexer:'none', terminal:{name:'ghostty'}}
  const art = illustrations(renderer)
  t.after(async () => { art.clear(); await view.dispose() })
  t.mock.property(process, 'platform', 'darwin')
  Object.defineProperty(renderer, 'resolution', {get:() => pane.pixels})
  Object.defineProperty(renderer, 'capabilities', {get:() => caps})
  Object.defineProperty(renderer, 'paletteDetectionStatus', {get:() => 'cached'})
  let background = '#191919'
  renderer.getPalette = async () => ({defaultBackground:background})
  const home = homeMenu({art:true}, homeShortcuts).model
  const deck = makeCatalogDeck().model
  async function paint(model) {
    assert.ok(await art.place(layout(model, pane), pane))
    await view.renderOnce()
    art.finish(true)
    return renderer.root.getChildren().map(node => node.image.raw().data)
  }
  // Ghostty 1.4 rendered the unadjusted [0,28,52] Kitty canvas as [0,29,54].
  for (const [theme, expected] of [['riptide',[7,27,50,255]], ['sakura',[253,241,246,255]]]) {
    const [banner] = await paint({...home, theme, cursorHidden:theme === 'sakura'})
    assert.deepEqual([...banner.subarray(-4)], expected)
    const cards = await paint({...deck, theme})
    assert.equal(cards.length, 3)
    for (const pixels of cards) assert.deepEqual([...pixels.subarray(0,4)], expected)
  }
  background = '#001c34'
  assert.deepEqual([...(await paint(deck))[0].subarray(0,4)], [0,0,0,0])
  caps.terminal.name = 'rex'
  const [banner] = await paint(home)
  assert.deepEqual([...banner.subarray(-4)], [0,28,52,255])
})

test('compact graphics keep Settings, library and save actions beside their previews', () => {
  const {width} = cellTools()
  const shortcuts = {full:[{key:'Enter',label:'Load'},{key:'Esc',label:'Back'}],short:[]}
  const save = {title:'Load Slot 1?',items:[{label:'Cancel'},{label:'Load'}],selected:1,
    consequence:'Undo Load keeps the position you leave.',aside:{art:'frame'},shortcuts}
  const models = [
    {title:'Settings',leftWidth:46,fixedNote:true,items:[{label:'Screen size',action:'< Fit >'}],aside:{art:'frame'},shortcuts},
    {title:'Game Boy',libraryPreview:true,items:[{label:'Lake',action:'Play'}],aside:{art:'cartGB'},shortcuts},
    save
  ]
  for (const protocol of ['kitty','sixel']) for (let columns = 80; columns < 96; columns++) {
    for (const model of models) {
      const page = menuPage(model,{columns,rows:22,protocol})
      assertFitsPane(page,columns,22)
      const area = page.art?.[model.aside.art]
      assert.ok(area,model.title)
      const item = model.items[model.selected ?? 0]
      assert.ok(page.plain[page.selectedRow].includes(item.action ?? item.label))
      assert.ok(width(page.plain[page.selectedRow]) <= area.x)
    }
  }
  const pane = {columns:80,rows:22,protocol:'kitty'}
  for (const model of [{...save,color:false},{...save,shortcuts:undefined}])
    assert.equal(layout(model,pane).art,undefined)
  for (const size of [{columns:79},{rows:21},{protocol:'blocks'}])
    assert.equal(layout(save,{...pane,...size}).art,undefined)

  const consequence = 'The previous backup will be replaced. '.repeat(10).trim()
  const full = layout({...save,consequence},pane)
  assert.equal(full.art,undefined)
  assert.equal(full.accepts,true)
  assert.ok(full.plain.join(' ').replace(/ +/g,' ').includes(consequence))
  assert.match(full.plain[full.selectedRow],/▸ Load/)
  assert.equal(layout({...save,consequence:consequence.repeat(4)},pane).accepts,false)
})

test('compact import gives the cartridge space only when the full review fits', () => {
  const pane = {columns:80,rows:22,protocol:'sixel'}
  const model = {mode:'confirm-game',title:'Lake.zip',member:'Lake.gb',items:[],aside:{art:'cartGB'},
    description:'Tames keeps a copy. Your original stays in place.',
    footer:[{key:'Enter',label:'Add game'},{key:'Esc',label:'Back'}]}
  const page = layout(model,pane)
  assertFitsPane(page,80,22)
  const cart = page.art?.cartGB
  assert.ok(cart && cart.x + cart.width < page.plain.find(row=>row.includes('Lake.gb')).indexOf('Lake.gb'))
  const warning = 'Review this archive carefully. '.repeat(36).trim()
  const full = layout({...model,warning},pane)
  assert.equal(full.art,undefined)
  assert.equal(full.accepts,true)
  assert.ok(full.plain.join(' ').replace(/ +/g,' ').includes(warning))
  assert.match(full.plain[full.selectedRow],/Enter Add game.*Esc Back/)
  assert.equal(layout({...model,warning:warning.repeat(2)},pane).accepts,false)
})

test('the same zoom reaches menus, paths, previews and Pause without hiding actions', () => {
  const models = [
    makeCatalogDeck().model,
    {title:'Settings',items:[{label:'Graphics'},{label:'Sound'}]},
    {title:'Game Boy Advance',items:[{label:'Lake',action:'Play'}],kickerRight:'Last played',shortcuts:{full:[],short:[]},aside:{art:'cartGBA'}},
    {mode:'picker',top:0,itemOffset:0,prompt:true,title:'Add game',extensions:['.gb','.zip'],directory:'~/Downloads',items:[],
      field:{before:'Lake.gb',after:''},shortcuts:{full:[{key:'Enter',label:'Preview'}],short:[]}},
    {mode:'confirm-game',title:'Lake.gb',description:'Your original stays in place.',items:[],
      aside:{art:'cartGB'},footer:[{key:'Enter',label:'Add to library'},{key:'Esc',label:'Back'}]},
    candidatePauseMenu({title:'Lake',snapshots:true}).model,
    {title:'Save slots',items:[{label:'Slot 1',action:'Save'}]}
  ]
  for (const model of models) {
    for (const [columns,rows,scale] of [[160,44,2],[209,56,2],[320,90,4]]) {
      const page = menuPage({...model, menuSize:'auto'},{columns,rows,protocol:'kitty'})
      assert.ok(page.accepts && page.labels.length,model.title)
      for (const label of page.labels) {
        const {left,top,width,height,runs} = label
        assert.equal(height,scale)
        assert.ok(left>=0 && left+width<=columns && top>=0 && top+height<=rows)
        const image = menuLine(runs,palette)
        assert.ok(image,runs.map(r=>r.text).join(''))
        assert.ok(image.pixels.some(pixel=>pixel!==0xff001c34))
        for (const art of Object.values(page.art ?? {}))
          assert.ok(left+width<=art.x || art.x+art.width<=left ||
            top+height<=art.y || art.y+art.height<=top,model.title)
      }
      if (model.mode === 'picker') assert.match(page.plain.join(' '),/Lake\.gb\|/)
      if (model.kickerRight === 'Last played') assert.match(page.plain.join(' '),/Last played/)
    }
    assert.equal(menuPage(model,largePane('sixel')).labels,undefined)
    assert.equal(menuPage(model,{columns:80,rows:24,protocol:'kitty'}).labels,undefined)
  }
})

test('Unicode stays intact and text images reuse placements on repeated paints',async () => {
  const pane = largePane()
  const view = await createTestRenderer({width:pane.columns,height:pane.rows})
  const {renderer} = view
  Object.defineProperty(renderer,'resolution',{get:()=>pane.pixels})
  Object.defineProperty(renderer,'capabilities',{get:()=>({kitty_graphics:true,multiplexer:'none',terminal:{name:'rex'}})})
  const art = illustrations(renderer)
  try {
    const page = menuPage({title:'Save slots',items:[{label:'東京'},{label:'Slot 2'}]},pane)
    assert.match(page.plain[page.selectedRow],/東京/)
    const native = page.labels.find(label=>label.top===page.selectedRow)
    assert.equal(menuLine(native.runs,palette),undefined)
    assert.equal(await art.place(page,{...pane,capacity:1}),false)
    let previous
    for (let i=0;i<2;i++) {
      assert.equal(await art.place(page,pane),true)
      await view.renderOnce()
      art.finish(true)
      const surfaces = renderer.root.getChildren()
      assert.equal(surfaces.length,page.labels.length-1)
      if (previous) assert.deepEqual(surfaces,previous)
      previous = surfaces
    }
    const retina = {...pane,pixels:{width:3200,height:1792}}
    const deck = menuPage(makeCatalogDeck().model,retina)
    assert.equal(await art.place(deck,retina),true)
    await view.renderOnce()
    art.finish(true)
    assert.equal(renderer.root.getChildren().length,deck.labels.length+3)
  } finally {
    art.clear()
    await view.dispose()
  }
})

test('Kitty budgets four bytes per console pixel without shrinking the card', () => {
  const pane = largePane()
  const card = layout(makeCatalogDeck().model, pane).art['console-0']
  const {size, ...bounds} = imageBox(homeArt.gba, card, pane)
  const rgbLimit = imageBytes('kitty', size.width, size.height)
  const {size: upload, ...placed} = imageBox(homeArt.gba, card, pane, rgbLimit)
  assert.ok(upload.width < size.width)
  assert.ok(imageBytes('kitty', upload.width, upload.height, true) <= rgbLimit)
  assert.deepEqual(placed, bounds)
})

test('a larger highlighted label cannot shrink or move the Kitty settings preview', () => {
  const pane = {...largePane(),pixels:{width:3200,height:1792}}
  const frame = {width:240,height:160}
  const area = {x:104,y:6,width:92,height:32,image:'frame'}
  const {size,...bounds} = imageBox(frame,area,pane)
  const limit = imageBytes('kitty',size.width,size.height) - 1024
  const {size:upload,...constrained} = imageBox(frame,area,pane,limit)
  assert.ok(imageBytes('kitty',upload.width,upload.height) <= limit)
  assert.deepEqual(constrained,bounds)
})

test('global Menu size scales Compact, Standard and Large across screens, resize and text-only views', () => {
  const roomy = largePane('kitty')
  const small = {columns:80, rows:24, protocol:'kitty'}
  const textRoomy = {columns:200, rows:56, protocol:'blocks'}
  const textSmall = {columns:60, rows:16, protocol:'blocks'}
  const home = homeMenu({art:true}, homeShortcuts)
  const deck = makeCatalogDeck('kitty')
  const pause = candidatePauseMenu({title:'Emerald', snapshots:true})
  const library = {
    title:'Game Boy Advance', libraryPreview:true, kickerRight:'Last played', selected:0, revealThrough:2, aside:{art:'cartGBA'},
    items:[{label:'Emerald', action:'Resume', libraryTitle:true}, {label:'  Resume', action:'12m', accent:true},
      {label:'  Slot 1', action:'Load', accent:true}, {label:'Metroid', action:'Play', libraryTitle:true}],
    shortcuts:{full:[{key:'Enter',label:'Resume'},{key:'→',label:'Saves'},{key:'Esc',label:'Back'}], short:[{key:'Enter',label:'Resume'},{key:'Esc',label:'Back'}]}
  }
  const picker = {
    mode:'picker', top:0, itemOffset:0, prompt:true, title:'Add game', extensions:['.gba','.zip'],
    directory:'~/Downloads', listing:true, field:{before:'',after:''},
    items:[{id:'folder',label:'Roms/'},{id:'file',label:'Emerald.gba'}],
    shortcuts:{full:[{key:'Enter',label:'Preview'},{key:'P',label:'Places'},{key:'Esc',label:'Back'}], short:[{key:'Enter',label:'Preview'},{key:'Esc',label:'Back'}]}
  }
  const settings = {
    title:'Settings', leftWidth:46, fixedNote:true, aside:{art:'frame'},
    items:[{id:'layout', label:'Screen size', action:'< Fit >'}, {id:'volume', label:'Game volume', groupBreak:true, action:'60%'}, {id:'menuSize', label:'Menu size', action:'Large ↵'}],
    footer:[{key:'↑ ↓',label:'Move'},{key:'Enter',label:'Open'},{key:'Esc',label:'Back'}], shortFooter:[{key:'Enter',label:'Open'},{key:'Esc',label:'Back'}]
  }
  const confirm = {
    mode:'confirm-game', title:'Emerald.gba', description:'Your original stays in place.', items:[],
    aside:{art:'cartGBA'}, footer:[{key:'Enter',label:'Add to library'},{key:'Esc',label:'Back'}]
  }
  const pages = [
    ['home', home.model, /Open/, /Quit/], ['deck', deck.model, /Choose/, /Back/],
    ['library', library, /Resume/, /Back/], ['picker', picker, /Preview/, /Back/],
    ['settings', settings, /Open/, /Back/], ['pause', pause.model, /Select/, /Resume/],
    ['confirm', confirm, /Add to library/, /Back/]
  ]

  // Roomy Kitty 200x56, resize to 80x24 and back, and tight 60x16 text-only fallback.
  for (const [name, model, primaryRe, backRe] of pages) {
    const compact = menuPage({...model, menuSize:'compact'}, roomy)
    const standard = menuPage({...model, menuSize:'standard'}, roomy)
    const large = menuPage({...model, menuSize:'large'}, roomy)
    const shrunk = menuPage({...model, menuSize:'large'}, small)
    const restored = menuPage({...model, menuSize:'large'}, roomy)
    const tight = menuPage({...model, menuSize:'large'}, textSmall)
    for (const [page, cols, rows] of [[compact,200,56],[standard,200,56],[large,200,56],[shrunk,80,24],[restored,200,56],[tight,60,16]]) {
      assertFitsPane(page, cols, rows)
      assert.match(page.plain.join(' '), primaryRe, name)
      assert.match(page.plain.join(' '), backRe, name)
    }
    assert.equal(compact.menuScale, 1)
    assert.equal(compact.labels, undefined)
    assert.equal(shrunk.menuScale, 1)
    assert.equal(shrunk.labels, undefined)
    assert.equal(restored.menuScale, 3)
    if (name === 'home') {
      assert.equal(compact.lettering, null)
      assert.deepEqual([compact.stride, standard.stride, large.stride, shrunk.stride], [1, 3, 4, 3])
      assert.deepEqual([compact.art.banner.height, standard.art.banner.height, large.art.banner.height], [7, 14, 16])
      assert.ok(homeLine(large.lines[large.first], {width:large.lettering[0].width*8, height:large.lettering[0].height*16}, false))
    } else {
      assert.equal(standard.menuScale, 2)
      assert.equal(large.menuScale, 3)
      assert.ok(large.labels.every(l => l.height === 3 && menuLine(l.runs, palette)))
      for (const l of large.labels) for (const a of Object.values(large.art ?? {}))
        assert.ok(l.left + l.width <= a.x || a.x + a.width <= l.left || l.top + l.height <= a.y || a.y + a.height <= l.top)
    }
  }

  // Absent menuSize defaults to Standard and caps enlargement on 320x90 / 425x110; explicit Auto still scales up.
  const defaultPause = menuPage(pause.model, {columns:320, rows:90, protocol:'kitty'})
  assert.equal(defaultPause.menuSize, 'standard')
  assert.equal(defaultPause.menuScale, 2)
  assert.equal(menuPage(home.model, {columns:425, rows:110, protocol:'kitty'}).art.banner.height, 14)
  assert.equal(menuPage({...pause.model, menuSize:'auto'}, {columns:320, rows:90, protocol:'kitty'}).menuScale, 4)
  assert.equal(menuPage({...home.model, menuSize:'auto'}, {columns:425, rows:110, protocol:'kitty'}).art.banner.height, 21)
  assert.equal(menuPage({...pause.model, menuSize:'standard'}, {columns:320, rows:90, protocol:'kitty'}).menuScale, 2)
  assert.equal(menuPage({...pause.model, menuSize:'large'}, {columns:320, rows:90, protocol:'kitty'}).menuScale, 4)
  assert.equal(menuPage({...home.model, menuSize:'standard'}, {columns:425, rows:110, protocol:'kitty'}).art.banner.height, 14)

  // Console deck reports its actual virtual carouselStride across sizes and consoleMenu consumes it on paint.
  for (const [menuSize, expectedScale, gridCols] of [['compact', 1, 200], ['standard', 2, 100], ['large', 3, 66]]) {
    const page = menuPage({...deck.model, menuSize}, roomy)
    assert.equal(page.menuScale, expectedScale)
    const cards = Object.values(page.art)
    assert.equal(cards.length, 3)
    assert.ok(Number.isInteger(page.carouselStride) && page.carouselStride > 0)
    assert.ok(Math.abs((cards[1].x - cards[0].x) - Math.round(page.carouselStride * roomy.columns / gridCols)) <= 1)
  }
  let clock = 0
  const profiles = new Map([['gba',{label:'GBA',status:'ready',count:1}],['nes',{label:'NES',status:'ready',count:1}],
    ['snes',{label:'SNES',status:'planned',count:0}],['gb',{label:'GB',status:'planned',count:0}]])
  const anim = consoleMenu({pane:{protocol:'kitty'}, profiles, now:() => clock, changed() {}})
  const largeDeck = menuPage({...anim.model, menuSize:'large'}, roomy)
  anim.painted({visible:true, wide:true, accepts:true, columns:roomy.columns, rows:roomy.rows, carouselStride:largeDeck.carouselStride})
  hit(anim, 'right')
  clock = 75
  assert.equal(anim.animating, true)
  clock = 160
  assert.equal(anim.animating, false)
  anim.close()

  // Blocks Home paints full buttons while other screens adapt row spacing.
  for (const [model, expectedLarge] of [[home.model, 7], [pause.model, 2], [library, 2], [settings, 2]]) {
    assert.equal(menuPage({...model, menuSize:'compact'}, textRoomy).stride, 1)
    assert.equal(menuPage({...model, menuSize:'large'}, textRoomy).stride, expectedLarge)
  }
  const stepped = menuPage({
    mode:'form', title:'Back up and reset', menuSize:'large',
    consequence:'Keep all game saves while copying settings before removing overrides. '.repeat(7).trim(),
    items:[{id:'cancel', label:'Cancel'}, {id:'reset', label:'Back up and reset'}],
    footer:[{key:'Enter', label:'Choose'}, {key:'Esc', label:'Cancel'}]
  }, roomy)
  assertFitsPane(stepped, roomy.columns, roomy.rows)
  assert.ok(stepped.menuScale < 3)
  assert.match(stepped.plain.join(' '), /Choose.*Cancel/)
})
