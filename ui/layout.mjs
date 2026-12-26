// Loaded by the view process only. Use the renderer's width policy for both
// clipping and placement so a filename can never push an action off-screen.
import {measureEditText, StyledText, bold, fg} from '@opentui/core'

const graphemes = new Intl.Segmenter('en',{granularity:'grapheme'})
const colors = {title:'#fff1cc', selected:'#ffbf6b', text:'#f8f3e4', quiet:'#acb7c0',
  hint:'#c1c8d2', detail:'#92dfcb', error:'#ffab91'}
const clean = text => String(text ?? '').toWellFormed()
  .replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,' ')

export function cellTools(widthMethod = 'unicode') {
  const width = text => measureEditText(text,{widthMethod})
  function clip(text, cells) {
    if (cells <= 0) return ''
    if (width(text) <= cells) return text
    const ellipsis = width('…') <= cells ? '…' : '.'
    const limit = cells - width(ellipsis)
    let count = 0, end = 0
    for (const {segment,index} of graphemes.segment(text)) {
      count += width(segment)
      if (count > limit) break
      end = index + segment.length
    }
    return text.slice(0,end) + ellipsis
  }
  function wrap(text,cells) {
    const lines = []
    let line = ''
    for (const word of text.split(/\s+/u)) {
      const next = line ? line+' '+word : word
      if (width(next) <= cells) line = next
      else {
        if (line) lines.push(line)
        line = ''
        if (width(word) <= cells) { line=word; continue }
        // A single path can exceed even the widest confirmation column.
        // Wrap it without omitting characters or splitting a grapheme.
        let used=0
        for (const {segment} of graphemes.segment(word)) {
          const n=width(segment)
          if (n>cells) return null
          if (used+n>cells) { lines.push(line); line=''; used=0 }
          line+=segment
          used+=n
        }
      }
    }
    if (line) lines.push(line)
    return lines
  }
  function fieldText(value,limit) {
    if (typeof value === 'string') return value
    const before = clean(value.before), after = clean(value.after)
    const cursor = '|'
    const available = limit-width(cursor)
    if (width(before)<=available) return before+cursor+clip(after,available-width(before))
    const parts = Array.from(graphemes.segment(before),item=>item.segment)
    let index = parts.length, count = width('…')
    while (index>0 && (count+=width(parts[index-1]))<=available) --index
    return '…'+parts.slice(index).join('')+cursor
  }
  return {width,clip,wrap,fieldText}
}

