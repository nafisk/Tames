import {clean} from './width.mjs'

export function renderFooter(put, width, x, y, usable, model, overrideFooter) {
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
