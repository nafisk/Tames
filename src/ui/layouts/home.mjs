import {clean, menuSizePlan} from './width.mjs'
import {renderFooter} from './footer.mjs'
import {listWindow} from './library.mjs'

// Compact panes draw the wordmark as terminal cells.
const textWordmark = [
  ['▀▀█▀▀', '  ▄▄▄  ▄▄ ▄▄  ▄▄▄  ▄▄▄'],
  ['  █  ', ' █▄▄█  █ █ █ █▄▄█ ▀▄▄ '],
  ['  █  ', ' ▀▄▄▀▄ █ █ █ ▀▄▄  ▄▄▀ ']
]

function putWordmark({put, width}, left, y) {
  for (const [initial, rest] of textWordmark) {
    put(left, y, initial, 'brandT')
    put(left + width(initial), y, rest, 'brandRest')
    y++
  }
}

function blocksLogoSize(columns, rows, tier) {
  if (columns < 96 || rows < 28) return
  // Use whole multiples of the 42 by 11 logo. Each cell holds two pixel rows.
  let scale = 1
  if (tier !== 'compact' && columns >= 140 && rows >= 36) scale = 2
  if ((tier === 'large' || tier === 'auto') && columns >= 200 && rows >= 52) scale = 3
  return {width:42 * scale, height:Math.ceil(11 * scale / 2)}
}

