import {menuAction, menuCommand} from '../controls/bindings.mjs'
import {textField} from '../field.mjs'
import {actionMenu, formatPlayTime, listSelection, menu, menuShortcuts, wantsActions} from '../menu.mjs'
import {decision, libraryDecision} from '../decision.mjs'
import {cartridgeArt} from './import.mjs'
import {libraryPositionMenu} from './slots.mjs'

const consoleTitles = {gba:'Game Boy Advance', gbc:'Game Boy Color', gb:'Game Boy'}
const paint = {kind:'paint'}
const OPEN_MS = 80
const FRAME_MS = 16

export function differentGame(review) {
  return menu('mismatch', {
    mode: 'form',
    title: 'Different game',
    description: 'This file does not match. Keep the original save and add a separate game?',
    requireDescription: true,
    items: [{id:'library', label:'Cancel'}, {id:'add', label:'Review addition'}],
    footer: [menuAction('select','Choose'), menuAction('back','Cancel')]
  }, {
    back: 'library',
    select: item => item.id === 'add' ? review() : {kind:'library'}
  })
}

function confirmRemove(row, remove, system, duplicateName) {
  const titleName = duplicateName ? row.label + ' (' + row.id + ')' : row.label
  const consequence = row.managed
    ? 'Only a verified Tames copy will be deleted. Your original file and saved progress stay safe.'
    : 'Remove ' + titleName + ' from your library? Your original file and saved progress stay safe.'
  return Object.assign(menu('remove', {
    mode: 'form',
    title: 'Remove ' + titleName + '?',
    consequence,
    items: [
      {id:'cancel', label:'Cancel'},
      {id:'remove', label: row.managed ? 'Remove copy' : 'Remove from library'}
    ],
    footer: [menuAction('select','Choose'), menuAction('back','Cancel')],
    hint: 'Enter Choose    Esc Cancel'
  }, {
    back: 'library',
    async select(item) {
      if (item.id !== 'remove') return {kind:'library', system, selected:row.key}
      try {
        const {removed, deletedCopy, retainedCopy} = await remove(row)
        if (removed === false) return {kind:'library', system, warning:'This game is no longer in the library.'}
        const notice = retainedCopy ? 'Hidden · Copy retained · Saves kept'
          : deletedCopy ? 'Copy removed · Saves kept' : 'Removed · Saves kept'
        return {kind:'library', system, notice}
      } catch (error) {
        const warning = error.code === 'EBUSY'
          ? (error.lock === 'catalog'
              ? 'Library is busy in another terminal. Try again in a moment.'
              : 'This game is open in another terminal. Detach it first.')
          : 'Could not remove this game right now.'
        return {kind:'library', system, selected:row.key, warning}
      }
    }
  }), {owner:'confirm'})
}

