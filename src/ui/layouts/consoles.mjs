import {clean} from './width.mjs'
import {renderFooter} from './footer.mjs'
import {menuLayout} from './menu.mjs'

const graphemes = new Intl.Segmenter('en', {granularity:'grapheme'})
const clamp = (n, low, high) => Math.max(low, Math.min(high, n))

function putClipped(put, width, x, y, text, tone, minX, maxX) {
  if (x >= maxX) return
  let col = x, drawX = null, out = ''
  for (const {segment} of graphemes.segment(text)) {
    const w = width(segment)
    if (col + w > maxX) break
    if (col >= minX) {
      if (drawX === null) drawX = col
      out += segment
    }
    col += w
  }
  if (out) put(drawX, y, out, tone, maxX - drawX)
}

export function consoleLayout(model, surface) {
  const {columns, rows, width, wrap, put, putPill, finish, selected, menuSize = 'auto', scale = 1} = surface
  const {items} = model
  const blocks = surface.protocol === 'blocks'
  const graphics = !model.catalog || (model.color !== false &&
    (blocks || ['kitty','sixel'].includes(surface.protocol ?? model.aside?.protocol)))
  const scaledDeck = scale >= 2 && model.catalog && !model.warning
  const minColumns = scaledDeck ? 60 : (model.catalog && !model.warning ? 80 : 94)
  const minRows = scaledDeck ? 16 : 22
  const hasArt = graphics && model.aside?.art === 'deck' && columns >= minColumns && rows >= minRows
  if (!hasArt || !items.length) {
    const footer = [{key:'↑ ↓', label:'Move'}, {key:'Enter', label:'Choose'}, {key:'Esc', label:'Back'}]
    return menuLayout({...model,aside:undefined}, surface, items.length > 1 ? footer : footer.slice(1))
  }
  const count = Math.min(3,items.length)
  const maxTop = Math.max(0, items.length - count)
  const baseTop = clamp(selected - 1, 0, maxTop)
  const scaled = Boolean(model.catalog || model.shortcuts)
  const compact = menuSize === 'compact'
  const roomy = !compact && scaled && (menuSize === 'large' ? columns >= 100 && rows >= 28 : columns >= 120 && rows >= 34)
  const pad = scaled ? (compact ? 4 : Math.min(16, 4 + Math.max(0, Math.floor((columns - 100) / 8) * 2))) : 4
  const gutter = scaled ? (compact ? 2 : Math.min(6, 2 + Math.max(0, Math.floor((columns - 104) / 16)))) : 2
  const headerGap = compact ? 2 : roomy || (model.catalog && rows >= 24) ? 3 : 2
  const labelGap = roomy ? 2 : 1
  const noticeH = (model.notice || model.warning) ? 2 : (model.catalog ? (rows < 22 ? 1 : 2) : 0)
  const blockCards = blocks && model.catalog && !compact
  const lettering = blockCards && !model.warning && surface.maxScale !== 1 &&
    columns >= 160 && rows >= 44 && items.every(({id}) => /^[a-z]{2,4}$/.test(id)) ? [] : undefined
  const footerGap = compact || rows < 22 ? 2 : roomy && !lettering ? 4 : 3
  // Home's seven-pixel type takes five rows including padding.
  const headingH = lettering ? 5 : 0
  const footerH = lettering ? 5 : 1
  const chrome = headerGap + labelGap + headingH + 2 + noticeH + footerGap + footerH
  const blockAspect = 1.45 * 2 // Two vertical pixels per half-block cell.
  const minArtH = rows < 22 ? 6 : 8
  const maxArtH = blockCards
    ? Math.min(36, rows - chrome - 1, Math.floor(rows * 0.56))
    : Math.min(compact ? 14 : 20, Math.max(minArtH, Math.min(rows - chrome - 1, Math.floor(rows * 0.46))))
  const maxColW = blockCards ? Math.round(maxArtH * blockAspect) : !scaled ? 30 : compact ? 40 : 52
  const colW = Math.min(maxColW, Math.floor((columns - pad - gutter * (count - 1)) / count))
  const strideX = colW + gutter
  const stageW = colW * count + gutter * (count - 1)
  const left = Math.floor((columns - stageW) / 2)
  const artH = scaled
    ? Math.min(maxArtH, blockCards ? Math.round(colW / blockAspect) : Math.max(10, Math.round(colW * 0.42)))
    : Math.min(11, Math.max(8, rows - 12))
  const totalH = chrome + artH
  const topY = Math.max(rows < 22 ? 0 : 1, Math.floor((rows - totalH) / 2))
  const title = clean(model.title)
  const artTop = topY + headerGap
  const nameRow = artTop + artH + labelGap + headingH
  const subRow = nameRow + 1
  const art = {}
  const selectedRow = nameRow

  // Preserve the legacy 3-card v1 deck unchanged.
  if (!model.catalog) {
    const top = baseTop
    put(left + Math.floor((stageW - width(title)) / 2), topY, title, 'title', stageW)
    const pill = roomy && model.color !== false
    for (let i = 0; i < count; i++) {
      const item = items[top + i]
      const cx = left + i * (colW + gutter)
      const current = top + i === selected
      if (item.art) {
        art['console-' + i] = {image:item.art, x:cx, y:artTop, width:colW, height:artH, align:'center', transparent:true,
          ...(scaled && {card:true})}
      }
      const rawName = clean(item.label)
      const nameW = Math.min(colW - 4, width(rawName))
      const nx = cx + Math.floor((colW - nameW) / 2)
      const tone = current ? 'selected' : item.disabled ? 'muted' : 'text'
      if (current && pill && nx >= cx + 3 && nameW + 6 <= colW) {
        putPill(nx - 3, nameRow, nameW + 6, '▸', rawName)
      } else {
        if (current && nx >= cx + 2) put(nx - 2, nameRow, '▸', 'selected', 2)
        put(nx, nameRow, rawName, tone, colW - (nx - cx))
      }
      if (item.action) {
        const act = clean(item.action)
        const ax = cx + Math.max(0, Math.floor((colW - Math.min(colW, width(act))) / 2))
        const subTone = current && !item.disabled ? 'detail' : current ? 'quiet' : 'muted'
        put(ax, subRow, act, subTone, colW)
      }
    }
    if (model.notice || model.warning) {
      const message = wrap(clean(model.warning || model.notice), stageW)
      for (const [i,line] of message.slice(0,2).entries()) {
        const x = left + Math.floor((stageW - width(line)) / 2)
        put(x, subRow + 2 + i, line, model.warning ? 'error' : 'detail', stageW)
      }
    }
    const bottom = Math.min(rows - (rows < 22 ? 1 : 2), subRow + noticeH + footerGap)
    const deckFooter = [
      {key:'← →', label:'Move'},
      {key:'Enter', label:'Choose'},
      {key:'Esc', label:'Back'}
    ]
    renderFooter(put, width, left, bottom, stageW, model, deckFooter)
    return finish({wide:true, accepts:true, top, count, selected, selectedRow, left, first:nameRow, stride:1, art})
  }

  // Cell decks jump directly to the selection, even mid-slide after a resize.
  const carousel = blocks ? undefined : model.carousel
  const offset = clamp(Number.isFinite(carousel?.offset) ? carousel.offset : baseTop, 0, maxTop)
  const slot = clamp(Number.isFinite(carousel?.slot) ? carousel.slot : selected - offset, 0, Math.max(0, count - 1))
  const top = clamp(Math.round(offset), 0, maxTop)
  const displaySelected = clamp(Math.round(offset + slot), 0, items.length - 1)
  const kicker = (displaySelected + 1) + ' / ' + items.length
  const shift = Math.round(offset * strideX)
  const stageRight = left + stageW
  const lift = headerGap >= 3 && artTop - topY >= 3 ? 1 : 0

  put(left, topY, title, 'title')
  put(left + stageW - width(kicker), topY, kicker, 'quiet')
  const middle = artTop + Math.floor(artH / 2)
  const arrowGap = roomy && left >= 3 ? 3 : 2
  if (offset > 1e-3) put(left - arrowGap, middle, '‹', 'quiet')
  if (offset < maxTop - 1e-3) put(left + stageW + arrowGap - 1, middle, '›', 'quiet')

  const firstVisible = Math.max(0, Math.floor(offset))
  const lastVisible = Math.min(items.length - 1, Math.ceil(offset) + count - 1)
  let artIndex = 0

  for (let i = firstVisible; i <= lastVisible; i++) {
    const item = items[i]
    const cx = left + i * strideX - shift
    const visX = Math.max(left, cx)
    const visEnd = Math.min(stageRight, cx + colW)
    const visW = visEnd - visX
    if (visW <= 0) continue

    const current = i === displaySelected
    if (item.art) {
      const clipped = visX !== cx || visW !== colW
      art['console-' + artIndex++] = {
        image: item.art,
        x: visX,
        y: current ? artTop - lift : artTop,
        width: visW,
        height: artH,
        align: 'center',
        card: true,
        transparent: true,
        ...(clipped && {frame: {x: cx, width: colW}})
      }
    }
    const rawName = clean(item.label)
    const nameW = Math.min(colW, width(rawName))
    const nx = cx + Math.floor((colW - nameW) / 2)
    const tone = current ? 'selected' : item.disabled ? 'muted' : 'text'
    lettering?.push({runs:[{text:item.id.toUpperCase(), tone}], subtitle:true,
      left:cx, top:nameRow - headingH, width:colW, height:headingH})
    putClipped(put, width, nx, nameRow, rawName, tone, Math.max(left, cx), Math.min(stageRight, cx + colW))
    if (item.action) {
      const act = clean(item.action)
      const actW = Math.min(colW, width(act))
      const ax = cx + Math.max(0, Math.floor((colW - actW) / 2))
      const subTone = current && !item.disabled ? 'detail' : 'muted'
      putClipped(put, width, ax, subRow, act, subTone, Math.max(left, cx), Math.min(stageRight, cx + colW))
    }
  }

  const markRow = subRow + 1
  const markW = Math.max(4, Math.min(10, Math.round(colW * 0.27)))
  const markCenterX = left + Math.round(slot * strideX) + Math.floor(colW / 2)
  const markX = clamp(markCenterX - Math.floor(markW / 2), left, stageRight - markW)
  put(markX, markRow, '━'.repeat(markW), 'selected', markW)

  const bottom = Math.min(rows - footerH - (rows < 22 ? 0 : 1), subRow + noticeH + footerGap)
  if (model.notice || model.warning) {
    const noticeY = roomy && markRow + 3 < bottom ? markRow + 2 : markRow + 1
    const message = wrap(clean(model.warning || model.notice), stageW)
    for (const [i,line] of message.slice(0,2).entries()) {
      if (noticeY + i >= bottom) break
      const x = left + Math.floor((stageW - width(line)) / 2)
      put(x, noticeY + i, line, model.warning ? 'error' : 'detail', stageW)
    }
  }

  const deckFooter = [
    {key:'← →', label:'Move'},
    {key:'Enter', label:'Choose'},
    {key:'Esc', label:'Back'}
  ]
  renderFooter(put, width, left, bottom, stageW, model, count > 1 ? deckFooter : deckFooter.slice(1))
  lettering?.push({row:bottom, footer:true, gap:2, left:0, top:bottom, width:columns, height:footerH})
  return finish({
    wide: !blocks, accepts: true, top, count, selected, displaySelected,
    offset, slot, selectedRow, markRow, left, first: nameRow, stride: 1,
    carouselStride: strideX, art, artSlots: count, lettering
  })
}
