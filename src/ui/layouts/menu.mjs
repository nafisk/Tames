import {themePalette, themes} from '../../contracts/themes.mjs'
import {clean} from './width.mjs'
import {renderFooter} from './footer.mjs'
import {fitTitle, listWindow, previewPanel} from './library.mjs'

// When the page does not fit, focus admits only keyboard Escape.
function escapeHint(put, width, left, row, size, model) {
  const exit = (model.shortcuts?.full ?? model.footer)?.find(pair => pair.key === (model.xbox ? 'B' : 'Esc'))
  if (exit) renderFooter(put,width,left,row,size,{shortcuts:{full:[{key:'Esc',label:exit.label}],short:[]}})
}

function pathLayout(model,{columns,rows,width,put,putInput,wrap,finish,scale}) {
  // The pixel font lacks box drawing. Keep the three border rows adjacent.
  if (scale > 1) return finish({accepts:false})
  const size = columns < 38 ? columns : columns-2
  const left = Math.floor((columns-size)/2)
  if (size < 14 || rows < 6) {
    put(left,1,'Enlarge','hint',size)
    return finish({accepts:false})
  }
  const warning = wrap(clean(model.warning),size) ?? []
  const top = Math.max(0,Math.floor((rows-6-warning.length)/2))
  put(left,top,model.title,'quiet',size)
  put(left,top+1,fitTitle(clean(model.subject),size,width),'title',size)
  const y = top + (rows === 6 && warning.length ? 3 : 4)
  const rule = '─'.repeat(size-2)
  put(left,y-1,'╭'+rule+'╮','outline')
  put(left,y,'│','outline')
  // Keep the character after the caret visible while editing a long path.
  const {before,after} = model.field
  const room = size-7
  const field = after && width(before)+width(after) > room
    ? {before:fitTitle(clean(before),Math.floor(room*2/3),width),after} : model.field
  putInput(left+1,y,size-4,field,model.placeholder)
  put(left+size-3,y,'↵ │','outline')
  put(left,y+1,'╰'+rule+'╯','outline')
  for (const [i,line] of warning.entries()) put(left,y+2+i,line,'error',size)
  return finish({accepts:true,palette:{...themePalette(model.theme),outline:themes.moonrise.active}})
}

function pickerLayout(model,surface) {
  const {columns,rows,width,put,putInput,finish,total,selected,wrap,menuSize = 'auto'} = surface
  const compact = menuSize === 'compact'
  const large = !compact && (menuSize === 'large' ? columns >= 80 && rows >= 22 : columns >= 120 && rows >= 32)
  const size = Math.min(large ? 96 : 72,columns-2), left = Math.floor((columns-size)/2)
  const types = model.extensions.join('  ')
  const room = size-width(types)-2
  const warning = wrap(clean(model.warning),size) ?? []
  const {full,short,more} = model.shortcuts
  const overflows = width(full.map(p => p.key+' '+p.label).join(' · ')) > size
  const split = overflows && size >= 32
  const hint = model.busy ? 'Reading…' : model.empty && !warning.length
    ? 'No ' + model.extensions.join(' or ') + ' files here' : ''
  const required = 3 + Number(split) + warning.length + Number(!!hint)
  const lead = model.prompt && rows >= required+3 ? (rows >= 14 ? 3 : 2) : 1
  const overhead = required + lead
  const stride = compact ? 1
    : menuSize === 'large' && Math.floor((rows - overhead) / 2) >= Math.min(Math.max(1, total), 6) ? 2
    : large && total <= 12 ? 2 : 1
  const capacity = Math.floor((rows-overhead)/stride)
  if (room < 5 || capacity < 1) {
    put(left,1,'Enlarge','hint',size)
    escapeHint(put,width,left,rows-1,size,model)
    return finish({accepts:false})
  }
  const top = Math.max(model.itemOffset,selected-capacity+1,
    Math.min(model.top,selected,Math.max(0,total-capacity)))
  const count = Math.min(capacity,model.itemOffset+model.items.length-top)
  const start = Math.max(0,Math.floor((rows-overhead-count*stride-1)/2)) + lead
  put(left,start-lead,model.title,'title',size)
  if (lead > 1 && !model.xbox) put(left,start-lead+1,'Paste or drag a ROM path','detail',size)
  put(left,start,fitTitle(clean(model.directory),room,width),'quiet',room)
  put(left+size-width(types),start,types,'quiet')
  if (more && model.listing && !split && overflows) {
    put(left,start+1,more.key+' '+more.label,'detail',size)
  } else if (model.places) put(left,start+1,'Places','detail')
  else if (model.listing) {
    const help = model.shortcuts.help?.map(({key,label}) => key+' '+label) ?? []
    if (!model.xbox) help.push('Paste a path')
    put(left,start+1,help.join(' · '),'detail',size)
  } else {
    put(left,start+1,'›','detail')
    putInput(left+1,start+1,size-1,model.field,'Path or cd <folder>')
  }
  for (const [i,line] of warning.entries()) put(left,start+2+i,line,'error',size)
  const first = start+2+warning.length
  for (let i=0;i<count;i++) {
    const entry = model.items[top+i-model.itemOffset]
    const current = model.listing && selected === top+i
    const y = first+i*stride
    if (current) put(left,y,'▸','selected')
    put(left+2,y,fitTitle(clean(entry.label),size-2,width),
      current ? 'selected' : entry.id === 'folder' ? 'detail' : 'text',size-2)
  }
  let bottom = first+count*stride
  if (hint) put(left,bottom++,hint,'quiet',size)
  const footer = Math.min(rows-1-Number(split),bottom+1)
  if (split) {
    const cut = 2
    renderFooter(put,width,left,footer,size,{xbox:model.xbox,shortcuts:{full:full.slice(0,cut),short:short.slice(0,-1)}})
    renderFooter(put,width,left,footer+1,size,{xbox:model.xbox,shortcuts:{full:full.slice(cut),short:short.slice(-1)}})
  } else renderFooter(put,width,left,footer,size,model)
  return finish({accepts:true,top,count,selected,first,left,stride,selectedRow:first+(selected-top)*stride})
}

