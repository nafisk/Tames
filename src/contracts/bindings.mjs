// Shared by the settings codec, terminal input and the handheld profile.
export const gbaBindings = Object.freeze({
  up: 'up', down: 'down', left: 'left', right: 'right',
  a: 'z', b: 'x', l: 'a', r: 's', start: 'return', select: 'backspace'
})

export const menuKeys = Object.freeze(['escape', 'f1', '?'])
export const fixedExitKeys = Object.freeze(['ctrl+d', 'meta+d'])
const reserved = new Set([...menuKeys, 'ctrl+c', 'ctrl+z'])
const fixedExit = new Set(fixedExitKeys)

export function invalidSetting(field, scope, reason = 'Invalid value') {
  throw Object.assign(Error(reason + ' for ' + scope + ' setting ' + field + '.'),
    {code: 'ESETTING', field, scope})
}

export function bindingKey(value, field = 'bindings', scope = 'user') {
  if (typeof value !== 'string' || value.length > 48 || !value.length) invalidSetting(field, scope)
  const name = value.toLowerCase()
  const isDetach = field === 'bindings.detach'
  if (name === 'shift+/' || name === 'shift+?' || reserved.has(name) || (!isDetach && fixedExit.has(name)))
    invalidSetting(field, scope, 'Reserved key')
  if (name === '+' || name === 'shift+=') return '+'
  const parts = name.split('+')
  let key = parts.pop()
  if (key === 'enter') key = 'return'
  const modifiers = ['ctrl', 'alt', 'shift', 'meta']
  if (!/^(?:[a-z0-9.,/;='\[\]\\-]|space|return|backspace|tab|up|down|left|right|f[1-9]|f1[0-2])$/.test(key) ||
      new Set(parts).size !== parts.length || parts.some(mod => !modifiers.includes(mod))) invalidSetting(field, scope)
  const binding = [...modifiers.filter(mod => parts.includes(mod)), key].join('+')
  if (reserved.has(binding) || (!isDetach && fixedExit.has(binding))) invalidSetting(field, scope, 'Reserved key')
  return binding
}
