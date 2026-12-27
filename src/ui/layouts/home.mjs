import {clean} from './width.mjs'
import {renderFooter} from './footer.mjs'
import {listWindow} from './library.mjs'

export function compactHome(model, surface) {
  const {columns, rows, width, wrap, put, finish, selected} = surface
  const {items, subtitle, title} = model
  const usable = Math.min(columns - 2, 54)
  const center = cells => Math.floor((columns - cells) / 2)
  const notes = (wrap(clean(model.warning), usable) ?? []).slice(0, rows - 2)
  const room = rows - notes.length - 1
  const graphics = model.aside?.art === 'home' && model.color !== false && !notes.length &&
    columns >= 94 && rows >= 22
  // Never split the wordmark from its subtitle. Give focus and Esc priority.
  const header = graphics ? 7 : room >= 3 && width(subtitle) <= usable ? 2 : 0
  const gap = room >= header + 8 ? 2 : 0
  const before = header + (header ? gap : 0) + notes.length + (gap && notes.length ? 1 : 0)
  const {top, count, stride, itemsSpan} = listWindow(model, surface, rows - 1 - before - gap)
  const y = Math.floor((rows - before - itemsSpan - gap - 1) / 2)
  const first = y + before
  let art
  if (graphics) {
    art = {banner:{image:'banner', x:center(36), y, width:36, height:header, align:'center'}}
  } else if (header) {
    const x = center(width(title)), sx = center(width(subtitle))
    put(x, y, title[0], 'brandT')
    put(x + 1, y, title.slice(1), 'brandRest')
    const split = subtitle.lastIndexOf(' ') + 1
    put(sx, y + 1, subtitle.slice(0, split), 'tagMain')
    put(sx + width(subtitle.slice(0, split)), y + 1, subtitle.slice(split), 'tagGold')
  }
  notes.forEach((line, i) => put(center(width(line)), y + header + (header ? gap : 0) + i, line, 'error'))
  const size = Math.min(usable, 2 + Math.max(...items.map(item => width(item.label))))
  const left = center(size)
  for (let i = top; i < top + count; i++) {
    const row = first + (i - top) * stride
    const {id, label} = items[i]
    const text = width(label) <= size - 2 ? label : {console:'Consoles', repair:'Repair'}[id] ?? label
    if (i === selected) put(left, row, '▸', 'selected')
    put(left + 2, row, text, i === selected ? 'selected' : 'text', size - 2)
  }
  renderFooter(put, width, center(usable), first + itemsSpan + gap, usable, model)
  const selectedRow = first + (selected - top) * stride
  return finish({wide:graphics, accepts:true, top, count, selected, selectedRow, left, first, stride, art})
}

// Compact panes draw the wordmark as terminal cells.
const textWordmark = [
  ['▀▀█▀▀', '  ▄▄▄  ▄▄ ▄▄  ▄▄▄  ▄▄▄'],
  ['  █  ', ' █▄▄█  █ █ █ █▄▄█ ▀▄▄ '],
  ['  █  ', ' ▀▄▄▀▄ █ █ █ ▀▄▄  ▄▄▀ ']
]