function editorLayout(model, {columns,rows,width,put,putInput,finish}) {
  const {grid,row,column,warning} = model
  if (columns < 24 || rows < grid.length+2) {
    put(0,1,'Enlarge to edit','hint')
    if (!model.xbox) put(0,rows-1,'Esc Cancel','hint')
    return finish({accepts:false})
  }
  const size = Math.min(columns,72)
  const left = Math.floor((columns-size)/2)
  const header = Number(rows >= grid.length+3)
  const gap = Number(rows >= grid.length+5)
  const top = Math.floor((rows-grid.length-2-header-2*gap)/2)
  if (header) put(left,top,warning || model.title,warning ? 'error' : 'title',size)
  putInput(left,top+header,size,model.field)
  const first = top+header+1+gap
  for (const [y,keys] of grid.entries()) {
    const cell = size/keys.length
    for (const [x,key] of keys.entries()) {
      const active = y===row && x===column
      const label = active ? '['+key+']' : key
      put(left+Math.floor((x+0.5)*cell-width(label)/2),first+y,label,active ? 'pill' : 'text')
    }
  }
  const bottom = first+grid.length+gap
  if (!header && warning) put(left,bottom,warning,'error',size)
  else renderFooter(put,width,left,bottom,size,model)
  return finish({accepts:true,selectedRow:first+row})
}

