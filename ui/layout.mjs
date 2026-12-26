// Loaded by the view process only. Use the renderer's width policy for both
// clipping and placement so a filename can never push an action off-screen.
import {measureEditText, StyledText, bold, bg, fg} from '@opentui/core'

const graphemes = new Intl.Segmenter('en', {granularity:'grapheme'})
const palette = {
  title:       '#fff6e5',
  brandT:      '#ffc269',
  brandRest:   '#fff1cd',
  tagMain:     '#fff0cb',
  tagGold:     '#ffc269',
  selected:    '#ffc269',
  text:        '#f4ede0',
  quiet:       '#97a6b3',
  muted:       '#778b9b', // ~5.13:1 WCAG AA contrast on #0e171e
  rule:        '#35414b', // subtle vertical divider only
  hint:        '#8e9ca8',
  keycap:      '#fff6e5',
  detail:      '#8fead2',
  error:       '#ff9f80',
  barFill:     '#ffc269',
  barEmpty:    '#364654',
  pillInk:     '#0e171e',
  pillBg:      '#ffbf6b',
  pillSub:     '#2b333c',
  inputBg:     '#18252b',
  inputText:   '#fff6e5',
  inputCursor: '#8fead2',
  inputMuted:  '#7c8d9c'
}

const clean = text => String(text ?? '').toWellFormed()
  .replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, ' ')

export function cellTools(widthMethod = 'unicode') {
  const width = text => measureEditText(text, {widthMethod})
  function clip(text, cells) {
    if (cells <= 0) return ''
    if (width(text) <= cells) return text
    const ellipsis = width('…') <= cells ? '…' : '.'
    const limit = cells - width(ellipsis)
    let count = 0, end = 0
    for (const {segment, index} of graphemes.segment(text)) {
      count += width(segment)
      if (count > limit) break
      end = index + segment.length
    }
    return text.slice(0, end) + ellipsis
  }
  function wrap(text, cells) {
    const lines = []
    let line = ''
    for (const word of text.split(/\s+/u)) {
      if (!word) continue
      const next = line ? line + ' ' + word : word
      if (width(next) <= cells) line = next
      else {
        if (line) lines.push(line)
        line = ''
        if (width(word) <= cells) { line = word; continue }
        let used = 0
        for (const {segment} of graphemes.segment(word)) {
          const n = width(segment)
          if (n > cells) return null
          if (used + n > cells) { lines.push(line); line = ''; used = 0 }
          line += segment
          used += n
        }
      }
    }
    if (line) lines.push(line)
    return lines
  }
  function fieldText(value, limit) {
    if (typeof value === 'string') return {before:clip(clean(value), limit), after:'', cursor:false}
    const before = clean(value.before), after = clean(value.after)
    const cursor = '|'
    const available = Math.max(0, limit - width(cursor))
    if (width(before) <= available) return {before, after:clip(after, available - width(before)), cursor:true}
    const parts = Array.from(graphemes.segment(before), item => item.segment)
    let index = parts.length, count = width('…')
    while (index > 0 && (count += width(parts[index - 1])) <= available) --index
    return {before:'…' + parts.slice(index).join(''), after:'', cursor:true}
  }
  return {width, clip, wrap, fieldText}
}

function renderFooter(put, width, x, y, usable, model, overrideFooter) {
  const specs = [overrideFooter, model.footer, model.shortFooter].filter(Boolean)
  for (const entries of specs) {
    if (!Array.isArray(entries) || !entries.length) continue
    const gap = 3
    let total = 0
    for (let i = 0; i < entries.length; i++) {
      if (i) total += gap
      total += width(clean(entries[i].key)) + 1 + width(clean(entries[i].label))
    }
    if (total <= usable) {
      let cx = x
      for (let i = 0; i < entries.length; i++) {
        if (i) cx += gap
        const k = clean(entries[i].key), l = clean(entries[i].label)
        put(cx, y, k, 'keycap', usable - (cx - x))
        cx += width(k) + 1
        put(cx, y, l, 'hint', usable - (cx - x))
        cx += width(l)
      }
      return
    }
  }
  const hints = [model.hint, model.shortHint, 'Enter Choose   Esc Back', 'Enter  Esc'].filter(Boolean)
  const hint = hints.find(text => width(clean(text)) <= usable)
  if (hint) put(x, y, hint, 'hint', usable)
}

