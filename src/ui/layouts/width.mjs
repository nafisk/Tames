// Loaded by the view process only. Use the renderer's width policy for both
// clipping and placement so a filename can never push an action off-screen.
import {measureEditText} from '@opentui/core'
import {defaultMenuSize, menuSizes} from '../../contracts/themes.mjs'

const graphemes = new Intl.Segmenter('en', {granularity:'grapheme'})

export {defaultMenuSize, menuSizes}

export function menuSizePlan(value, {
  columns = 80, rows = 24, protocol = 'blocks', color = true, hasPixels = true, maxScale = 4
} = {}) {
  const requested = menuSizes.includes(value) ? value : defaultMenuSize
  const cap = Math.max(1, Math.min(4, maxScale))
  const textGraphics = protocol === 'kitty' && color !== false && hasPixels !== false
  const wideScale = Math.min(cap, Math.floor(columns / 80), Math.floor(rows / 22))
  const largeScale = Math.min(cap, Math.floor(columns / 56), Math.floor(rows / 16))
  if (requested === 'compact') return {requested, effective:'compact', scale:1, density:'compact'}
  if (requested === 'auto') {
    return {requested, effective:'auto', scale:textGraphics ? Math.max(1, wideScale) : 1, density:'auto'}
  }
  const scale = textGraphics ? Math.max(1, requested === 'large' ? largeScale : Math.min(2, wideScale)) : 1
  if (scale >= 2) return {requested, effective:requested, scale, density:requested}
  const roomy = columns >= 40 && rows >= 20
  const effective = requested === 'large' && roomy ? 'standard' : 'compact'
  const spacing = !roomy ? 'No size increase fits in this window.'
    : requested === 'large' ? 'Using roomier spacing.' : 'Using standard spacing.'
  const reason = !textGraphics
    ? (protocol === 'sixel' ? 'Terminal cannot enlarge menu fonts. ' : 'Text-only terminal cannot enlarge fonts. ') + spacing
    : roomy ? 'Using smaller text until the window is larger.' : spacing
  return {requested, effective, scale:1, density:requested, reason}
}

export function scaledGrid(columns, rows, scale) {
  if (scale < 2) return {columns, rows}
  const rawCols = Math.floor(columns / scale)
  const cols = columns >= Math.ceil(96 * scale * 0.8) ? Math.max(96, rawCols) : rawCols
  return {columns:cols, rows:Math.floor(rows / scale)}
}

export const clean = text => String(text ?? '').toWellFormed()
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
