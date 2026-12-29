import {clean} from './width.mjs'

export function renderFooter(put, width, x, y, usable, model, overrideFooter, centered = !!model.shortcuts && model.mode === 'home') {
  const {shortcuts} = model
  const separator = ' · '
  const gap = shortcuts ? width(separator) : 3
  const exitKey = model.xbox ? 'B' : 'Esc'
  let exit = model.footer?.find(pair => pair.key === exitKey)
  let specs = [!model.xbox && overrideFooter, model.footer, model.shortFooter, exit && [exit]]
  if (shortcuts) {
    const {full, short} = shortcuts
    exit = short.find(pair => pair.key === exitKey) ?? full.find(pair => pair.key === exitKey)
    const primary = full.find(pair => pair.key === (model.xbox ? 'A' : 'Enter'))
    // The picker switches to horizontal navigation when its cards fit side by side.
    const wide = overrideFooter?.[0]?.key === '← →'
    const pairs = wide ? full.map(pair => pair.key === '↑ ↓' ? {...pair, key:'← →'} : pair) : full
    specs = [pairs, model.libraryPreview && !model.xbox && pairs.map(pair => pair.name === 'add' ? {...pair,label:'Add'} : pair),
      short, shortcuts.minimal, primary && [primary,exit].filter(Boolean),
      model.xbox && primary && [{...primary,label:'Select'},exit].filter(Boolean), exit && [exit]]
  }
  for (const entries of specs) {
    if (!Array.isArray(entries) || !entries.length) continue
    let total = 0
    for (let i = 0; i < entries.length; i++) {
      if (i) total += gap
      total += width(clean(entries[i].key)) + 1 + width(clean(entries[i].label))
    }
    if (total <= usable) {
      let cx = x + (centered ? Math.floor((usable - total) / 2) : 0)
      for (let i = 0; i < entries.length; i++) {
        if (i) {
          if (shortcuts) put(cx, y, separator, 'muted', gap)
          cx += gap
        }
        const k = clean(entries[i].key), l = clean(entries[i].label)
        put(cx, y, k, 'keycap', usable - (cx - x))
        cx += width(k) + 1
        put(cx, y, l, 'hint', usable - (cx - x))
        cx += width(l)
      }
      return
    }
  }
  if (exit && width(exit.key) <= usable) put(x, y, exit.key, 'keycap', usable)
  if (shortcuts || model.xbox) return
  const hints = [model.hint, model.shortHint].filter(Boolean)
  const hint = hints.find(text => width(clean(text)) <= usable)
  if (hint) put(x, y, hint, 'hint', usable)
}