export function compactHome(model, surface) {
  const {columns, rows, width, wrap, put, putPill, finish, selected} = surface
  const {items, subtitle, title} = model
  const plan = menuSizePlan(surface.menuSize ?? model.menuSize, {
    columns, rows, protocol:surface.protocol, color:model.color !== false, maxScale:surface.maxScale
  })
  const density = plan.density
  const capped = surface.maxScale != null
  const tier = density === 'compact' ? 'compact'
    : capped && plan.scale <= 2 ? 'standard'
    : density
  const center = cells => Math.floor((columns - cells) / 2)
  const notes = (wrap(clean(model.warning), Math.min(columns - 2, 54)) ?? []).slice(0, rows - 2)
  const room = rows - notes.length - 1
  const color = model.color !== false
  const hasArt = model.aside?.art === 'home' && color
  const blocks = surface.protocol === 'blocks'
  const graphicsProtocol = ['kitty', 'sixel'].includes(surface.protocol)
  const minColumns = (hasArt && graphicsProtocol) || (blocks && color) ? 80 : 94
  const roomy = !notes.length && columns >= minColumns && rows >= 22
  const graphics = roomy && hasArt && graphicsProtocol
  const blocksLogo = blocks && roomy && hasArt ? blocksLogoSize(columns, rows, tier) : null
  const useWordmark = blocks && color && roomy && !blocksLogo
  // Share the global menu size policy across Home banner, row stride, and lettering.
  const baseLimit = tier === 'compact' ? 7
    : tier === 'standard' ? 14
    : tier === 'large' && surface.protocol === 'kitty'
      ? Math.max(16, Math.min(24, Math.floor(columns / 12), Math.floor(rows / 3.5)))
    : surface.protocol === 'kitty'
      ? Math.max(14, Math.min(21, Math.floor(columns / 14), Math.floor(rows / 4)))
      : 14
  const limit = capped && plan.scale === 3 ? Math.min(baseLimit, tier === 'large' ? 18 : 17) : baseLimit
  const heightRatio = tier === 'large' ? 0.30 : 0.28
  const bannerH = graphics
    ? Math.max(7, Math.min(limit, Math.floor(columns * 0.48 * 7 / 36), Math.floor(rows * heightRatio)))
    : 0
  const bannerW = Math.round(bannerH * 36 / 7)
  const headerW = graphics ? bannerW : blocksLogo ? blocksLogo.width : 0
  const usable = Math.min(columns - 2, Math.max(54, headerW))
  // Never split the wordmark from its subtitle. Give focus and Esc priority.
  const header = graphics ? bannerH
    : blocksLogo ? blocksLogo.height + 2
    : useWordmark ? textWordmark.length + 2
    : room >= 3 && width(subtitle) <= usable ? 2 : 0
  const gap = tier === 'compact'
    ? (roomy ? 1 : 0)
    : !roomy ? (room >= header + (tier === 'large' ? 6 : 8) ? 2 : 0)
    : blocks && (tier !== 'large' || blocksLogo) ? (rows >= 42 ? 3 : 2)
    : rows >= 42 ? 4 : rows >= 30 ? 3 : 2
  let before = header + (header ? gap : 0) + notes.length + (gap && notes.length ? 1 : 0)
  const maxList = rows - 1 - before - gap
  let {top, count, stride, itemsSpan} = listWindow(model, surface, maxList)
  // Half blocks fit two pixel rows per cell. Reserve five rows for the
  // subtitle and seven per button before enlarging any of the choices.
  const buttonRows = 7
  const footerWidth = 240
  const remaining = maxList - count * buttonRows - 4
  const blockLetters = blocksLogo && tier !== 'compact' && surface.maxScale !== 1 &&
    columns >= 140 && count === items.length && remaining >= 0
  const blockFooter = blockLetters && columns >= footerWidth && remaining >= 4
  if (blockLetters) {
    before += 4
    stride = buttonRows
    itemsSpan = count * stride
  } else if (tier === 'compact') {
    stride = 1
    itemsSpan = count > 0 ? count : 0
  } else if (tier === 'large' && count === items.length && count > 1) {
    const target = graphics && plan.scale >= 3 ? Math.max(4, Math.ceil(bannerH / 4))
      : graphics && plan.scale >= 2 ? Math.max(3, Math.ceil(bannerH / 4))
      : 3
    for (let s = target; s >= 2; s--) {
      if ((count - 1) * s + 1 <= maxList - (s >= 4 ? Math.ceil(s / 2) : 0)) {
        stride = s
        itemsSpan = (count - 1) * stride + 1
        break
      }
    }
  } else if (roomy && !blocks && count === items.length && count > 1 && stride === 2 && rows >= 34 && (count - 1) * 3 + 1 <= maxList) {
    stride = tier === 'standard' ? 3 : Math.max(3, Math.ceil(bannerH / 5))
    itemsSpan = (count - 1) * stride + 1
  }
  const canLetter = graphics && surface.protocol === 'kitty' && surface.maxScale !== 1 && tier !== 'compact' &&
    (tier === 'large' ? plan.scale >= 2 && bannerH >= 10 && stride >= 3
      : tier === 'standard' ? plan.scale >= 2 && bannerH >= 11 && stride >= 3
      : bannerH >= 11 && stride >= 3)
  const tail = canLetter ? Math.ceil(stride / 2) : blockFooter ? 5 : 1
  const y = Math.max(0, Math.floor((rows - before - itemsSpan - gap - tail) / 2))
  const first = y + before + (blockLetters ? 3 : 0)
  const lettering = canLetter || blockLetters ? [] : null
  function putSubtitle(row) {
    const sx = center(width(subtitle))
    const split = subtitle.lastIndexOf(' ') + 1
    put(sx, row, subtitle.slice(0, split), 'tagMain')
    put(sx + width(subtitle.slice(0, split)), row, subtitle.slice(split), 'tagGold')
  }
  let art
  if (graphics) {
    // Allow Sixel to scale down to imageBudget instead of dropping the banner.
    const image = model.cursorHidden ? 'bannerNoCursor' : 'banner'
    art = {banner:{image, x:center(bannerW), y, width:bannerW, height:bannerH, align:'center', card:true}}
  } else if (blocksLogo) {
    art = {banner:{image:'logo', x:center(blocksLogo.width), y, width:blocksLogo.width, height:blocksLogo.height, align:'center'}}
    const row = y + blocksLogo.height + 1
    putSubtitle(row)
    if (blockLetters) lettering.push({row, subtitle:true, left:center(126), top:row, width:126, height:5})
  } else if (useWordmark) {
    putWordmark(surface, center(width(textWordmark[0].join(''))), y)
    putSubtitle(y + textWordmark.length + 1)
  } else if (header) {
    const x = center(width(title))
    put(x, y, title[0], 'brandT')
    put(x + 1, y, title.slice(1), 'brandRest')
    putSubtitle(y + 1)
  }
  notes.forEach((line, i) => put(center(width(line)), y + header + (header ? gap : 0) + i, line, 'error'))
  const labelW = Math.max(0, ...items.map(item => width(item.label)))
  const pill = roomy && color
  let pillWidth = graphics ? Math.round(bannerW * 0.5) : 32
  if (blocks) {
    const minimum = tier === 'compact' ? 24 : tier === 'large' ? 44 : 32
    pillWidth = Math.max(minimum, Math.round(headerW * 0.45))
  }
  const size = pill
    ? Math.min(usable, Math.max(labelW + (tier === 'compact' ? 6 : 10), pillWidth))
    : Math.min(usable, 2 + labelW)
  const left = center(size)
  // Reserve extra space for the controls at larger zooms. The original
  // rows remain available when a terminal cannot fit the graphics.
  function largeText(row, footer = false) {
    if (!lettering) return
    if (blockLetters) {
      if (!footer) lettering.push({row, left:center(104), top:row - 3, width:104, height:stride})
      else if (blockFooter) lettering.push({row, footer, left:center(footerWidth), top:row, width:footerWidth, height:5})
      return
    }
    // A 104-pixel button at 3x needs 39 eight-pixel cells; 4x needs 52.
    const buttonMin = tier === 'large' && stride >= 4 ? 52 : 39
    const footerMin = tier === 'large' && stride >= 4 ? 88 : 64
    const boxW = Math.min(columns, footer
      ? Math.max(footerMin, tier === 'large' && stride >= 4 ? Math.ceil(bannerW * 1.15) : bannerW)
      : Math.max(buttonMin, Math.ceil(bannerW * (tier === 'large' && stride >= 4 ? 0.65 : 0.62))))
    const top = Math.max(0, Math.min(rows - stride, row - Math.floor(stride / 2)))
    lettering.push({row, footer, left:center(boxW), top, width:boxW, height:stride})
  }
  for (let i = top; i < top + count; i++) {
    const row = first + (i - top) * stride
    const {id, label} = items[i]
    const text = width(label) <= size - (pill ? 4 : 2) ? label : {console:'Consoles', repair:'Repair'}[id] ?? label
    if (pill) {
      if (i === selected) {
        if (model.nudge) {
          const cleanText = clean(text)
          const pad = Math.max(0, size - 3 - width(cleanText))
          put(left, row, '  ▸' + cleanText + ' '.repeat(pad), 'pill', size)
        } else {
          putPill(left, row, size, '▸', text)
        }
      } else put(left + 3, row, text, 'text', size - 3)
    } else {
      if (i === selected) put(left + (model.nudge ? 1 : 0), row, '▸', 'selected')
      put(left + 2, row, text, i === selected ? 'selected' : 'text', size - 2)
    }
    largeText(row)
  }
  const footer = y + before + itemsSpan + gap
  renderFooter(put, width, center(usable), footer, usable, model)
  largeText(footer, true)
  const selectedRow = first + (selected - top) * stride
  return finish({wide:graphics, accepts:true, top, count, selected, selectedRow, left, first, stride, art, lettering})
}