export function library(options) {
  const {back = 'console', system = 'gba', rows, tagFor, read, rememberView, locate, remove,
    changed = () => {}, flags = {}} = options
  let catalog = options.catalog
  const view = 'library'
  let field = options.search ? textField('', 256) : undefined
  let list, index, top, count = 12, warning = options.warning, notice = options.notice
  let preview, token = 0, closed = false, loading
  const current = () => list.rows[index]
  const initialAction = row => row?.activity ? 'Resume' : 'Play'
  const isAddRow = () => !field && index === list.rows.length
  const totalRows = () => list.rows.length + (field ? 0 : 1)
  const controller = new AbortController()
  let ready

  function request() {
    const row = current(), mine = ++token
    preview = undefined
    ready = (async () => {
      if (!row) return
      if (loading) await loading
      if (closed || mine !== token) return
      const tag = tagFor(row)
      let result
      try {
        loading = Promise.resolve(read(row, tag, controller.signal)).catch(() => null)
        result = await loading
      } finally { loading = undefined }
      if (closed || mine !== token) return
      if (tag !== tagFor(row)) return request()
      preview = result ?? {action:'Recover'}
      if (preview.action === 'Check setup' && options.unavailable)
        preview = {action:'Unavailable', blocked:true}
      // Repainting an identical row would block the next key until the
      // view acknowledged a frame the player has already seen.
      if (preview.frame || preview.action !== initialAction(row)) changed()
    })()
    return ready
  }

  function reset(key, previous = 0) {
    list = rows(catalog, {view, system, search:field?.value, pageSize:count, previousIndex:previous})
    const match = key ? list.rows.findIndex(row => row.key === key) : -1
    const maxIdx = Math.max(0, totalRows() - 1)
    index = match >= 0 ? match : Math.min(maxIdx, Math.max(0, list.index))
    top = catalog.views[view]?.selected === current()?.key ? catalog.views[view]?.scroll ?? 0 : list.scroll
    request()
  }
  reset(options.selected)

  async function remember() {
    const row = current()
    if (!row || row.visibility === 0) return
    try { catalog = await rememberView(view, row.key, top) }
    catch { warning = 'Selection could not be saved.' }
  }

  async function select() {
    if (isAddRow()) {
      await remember()
      return {kind:'add', system}
    }
    const row = current(), mine = token
    if (!row) return
    await ready
    if (mine !== token || closed || !preview) return
    const {action} = preview
    if (preview.blocked) {
      preview.details = true
      return paint
    }
    await remember()
    if (mine !== token || closed) return
    if (action === 'Locate') return locate(row)
    if (action === 'Check setup') return {kind:'setup'}
    if (action === 'Recover') return {kind:'recovery', entry:row}
    return {kind:'play', id:row.game.system + ':' + row.game.digest, flags}
  }

  async function handle(command) {
    if (!command || closed) return
    const row = current()
    if (command.type === 'search-draft' && field) {
      field = command.field
      reset(row?.key)
      return paint
    }
    if (command.type === 'search') return (field ?? textField('',256)).edit('Search games', draft => {
      field = draft
      notice = undefined
      reset(row?.key)
    })
    if (command.type === 'cancel') {
      if (field) { field = undefined; reset(row?.key); return paint }
      await remember()
      return {kind:back}
    }
    const key = command.key ?? {}
    const name = key.name
    if (field && !['return', 'up', 'down', 'pageup', 'pagedown'].includes(name) && field.handle(command) !== undefined) {
      notice = undefined
      reset(row?.key)
      return paint
    }
    if (command.type !== 'ui' || key.ctrl || key.meta) return
    const next = listSelection(index, totalRows(), count, name, command.repeated)
    if (next !== undefined) {
      if (index !== next) {
        index = next
        notice = undefined
        warning = undefined
        request()
      }
      return paint
    }
    if (command.repeated) return
    if (name === 'return') return select()
    if (field) return
    if (name === '/') {
      field = textField('', 256)
      notice = undefined
      reset(row?.key) // Clamp index cleanly when entering search from "+ Add game"
      return paint
    }
    if (name === 'a') { await remember(); return {kind:'add', system} }
    if (!row) return
    if (name === 'delete' || name === 'r') {
      await remember()
      const sameName = list.rows.filter(r => r.label.toLowerCase() === row.label.toLowerCase()).length > 1
      return confirmRemove(row, remove, system, sameName)
    }
  }

  function model() {
    const row = current(), frame = preview?.frame
    const addFocused = isAddRow()
    const total = totalRows()
    const radius = Math.max(64, options.pane?.state?.rows ?? options.pane?.rows ?? 0, count)
    const start = Math.max(0, index - radius)
    const sliceEnd = Math.min(list.rows.length, index + radius + 1)
    const items = list.rows.slice(start, sliceEnd).map((entry, i) => {
      const idx = i + start
      const badge = idx === index && preview ? preview.action : initialAction(entry)
      return {label:entry.label, action:badge}
    })
    if (!field && sliceEnd === list.rows.length) {
      items.push({label:'+ Add game', accent:true})
    }

    let aside
    if (addFocused) {
      aside = {art:'cartGBA', label:'Copy a local .gba file'}
    } else if (row) {
      const status = preview?.blocked ? 'Emulator unavailable' : frame
        ? 'Played ' + formatPlayTime(frame.activeMs)
        : preview?.action === 'Recover' ? 'Needs recovery'
        : preview?.action === 'Locate' ? 'File missing' : 'Ready to play'
      const label = status + ' · Imported'
      aside = frame ? {art:'frame', frame, label} : {art:'cartGBA', label}
    }

    const n = list.rows.length
    const enterAction = addFocused ? 'Add' : preview?.blocked ? 'Details' : (preview?.action ?? initialAction(row))
    const footer = field
      ? (n > 0
          ? [menuAction('move','Move'), menuAction('select',enterAction), menuAction('back','Clear')]
          : [menuAction('back','Clear search')])
      : [
          ...(n ? [menuAction('move','Move')] : []),
          menuAction('select',enterAction),
          menuAction('add','Add'),
          ...(row ? [menuAction('remove','Remove'), menuAction('search','Search')] : []),
          menuAction('back','Back')
        ]
    const shortFooter = field
      ? (n > 0 ? [menuAction('select',enterAction), menuAction('back','Clear')] : [menuAction('back','Clear')])
      : [menuAction('select',enterAction), menuAction('add','Add'), menuAction('back','Back')]

    return {
      title: consoleTitles[system] ?? system.toUpperCase(),
      kickerRight: field ? (n + ' match' + (n === 1 ? '' : 'es')) : (n + ' game' + (n === 1 ? '' : 's')),
      leftWidth: 42,
      centerLeft: !field && n <= 6,
      warning: preview?.details && options.unavailable ? options.unavailable : warning,
      notice,
      subtitle: field && !n ? 'No matching games' : undefined,
      field: field?.cursor, editable:!!field,
      placeholder: field ? 'Filter games…' : undefined,
      items,
      itemOffset: start,
      total,
      selected: index,
      top,
      footer,
      shortFooter,
      hint: footer.map(f => f.key + ' ' + f.label).join('   '),
      shortHint: shortFooter.map(f => f.key + ' ' + f.label).join('   '),
      aside
    }
  }

  return {
    screen: 'library',
    system,
    handle,
    remember,
    get model() { return model() },
    get ready() { return ready },
    get owner() { return field ? 'field' : 'menu' },
    get view() { return view },
    get selected() { return current()?.key },
    painted(result) {
      if (result.visible && result.accepts) { top = result.top; count = Math.max(1, result.count) }
    },
    close() { closed = true; controller.abort() }
  }
}