export function homeLayout(model, {columns, rows, width, wrap, put, finish, selected}) {
  const {items} = model
  const hasArt = !!model.aside && model.aside.art === 'home' && !model.warning && columns >= 96 && rows >= 22
  if (hasArt) {
    const stageW = Math.min(columns - 4, 100)
    const stageH = Math.min(rows - 2, 23)
    const left = Math.floor((columns - stageW) / 2)
    const topY = Math.floor((rows - stageH) / 2)
    const leftW = Math.floor(stageW * 0.39)
    const gutter = 3
    const rightX = left + leftW + gutter
    const rightW = stageW - leftW - gutter
    const bannerH = 7
    const stride = 2
    const menuH = Math.max(1, items.length * stride - 1)
    const bodyH = bannerH + 2 + menuH
    const footerGap = 3
    const totalH = bodyH + footerGap + 1
    const contentTop = topY + Math.max(0, Math.floor((stageH - totalH) / 2))
    const first = contentTop + bannerH + 2
    const visible = items.map((item, i) => ({
      label: clean(item.label),
      current: i === selected,
      y: first + i * stride
    }))
    const indent = 7
    for (const {label, current, y} of visible) {
      put(left + indent, y, label, current ? 'selected' : 'text', leftW - indent)
    }
    const selectedRow = visible.find(r => r.current)?.y ?? first
    const lastItemY = visible.at(-1)?.y ?? first
    const bottom = Math.min(rows - 2, lastItemY + footerGap + 1)
    renderFooter(put, width, left, bottom, stageW, model)
    const handheldH = Math.min(bodyH + 2, 17)
    const handheldY = contentTop + Math.floor((bodyH - handheldH) / 2)
    const art = {
      banner: {image:'banner', x:left, y:contentTop, width:Math.min(leftW, 36), height:bannerH, align:'left'},
      handheld: {image:'handheld', x:rightX, y:handheldY, width:rightW, height:handheldH, align:'center'},
      traveler: {image:'traveler', x:left, y:Math.max(topY, selectedRow - 1), width:6, height:3, align:'center'}
    }
    return finish({wide:true, accepts:true, top:0, count:items.length, selected, selectedRow, left, first, stride, art})
  }
  // Compact / text-only Home: tight centered 34-cell block
  const warningLines = model.warning ? (wrap(clean(model.warning), Math.min(columns - 2, 54)) ?? []) : []
  const stageW = Math.min(columns - 2, warningLines.length ? 54 : 34)
  const left = Math.floor((columns - stageW) / 2)
  const bigBanner = rows >= 17 && stageW >= 28
  const stride = rows >= 18 && !warningLines.length ? 2 : 1
  const menuH = Math.max(1, items.length * stride - (stride > 1 ? 1 : 0))
  const headerH = (bigBanner ? 4 : 1) + 1 + (warningLines.length ? warningLines.length + 1 : 0)
  const footerGap = rows >= 20 ? 3 : 2
  const totalH = headerH + 2 + menuH + footerGap + 1
  const topY = Math.max(1, Math.floor((rows - totalH) / 2))
  let y = topY
  if (bigBanner) {
    for (const [tPart, restPart] of textWordmark) {
      put(left, y, tPart, 'brandT', stageW)
      put(left + width(tPart), y, restPart, 'brandRest', stageW - width(tPart))
      y++
    }
    y++ // 1 clean blank row below wordmark
  } else {
    put(left, y, 'T', 'brandT', 1)
    put(left + 1, y, 'ames', 'brandRest', stageW - 1)
    y++
  }
  const p1 = 'Games for your ', p2 = 'Terminal'
  if (width(p1 + p2) <= stageW) {
    put(left, y, p1, 'tagMain', stageW)
    put(left + width(p1), y, p2, 'tagGold', stageW - width(p1))
  } else {
    put(left, y, 'Games for your Terminal', 'tagMain', stageW)
  }
  y += 2
  if (warningLines.length) {
    for (const line of warningLines) put(left, y++, line, 'error', stageW)
    y++
  }
  const first = y
  let selectedRow = first
  for (let i = 0; i < items.length; i++) {
    const ry = first + i * stride
    const current = i === selected
    if (current) {
      selectedRow = ry
      put(left, ry, '▸', 'selected', 2)
      put(left + 2, ry, items[i].label, 'selected', stageW - 2)
    } else {
      put(left + 2, ry, items[i].label, 'text', stageW - 2)
    }
  }
  const lastY = first + (items.length - 1) * stride
  const bottom = Math.min(rows - 1, lastY + footerGap + 1)
  renderFooter(put, width, left, bottom, Math.max(stageW, Math.min(columns - left - 1, 44)), model)
  return finish({wide:false, accepts:true, top:0, count:items.length, selected, selectedRow, left, first, stride})
}
