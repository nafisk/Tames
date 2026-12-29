import {chord, menuAction, menuCommand, menuKey} from './controls/bindings.mjs'

export function formatPlayTime(ms = 0) {
  const sec = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return [h, m, s].map(n => String(n).padStart(2, '0')).join(':')
}

// Use the page's action, including the library's current preview decision.
// Older prompts supply a hint alone. Never invent an exit for a failed save.
function shortcuts(screen, model, xbox) {
  const item = model.items[(model.selected ?? 0) - (model.itemOffset ?? 0)]
  const enter = label => menuAction('select',label)
  const esc = label => menuAction('back',label)
  if (screen === 'editor') {
    const short = [enter(xbox ? 'Select' : 'Done'),esc('Cancel')]
    return {full:short,short}
  }
  if (screen === 'home' && item) {
    const primary = enter({home:'Dismiss', quit:'Quit', repair:'Review'}[item.id] ?? 'Open')
    const exit = xbox ? menuAction('highlightQuit','Highlight Quit') : menuAction('quit','Quit')
    return {full:[menuAction('move','Move'), primary, menuAction('search','Search'), exit], short:xbox ? [primary,menuAction('search','Search')] : [primary,exit]}
  }
  if (screen === 'pause') {
    if (!model.field) {
      const primary = enter('Select')
      const exit = esc('Resume')
      return xbox ? {full:[primary,menuAction('search','Search'),exit],short:[primary,exit]}
        : {full:[primary,menuAction('search','Search')],short:[primary,exit]}
    }
    const exit = esc('Close search')
    if (!item) return {full:[exit], short:[exit]}
    const verb = {settings:'Open', slots:'Open', restart:'Review', leave:'Review',
      'return-home-unsaved':'Review'}[item.id] ?? item.label
    const action = enter(verb)
    const full = [action, menuAction('clear','Clear'), exit]
    if (model.items.length > 1) full.unshift(menuAction('move','Move'))
    return {full, short:[action, exit]}
  }
  if ((model.mode === 'picker' || model.libraryPreview) && model.shortcuts) return model.shortcuts
  let full = model.footer
  if (!full) {
    const back = esc(['confirm','swap','capture','restart','slot-name','path','recovery'].includes(screen) ? 'Cancel' : 'Back')
    if (screen === 'pad') full = [esc('Exit test')]
    else if (screen === 'setup') full = [menuAction('move','Details'), enter('Retry checks'), back]
    else if (screen === 'capture') full = [back]
    else if (screen === 'controls') full = item?.id === 'pad' ? [enter('Test'), back]
      : [enter('Change'), menuAction('reset','Reset'), back]
    else if (model.field) {
      const verb = {path:'Continue', 'slot-name':'Save', locate:'Check', add:'Preview'}[screen] ?? 'Open'
      full = [enter(item?.id === 'folder' ? 'Open' : verb), menuAction('clear','Clear'), back]
      if (model.subtitle) full.unshift(menuAction('move','Browse'))
    } else {
      full = [enter('Choose')]
      if (!model.failed) full.push(back)
    }
  }
  const contextual = pairs => pairs.flatMap(pair => {
    if (pair.name === 'reset' && item?.id === 'scope') return []
    if (pair.name !== 'select' || pair.label !== 'Choose') return [pair]
    if (!item || item.id === 'file') return []
    if (screen === 'console') return [enter(item.disabled ? 'Details' : 'Open')]
    if (item.disabled) return []
    if (screen === 'recovery' && item.id === 'confirm-exit') return [enter('Review')]
    if (screen === 'slots') {
      if (item.slot?.incompatible) return [enter('Details')]
      if (item.slot?.damaged) return [enter('Recover')]
      if (item.id === 'auto') return [enter('View')]
      if (item.id === 'portable' || item.id === 'preReset') return [enter('Open')]
      if (item.id === 'undo' || item.id === 'dismiss') return [enter('Review')]
      if (typeof item.id === 'number') return [enter(item.slot?.ref ? 'Open' : 'Save')]
    }
    if (screen === 'preReset' || screen === 'restart' && item.id !== 'cancel') return [enter('Review')]
    return [enter(item.label)]
  })
  full = contextual(full)
  const short = model.shortFooter ? contextual(model.shortFooter)
    : full.filter(({name}) => name === 'select' || name === 'back')
  return {full, short}
}

