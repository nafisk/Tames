import {clean} from './width.mjs'

const graphemes = new Intl.Segmenter('en', {granularity:'grapheme'})

export function fitTitle(title, room, width) {
  if (width(title) <= room) return title
  let tail = '', head = '', left = room - width('…')
  const parts = Array.from(graphemes.segment(title), part => part.segment)
  // Leave space for a short ID, including its distinguishing last digit.
  while (parts.length && left > room / 3) {
    const next = parts.pop()
    if (width(next) > left) break
    tail = next + tail
    left -= width(next)
  }
  for (const next of parts) {
    left -= width(next)
    if (left < 0) break
    head += next
  }
  return head + '…' + tail
}

// The library sends a slice of a longer list. Keep focus and scroll in
// absolute row numbers while indexing only the entries we received.
export function listWindow(model, {rows, total, selected, menuSize = 'auto', scale = 1}, maxContentRows) {
  const {items} = model
  const isForm = model.mode === 'form'
  const compact = menuSize === 'compact'
  const large = menuSize === 'large'
  const hasGroups = !compact && items.some(item => item.groupBreak)
  const groupGapCount = hasGroups ? items.filter(item => item.groupBreak).length : 0
  let stride = 1
  if (compact) {
    stride = 1
  } else if (large && total > 0) {
    if (hasGroups) {
      if ((items.length - 1) * 2 + 1 + groupGapCount <= maxContentRows) stride = 2
    } else if (isForm) {
      if ((items.length - 1) * 2 + 1 <= maxContentRows) stride = 2
    } else {
      const target = Math.min(total, 6)
      if ((target - 1) * 2 + 1 <= maxContentRows && (rows >= 20 || scale >= 2)) stride = 2
    }
  } else if (!model.libraryPreview && !isForm && !hasGroups && total > 0 && total <= 6 &&
      maxContentRows >= total * 2 && rows >= 20) {
    stride = 2
  }
  const offset = model.itemOffset ?? 0
  const hasTree = items.some(item => item.summary || item.treeChild)
  if (hasTree && items.length) {
    const at = i => items[i - offset]
    const itemHeight = item => item?.summary && maxContentRows >= 2 ? 2 : 1
    const gapBetween = (prev, curr) => {
      if (curr?.treeChild) return 0
      if (prev?.treeChild) return Math.max(1, stride - 1)
      return (stride - 1) + (hasGroups && curr?.groupBreak ? 1 : 0)
    }
    const span = (from, to) => {
      let used = 0
      for (let i = from; i <= to; i++) {
        if (i > from) used += gapBetween(at(i - 1), at(i))
        used += itemHeight(at(i))
      }
      return used
    }
    const endIdx = offset + items.length - 1
    const anchor = model.treeParent != null ? Math.max(offset, Math.min(selected, model.treeParent)) : selected
    const reveal = Math.min(endIdx, Math.max(selected, model.revealThrough ?? selected))
    let top = Math.max(offset, Math.min(anchor, model.top ?? 0))
    while (top < anchor && span(top, reveal) > maxContentRows) top++
    while (top < selected && span(top, selected) > maxContentRows) top++
    let count = 0, used = 0
    while (top + count <= endIdx) {
      const i = top + count
      const add = (count > 0 ? gapBetween(at(i - 1), at(i)) : 0) + itemHeight(at(i))
      if (count > 0 && used + add > maxContentRows) break
      used += add
      count++
    }
    while (top > offset && top + count - 1 === endIdx) {
      const add = itemHeight(at(top - 1)) + gapBetween(at(top - 1), at(top))
      if (used + add > maxContentRows) break
      top--
      count++
      used += add
    }
    const relOffsets = []
    let cursorRel = 0
    for (let i = top; i < top + count; i++) {
      if (i > top) cursorRel += gapBetween(at(i - 1), at(i))
      relOffsets.push(cursorRel)
      cursorRel += itemHeight(at(i))
    }
    const itemsSpan = count ? cursorRel : 0
    return {top, count, stride, itemsSpan, relOffsets}
  }
  const capacity = hasGroups
    ? Math.max(1, Math.min(items.length, Math.floor((maxContentRows - groupGapCount - 1) / stride) + 1))
    : Math.max(1, Math.min(items.length, Math.floor((maxContentRows - 1) / stride) + 1))
  // Reveal the dropdown without scrolling its focused row off the top.
  const end = model.revealThrough ?? selected
  const top = Math.max(offset, Math.min(Math.max(0, total - capacity), selected,
    Math.max(model.top ?? 0, end - capacity + 1)))
  const count = Math.min(capacity, items.length + offset - top)

  // Compute vertical span of the visible items (including group breaks)
  const relOffsets = []
  let cursorRel = 0
  for (let i = top; i < top + count; ++i) {
    const item = items[i - offset]
    if (i > top && hasGroups && item.groupBreak) cursorRel += 1
    relOffsets.push(cursorRel)
    cursorRel += stride
  }
  const itemsSpan = relOffsets.length ? (relOffsets.at(-1) + 1) : 0
  return {top, count, stride, itemsSpan, relOffsets}
}

