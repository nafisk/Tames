import {clean} from './width.mjs'
import {renderFooter} from './footer.mjs'

export function confirmGameLayout(model, {columns, rows, width, wrap, put, finish, protocol, menuSize = 'auto'}) {
  const image = model.aside?.art
  const artWidth = image && model.color !== false && ['kitty','sixel'].includes(protocol) &&
    columns >= 80 && rows >= 13 ? Math.min(42, Math.floor(columns/4), (rows-4)*2) : 0
  const offset = artWidth ? artWidth + 3 : 0
  const size = columns - 2 - offset
  const center = cells => Math.floor((columns - cells) / 2)
  const footer = width(model.footer.map(({key,label}) => key + ' ' + label).join(' · '))
  function enlarge() {
    const message = size < 19 ? 'Enlarge' : 'Enlarge to continue'
    put(center(width(message)), 1, message, 'hint')
    const exit = 'Esc ' + model.footer.at(-1).label
    put(center(width(exit)), rows - 1, exit, 'keycap')
    return finish({accepts:false})
  }
  const lines = []
  for (const [value,tone] of [[model.subtitle,'detail'], [model.title,'title'], [model.member,'detail'],
    [model.warning,'error']]) {
    if (!value) continue
    const text = clean(value)
    const parts = width(text) <= size ? [text] : wrap(text,size)
    if (!parts?.length) return enlarge()
    for (const line of parts) lines.push({line,tone})
  }
  const note = width(model.description) <= size ? [model.description] : model.description.split(/(?<=\.) /)
  if (note.some(line => width(line) > size)) return enlarge()
  // Never let a clipped filename, member or warning authorize an import.
  const spare = rows - lines.length - note.length - 1
  if (spare < 0 || footer > size || !model.title) return enlarge()
  const content = Math.max(footer, ...lines.map(({line})=>width(line)), ...note.map(width))
  const left = center(content + offset)
  const x = offset ? left + offset : center(content)
  const gap = Math.min(menuSize === 'compact' ? 1 : menuSize === 'large' || rows >= 28 ? 2 : 1, Math.floor(spare/3))
  let y = Math.floor((spare - gap * 3) / 2)
  let art
  if (artWidth) {
    const height = Math.floor(artWidth/2)
    art = {[image]:{image, x:left, y:Math.floor((rows-height)/2), width:artWidth, height, card:true}}
  }
  let titleStarted = false
  for (const {line,tone} of lines) {
    if (tone === 'title' && !titleStarted) { y += gap; titleStarted = true }
    put(x,y++,line,tone)
  }
  y += gap
  for (const line of note) put(x,y++,line,'quiet')
  y += gap
  if (model.footer.length === 2 && size >= footer+2 && model.color !== false) {
    const [accept, back] = model.footer
    const label = ' ' + accept.key + ' ' + accept.label + ' '
    put(x,y,label,'pill')
    put(x+width(label)+3,y,back.key,'keycap')
    put(x+width(label)+4+width(back.key),y,back.label,'hint')
  } else renderFooter(put,width,x,y,size,model)
  return finish({accepts:true, top:0, count:1, selected:0, selectedRow:y, art})
}