export function homeLayout(model, {columns, rows, width, wrap, put, finish, selected, menuSize = 'auto'}) {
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
    const stride = menuSize === 'compact' ? 1 : 2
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
      banner: {image:model.cursorHidden ? 'bannerNoCursor' : 'banner', x:left, y:contentTop, width:Math.min(leftW, 36), height:bannerH, align:'left'},
      handheld: {image:'handheld', x:rightX, y:handheldY, width:rightW, height:handheldH, align:'center'},
      traveler: {image:'traveler', x:left + (model.nudge ? 1 : 0), y:Math.max(topY, selectedRow - 1), width:6, height:3, align:'center'}
    }
    return finish({wide:true, accepts:true, top:0, count:items.length, selected, selectedRow, left, first, stride, art})
  }
  // Compact / text-only Home: tight centered 34-cell block
  const warningLines = model.warning ? (wrap(clean(model.warning), Math.min(columns - 2, 54)) ?? []) : []
  const stageW = Math.min(columns - 2, warningLines.length ? 54 : 34)
  const left = Math.floor((columns - stageW) / 2)
  const bigBanner = rows >= 17 && stageW >= 28
  const stride = menuSize === 'compact' ? 1
    : menuSize === 'large' && !warningLines.length && rows >= 14 + items.length * 3 ? 3
    : rows >= 18 && !warningLines.length ? 2 : 1
  const menuH = Math.max(1, items.length * stride - (stride > 1 ? 1 : 0))
  const headerH = (bigBanner ? 4 : 1) + 1 + (warningLines.length ? warningLines.length + 1 : 0)
  const footerGap = rows >= 20 ? 3 : 2
  const totalH = headerH + 2 + menuH + footerGap + 1
  const topY = Math.max(1, Math.floor((rows - totalH) / 2))
  let y = topY
  if (bigBanner) {
    putWordmark({put, width}, left, y)
    y += textWordmark.length + 1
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
      put(left + (model.nudge ? 1 : 0), ry, '▸', 'selected', 2)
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
