import {clean} from './width.mjs'
import {renderFooter} from './footer.mjs'
import {menuLayout} from './menu.mjs'

export function consoleLayout(model, surface) {
  const {columns, rows, width, wrap, put, finish, selected} = surface
  const {items} = model
  const graphics = !model.catalog || (model.color !== false &&
    ['kitty','sixel'].includes(surface.protocol ?? model.aside?.protocol))
  const hasArt = graphics && model.aside?.art === 'deck' && columns >= 94 && rows >= 22
  if (!hasArt || !items.length) {
    const footer = [{key:'↑ ↓', label:'Move'}, {key:'Enter', label:'Choose'}, {key:'Esc', label:'Back'}]
    return menuLayout({...model,aside:undefined}, surface, footer)
  }
  const count = Math.min(3,items.length)
  const top = Math.max(0,Math.min(selected - 1,items.length - count))
  const gutter = 2
  const colW = Math.min(30, Math.floor((columns - 4 - gutter * (count - 1)) / count))
  const stageW = colW * count + gutter * (count - 1)
  const left = Math.floor((columns - stageW) / 2)
  const artH = Math.min(11, Math.max(8, rows - 12))
  const noticeH = (model.catalog || model.notice || model.warning) ? 2 : 0
  const totalH = 2 + artH + 1 + 2 + noticeH + 3 + 1
  const topY = Math.max(1, Math.floor((rows - totalH) / 2))
  const title = clean(model.title)
  if (model.catalog) {
    put(left, topY, title, 'title')
    put(left + stageW - width(model.kickerRight), topY, model.kickerRight, 'quiet')
    const middle = topY + 2 + Math.floor(artH / 2)
    if (top) put(left - 2, middle, '‹', 'quiet')
    if (top + count < items.length) put(left + stageW + 1, middle, '›', 'quiet')
  } else put(left + Math.floor((stageW - width(title)) / 2), topY, title, 'title', stageW)

  const artTop = topY + 2
  const nameRow = artTop + artH + 1
  const subRow = nameRow + 1
  const art = {}
  const selectedRow = nameRow

  for (let i = 0; i < count; i++) {
    const item = items[top + i]
    const cx = left + i * (colW + gutter)
    const current = top + i === selected
    if (item.art) {
      art['console-' + i] = {image:item.art, x:cx, y:artTop, width:colW, height:artH, align:'center',
        ...(model.catalog && {card:true})}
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
      const tone = current && !item.disabled ? 'detail' : current && !model.catalog ? 'quiet' : 'muted'
      put(ax, subRow, act, tone, colW)
    }
  }
  if (model.notice || model.warning) {
    const message = wrap(clean(model.warning || model.notice), stageW)
    for (const [i,line] of message.slice(0,2).entries()) {
      const x = left + Math.floor((stageW - width(line)) / 2)
      put(x, subRow + 2 + i, line, model.warning ? 'error' : 'detail', stageW)
    }
  }
  const bottom = Math.min(rows - 2, subRow + noticeH + 3)
  const deckFooter = [
    {key:'← →', label:'Move'},
    {key:'Enter', label:'Choose'},
    {key:'Esc', label:'Back'}
  ]
  renderFooter(put, width, left, bottom, stageW, model, deckFooter)
  return finish({wide:true, accepts:true, top, count, selected, selectedRow, left, first:nameRow, stride:1, art})
}