export function layout(model,{columns,rows,widthMethod}) {
  if (![columns,rows].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 16384) ||
      !Array.isArray(model.items)) throw Error('Invalid screen size or choices.')
  const {width,clip,wrap,fieldText} = cellTools(widthMethod)
  const lines = Array.from({length:rows},() => [])
  const ends = new Uint32Array(rows)
  function put(x,y,value,tone='text',cells=columns-x) {
    if (y < 0 || y >= rows || x < ends[y] || x >= columns) return
    const text = clip(clean(value),Math.min(columns-x,cells))
    if (!text) return
    lines[y].push({text:' '.repeat(x-ends[y])+text,tone})
    ends[y] = x + width(text)
  }
  const tiny = columns < 12 || rows < 5
  function finish(fields) {
    return {columns,rows,tiny,lines,plain:lines.map(row => row.map(run => run.text).join('')),...fields}
  }
  if (tiny) {
    const showExit = model.playing && !model.failed && model.canDetach !== false
    put(0,0,model.failed ? 'Save failed' : 'Enlarge',model.failed?'error':'title')
    if (model.failed) put(0,1,'Enlarge','hint')
    else if (showExit) put(0,1,columns >= 8 ? 'D Detach' : 'D Exit','hint')
    return finish({accepts:false})
  }

  const wide = columns >= 112 && rows >= 28 && !!model.aside
  const span = Math.min(columns,wide ? 154 : 84)
  const pad = span >= 52 ? 3 : span >= 26 ? 1 : 0
  const left = Math.floor((columns-span)/2)+pad
  const usable = span-2*pad
  const size = wide ? Math.floor(usable*0.47) : usable
  const illustrated = wide && model.aside.art === 'home' && !model.warning
  const logoRows = illustrated ? Math.min(7,Math.floor(rows/7)) : 0
  const indent = illustrated ? 7 : 0
  const margin = rows >= 24 ? 2 : rows >= 12 ? 1 : 0
  const bottom = rows-1-margin
  const items = model.items
  const total = model.total ?? items.length
  const selected = Math.min(total-1,Math.max(0,model.selected ?? 0))
  const gap = rows >= 18 ? 1 : 0
  const details = []
  if (model.subtitle && rows >= 8) details.push({text:model.subtitle,tone:'quiet'})
  if (model.description && (rows >= 8 || model.requireDescription)) {
    const message = clean(model.description)
    const wrapped = wrap(message,size)
    if (model.requireDescription && (!wrapped || wrapped.length > rows-4)) return enlarge()
    for (const text of (wrapped ?? [message]).slice(0,model.requireDescription ? rows : rows-6))
      details.push({text,tone:'detail'})
  }
  if (model.field != null) details.push({text:fieldText(model.field,size),tone:'detail'})
  if (model.warning || model.consequence) {
    const warning = clean(model.warning), consequence = clean(model.consequence)
    for (const message of [warning,consequence].filter(Boolean)) {
      const paragraphs = wrap(message,size)
      if (!paragraphs) return enlarge()
      for (const text of paragraphs) details.push({text,tone:'error'})
    }
  }
  function enlarge() {
    put(left,margin,model.failed?'Save failed':model.title,'error',size)
    put(left,margin+1,size < 19?'Enlarge':'Enlarge to continue','hint',size)
    put(left,bottom,'Esc Back','hint')
    return finish({accepts:false})
  }
  const start = margin+1+details.length+gap+logoRows+(illustrated?2:0)
  const space = bottom-start-gap
  if (space < 1 || (model.consequence && space < items.length)) return enlarge()
  const stride = illustrated && space >= items.length*3 ? Math.min(4,Math.floor(space/items.length)) :
    total && space >= total*2 && rows >= 18 ? 2 : 1
  const capacity = Math.max(1,Math.min(items.length,Math.ceil(space/stride)))
  const top = Math.max(model.itemOffset ?? 0,Math.min(Math.max(0,total-capacity),selected,
    Math.max(model.top ?? 0,selected-capacity+1)))
  const count = Math.min(capacity,items.length+(model.itemOffset ?? 0)-top)
  const offset = Math.floor(Math.max(0,space-count*stride)/3)
  const first = start+offset
  const visible = []
  for (let i=top; i<top+count; ++i) {
    const item = items[i-(model.itemOffset ?? 0)], current = i === selected
    const action = clean(item.action)
    const room = size-indent-2-(action ? width(action)+1 : 0)
    const full = clean(item.label)
    const label = width(full) > room && item.shortLabel && !model.consequence ? clean(item.shortLabel) : full
    if (current && (room < 1 || (model.consequence && width(label)>room))) return enlarge()
    visible.push({label,action,room,current,y:first+(i-top)*stride})
  }
  if (!illustrated) put(left,margin+offset,model.title,'title',size)
  for (const [i,detail] of details.entries())
    put(left,margin+offset+logoRows+1+i,detail.text,detail.tone,size)
  for (const {label,action,room,current,y} of visible) {
    const tone = current?'selected':'text'
    if (current) put(left+indent,y,'>',tone)
    put(left+indent+2,y,label,tone,room)
    if (action) put(left+Math.max(2,size-width(action)),y,action,current?tone:'quiet',size-2)
  }
  if (count < total && gap) put(left,bottom-1,(selected+1)+' / '+total,'quiet',size)
  const hints = [model.hint,model.shortHint,'Enter Choose   Esc Back','Enter  Esc'].filter(Boolean)
  const hint = hints.find(text => width(clean(text)) <= usable)
  put(left,bottom,hint,'hint',usable)
  let preview
  if (wide) {
    const x = left+size+5, w = usable-size-5, h = bottom-margin-2
    preview = {x,y:margin,width:w,height:h}
    for (const [i,line] of (model.aside.lines ?? []).slice(0,h).entries())
      put(x,margin+i,line,'quiet',w)
    put(x,bottom-2,model.aside.label,'detail',w)
  }
  const selectedRow = visible.find(row=>row.current)?.y
  const art = illustrated && selectedRow !== undefined ? {
    handheld:preview,
    logo:{x:left,y:margin+offset,width:size-2,height:logoRows},
    traveler:{x:left,y:selectedRow-1,width:5,height:3}
  } : wide && model.aside.art==='frame' ? {frame:preview} :
    wide && model.aside.art==='cartridge' ? {cartridge:preview} : undefined
  return finish({wide,accepts:true,top,count,selected,selectedRow,left,first,stride,preview,art})
}

export function screenText(page,color = true) {
  if (!color) return page.plain.join('\n')
  const chunks = []
  for (const [i,runs] of page.lines.entries()) {
    if (i) chunks.push(fg(colors.text)('\n'))
    for (const {tone,text} of runs) {
      const chunk = fg(colors[tone])(text)
      chunks.push(tone === 'title' || tone === 'selected' ? bold(chunk) : chunk)
    }
  }
  return new StyledText(chunks)
}