export function previewPanel(model, {put, width}, {left, size, gutter, usable, stageTop, bodyH, bottom}) {
  let art
  const x = left + size + gutter
  const w = usable - size - gutter
  const topPanel = stageTop
  const h = Math.max(4, bodyH)
  const preview = {x, y:topPanel, width:w, height:h}

  if (model.aside.pairs?.length) {
    const pairStride = h >= model.aside.pairs.length * 2 ? 2 : 1
    const pairsH = (model.aside.pairs.length - 1) * pairStride + 1 + (model.aside.label ? 2 : 0)
    const py0 = topPanel + Math.max(0, Math.floor((h - pairsH) / 2))
    const ruleEnd = py0 + (model.aside.pairs.length - 1) * pairStride
    for (let r = py0; r <= ruleEnd && r < bottom - 1; r++) put(x, r, '┆', 'rule', 1)
    for (let i = 0; i < model.aside.pairs.length; i++) {
      const [k, v] = model.aside.pairs[i]
      const ry = py0 + i * pairStride
      if (ry >= bottom - 1) break
      const kw = width(clean(k))
      const vw = width(clean(v))
      const maxKey = Math.max(1, Math.min(kw, w - 5))
      const valW = Math.min(vw, Math.max(1, w - 4 - maxKey))
      put(x + 3, ry, k, 'quiet', Math.max(1, w - 4 - valW))
      put(Math.max(x + 4 + maxKey, x + w - valW), ry, v, 'detail', valW)
    }
    if (model.aside.label) {
      const ly = Math.min(bottom - 2, ruleEnd + 2)
      put(x + 3, ly, model.aside.label, 'muted', w - 3)
    }
  } else if (model.aside.pending) {
    // Keep the preview panel reserved without flashing fallback cartridge art.
  } else if (model.aside.art) {
    const imgH = Math.max(4, h - (model.libraryPreview || model.aside.duration ? 3 : 2))
    const imgArea = {image:model.aside.art, x, y:topPanel, width:w, height:imgH, align:'center'}
    art = {[model.aside.art]: imgArea}
    if (model.aside.label) {
      const lbl = clean(model.aside.label)
      const lx = x + Math.max(0, Math.floor((w - Math.min(w, width(lbl))) / 2))
      put(lx, topPanel + imgH + 1, lbl, 'quiet', w)
      if (model.aside.duration) {
        const line = clean(model.aside.duration)
        put(x + Math.max(0, Math.floor((w - width(line)) / 2)), topPanel + imgH + 2, line, 'quiet', w)
      }
    }
  } else if (model.aside.lines?.length) {
    for (const [i, line] of model.aside.lines.slice(0, h).entries())
      put(x, topPanel + i, line, 'quiet', w)
    if (model.aside.label) put(x, topPanel + h, model.aside.label, 'detail', w)
  }
  return {preview, art}
}
