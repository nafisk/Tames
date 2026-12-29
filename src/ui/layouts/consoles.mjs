import {clean} from './width.mjs'
import {renderFooter} from './footer.mjs'
import {menuLayout} from './menu.mjs'

const graphemes = new Intl.Segmenter('en', {granularity:'grapheme'})
const clamp = (n, low, high) => Math.max(low, Math.min(high, n))

export function carouselStride(columns, rows, protocol, count = 3) {
  const scale = Math.min(4, Math.floor(columns / 80), Math.floor(rows / 22))
  const cols = scale >= 2 && protocol === 'kitty' ? Math.max(96, Math.floor(columns / scale)) : columns
  const pad = Math.min(16, 4 + Math.max(0, Math.floor((cols - 100) / 8) * 2))
  const gutter = Math.min(6, 2 + Math.max(0, Math.floor((cols - 104) / 16)))
  const colW = Math.min(52, Math.floor((cols - pad - gutter * (count - 1)) / count))
  return colW + gutter
}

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
  const {columns, rows, width, wrap, put, putPill, finish, selected} = surface
  const {items} = model
  const graphics = !model.catalog || (model.color !== false &&
    ['kitty','sixel'].includes(surface.protocol ?? model.aside?.protocol))
  const minColumns = model.catalog && !model.warning ? 80 : 94
  const hasArt = graphics && model.aside?.art === 'deck' && columns >= minColumns && rows >= 22
  if (!hasArt || !items.length) {
    const footer = [{key:'↑ ↓', label:'Move'}, {key:'Enter', label:'Choose'}, {key:'Esc', label:'Back'}]
    return menuLayout({...model,aside:undefined}, surface, items.length > 1 ? footer : footer.slice(1))
  }
  const count = Math.min(3,items.length)
  const maxTop = Math.max(0, items.length - count)
  const baseTop = clamp(selected - 1, 0, maxTop)
  const scaled = Boolean(model.catalog || model.shortcuts)
  const roomy = scaled && columns >= 120 && rows >= 34
  const pad = scaled ? Math.min(16, 4 + Math.max(0, Math.floor((columns - 100) / 8) * 2)) : 4
  const gutter = scaled ? Math.min(6, 2 + Math.max(0, Math.floor((columns - 104) / 16))) : 2
  const colW = Math.min(scaled ? 52 : 30, Math.floor((columns - pad - gutter * (count - 1)) / count))
  const stageW = colW * count + gutter * (count - 1)
  const left = Math.floor((columns - stageW) / 2)
  const headerGap = roomy || (model.catalog && rows >= 24) ? 3 : 2
  const labelGap = roomy ? 2 : 1
  const footerGap = roomy ? 4 : 3
  const noticeH = (model.catalog || model.notice || model.warning) ? 2 : 0
  const chrome = headerGap + labelGap + 2 + noticeH + footerGap + 1
  const artH = scaled
    ? Math.min(20, Math.max(8, Math.min(rows - chrome - 1, Math.floor(rows * 0.46))), Math.max(10, Math.round(colW * 0.42)))
    : Math.min(11, Math.max(8, rows - 12))
  const totalH = chrome + artH
  const topY = Math.max(1, Math.floor((rows - totalH) / 2))
  const title = clean(model.title)
  const artTop = topY + headerGap
  const nameRow = artTop + artH + labelGap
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
        art['console-' + i] = {image:item.art, x:cx, y:artTop, width:colW, height:artH, align:'center',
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
    const bottom = Math.min(rows - 2, subRow + noticeH + footerGap)
    const deckFooter = [
      {key:'← →', label:'Move'},
      {key:'Enter', label:'Choose'},
      {key:'Esc', label:'Back'}
    ]
    renderFooter(put, width, left, bottom, stageW, model, deckFooter)
    return finish({wide:true, accepts:true, top, count, selected, selectedRow, left, first:nameRow, stride:1, art})
  }

  const offset = clamp(Number.isFinite(model.carousel?.offset) ? model.carousel.offset : baseTop, 0, maxTop)
  const slot = clamp(Number.isFinite(model.carousel?.slot) ? model.carousel.slot : selected - offset, 0, Math.max(0, count - 1))
  const bump = clamp(Number.isFinite(model.carousel?.bump) ? model.carousel.bump : 0, -1, 1)
  const bumpCells = Math.round(bump * 2)
  const top = clamp(Math.round(offset), 0, maxTop)
  const displaySelected = clamp(Math.round(offset + slot), 0, items.length - 1)
  const kicker = (displaySelected + 1) + ' / ' + items.length
  const strideX = colW + gutter
  const shift = Math.round(offset * strideX) - bumpCells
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
        ...(clipped && {frame: {x: cx, width: colW}})
      }
    }
    const rawName = clean(item.label)
    const nameW = Math.min(colW, width(rawName))
    const nx = cx + Math.floor((colW - nameW) / 2)
    const tone = current ? 'selected' : item.disabled ? 'muted' : 'text'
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
  const markCenterX = left + Math.round(slot * strideX) + bumpCells + Math.floor(colW / 2)
  const markX = clamp(markCenterX - Math.floor(markW / 2), left, stageRight - markW)
  put(markX, markRow, '━'.repeat(markW), 'selected', markW)

  const bottom = Math.min(rows - 2, subRow + noticeH + footerGap)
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
  return finish({
    wide: true, accepts: true, top, count, selected, displaySelected,
    offset, slot, selectedRow, markRow, left, first: nameRow, stride: 1, art, artSlots: count
  })
}
