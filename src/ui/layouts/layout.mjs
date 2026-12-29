import {StyledText, bold, bg, fg} from '@opentui/core'
import {themes} from '../../contracts/themes.mjs'
import {cellTools, clean} from './width.mjs'
import {compactHome, homeLayout} from './home.mjs'
import {consoleLayout} from './consoles.mjs'
import {confirmGameLayout} from './confirm-game.mjs'
import {menuLayout} from './menu.mjs'
import {pauseLayout} from './pause.mjs'

export {cellTools, amber as palette}

const amber = {
  base:        '#0e171e',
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

const palettes = new Map([['amber',amber]])
for (const [id, {base, active, detail, white, muted, shade, deep, error}] of Object.entries(themes)) {
  if (id === 'amber') continue
  palettes.set(id, {
    base, title:white, brandT:active, brandRest:white, tagMain:white, tagGold:active,
    selected:active, text:white, quiet:muted, muted, rule:deep, hint:muted, keycap:white,
    detail, error, barFill:active, barEmpty:shade, pillInk:base, pillBg:active, pillSub:base,
    inputBg:base, inputText:white, inputCursor:detail, inputMuted:muted, shade, deep
  })
}

export function layout(model, dimensions) {
  const {columns, rows, widthMethod, protocol} = dimensions
  if (![columns, rows].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 16384) ||
      !Array.isArray(model.items)) throw Error('Invalid screen size or choices.')
  const {width, clip, wrap, fieldText} = cellTools(widthMethod)
  const lines = Array.from({length:rows}, () => [])
  const ends = new Uint32Array(rows)
  function put(x, y, value, tone = 'text', cells = columns - x) {
    if (y < 0 || y >= rows || x < ends[y] || x >= columns) return
    const text = clip(clean(value), Math.min(columns - x, cells))
    if (!text) return
    if (tone === 'pill' && x > ends[y]) {
      lines[y].push({text:' '.repeat(x - ends[y]), tone:'text'})
      ends[y] = x
    }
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
    return {columns, rows, tiny, lines, ...(model.theme && {palette:palettes.get(model.theme) ?? amber}),
      plain:lines.map(row => row.map(run => run.text).join('')), ...fields}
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
  const surface = {columns, rows, width, wrap, put, putPill, putInput, finish, selected, total, protocol}
  if (model.mode === 'home') return model.shortcuts ? compactHome(model, surface) : homeLayout(model, surface)
  if (model.mode === 'deck') return consoleLayout(model, surface)
  if (model.mode === 'pause') return pauseLayout(model, surface)
  const page = model.mode === 'confirm-game' ? confirmGameLayout(model, surface) : menuLayout(model, surface)
  // Retry on a clean grid before letting a compact preview block an action.
  if (!page.accepts && columns >= 80 && columns < 96 && model.aside?.art)
    return layout({...model, aside:undefined}, dimensions)
  return page
}

// Lay out a smaller grid first, so paging, prompts and confirmations all
// fit before their text and artwork are enlarged. Keep native text underneath
// for unsupported glyphs and for terminals that read back the character grid.
export function menuPage(model, dimensions) {
  const {columns,rows,protocol,widthMethod} = dimensions
  const scale = Math.min(4,Math.floor(columns/80),Math.floor(rows/22))
  if (scale < 2 || protocol !== 'kitty' || model.color === false || model.mode === 'home')
    return layout(model, dimensions)
  const cols = Math.max(96,Math.floor(columns/scale))
  const page = layout(model,{...dimensions,columns:cols,rows:Math.floor(rows/scale)})
  if (!page.accepts) return layout(model, dimensions)
  const {width} = cellTools(widthMethod)
  const x = col => Math.round(col*columns/cols)
  const y = row => row*scale + Math.floor((rows%scale)/2)
  const lines = Array.from({length:rows}, () => [])
  const labels = []
  for (const [row,runs] of page.lines.entries()) {
    let col = 0, end = 0, label, last = 0
    for (const run of runs) {
      const styled = run.tone.startsWith('pill') || run.tone.startsWith('input')
      const text = styled ? run.text : run.text.replace(/^ +/, '')
      const start = col + run.text.length - text.length
      col = start + width(text)
      if (!text) continue
      // Split distant columns so a text image never covers a preview between them.
      if (!label || start-last >= 4) {
        label = {left:x(start),top:y(row),width:0,height:scale,runs:[]}
        labels.push(label)
        if (label.left > end) lines[y(row)].push({text:' '.repeat(label.left-end),tone:'text'})
        end = label.left
        last = start
      }
      const part = {tone:run.tone,text:' '.repeat(start-last)+text}
      label.runs.push(part)
      label.width = x(col)-label.left
      lines[y(row)].push(part)
      end += col-last
      last = col
    }
  }
  for (const area of Object.values(page.art ?? {})) {
    if (area.frame) {
      const fx = x(area.frame.x)
      area.frame = {x:fx, width:x(area.frame.x+area.frame.width)-fx}
    }
    area.width = x(area.x+area.width)-x(area.x)
    area.x = x(area.x)
    area.y = y(area.y)
    area.height *= scale
  }
  return {...page,columns,rows,lines,plain:lines.map(line=>line.map(run=>run.text).join('')),
    labels,selectedRow:page.selectedRow == null ? undefined : y(page.selectedRow)}
}

export function screenText(page, color = true) {
  if (!color) return page.plain.join('\n')
  const palette = page.palette ?? amber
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
