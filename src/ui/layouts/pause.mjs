import {clean} from './width.mjs'
import {renderFooter} from './footer.mjs'
import {fitTitle} from './library.mjs'

export function pauseLayout(model, surface) {
  const {columns, rows, width, wrap, put, putPill, putInput, finish, selected, total, menuSize = 'auto'} = surface
  const {items, elapsed, field} = model
  const compact = menuSize === 'compact'
  const large = !compact && (menuSize === 'large' ? columns >= 80 && rows >= 24 : columns >= 140 && rows >= 36)
  const size = Math.min(columns - 2, compact ? 56 : large ? 64 : 60)
  const left = Math.floor((columns - size) / 2)
  const right = left + size - 1
  const warning = wrap(clean(model.warning), size)
  const note = wrap(clean(model.description), size)
  const split = !field && total > 3
  // Two header rows, one footer, then the actions and any extra content.
  const required = 3 + total + Number(!!field) + Number(split) + (warning?.length ?? 0) + (note?.length ?? 0)
  const spare = rows - required
  const fits = items.every(({label, action}) => width(label) + 4 + (action ? width(action) + 1 : 0) <= size)
  if (!warning || !note || spare < 0 || size < 23 || !fits) {
    put(left, 1, size < 19 ? 'Enlarge' : 'Enlarge to continue', 'hint', size)
    put(left, rows - 1, field ? 'Esc Close search' : 'Esc Resume', 'hint', size)
    return finish({accepts:false})
  }

  const gap = compact ? (spare >= 2 ? 1 : 0) : large && spare >= 4 ? 2 : spare >= 2 ? 1 : 0
  const stride = compact ? 1
    : menuSize === 'large' && spare >= total - 1 + gap * 2 ? 2
    : rows >= 20 && spare >= total - 1 + gap * 2 ? 2 : 1
  const height = required + Math.max(0, total - 1) * (stride - 1) + gap * 2
  const beat = !field && (model.pauseBeat === 0 || model.pauseBeat === 1) ? model.pauseBeat : undefined
  const visible = beat === 0 ? Math.min(1, total) : beat === 1 ? Math.min(3, total) : total
  let y = Math.floor((rows - height) / 2)
  put(left, y, 'Ⅱ Paused', 'detail')
  put(right - width(elapsed), y++, elapsed, 'quiet')
  put(left, y++, fitTitle(clean(model.title), size, width), 'title', size)
  for (const line of warning) put(left, y++, line, 'error', size)
  y += gap
  if (field) putInput(left, y++, size, field, 'Search')
  const first = y
  let selectedRow
  for (const [i, {label, action}] of items.entries()) {
    if (i) y += stride
    if (split && i === 3) y++
    if (i >= visible) continue
    if (i === selected) {
      selectedRow = y
      if (model.nudge) {
        const cleanLabel = clean(label)
        const actText = action ? clean(action) : ''
        const rightLen = actText ? width(actText) + 1 : 0
        const leftW = size - rightLen
        const pad = Math.max(actText ? 1 : 0, leftW - 3 - width(cleanLabel))
        put(left, y, '  ▸' + cleanLabel + ' '.repeat(pad), 'pill', leftW)
        if (actText) put(left + leftW, y, actText + ' ', 'pillAction', rightLen)
      } else {
        putPill(left, y, size, '▸', label, action)
      }
    } else {
      put(left + 3, y, label)
      if (action) put(right - width(action), y, action, 'quiet')
    }
  }
  if (total) y++
  if (beat === undefined) {
    for (const line of note) put(left, y++, line, 'quiet', size)
    renderFooter(put, width, left, y + gap, size, model)
  }
  return finish({wide:false, accepts:true, top:0, count:total, selected, selectedRow, left, first, stride})
}
