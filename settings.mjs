import {gba} from './host/profile.mjs'

const hostKeys = Object.freeze({
  fastForward: 'space', mute: 'm', quieter: '-', louder: '+', layout: 'f', video: 'g',
  smooth: 'p', statusRow: 'h', detach: 'd'
})
export const menuKeys = Object.freeze(['f1', '?'])
export const fixedExitKeys = Object.freeze(['ctrl+d', 'q', 'escape'])
const fixed = new Set([...menuKeys, ...fixedExitKeys, 'ctrl+c', 'ctrl+z'])
const defaults = Object.freeze({
  video: 'sharp', layout: 'fit', smooth: false, statusRow: true, muted: false,
  volume: 60, muteFastForward: false, speedMode: 'hold', bindings: hostKeys
})

const flag = x => typeof x === 'boolean'
const checks = {
  volume: x => Number.isInteger(x) && x >= 0 && x <= 100,
  video: x => ['sharp', 'fast', 'blocks'].includes(x),
  layout: x => ['fit', 'fill', 'integer'].includes(x),
  speedMode: x => ['hold', 'toggle'].includes(x),
  muted: flag, smooth: flag, statusRow: flag, muteFastForward: flag
}
const plain = value => value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
function invalid(field, scope, reason = 'Invalid value') {
  throw Object.assign(Error(reason + ' for ' + scope + ' setting ' + field + '.'),
    {code: 'ESETTING', field, scope})
}

export function bindingKey(value, field = 'bindings', scope = 'user') {
  if (typeof value !== 'string' || value.length > 48 || !value.length) invalid(field, scope)
  const name = value.toLowerCase()
  if (name === 'shift+/' || name === 'shift+?' || fixed.has(name))
    invalid(field, scope, 'Reserved key')
  if (name === '+' || name === 'shift+=') return '+'
  const parts = name.split('+')
  let key = parts.pop()
  if (key === 'enter') key = 'return'
  const modifiers = ['ctrl', 'alt', 'shift', 'meta']
  if (!/^(?:[a-z0-9.,/;='\[\]\\-]|space|return|backspace|tab|up|down|left|right|f[1-9]|f1[0-2])$/.test(key) ||
      new Set(parts).size !== parts.length || parts.some(mod => !modifiers.includes(mod))) invalid(field, scope)
  const binding = [...modifiers.filter(mod => parts.includes(mod)), key].join('+')
  if (fixed.has(binding)) invalid(field, scope, 'Reserved key')
  return binding
}

export function validateSettings(values, profile = gba, scope = 'user') {
  if (!plain(values)) invalid('settings', scope)
  const result = {}
  for (const [field, value] of Object.entries(values)) {
    if (field === 'bindings') {
      if (!plain(value)) invalid(field, scope)
      const bindings = {}
      for (const [action, key] of Object.entries(value)) {
        if (!Object.hasOwn(hostKeys, action) && !profile.buttons.includes(action))
          invalid('bindings.' + action, scope)
        bindings[action] = bindingKey(key, 'bindings.' + action, scope)
      }
      if (Object.keys(bindings).length) result.bindings = bindings
    } else {
      if (!Object.hasOwn(checks, field) || !checks[field](value)) invalid(field, scope)
      result[field] = value
    }
  }
  return result
}

function checkBindings(bindings, changed, scope) {
  const assigned = new Map()
  for (const [action, key] of Object.entries(bindings)) {
    if (assigned.has(key)) {
      const other = assigned.get(key)
      const field = Object.hasOwn(changed, action) ? action : other
      invalid('bindings.' + field, scope, 'Key already assigned to ' + (field === action ? other : action))
    }
    assigned.set(key, action)
  }
}

// A reset deletes one preference from one scope. Never serialize the
// resolved settings back as overrides or carry a temporary downgrade home.
export function editOverride(overrides, field, value, profile = gba) {
  const next = validateSettings(overrides, profile)
  const binding = field.startsWith('bindings.')
  const key = binding ? field.slice(9) : field
  if (binding ? !Object.hasOwn(hostKeys, key) && !profile.buttons.includes(key) :
    !Object.hasOwn(checks, key)) invalid(field, 'override')
  const target = binding ? next.bindings ??= {} : next
  if (value === undefined) delete target[key]
  else target[key] = value
  return validateSettings(next, profile)
}

// Each layer must work on its own. A temporary fix cannot mask a broken
// saved map. The command parser and editors pass typed overrides here.
export function resolveSettings(layers = {}, capabilities = {}, profile = gba) {
  const requested = {bindings: {}}, source = {bindings: {}}, reasons = {}
  const consoleDefaults = {bindings: profile.bindings}
  for (const [scope, values] of [['built-in', defaults], ['console', consoleDefaults],
    ...['user', 'game', 'flags', 'temporary'].map(scope => [scope,
      Object.hasOwn(layers, scope) ? layers[scope] : {}])]) {
    const {bindings = {}, ...settings} = validateSettings(values, profile, scope)
    for (const [key, value] of Object.entries(settings)) {
      requested[key] = value
      source[key] = scope
    }
    for (const [action, key] of Object.entries(bindings)) {
      requested.bindings[action] = key
      source.bindings[action] = scope
    }
    checkBindings(requested.bindings, bindings, scope)
  }
  const actual = structuredClone(requested)
  function fallback(field, value, reason) {
    if (actual[field] === value) return
    actual[field] = value
    reasons[field] = reason
  }
  if (capabilities.graphics === false)
    fallback('video', 'blocks', 'Graphics unavailable. Retry graphics to restore the requested renderer.')
  if (actual.video !== 'sharp') fallback('smooth', false, 'Smoothing requires Sharp.')
  if (actual.layout === 'integer' && capabilities.integer === false)
    fallback('layout', 'fit', 'Integer needs measured pane pixels and room for a full-size image.')
  if (capabilities.audio === false) fallback('muted', true, 'Audio output unavailable. Retry audio.')
  return {requested, actual, source, reasons}
}