export function menuLayout(model, surface, footer) {
  if (model.mode === 'editor') return editorLayout(model,surface)
  if (model.mode === 'picker') return model.single ? pathLayout(model,surface) : pickerLayout(model,surface)
  const {columns, rows, width, wrap, put, putPill, putInput, finish, selected, total, menuSize = 'auto'} = surface
  const {items} = model
  const compact = menuSize === 'compact'
  const hasAside = !!model.aside && Boolean(model.aside.art || model.aside.lines?.length || model.aside.pairs?.length)
  const compactArt = columns >= 80 && columns < 96 && rows >= 22 && model.shortcuts && hasAside &&
    (model.aside?.art || model.libraryPreview) && model.color !== false && ['kitty','sixel'].includes(surface.protocol)
  const wide = Boolean(compactArt || (columns >= 96 && rows >= 22 && hasAside))
  const isForm = model.mode === 'form'
  const shortMenu = !model.libraryPreview && !wide && !isForm && items.length <= 6 && !model.field && !model.requireDescription
  const large = !compact && model.shortcuts && (menuSize === 'large'
    ? columns >= 110 && rows >= 28 : columns >= 140 && rows >= 36)
  const stageW = wide
    ? Math.min(columns - 4, large ? 124 : 100)
    : isForm ? Math.min(columns - 2, 56)
    : shortMenu || model.catalog ? Math.min(columns - 2, large ? 64 : columns >= 74 ? 50 : 46)
    : Math.min(columns - 2, 72)

  const left = Math.floor((columns - stageW) / 2)
  const usable = stageW
  const gutter = wide ? 4 : 0
  const size = wide
    ? Math.min(usable - gutter - 34, model.leftWidth ?? Math.floor((usable - gutter) * 0.44))
    : usable

  if (compactArt && model.consequence && width(clean(model.title)) > size) return enlarge()
  if (model.removal && width(clean(model.title)) > size) {
    const {name, idWhenClipped} = model.removal
    const title = 'Remove ' + fitTitle(clean(name), size - width('Remove ?'), width) + '?'
    const consequence = (idWhenClipped ? idWhenClipped + ' · ' : '') + model.consequence
    model = {...model, title, consequence}
  }

  // Suppress duplicate subtitle whenever kickerRight fits on the header line
  const kr = model.kickerRight ? clean(model.kickerRight) : ''
  const kickerFits = Boolean(kr && (wide || width(clean(model.title)) + width(kr) + 3 <= usable))
  const showSubtitle = Boolean(model.subtitle && rows >= 8 && !(kickerFits && clean(model.subtitle) === kr))

  const details = []
  if (showSubtitle) details.push({text:model.pathSubtitle ? fitTitle(clean(model.subtitle),size,width) : model.subtitle, tone:'quiet'})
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
    if (compactArt && !model.aside?.art) return menuLayout({...model, aside:undefined}, surface, footer)
    put(left, Math.min(1, rows - 1), model.failed ? 'Save failed' : model.title, 'error', size)
    put(left, Math.min(2, rows - 1), size < 19 ? 'Enlarge' : 'Enlarge to continue', 'hint', size)
    escapeHint(put,width,left,rows-1,usable,model)
    return finish({accepts:false})
  }

  const fixedNoteRows = model.fixedNote && !model.warning ? 2 : 0
  const headerGap = compact ? 0 : rows >= 16 ? 1 : 0
  const fieldRows = hasField ? 2 : 0
  const notice = model.notice && !fixedNoteRows ? wrap(clean(model.notice),size) : null
  const noticeRows = notice ? (model.catalog ? notice.length : 2) : 0
  if (compactArt && notice?.length > noticeRows) return enlarge()
  const footerGap = compact ? (rows >= 18 ? 2 : 1) : rows >= 18 ? 3 : 2
  const maxContentRows = rows - 2 - footerGap - 1 - 1 - headerGap - details.length - fieldRows - fixedNoteRows - noticeRows
  if (maxContentRows < 1 || (model.consequence && maxContentRows < items.length)) return enlarge()

  const {top, count, stride, itemsSpan:visibleSpan, relOffsets} = listWindow(model, surface, maxContentRows)
  // Keep help and preview in place as group separators scroll out of view.
  const itemsSpan = model.fixedNote && count < total ? maxContentRows : visibleSpan
  const leftBlockH = 1 + headerGap + details.length + (details.length && hasField ? 1 : 0) + fieldRows +
    (hasField ? 1 : (details.length ? 1 : 0)) + itemsSpan + fixedNoteRows + noticeRows

  // Compose stage height tightly around actual content (and preview when wide)
  const previewH = wide ? (model.aside.pairs?.length
    ? Math.min(18, model.aside.pairs.length * 2 - 1 + (model.aside.label ? 2 : 0))
    : Math.min(rows - 7, large ? 24 : 16)) : 0
  const bodyH = model.libraryPreview ? rows - footerGap - 2
    : wide ? Math.max(leftBlockH, previewH + (model.aside.label ? 2 : 0)) : leftBlockH
  const totalStageH = bodyH + footerGap + 1
  const stageTop = Math.max(rows >= 14 ? 1 : 0, Math.floor((rows - totalStageH) / 2))
  const bottom = Math.min(rows - 1, stageTop + bodyH + footerGap)

  // Vertically center short left column against right preview on Library & Pause
  const leftTop = wide && model.centerLeft && bodyH > leftBlockH
    ? stageTop + Math.floor((bodyH - leftBlockH) / 2)
    : stageTop

  // Place the title and its count within the same content bounds.
  const headY = leftTop
  put(left, headY, model.title, 'title', size)
  if (kickerFits) {
    if (wide && !model.centerLeft && !(model.shortcuts && model.aside?.art)) {
      put(left + usable - width(kr), headY, kr, 'quiet', usable - size - 2)
    } else if (wide) {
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
    const baseAction = clean(item.action)
    const action = item.tree
      ? (baseAction ? baseAction + ' ' : '') + (item.tree === 'expanded' ? '↓' : '›')
      : baseAction
    const meter = clean(item.meter)
    const indent = item.treeChild ? 4 : 0
    const rightNeed = (action ? width(action) + 1 : 0) + (meter ? width(meter) + 1 : 0)
    const room = size - 4 - indent - rightNeed
    const full = clean(item.label)
    const label = item.libraryTitle ? fitTitle(full, room, width)
      : width(full) > room && item.shortLabel && !model.consequence ? clean(item.shortLabel) : full
    if ((current || compactArt) && (room < 1 || (model.consequence && width(label) > room))) return enlarge()
    const hasSummary = Boolean(item.summary && (idx + 1 < count
      ? relOffsets[idx + 1] >= relOffsets[idx] + 2
      : relOffsets[idx] + 1 < visibleSpan))
    visible.push({label, action, meter, disabled:item.disabled, accent:item.accent,
      tree:item.tree, treeChild:item.treeChild, summary:hasSummary ? item.summary : undefined,
      room, current, y:first + relOffsets[idx]})
  }

  for (const {label, action, meter, disabled, accent, tree, treeChild, summary, room, current, y} of visible) {
    if (treeChild) {
      put(left + 3, y, '|', 'detail', 1)
      if (current) {
        putPill(left + 4, y, size - 4, '▸', label, action, meter)
      } else {
        const tone = disabled ? 'muted' : accent ? 'detail' : 'text'
        put(left + 7, y, label, tone, room)
        const aw = action ? width(action) : 0
        const ax = left + size - 1 - aw
        if (action) put(Math.max(left + 8, ax), y, action, disabled ? 'muted' : 'quiet', aw)
      }
    } else if (current) {
      if (model.catalog) {
        put(left + 1, y, '▸', 'selected')
        put(left + 3, y, label, 'selected', room)
        put(left + size - 1 - width(action), y, action, disabled ? 'muted' : 'detail')
      } else if (model.compactAction) {
        put(left, y, '▸', 'selected', 2)
        put(left + 2, y, label, 'selected', size - 2)
      } else {
        putPill(left, y, size, '▸', label, action, meter)
      }
    } else {
      const tone = disabled ? 'muted' : tree === 'expanded' ? 'selected' : accent ? 'detail' : 'text'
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
        put(Math.max(left + 4, ax), y, action, disabled ? 'muted' : tree === 'expanded' ? 'detail' : 'quiet', aw)
      }
    }
    if (summary) put(left + 3, y + 1, summary, 'quiet', Math.max(1, size - 4))
  }

  const afterItemsY = first + itemsSpan
  if (model.fixedNote && !model.warning) {
    const noteText = model.notice || model.description
    if (noteText) {
      const wrapped = wrap(clean(noteText), size) ?? []
      for (let i = 0; i < Math.min(2, wrapped.length); i++) {
        if (afterItemsY + 1 + i < bottom)
          put(left, afterItemsY + 1 + i, wrapped[i], model.notice ? 'detail' : 'quiet', size)
      }
    }
  } else if (notice) {
    for (let i = 0; i < Math.min(noticeRows, notice.length); i++) {
      if (afterItemsY + 1 + i < bottom) put(left, afterItemsY + 1 + i, notice[i], 'detail', size)
    }
  } else if (count < total && rows >= 14 && !(model.catalog && kickerFits)) {
    put(left, bottom - 1, (selected + 1) + ' / ' + total, 'quiet', size)
  }

  const footerWidth = model.shortcuts?.minimal ? Math.min(columns-2, Math.max(usable,74)) : usable
  renderFooter(put, width, Math.floor((columns-footerWidth)/2), bottom, footerWidth, model, footer)
  const {preview, art} = wide
    ? previewPanel(model, surface, {left, size, gutter, usable, stageTop, bodyH, bottom})
    : {}

  const selectedRow = visible.find(row => row.current)?.y
  return finish({wide, accepts:true, top, count, selected, selectedRow, left, first, stride, preview, art})
}