// Crisp, distinct 3-row half-block wordmark (T a m e s) for text-only / compact panes.
const textWordmark = [
  ['▀▀█▀▀', '  ▄▄▄  ▄▄ ▄▄  ▄▄▄  ▄▄▄'],
  ['  █  ', ' █▄▄█  █ █ █ █▄▄█ ▀▄▄ '],
  ['  █  ', ' ▀▄▄▀▄ █ █ █ ▀▄▄  ▄▄▀ ']
]

export function layout(model, {columns, rows, widthMethod}) {
  if (![columns, rows].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 16384) ||
      !Array.isArray(model.items)) throw Error('Invalid screen size or choices.')
  const {width, clip, wrap, fieldText} = cellTools(widthMethod)
  const lines = Array.from({length:rows}, () => [])
  const ends = new Uint32Array(rows)
  function put(x, y, value, tone = 'text', cells = columns - x) {
    if (y < 0 || y >= rows || x < ends[y] || x >= columns) return
    const text = clip(clean(value), Math.min(columns - x, cells))
    if (!text) return
    lines[y].push({text:' '.repeat(x - ends[y]) + text, tone})
    ends[y] = x + width(text)
  }
  function putPill(x, y, colWidth, lead, label, action, meter) {
    if (y < 0 || y >= rows || x < ends[y] || x >= columns) return
    const maxW = Math.min(colWidth, columns - x)
    if (maxW < 3) return
    const prefix = ' ' + lead + ' '
    const actText = action ? clean(action) : ''
    const meterText = meter ? clean(meter) : ''
    const rightText = [meterText, actText].filter(Boolean).join(' ')
    const rightLen = rightText ? width(rightText) + 2 : 1
    const labelRoom = Math.max(0, maxW - width(prefix) - rightLen)
    const clippedLabel = clip(clean(label), labelRoom)
    const usedLeft = width(prefix) + width(clippedLabel)
    const padMid = Math.max(1, maxW - usedLeft - (rightText ? width(rightText) + 1 : 0))
    const leftSeg = prefix + clippedLabel + ' '.repeat(rightText ? padMid : Math.max(0, maxW - usedLeft))
    lines[y].push({text:' '.repeat(x - ends[y]), tone:'text'})
    lines[y].push({text:leftSeg, tone:'pill'})
    if (rightText) lines[y].push({text:rightText + ' ', tone:'pillAction'})
    ends[y] = x + maxW
  }
  function putInput(x, y, colWidth, field, placeholder) {
    if (y < 0 || y >= rows || x < ends[y] || x >= columns) return
    const maxW = Math.min(colWidth, columns - x)
    if (maxW < 4) return
    const inner = maxW - 2
    const empty = typeof field === 'object' ? !field.before && !field.after : !field
    lines[y].push({text:' '.repeat(x - ends[y]), tone:'text'})
    if (empty && placeholder) {
      const ph = clip(clean(placeholder), Math.max(0, inner - 1))
      const pad = Math.max(0, inner - 1 - width(ph))
      lines[y].push({text:' ', tone:'input'})
      lines[y].push({text:'|', tone:'inputCursor'})
      lines[y].push({text:ph + ' '.repeat(pad + 1), tone:'inputMuted'})
    } else {
      const {before, after, cursor} = fieldText(field, inner)
      const used = width(before) + (cursor ? 1 : 0) + width(after)
      const pad = Math.max(0, inner - used)
      lines[y].push({text:' ' + before, tone:'input'})
      if (cursor) lines[y].push({text:'|', tone:'inputCursor'})
      lines[y].push({text:after + ' '.repeat(pad + 1), tone:'input'})
    }
    ends[y] = x + maxW
  }

  const tiny = columns < 12 || rows < 5
  function finish(fields) {
    return {columns, rows, tiny, lines, plain:lines.map(row => row.map(run => run.text).join('')), ...fields}
  }
  if (tiny) {
    const showExit = model.playing && !model.failed && model.canDetach !== false
    put(0, 0, model.failed ? 'Save failed' : 'Enlarge', model.failed ? 'error' : 'title')
    if (model.failed) put(0, 1, 'Enlarge', 'hint')
    else if (showExit) {
      if (columns >= 13) put(0, 1, 'Ctrl+D Detach', 'hint')
      else {
        put(0, 1, 'Ctrl+D', 'hint')
        if (rows >= 3) put(0, 2, 'Detach', 'hint')
      }
    }
    return finish({accepts:false})
  }

  const items = model.items
  const total = model.total ?? items.length
  const selected = Math.min(Math.max(0, total - 1), Math.max(0, model.selected ?? 0))

  // --- MODE 1: HOME (tight 100×23 composition on wide, centered 34-cell lockup on compact) ---
  if (model.mode === 'home') {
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

  // --- MODE 2: CONSOLE DECK (3 × 30-cell columns on wide graphics, centered compact pill list otherwise) ---
  if (model.mode === 'deck') {
    const hasArt = !!model.aside && model.aside.art === 'deck' && columns >= 94 && rows >= 22
    if (hasArt && items.length >= 1) {
      const count = items.length
      const gutter = 2
      const colW = Math.min(30, Math.floor((columns - 4 - gutter * (count - 1)) / count))
      const stageW = colW * count + gutter * (count - 1)
      const left = Math.floor((columns - stageW) / 2)
      const artH = Math.min(11, Math.max(8, rows - 12))
      const noticeH = (model.notice || model.warning) ? 2 : 0
      const totalH = 2 + artH + 1 + 2 + noticeH + 3 + 1
      const topY = Math.max(1, Math.floor((rows - totalH) / 2))
      const title = clean(model.title)
      put(left + Math.floor((stageW - width(title)) / 2), topY, title, 'title', stageW)

      const artTop = topY + 2
      const nameRow = artTop + artH + 1
      const subRow = nameRow + 1
      const art = {}
      const selectedRow = nameRow

      for (let i = 0; i < count; i++) {
        const item = items[i]
        const cx = left + i * (colW + gutter)
        const current = i === selected
        if (item.art) {
          art['console-' + i] = {image:item.art, x:cx, y:artTop, width:colW, height:artH, align:'center'}
        }
        // Center the console name independently, then place ▸ 2 cells left so label never shifts!
        const rawName = clean(item.label)
        const nameW = Math.min(colW - 4, width(rawName))
        const nx = cx + Math.floor((colW - nameW) / 2)
        const tone = current ? 'selected' : item.disabled ? 'muted' : 'text'
        if (current && nx >= cx + 2) put(nx - 2, nameRow, '▸', 'selected', 2)
        put(nx, nameRow, rawName, tone, colW - (nx - cx))
        if (item.action) {
          const act = clean(item.action)
          const ax = cx + Math.max(0, Math.floor((colW - Math.min(colW, width(act))) / 2))
          put(ax, subRow, act, current ? (item.disabled ? 'quiet' : 'detail') : 'muted', colW)
        }
      }
      if (model.notice || model.warning) {
        const msg = clean(model.warning || model.notice)
        const mx = left + Math.max(0, Math.floor((stageW - Math.min(stageW, width(msg))) / 2))
        put(mx, subRow + 2, msg, model.warning ? 'error' : 'detail', stageW)
      }
      const bottom = Math.min(rows - 2, subRow + noticeH + 3)
      const deckFooter = [
        {key:'← →', label:'Move'},
        {key:'Enter', label:'Choose'},
        {key:'Esc', label:'Back'}
      ]
      renderFooter(put, width, left, bottom, stageW, model, deckFooter)
      return finish({wide:true, accepts:true, top:0, count, selected, selectedRow, left, first:nameRow, stride:1, art})
    }
  }

  // --- MODE 3: SPLIT / LIST / FORM / STANDARD SCREENS ---
  const hasAside = !!model.aside && Boolean(model.aside.art || model.aside.lines?.length || model.aside.pairs?.length)
  const wide = Boolean(columns >= 96 && rows >= 22 && hasAside)
  const isForm = model.mode === 'form'
  const shortMenu = !wide && !isForm && items.length <= 6 && !model.field && !model.requireDescription
  const stageW = wide
    ? Math.min(columns - 4, 100)
    : isForm ? Math.min(columns - 2, 56)
    : shortMenu ? Math.min(columns - 2, columns >= 74 ? 50 : 46)
    : Math.min(columns - 2, 72)

  const left = Math.floor((columns - stageW) / 2)
  const usable = stageW
  const gutter = wide ? 4 : 0
  const size = wide
    ? Math.min(usable - gutter - 34, model.leftWidth ?? Math.floor((usable - gutter) * 0.44))
    : usable

  // Suppress duplicate subtitle whenever kickerRight fits on the header line
  const kr = model.kickerRight ? clean(model.kickerRight) : ''
  const kickerFits = Boolean(kr && (wide || width(clean(model.title)) + width(kr) + 3 <= usable))
  const showSubtitle = Boolean(model.subtitle && rows >= 8 && !(kickerFits && clean(model.subtitle) === kr))

  const details = []
  if (showSubtitle) details.push({text:model.subtitle, tone:'quiet'})
  if (model.description && !model.fixedNote && (rows >= 8 || model.requireDescription)) {
    const message = clean(model.description)
    const wrapped = wrap(message, size)
    if (model.requireDescription && (!wrapped || wrapped.length > rows - 4)) return enlarge()
    const tone = isForm ? 'quiet' : 'detail'
    for (const text of (wrapped ?? [message]).slice(0, model.requireDescription ? rows : Math.max(1, rows - 10)))
      details.push({text, tone})
  }
  const hasField = model.field != null
  if (model.warning || model.consequence) {
    const warning = clean(model.warning), consequence = clean(model.consequence)
    for (const message of [warning, consequence].filter(Boolean)) {
      const paragraphs = wrap(message, size)
      if (!paragraphs) return enlarge()
      for (const text of paragraphs) details.push({text, tone:'error'})
    }
  }

  function enlarge() {
    put(left, Math.min(1, rows - 1), model.failed ? 'Save failed' : model.title, 'error', size)
    put(left, Math.min(2, rows - 1), size < 19 ? 'Enlarge' : 'Enlarge to continue', 'hint', size)
    put(left, rows - 1, 'Esc Back', 'hint')
    return finish({accepts:false})
  }

  // Compute item row positions supporting optional group breaks (e.g., Settings sections)
  const hasGroups = items.some(item => item.groupBreak)
  const fixedNoteRows = model.fixedNote ? 2 : 0
  const headerGap = rows >= 16 ? 1 : 0
  const fieldRows = hasField ? 2 : 0
  const noticeRows = model.notice && !fixedNoteRows ? 2 : 0
  const footerGap = rows >= 18 ? 3 : 2
  const maxContentRows = rows - 2 - footerGap - 1 - 1 - headerGap - details.length - fieldRows - fixedNoteRows - noticeRows
  if (maxContentRows < 1 || (model.consequence && maxContentRows < items.length)) return enlarge()

  const stride = !isForm && !hasGroups && total > 0 && total <= 6 && maxContentRows >= total * 2 && rows >= 20 ? 2 : 1
  const groupGapCount = hasGroups ? items.filter(item => item.groupBreak).length : 0
  const capacity = hasGroups
    ? Math.max(1, Math.min(items.length, maxContentRows - groupGapCount))
    : Math.max(1, Math.min(items.length, Math.ceil(maxContentRows / stride)))
  const top = Math.max(model.itemOffset ?? 0, Math.min(Math.max(0, total - capacity), selected,
    Math.max(model.top ?? 0, selected - capacity + 1)))
  const count = Math.min(capacity, items.length + (model.itemOffset ?? 0) - top)

  // Compute vertical span of the visible items (including group breaks)
  const relOffsets = []
  let cursorRel = 0
  for (let i = top; i < top + count; ++i) {
    const item = items[i - (model.itemOffset ?? 0)]
    if (i > top && item.groupBreak) cursorRel += 1
    relOffsets.push(cursorRel)
    cursorRel += stride
  }
  const itemsSpan = relOffsets.length ? (relOffsets.at(-1) + 1) : 0
  const leftBlockH = 1 + headerGap + details.length + (details.length && hasField ? 1 : 0) + fieldRows +
    (hasField ? 1 : (details.length ? 1 : 0)) + itemsSpan + fixedNoteRows + noticeRows

  // Compose stage height tightly around actual content (and preview when wide)
  const previewH = wide ? (model.aside.pairs?.length
    ? Math.min(18, model.aside.pairs.length * 2 - 1 + (model.aside.label ? 2 : 0))
    : Math.min(rows - 7, 16)) : 0
  const bodyH = wide ? Math.max(leftBlockH, previewH + (model.aside.label ? 2 : 0)) : leftBlockH
  const totalStageH = bodyH + footerGap + 1
  const stageTop = Math.max(rows >= 14 ? 1 : 0, Math.floor((rows - totalStageH) / 2))
  const bottom = Math.min(rows - 1, stageTop + bodyH + footerGap)

  // Vertically center short left column against right preview on Library & Pause
  const leftTop = wide && model.centerLeft && bodyH > leftBlockH
    ? stageTop + Math.floor((bodyH - leftBlockH) / 2)
    : stageTop

  // Header row (title left, kicker right — NO full-width horizontal rule!)
  const headY = leftTop
  put(left, headY, model.title, 'title', size)
  if (kickerFits) {
    if (wide && !model.centerLeft) {
      put(left + usable - width(kr), headY, kr, 'quiet', usable - size - 2)
    } else if (wide && model.centerLeft) {
      // Place kicker snugly above title or right-aligned inside left column when centered
      if (width(clean(model.title)) + width(kr) + 2 <= size) {
        put(left + size - width(kr), headY, kr, 'quiet', size)
      } else {
        put(left, Math.max(0, headY - 1), kr, 'detail', size)
      }
    } else {
      put(left + usable - width(kr), headY, kr, 'quiet', usable)
    }
  }

  let dy = headY + 1 + headerGap
  for (const detail of details) put(left, dy++, detail.text, detail.tone, size)
  if (hasField) {
    if (details.length) dy++
    putInput(left, dy, size, model.field, model.placeholder)
    dy += 2
  } else if (details.length && rows >= 14) {
    dy++
  }

  const first = dy
  const visible = []
  for (let idx = 0; idx < count; ++idx) {
    const i = top + idx
    const item = items[i - (model.itemOffset ?? 0)], current = i === selected
    const action = clean(item.action)
    const meter = clean(item.meter)
    const rightNeed = (action ? width(action) + 1 : 0) + (meter ? width(meter) + 1 : 0)
    const room = size - 4 - rightNeed
    const full = clean(item.label)
    const label = width(full) > room && item.shortLabel && !model.consequence ? clean(item.shortLabel) : full
    if (current && (room < 1 || (model.consequence && width(label) > room))) return enlarge()
    visible.push({label, action, meter, disabled:item.disabled, accent:item.accent, room, current,
      y:first + relOffsets[idx]})
  }

  for (const {label, action, meter, disabled, accent, room, current, y} of visible) {
    if (current) {
      if (model.compactAction) {
        put(left, y, '▸', 'selected', 2)
        put(left + 2, y, label, 'selected', size - 2)
      } else {
        putPill(left, y, size, '▸', label, action, meter)
      }
    } else {
      const tone = disabled ? 'muted' : accent ? 'detail' : 'text'
      put(left + 3, y, label, tone, room)
      const rightX = left + size - 1
      const aw = action ? width(action) : 0
      const mw = meter ? width(meter) : 0
      const ax = rightX - aw
      const mx = ax - (action && meter ? 1 : 0) - mw
      if (meter) {
        const filled = meter.match(/^█+/)?.[0] ?? ''
        const empty = meter.slice(filled.length)
        const startX = Math.max(left + 4, mx)
        if (filled) put(startX, y, filled, 'barFill', width(filled))
        if (empty) put(startX + width(filled), y, empty, 'barEmpty', width(empty))
      }
      if (action) {
        put(Math.max(left + 4, ax), y, action, disabled ? 'muted' : 'quiet', aw)
      }
    }
  }

  const afterItemsY = first + itemsSpan
  if (model.fixedNote) {
    const noteText = model.notice || model.description
    if (noteText) {
      const wrapped = wrap(clean(noteText), size) ?? []
      for (let i = 0; i < Math.min(2, wrapped.length); i++) {
        put(left, afterItemsY + 1 + i, wrapped[i], model.notice ? 'detail' : 'quiet', size)
      }
    }
  } else if (model.notice) {
    const wrapped = wrap(clean(model.notice), size) ?? []
    for (let i = 0; i < Math.min(2, wrapped.length); i++) {
      if (afterItemsY + 1 + i < bottom) put(left, afterItemsY + 1 + i, wrapped[i], 'detail', size)
    }
  } else if (count < total && rows >= 14) {
    put(left, bottom - 1, (selected + 1) + ' / ' + total, 'quiet', size)
  }

  // Stacked deck fallback gets ↑ ↓ Move automatically
  const stackedDeckFooter = model.mode === 'deck'
    ? [{key:'↑ ↓', label:'Move'}, {key:'Enter', label:'Choose'}, {key:'Esc', label:'Back'}]
    : undefined
  renderFooter(put, width, left, bottom, usable, model, stackedDeckFooter)

  let preview, art
  if (wide) {
    const x = left + size + gutter
    const w = usable - size - gutter
    const topPanel = stageTop
    const h = Math.max(4, bodyH)
    preview = {x, y:topPanel, width:w, height:h}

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
        const vw = width(clean(v))
        put(x + 3, ry, k, 'quiet', Math.max(1, w - 4 - vw))
        put(x + w - vw, ry, v, 'detail', vw)
      }
      if (model.aside.label) {
        const ly = Math.min(bottom - 2, ruleEnd + 2)
        put(x + 3, ly, model.aside.label, 'muted', w - 3)
      }
    } else if (model.aside.art) {
      const imgH = Math.max(4, h - 2)
      const imgArea = {image:model.aside.art, x, y:topPanel, width:w, height:imgH, align:'center'}
      art = {[model.aside.art]: imgArea}
      if (model.aside.label) {
        const lbl = clean(model.aside.label)
        const lx = x + Math.max(0, Math.floor((w - Math.min(w, width(lbl))) / 2))
        put(lx, topPanel + imgH + 1, lbl, 'quiet', w)
      }
    } else if (model.aside.lines?.length) {
      for (const [i, line] of model.aside.lines.slice(0, h).entries())
        put(x, topPanel + i, line, 'quiet', w)
      if (model.aside.label) put(x, topPanel + h, model.aside.label, 'detail', w)
    }
  }

  const selectedRow = visible.find(row => row.current)?.y
  return finish({wide, accepts:true, top, count, selected, selectedRow, left, first, stride, preview, art})
}

export function screenText(page, color = true) {
  if (!color) return page.plain.join('\n')
  const chunks = []
  for (const [i, runs] of page.lines.entries()) {
    if (i) chunks.push(fg(palette.text)('\n'))
    for (const {tone, text} of runs) {
      if (tone === 'pill') {
        chunks.push(bg(palette.pillBg)(fg(palette.pillInk)(bold(text))))
      } else if (tone === 'pillAction') {
        chunks.push(bg(palette.pillBg)(fg(palette.pillSub)(text)))
      } else if (tone === 'input') {
        chunks.push(bg(palette.inputBg)(fg(palette.inputText)(text)))
      } else if (tone === 'inputCursor') {
        chunks.push(bg(palette.inputBg)(fg(palette.inputCursor)(bold(text))))
      } else if (tone === 'inputMuted') {
        chunks.push(bg(palette.inputBg)(fg(palette.inputMuted)(text)))
      } else {
        const chunk = fg(palette[tone] ?? palette.text)(text)
        const isBold = ['title', 'selected', 'brandT', 'brandRest', 'tagGold', 'keycap'].includes(tone)
        chunks.push(isBold ? bold(chunk) : chunk)
      }
    }
  }
  return new StyledText(chunks)
}
