import {bindingKey, menuKeys, fixedExitKeys} from '../../contracts/bindings.mjs'

// Physical controls name actions directly, independent of keyboard remaps.
export const padBindings = Object.freeze({
  up:'up', down:'down', left:'left', right:'right', south:'a', east:'b', west:'x', north:'y',
  leftShoulder:'l', rightShoulder:'r', menu:'start', options:'select', leftStick:'menu',
  rightTrigger:'fastForward'
})

// Menu actions use the same input names for dispatch and prompts. A letter
// shortcut such as Add has no relationship to the controller's A button.
const menuInputs = {
  actions: {key:'tab', button:'west'},
  select: {key:'return', button:'south'}, back: {key:'escape', button:'east'},
  highlightQuit: {button:'east'}, quit: {key:'escape'}, quickQuit: {key:'q'},
  up: {key:'up', button:'up'}, down: {key:'down', button:'down'},
  left: {key:'left', button:'left'}, right: {key:'right', button:'right'},
  move: {keys:['up','down']}, adjust: {keys:['left','right']},
  search: {key:'/', button:'north'}, editText: {button:'north'}, add: {key:'a'}, saves: {key:'b'}, sort: {key:'s'}, remove: {key:'r'},
  path: {keys:['/','tab']}, places: {key:'p'}, folder: {key:'i'}, complete: {key:'tab'},
  home: {key:'h'}, detach: {keys:fixedExitKeys}, clear: {key:'ctrl+u'},
  reset: {key:'backspace'}, undo: {key:'u'}, end: {key:'end'}
}
const arrows = {up:'↑', down:'↓', left:'←', right:'→'}
export const xboxButtons = Object.freeze({
  ...arrows, south:'A', east:'B', west:'X', north:'Y', leftShoulder:'LB', rightShoulder:'RB',
  menu:'Menu', options:'View', leftStick:'LS click', rightTrigger:'RT'
})
export const padNavigation = Object.freeze(Object.fromEntries(Object.values(menuInputs)
  .filter(input => input.button && input.key && input !== menuInputs.actions && input !== menuInputs.search).map(({button,key}) => [button,key])))

export function menuKey(name, xbox = false) {
  const {key, keys, button} = menuInputs[name] ?? {}
  if (keys && (name === 'move' || name === 'adjust')) return keys.map(id => arrows[id]).join(' ')
  if (xbox) return xboxButtons[button]
  const id = key ?? keys?.[0]
  return id && (arrows[id] ?? (id === 'backspace' ? '⌫' : label(id)))
}

export function menuAction(name, label) {
  return {name, key:menuKey(name), label}
}

export function menuCommand(actions, key, button) {
  for (const action of actions) {
    const name = action.name ?? action
    const input = menuInputs[name]
    if (button ? input.button === button : key && (input.key === key || input.keys?.includes(key))) return name
  }
}

// Kitty reports Alt as option plus meta, and Meta without option.
// A legacy ESC-prefixed Alt stroke only sets meta.
export function chord(key) {
  if (!key?.name || key.hyper) return null
  const alt = key.option || (key.source === 'raw' && key.meta)
  const meta = key.super || (key.meta && !alt)
  const name = key.name.toLowerCase()
  if (!key.ctrl && !alt && !meta) {
    if (name === '?' || (key.shift && name === '/')) return '?'
    if (name === '+' || (key.shift && name === '=')) return '+'
  }
  return [key.ctrl && 'ctrl', alt && 'alt', key.shift && 'shift', meta && 'meta',
    name === 'enter' ? 'return' : name].filter(Boolean).join('+')
}

function label(key) {
  if (key === '+') return '+'
  if (key === 'meta+d') return '⌘D'
  return key.split('+').map(part => {
    if (part === 'escape') return 'Esc'
    if (part === 'return') return 'Enter'
    if (part === 'meta') return '⌘'
    return part[0].toUpperCase() + part.slice(1)
  }).join('+')
}

export function bindings(settings) {
  const map = settings.actual.bindings
  const lookup = new Map(Object.entries(map).map(([action, key]) => [key, action]))
  for (const key of menuKeys) lookup.set(key, 'menu')
  for (const key of fixedExitKeys) lookup.set(key, 'detach')
  function keys(action) {
    if (action === 'menu') return [...menuKeys]
    if (action === 'detach') return [...new Set([map.detach, ...fixedExitKeys])]
    return Object.hasOwn(map, action) ? [map[action]] : []
  }
  function hint(owner,exit='Detach') {
    const detachLabel = map.detach && !fixedExitKeys.includes(map.detach)
      ? label(map.detach) + ' / Ctrl+D' : 'Ctrl+D'
    switch (owner) {
      case 'play': return 'Esc Pause   ' + detachLabel + ' ' + exit
      case 'pause': return 'Enter Choose   Esc Resume'
      case 'field': return 'Enter Apply   Esc Cancel'
      case 'confirm': return 'Enter Confirm   Esc Cancel'
      case 'capture': return 'Press a key   Esc Cancel'
      case 'pad': return 'Esc Exit test'
      case 'search': return 'Esc Clear search'
      default: return 'Enter Choose   Esc Back'
    }
  }
  return {keys, hint, resolve: key => lookup.get(chord(key)), name: action => keys(action).map(label).join(' / ')}
}

// Capture against the map through the edited scope. The caller validates
// and applies the entire delta together, including the displaced action.
export function bindingDelta(original, scope, action, key) {
  if (!Object.hasOwn(original, action)) throw Error('Unknown binding.')
  const next = bindingKey(typeof key === 'string' ? key : chord(key), 'bindings.' + action, scope)
  const conflict = Object.keys(original).find(other => other !== action && original[other] === next)
  const changes = {[action]: next}
  if (conflict) changes[conflict] = original[action]
  return {key: next, conflict, entries: changes}
}

export function proposeBinding(settings, scope, action, key) {
  const original = settings.bindingsFor(scope)
  const {key: next, conflict, entries: changes} = bindingDelta(original, scope, action, key)
  const accept = conflict ? 'Swap' : 'Apply'
  let decided = false
  function choose(choice) {
    if (decided || ![accept, 'Cancel'].includes(choice)) throw Error('Invalid binding choice.')
    decided = true
    if (choice === 'Cancel' || next === original[action]) return settings.describe()
    const live = settings.bindingsFor(scope)
    if (Object.keys(original).some(name => live[name] !== original[name]))
      throw Error('Bindings changed. Capture the key again.')
    return settings.editBindings(scope, changes)
  }
  return {action, conflict, key: next, choices: [accept, 'Cancel'], choose}
}