const sorts = [
  {id:'last-played', label:'Last played'},
  {id:'recently-added', label:'Recently added'},
  {id:'alphabetical', label:'A to Z'}
]

const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']

function formatLocalTime(ms, reference = Date.now()) {
  if (!Number.isFinite(ms)) return ''
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return ''
  const ref = new Date(reference)
  const hours = date.getHours()
  const clock = ((hours % 12) || 12) + ':' + String(date.getMinutes()).padStart(2, '0') + (hours < 12 ? ' AM' : ' PM')
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
  const yesterday = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - 1)
  if (sameDay(date, ref)) return 'Today ' + clock
  if (sameDay(date, yesterday)) return 'Yesterday ' + clock
  const day = months[date.getMonth()] + ' ' + date.getDate()
  return date.getFullYear() === ref.getFullYear()
    ? day + ', ' + clock
    : day + ', ' + date.getFullYear() + ', ' + clock
}

// The candidate controller supplies a snapshot query and a lease-backed writer.
function positions(preview) {
  const {kind,verb} = libraryDecision(preview)
  if (verb !== 'Resume' && kind !== 'saves') return []
  const list = []
  for (const [i,slot] of (preview.slots ?? []).slice(0,4).entries()) {
    if (!slot) continue
    const label = 'Slot '+(i+1)+(slot.locked ? ' (locked)' : '')+(slot.name ? ' · '+slot.name : '')
    list.push({target:i+1,label,verb:slot.damaged ? 'Recover' : slot.incompatible ? 'Details' : 'Load'})
  }
  // These operations are separate from manual slots. A manual-only
  // game must first load a slot to establish an automatic position.
  if (preview.ref) list.push({target:'backups',label:'Backups & reset',verb:'Review'})
  return list
}

