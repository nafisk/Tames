export function formatPlayTime(ms = 0) {
  const sec = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return [h, m, s].map(n => String(n).padStart(2, '0')).join(':')
}

// Use the page's action, including the library's current preview decision.
// Older prompts supply a hint alone. Never invent an exit for a failed save.
export function menuShortcuts(screen, model) {
  const item = model.items[(model.selected ?? 0) - (model.itemOffset ?? 0)]
  const enter = label => ({key:'Enter', label})
  const esc = label => ({key:'Esc', label})
  if (screen === 'pause') {
    if (!model.field) {
      const action = enter('Select')
      return {full:[action, {key:'/', label:'Search'}], short:[action]}
    }
    const exit = esc('Close search')
    if (!item) return {full:[exit], short:[exit]}
    const verb = {settings:'Open', slots:'Open', restart:'Review', leave:'Review',
      'return-home-unsaved':'Review'}[item.id] ?? item.label
    const action = enter(verb)
    const full = [action, {key:'Ctrl+U', label:'Clear'}, exit]
    if (model.items.length > 1) full.unshift({key:'↑ ↓', label:'Move'})
    return {full, short:[action, exit]}
  }
  let full = model.footer
  if (!full) {
    const back = esc(model.hint?.includes('Esc Cancel') ? 'Cancel' : 'Back')
    if (screen === 'pad') full = [esc('Exit test')]
    else if (screen === 'setup') full = [{key:'↑ ↓', label:'Details'}, enter('Retry checks'), back]
    else if (screen === 'capture') full = [back]
    else if (screen === 'controls') full = item?.id === 'pad' ? [enter('Test'), back]
      : [enter('Change'), {key:'Backspace', label:'Reset'}, back]
    else if (model.field) {
      const verb = {path:'Continue', 'slot-name':'Save', locate:'Check', add:'Preview'}[screen] ?? 'Open'
      full = [enter(item?.id === 'folder' ? 'Open' : verb), {key:'Ctrl+U', label:'Clear'}, back]
      if (model.subtitle) full.unshift({key:'↑ ↓', label:'Browse'})
    } else {
      full = [enter('Choose')]
      if (!model.failed) full.push(back)
    }
  }
  const contextual = pairs => pairs.flatMap(pair => {
    if (pair.key === '⌫' && item?.id === 'scope') return []
    if (pair.key !== 'Enter') return [pair]
    if (pair.label !== 'Choose') return [pair]
    if (!item || item.id === 'file') return []
    if (screen === 'console') return [enter(item.disabled ? 'Details' : 'Open')]
    if (item.disabled) return []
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
    : full.filter(({key}) => key === 'Enter' || key === 'Esc')
  return {full, short}
}

// Translate action pairs before measuring the footer. A and B in the
// library are keyboard shortcuts, separate from the controller buttons.
const xboxKeys = new Map([
  ['Enter','A'], ['Esc','B'], ['↑ ↓','D-pad/LS'],
  ...['← →','←→','↑','↓','←','→'].map(key => [key,'D-pad/LS '+key])
])

// Only the per-paint model changes. Keep the page's keyboard bindings and
// shortcut arrays intact for the next input source.
export function xboxMenu(page, model) {
  const {screen} = page
  const {full, short} = model.shortcuts ?? menuShortcuts(screen, model)
  const translate = ({key,label}) => ({key:xboxKeys.get(key) ?? 'Key '+key, label})
  let actions = full.map(translate)
  let compact = short.filter(pair => xboxKeys.has(pair.key)).map(translate)
  if (screen === 'pause' && !model.field) {
    model.items = model.items.map(item => ({...item, action:item.id === 'resume' ? 'B' : undefined}))
    compact = [{key:'A', label:'Select'}, {key:'B', label:'Resume'}]
    actions = [{key:'D-pad/LS', label:'Move'}, ...compact, {key:'Key /', label:'Search'}]
  } else if (screen === 'home' && !model.shortcuts) {
    compact = [{key:'A',label:'Choose'}, {key:'B',label:'Quit'}]
    actions = [{key:'D-pad/LS', label:'Move'}, ...compact]
  }
  model.xbox = true
  if (model.shortcuts) model.shortcuts = {full:actions, short:compact,
    minimal:model.shortcuts.minimal?.filter(pair => xboxKeys.has(pair.key)).map(translate)}
  model.footer = actions
  model.shortFooter = compact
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

// A menu emits intents. The controller owns screen changes and I/O.
export function menu(screen, model, {back='home',select,shortcut,decorate} = {}) {
  let selected = Math.min(Math.max(0,model.selected ?? 0),Math.max(0,model.items.length-1))
  const confirmation = 'consequence' in model || screen === 'add-confirm' || screen === 'mismatch'
  let top = 0, count = 1
  function state() {
    const item = model.items[selected]
    return {...model,selected,top,...decorate?.(item,selected)}
  }
  function painted(result) {
    if (!result.visible || !result.accepts) return
    top = result.top
    count = Math.max(1,result.count)
  }
  function handle(command) {
    if (command?.type === 'cancel') return {kind:back}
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
    if (name === 'return' && model.items.length) {
      const item = model.items[selected]
      if (item.disabled) return
      return select ? select(item,selected) : {kind:item.id}
    }
    return shortcut?.(command.key)
  }
  return {screen,get model() { return state() },handle,painted}
}
