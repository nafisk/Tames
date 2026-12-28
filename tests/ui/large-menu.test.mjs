import test from 'node:test'
import assert from 'node:assert/strict'
import {createTestRenderer} from '@opentui/core/testing'
import {homeMenu, homeShortcuts} from '../../src/ui/screens/home.mjs'
import {consoleMenu} from '../../src/ui/screens/console.mjs'
import {layout, cellTools, screenText} from '../../src/ui/layouts/layout.mjs'
import {homeArt, homeLine} from '../../src/ui/home-art.mjs'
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
  const profiles = new Map([['gba', {count: 3}], ['gbc', {count: 1}], ['gb', {count: 0}]])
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

  // Compact panes stay compact without art or pill bloat.
  for (const [columns, rows] of [[80, 24], [64, 20], [40, 14], [12, 5]]) {
    const compact = layout(home.model, {columns, rows, protocol: 'kitty'})
    assertFitsPane(compact, columns, rows)
    assert.equal(compact.art, undefined)
    assert.ok(compact.lines[compact.selectedRow].every(run => run.tone !== 'pill'))
    assert.match(compact.plain[compact.selectedRow], /▸ (Select console|Consoles)/)
  }
})

test('Home enlarges the glyphs, focus and shortcuts together while keeping the keyboard layout', () => {
  const menu = homeMenu({art:true, damaged:true}, homeShortcuts)
  for (const [columns, rows, button, hint] of [[160,44,21,14],[200,56,21,14],[425,110,35,21]]) {
    const pane = {columns,rows,protocol:'kitty'}
    hit(menu, 'home')
    for (const focus of ['Select console','Repair library','Settings','Quit']) {
      const page = layout(menu.model, pane)
      assertFitsPane(page, columns, rows)
      assert.ok(page.plain[page.selectedRow].includes('▸ ' + focus))
      assert.equal(page.lettering.length, 5)
      let last = page.art.banner.y + page.art.banner.height
      for (const box of page.lettering) {
        assert.ok(box.top >= last && box.top + box.height <= rows)
        assert.ok(box.left >= 0 && box.left + box.width <= columns)
        last = box.top + box.height
        const {pixels, width} = homeLine(page.lines[box.row],
          {width:box.width * 8, height:box.height * 16}, box.footer)
        const active = box.row === page.selectedRow
        assert.equal(pixels.includes(0xffffbf6b), active)
        // Count actual letter rows, independently of the surrounding button.
        if (!active && (box.footer || box.row === page.first)) {
          const ink = new Set()
          pixels.forEach((c, i) => {
            if (c === 0xfffff6e5) ink.add(Math.floor(i / width))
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
  assert.equal(homeLine([{text:'!',tone:'text'}],{width:360,height:48}),undefined)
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
    assert.ok(page.lines[page.selectedRow].some(run => run.tone === 'pill'))
    assert.ok(page.plain[page.selectedRow].includes('▸ ' + item.label))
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
  for (const [columns, rows] of [[94, 22], [108, 28], [120, 34], [120, 36], [160, 44], [200, 56]]) {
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

  for (const [columns, rows] of [[80, 24], [64, 20], [40, 18]]) {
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
        assert.equal(await art.place(homePage, {...pane, capacity:base + imageBytes('kitty',360,48)}), true)
        await view.renderOnce()
        art.finish(true)
        assert.deepEqual(renderer.root.getChildren(), [homeSurfaces[0]])
      }
      assert.equal(art.failed, false)

      const deck = makeCatalogDeck(protocol)
      const deckPage = layout(deck.model, pane)
      assert.equal(await art.place(deckPage, pane), true)
      await view.renderOnce()
      art.finish(true)
      const deckSurfaces = renderer.root.getChildren()
      assert.equal(deckSurfaces.length, 3)
      assert.ok(deckSurfaces.every(s => s.visible && s.image && s.effectiveProtocol === protocol))
      if (protocol === 'kitty') {
        assert.ok(deckSurfaces.every(s => s.width === 52 && s.height === 19))
      }
      assert.equal(art.failed, false)
    } finally {
      art.clear()
      await view.dispose()
    }
  })
}