export function libraryV2({system, consoleName, extensions, available = true, blocked, query, rememberView,
  selected, search, back = 'console',
  read, tagFor = row => row.key, changed, locate, remove, flags = {}, notice:initialNotice,
  reducedMotion = false, now = () => performance.now(), clock = () => Date.now(),
  unavailable = 'The emulator is unavailable. Run npm run core and try again.'}) {
  // A save without a ROM cannot be attributed to a neighboring game.
  // The group remembers a real catalog key and never goes to the reader.
  let unlinkedOpen = false
  let field = search ? textField('', 256) : undefined
  function gameList(options) {
    const result = query(options)
    if (field || !result.rows.some(row => row.path === null)) return result
    const games = result.rows.filter(row => row.path !== null)
    const missing = result.rows.filter(row => row.path === null)
    const focus = result.rows[result.index]
    const group = {label:'Unlinked saves ('+missing.length+')',unlinked:true,
      key:focus.path === null ? focus.key : missing[0].key}
    const rows = unlinkedOpen ? [...games,group,...missing] : [...games,group]
    const index = focus.path === null && !unlinkedOpen ? games.length : rows.indexOf(focus)
    return {...result,rows,index,scroll:Math.min(index,result.scroll)}
  }
  let {rows, sort, index, scroll} = gameList({selectedKey:selected})
  let choices, warning, count = 12
  const key = () => rows[index]?.key ?? null
  let anchor = {selectedKey:key(), scroll, count}
  let saved = {sort, selectedKey:key(), scroll}

  let preview, request, notice, closed = false, showingCart = false
  let branch, prompt, openMotion = null, openTimer = null
  let lastCols = null, lastRows = null
  const hasPreviewFrame = result => {
    const info = libraryDecision(result)
    return Boolean((info.verb === 'Resume' || info.kind === 'saves') && result?.frame)
  }
  function cancelOpenTimer() {
    if (openTimer === null) return
    clearTimeout(openTimer)
    openTimer = null
  }
  function settleOpen() {
    cancelOpenTimer()
    openMotion = null
    if (branch) delete branch.revealed
  }
  function sampleOpen(at = now()) {
    if (!openMotion || !branch) {
      settleOpen()
      return
    }
    const elapsed = Math.max(0, at - openMotion.start)
    const u = Math.min(1, elapsed / OPEN_MS)
    if (u >= 1) {
      settleOpen()
      return
    }
    const total = branch.children.length
    branch.revealed = Math.min(total, 1 + Math.floor(u * (total - 1)))
  }
  function scheduleOpen() {
    cancelOpenTimer()
    if (closed || !openMotion || !changed) return
    const remaining = Math.max(1, openMotion.start + OPEN_MS - now())
    openTimer = setTimeout(openTick, Math.min(FRAME_MS, remaining))
  }
  function openTick() {
    openTimer = null
    if (closed || !openMotion || !branch) return
    const before = branch.revealed
    sampleOpen(now())
    const after = branch.revealed ?? branch.children.length
    if (openMotion) scheduleOpen()
    if (after !== before) changed?.()
  }
  function collapse() {
    settleOpen()
    branch = prompt = undefined
    notice = undefined
    return paint
  }
  function expand(first = false) {
    const children = positions(preview)
    if (!children.length) return
    if (branch) {
      if (first && branch.offset === 0) branch.offset = 1
      return paint
    }
    settleOpen()
    branch = {children,offset:first ? 1 : 0,top:scroll}
    if (changed && !reducedMotion && children.length > 1) {
      openMotion = {start: now()}
      branch.revealed = 1
      scheduleOpen()
    }
    return paint
  }
  function inspect(force = false, retry = true) {
    const row = rows[index]
    if (closed || !read || (!force && !row?.unlinked && request && request.key === key())) return
    request?.controller.abort()
    collapse()
    preview = notice = request = undefined
    if (!row) { showingCart = false; return }
    if (row.unlinked) { showingCart = true; return }
    const job = request = {key:row.key,controller:new AbortController()}
    job.ready = (async () => {
      let result
      try {
        job.tag = tagFor(row)
        result = await read(row,job.tag,job.controller.signal)
        if (closed || request !== job) return
        if (job.tag !== tagFor(row)) {
          if (retry) {
            inspect(true,false)
            return request.ready
          }
          result = {action:'Busy'}
        }
      } catch { result = null }
      if (closed || request !== job) return
      if (!available && result?.action !== 'Busy') preview = {action:'Recover',removable:result?.removable}
      else if (blocked && ['Play','Resume','Saves'].includes(result?.action)) preview = {action:'Unavailable'}
      else preview = result ?? {action:'Recover'}
      showingCart = !hasPreviewFrame(preview)
      if (preview.action === 'Busy') notice = 'The save is in use. Try again after detaching.'
      changed?.()
    })()
  }
  inspect()
  notice = initialNotice

  async function select() {
    const row = rows[index], job = request
    const {kind} = libraryDecision(preview)
    if (!kind || !row || !job) return
    if (kind === 'retry') { inspect(true); return paint }
    if (kind === 'details') { notice = blocked || unavailable; return paint }
    const child = branch?.children[branch.offset-1]
    if (child?.verb === 'Details') {
      notice = 'This position needs its original emulator build.'
      return paint
    }
    await remember()
    if (closed || request !== job || warning) return paint
    if (job.tag !== tagFor(row)) { inspect(true); return paint }
    if (child) {
      const {revision,ref:automatic,slots,undo,preReset} = preview
      const shown = {revision,automatic,slots,undo,preReset}
      const send = command => {
        prompt = undefined
        if (closed || request !== job) return
        if (job.tag !== tagFor(row)) { inspect(true); return paint }
        return {kind:'position',entry:row,shown,command}
      }
      if (child.verb === 'Recover') return send({action:'recover',number:child.target})
      prompt = libraryPositionMenu(shown,child.target,send,() => {
        prompt = undefined
        return paint
      },preview.thumbnails)
      return paint
    }
    if (kind === 'saves') return expand(true)
    if (kind === 'locate' && locate) return locate(row)
    if (kind === 'play') return {kind, id:row.game.system + ':' + row.game.digest, flags,
      revision:preview.revision, ref:preview.ref}
    return {kind,entry:row}
  }

  function canRemove() {
    return remove && !field && !warning && !branch?.offset && rows[index] &&
      (available || rows[index].managedCopy && preview?.removable) &&
      ['play','saves','locate','recovery'].includes(libraryDecision(preview).kind)
  }

  function reviewRemoval(row) {
    const keep = 'Your original file, saved progress and settings stay safe.'
    prompt = decision({
      title:'Remove '+row.label+'?',
      removal:{name:row.label, idWhenClipped:row.duplicate ? undefined : row.id},
      consequence:(row.duplicate ? row.id+' · ' : '') +
        (row.managedCopy ? 'Only a verified Tames copy will be deleted. ' : '') + keep,
      label:row.managedCopy ? 'Remove copy' : 'Remove from library',
      cancel() { prompt = undefined; return paint },
      async accept() {
        if (closed) return
        try {
          const {deletedCopy,retainedCopy} = await remove(row)
          const notice = retainedCopy ? 'Hidden · Copy retained · Saves kept'
            : deletedCopy ? 'Copy removed · Saves kept' : 'Removed · Saves kept'
          const previous = rows[index-1]?.unlinked ? rows[index-2] : rows[index-1]
          return {kind:'library',system,selected:(rows[index+1] ?? previous)?.key,notice}
        } catch (error) {
          const notice = error.code === 'ESTALE' ? 'This entry changed. Review the library and try again.'
            : error.code !== 'EBUSY' ? 'Could not remove this game right now.'
            : error.lock === 'catalog' ? 'Library is busy. Try again in a moment.'
            : 'This game is in use. Detach it first.'
          return {kind:'library',system,selected:row.key,notice}
        }
      }
    })
    return paint
  }

  function unchanged(selectedKey, top) {
    return sort === saved.sort && selectedKey === saved.selectedKey && top === saved.scroll
  }

  function refresh(next = sort, top = scroll) {
    // Keep the last match through an empty result, independent of the original viewport.
    anchor.selectedKey = key() ?? anchor.selectedKey
    if (field && !field.value) {
      top = anchor.scroll
      count = anchor.count
    }
    const result = gameList({sort:next, selectedKey:anchor.selectedKey, previousIndex:index, pageSize:count,
      scroll:top, search:field?.value})
    ;({rows, sort, index, scroll} = result)
    inspect()
    return paint
  }

  async function remember() {
    if (!available) return
    const selectedKey = key() ?? anchor.selectedKey
    const view = field ? query({sort, selectedKey, scroll:anchor.scroll, pageSize:anchor.count})
      : {selectedKey, scroll}
    warning = undefined
    if (unchanged(view.selectedKey, view.scroll)) return
    const next = {sort, selectedKey:view.selectedKey, scroll:view.scroll}
    try {
      await rememberView(next)
      saved = next
    } catch { warning = 'Library view could not be saved.' }
  }

  async function leave(action) {
    if (warning) return action
    await remember()
    return warning ? paint : action
  }

  function toggleUnlinked() {
    unlinkedOpen = !unlinkedOpen
    return refresh()
  }

  async function handle(command) {
    if (closed || !command) return
    const skipped = Boolean(openMotion)
    if (skipped) settleOpen()
    const result = await dispatch(command)
    return result ?? (skipped ? paint : undefined)
  }

  function primary(row) {
    if (row?.unlinked) return {verb:unlinkedOpen ? 'Close' : 'Open'}
    return row ? libraryDecision(preview) : !field && available ? {verb:'Add'} : {}
  }

  function actions() {
    if (warning) {
      const retry = [menuAction('select','Retry'),menuAction('back','Leave anyway')]
      return {full:retry,short:retry,commands:retry,secondary:[]}
    }
    const row = rows[index], child = branch?.children[branch.offset-1]
    const action = primary(row)
    const enter = action.verb && menuAction('select',child?.verb ?? action.verb)
    const expanded = branch || unlinkedOpen
    const exit = menuAction('back',expanded ? 'Close' : field ? 'Clear search' : 'Back')
    const canExpand = Boolean(positions(preview).length && (!field || !field.cursor.after))
    const toggle = expanded ? menuAction('left','Close')
      : row?.unlinked ? menuAction('right','Open')
      : canExpand ? menuAction('right','Saves') : undefined
    const backup = !field && action.kind === 'locate' && menuAction('saves','Saves')
    const add = available && !field && !child && menuAction('add','Add game')
    const sort = add && menuAction('sort','Sort')
    const search = !field && menuAction('search','Search')
    const removal = canRemove() && menuAction('remove','Remove')
    const recover = !field && !child && ['locate','recovery','retry'].includes(action.kind) && enter
    const saves = !field && toggle?.name === 'right' && !row.unlinked ? toggle : backup
    const more = (add || saves || recover || removal) && menuAction('actions','Actions')
    const secondary = more ? [add,saves,row && sort,row && search,recover,removal].filter(Boolean) : []
    return {
      commands:[enter,toggle,backup,add,sort,search,removal,exit].filter(Boolean),
      secondary,
      full:[enter,toggle,more,row && search,exit].filter(Boolean),
      short:[enter,more,exit].filter(Boolean)
    }
  }

  async function dispatch(command) {
    if (prompt) {
      if (command.repeated && prompt.owner === 'confirm') return
      const result = await prompt.handle(command)
      if (!result?.handle) return result
      prompt = result
      return paint
    }
    if (choices) {
      if (command.type !== 'cancel') return choices.handle(command)
      choices = undefined
      return paint
    }
    if (command.type === 'cancel') {
      if (warning) return {kind:back}
      if (branch) return collapse()
      if (!field && unlinkedOpen) return toggleUnlinked()
      if (field) {
        field = undefined
        count = anchor.count
        return refresh(sort, anchor.scroll)
      }
      return leave({kind:back})
    }
    const {name, ctrl, meta} = command.key ?? {}
    const {commands,secondary} = actions()
    if (!warning && command.type === 'search' && (field || rows.length)) return editSearch()
    if (command.type === 'search-draft' && field) {
      field = command.field
      return refresh()
    }
    if (secondary.length && wantsActions(command)) {
      choices = actionMenu(secondary, name => {
        choices = undefined
        return name === 'search' && command.type === 'actions' ? editSearch() : run(name)
      })
      return paint
    }
    const action = command.type === 'ui' && !ctrl && !meta && !command.repeated && menuCommand(commands,name)
    if (warning) {
      if (action !== 'select') return
      await remember()
      return paint
    }
    const treeArrow = (branch && name === 'left') || (!branch && name === 'right' && !field?.cursor.after && positions(preview).length)
    if (field && !['up','down','pageup','pagedown','return'].includes(name) && !(command.type === 'ui' && !ctrl && !meta && treeArrow) &&
        field.handle(command) !== undefined) {
      collapse()
      return refresh()
    }
    if (command.type !== 'ui' || ctrl || meta) return
    if (branch) {
      const offset = branch.offset + (name === 'down' ? 1 : name === 'up' ? -1 : 0)
      if (offset !== branch.offset && offset >= 0 && offset <= branch.children.length) {
        warning = notice = undefined
        branch.offset = offset
        return paint
      }
      if (rows.length === 1 && (name === 'down' || name === 'up')) {
        if (command.repeated) return
        warning = notice = undefined
        branch.offset = name === 'down' ? 0 : branch.children.length
        return paint
      }
    }
    const next = listSelection(index, rows.length, count, name, command.repeated)
    if (next !== undefined) {
      if (next === index && command.repeated) return
      warning = undefined
      collapse()
      index = next
      if (unlinkedOpen && rows[index].path) {
        unlinkedOpen = false
        return refresh()
      }
      scroll = Math.min(index, Math.max(scroll, index - count + 1))
      inspect()
      return paint
    }
    return run(action)
  }

  function editSearch() {
    return (field ?? textField('',256)).edit('Search games', draft => run('search',draft))
  }

  function run(action,draft) {
    if (action === 'left') return branch ? collapse() : toggleUnlinked()
    if (rows[index]?.unlinked && (action === 'select' || action === 'right')) return toggleUnlinked()
    if (action === 'right') return expand()
    if (action === 'select' && rows.length) return select()
    if (action === 'saves') return {kind:'recovery',entry:rows[index]}
    if (action === 'remove') return reviewRemoval(rows[index])
    if (action === 'search') {
      collapse()
      unlinkedOpen = false
      warning = undefined
      if (!field) anchor = {selectedKey:key(), scroll, count}
      field = draft ?? textField('', 256)
      return refresh()
    }
    if (action === 'sort') {
      collapse()
      choices = menu('sort', {
        title:'Sort games', items:sorts, selected:sorts.findIndex(item => item.id === sort),
        footer:[menuAction('select','Choose'), menuAction('back','Cancel')]
      }, {async select(item) {
        choices = undefined
        refresh(item.id)
        await remember()
        return paint
      }})
      return paint
    }
    if (action === 'add' || action === 'select') return leave({kind:'add', system})
  }

  function model() {
    sampleOpen()
    if (prompt) {
      const model = prompt.model
      return {...model,shortcuts:menuShortcuts(prompt.screen,model)}
    }
    if (choices) return choices.model
    const radius = Math.max(64, count)
    const start = Math.max(0, index - radius)
    const items = rows.slice(start, index + radius + 1).map(row => ({
      label:(unlinkedOpen && row.path === null ? '  ' : '') +
        (row.duplicate ? row.label + ' · ' + row.id : row.label), libraryTitle:true,
      ...(row.unlinked && {action:unlinkedOpen ? '↓' : '→'})
    }))
    const row = rows[index]
    const action = primary(row)
    const expandable = Boolean(row && !row.unlinked && !warning && positions(preview).length)
    if (row && !row.unlinked && !warning) {
      const parentItem = items[index-start]
      parentItem.action = action.label
      if (expandable) parentItem.tree = branch ? 'expanded' : 'collapsed'
      if (action.verb === 'Resume' && preview?.frame) {
        const autoTime = formatLocalTime(preview.frame.capturedAt, clock())
        parentItem.summary = autoTime ? 'Auto · ' + autoTime : 'Auto'
      }
    }
    if (!row && !field && available) items.push({label:'+ Add game', accent:true})
    const child = branch?.children[branch.offset-1]
    const visibleChildren = branch ? branch.children.slice(0, branch.revealed ?? branch.children.length) : []
    if (branch) {
      const nested = visibleChildren.map(({target,label,verb}) => ({
        label,action:verb,target,treeChild:true
      }))
      items.splice(index-start+1,0,...nested)
    }
    function frameAside(frame) {
      const saved = formatLocalTime(frame.capturedAt, clock())
      return {
        art:'frame', frame,
        label:saved ? 'Saved ' + saved : 'Saved',
        duration:frame.activeMs != null ? 'Played ' + formatPlayTime(frame.activeMs) : undefined
      }
    }
    function childAside(entry) {
      if (entry.target === 'backups') {
        const statusFor = item => !item ? 'None'
          : item.incompatible ? 'Unavailable'
          : formatLocalTime(item.capturedAt, clock()) || 'Saved'
        return {
          pairs:[
            ['Undo Load', statusFor(preview.undo)],
            ['Before Start fresh', statusFor(preview.preReset)],
            ['Start fresh', preview.preReset?.incompatible ? 'Blocked' : 'Available']
          ],
          label:'Review backups or start fresh'
        }
      }
      const thumb = preview.thumbnails?.[entry.target]
      if (thumb) return frameAside(thumb)
      const slot = preview.slots?.[entry.target-1]
      const position = 'Slot ' + entry.target + (slot?.locked ? ' (locked)' : '')
      if (slot?.damaged) return {pairs:[['Position', position], ['Status', 'Damaged']], label:'Needs recovery'}
      if (slot?.incompatible) return {pairs:[['Position', position], ['Status', 'Unavailable']], label:'Needs original emulator build'}
      const saved = formatLocalTime(slot?.capturedAt, clock())
      return {
        pairs:[['Position', position], ...(saved ? [['Saved', saved]] : []), ['Status', 'No preview frame']],
        label:'Ready to load'
      }
    }
    const pendingPreview = Boolean(row && !row.unlinked && request && !preview && !showingCart)
    const aside = child ? childAside(child)
      : (action.verb === 'Resume' || action.kind === 'saves') && preview?.frame ? frameAside(preview.frame)
      : row ? {art:cartridgeArt(system),
        ...(pendingPreview && {pending:true}),
        label:available && (row.unlinked || action.kind === 'locate') ? 'Locate the matching game file' : undefined} : undefined
    const {commands,full,short} = actions()
    const shortcuts = {full,short}
    return {
      title:consoleName ?? system.toUpperCase(),
      kickerRight:sorts.find(item => item.id === sort).label, warning,
      items, itemOffset:start, total:(rows.length || items.length) + visibleChildren.length,
      selected:Math.max(0, index) + (branch?.offset ?? 0), top:branch?.top ?? scroll,
      treeParent:branch ? index : undefined,
      revealThrough:branch && index + visibleChildren.length,
      subtitle:!rows.length ? (field ? 'No matching games' : available ? 'Choose a ' +
        (extensions?.join(' or ') ?? '.'+system)+' file.' : undefined) : undefined,
      field:field?.cursor, editable:!!field && !warning, placeholder:'Filter games…',
      libraryPreview:true, aside, notice:notice || (!available ? unavailable : blocked || undefined),
      footer:commands, shortcuts
    }
  }

  return {
    screen:'library', system, handle, remember,
    get ready() { return request?.ready },
    get animating() { sampleOpen(); return Boolean(openMotion) },
    clear() { settleOpen() },
    close() { closed = true; settleOpen(); request?.controller.abort() },
    get owner() { return prompt?.owner ?? (field ? 'field' : 'menu') },
    get selected() { return key() },
    get model() { return model() },
    painted(result) {
      if (prompt) return prompt.painted?.(result)
      if (choices) return choices.painted(result)
      if (result.visible && result.accepts) {
        const resized = lastCols !== null && (result.columns !== lastCols || result.rows !== lastRows)
        lastCols = result.columns
        lastRows = result.rows
        if (resized && openMotion) {
          settleOpen()
          if (!closed) changed?.()
        }
        if (branch) { branch.top = result.top; return }
        // A layout clamp alone must not overwrite another terminal's view.
        if (!field && unchanged(key(), scroll)) saved = {...saved, scroll:result.top}
        scroll = result.top
        count = Math.max(1, result.count)
      }
    }
  }
}