export function menuShortcuts(screen, model, xbox = false) {
  const actions = shortcuts(screen, model, xbox)
  if (!xbox && actions === model.shortcuts) return actions
  const {full, short, minimal} = actions
  const more = (model.resettable || xbox && model.pickerActions) && {key:menuKey('actions',xbox),label:'Actions'}
  const edit = xbox && model.editable && {key:menuKey('editText',true),label:model.single ? 'Enter path' : model.listing ? 'Path' : 'Edit'}
  const prompts = entries => entries.flatMap(action => {
    const key = xbox ? menuKey(action.name,true) : action.key
    if (!key) return []
    const prompt = {key,label:action.label}
    return action.name === 'back' ? [more,edit,prompt].filter(Boolean) : [prompt]
  })
  return {full:prompts(full), short:prompts(short), ...(minimal && {minimal:prompts(minimal)}),
    ...(model.pickerActions && more && {more})}
}

// Change only the per-paint copy. Keep each page's live actions intact.
export function xboxMenu(page, model) {
  const {screen} = page
  const prompts = menuShortcuts(model.consequence && screen === 'library' ? 'confirm' : screen, model, true)
  if (screen === 'pause' && !model.field) {
    model.items = model.items.map(item => ({...item, action:item.id === 'resume' ? menuKey('back',true) : undefined}))
  }
  model.xbox = true
  model.shortcuts = prompts
  model.footer = prompts.full
  model.shortFooter = prompts.short
  model.hint = model.shortHint = undefined
  page.xboxPrompts?.(model)
}

// Only a fresh single step can cross an edge. Paging always stays bounded.
export function stepSelection(index, direction, length, bounded = false) {
  if (length < 2) return index
  const next = index + direction
  if (next >= 0 && next < length) return next
  return bounded ? index : direction < 0 ? length - 1 : 0
}

export function listSelection(index, length, count, name, bounded) {
  if (!length) return
  switch (name) {
    case 'up': return stepSelection(index, -1, length, bounded)
    case 'down': return stepSelection(index, 1, length, bounded)
    case 'pageup': return Math.max(0, index - count)
    case 'pagedown': return Math.min(length - 1, index + count)
    case 'home': return 0
    case 'end': return length - 1
  }
}

export function wantsActions(command) {
  return !command.repeated && (command.type === 'actions' ||
    command.type === 'ui' && menuCommand(['actions'],chord(command.key)))
}

export function actionMenu(actions, select, back) {
  const items = actions.map(({name,label}) => ({id:name,label}))
  return menu('actions', {title:'Actions', items,
    footer:[menuAction('select','Choose'),menuAction('back','Cancel')]},
    {select:item => select(item.id), back})
}

// A menu emits intents. The controller owns screen changes and I/O.
export function menu(screen, model, {back='home',select,shortcut,decorate,reset,search} = {}) {
  let selected = Math.min(Math.max(0,model.selected ?? 0),Math.max(0,model.items.length-1))
  const confirmation = 'consequence' in model || screen === 'add-confirm' || screen === 'mismatch'
  let top = 0, count = 1
  function state() {
    const item = model.items[selected]
    return {...model,selected,top,...decorate?.(item,selected),...(reset?.(item) && {resettable:true})}
  }
  function painted(result) {
    if (!result.visible || !result.accepts) return
    top = result.top
    count = Math.max(1,result.count)
  }
  function handle(command) {
    if (command?.type === 'cancel') {
      if (typeof back === 'function') return back()
      if (screen !== 'home' || !menuCommand(['highlightQuit'],null,command.button)) return {kind:back}
      selected = model.items.findIndex(item => item.id === 'quit')
      return {kind:'paint'}
    }
    if (command?.type === 'search' && !command.repeated) return search?.()
    if (reset && command && !command.repeated) {
      const item = model.items[selected]
      const restore = reset(item)
      if (restore && wantsActions(command)) {
        const label = ['appearance','menu-size'].includes(screen) ? 'Preview default' : 'Reset '+(item.shortLabel ?? item.label)
        return actionMenu([menuAction('reset',label)],restore,() => page)
      }
      if (restore && command.type === 'ui' && menuCommand(['reset'],chord(command.key))) return restore()
    }
    if (command?.type !== 'ui') return
    const {name,ctrl,meta} = command.key
    if (ctrl || meta) return
    if (confirmation && command.repeated) return
    const next = listSelection(selected, model.items.length, count, name, command.repeated || confirmation)
    if (next !== undefined) {
      selected = next
      return {kind:'paint'}
    }
    if (command.repeated) return
    if (menuCommand(['select'],name) && model.items.length) {
      const item = model.items[selected]
      if (item.disabled) return
      return select ? select(item,selected) : {kind:item.id}
    }
    return shortcut?.(command.key)
  }
  const page = {screen,get model() { return state() },handle,painted}
  return page
}
