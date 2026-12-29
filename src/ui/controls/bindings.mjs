import {bindingKey, menuKeys, fixedExitKeys} from '../../contracts/bindings.mjs'

// Physical controls name actions directly, independent of keyboard remaps.
export const padBindings = Object.freeze({
  up:'up', down:'down', left:'left', right:'right', south:'a', east:'b', west:'x', north:'y',
  leftShoulder:'l', rightShoulder:'r', menu:'start', options:'select', leftStick:'menu',
  rightTrigger:'fastForward'
})

export const padNavigation = Object.freeze({
  up:'up', down:'down', left:'left', right:'right', south:'return', east:'escape'
})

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
