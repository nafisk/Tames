import {gba} from '../systems/profile.mjs'
import fs from 'node:fs'
import {isDeepStrictEqual} from 'node:util'
import {dirname, join, relative, resolve} from 'node:path'
import {home} from './root.mjs'
import {sessionParts} from './session.mjs'
import {initializeIndex} from './storage/index.mjs'
import {lockSettings, ownedGame} from './lock.mjs'
import {checkGame} from '../contracts/records.mjs'
import {backupPreferences, decodePreferences, preferenceFiles, storePreferences} from './preferences.mjs'

const hostKeys = Object.freeze({
  fastForward: 'space', mute: 'm', quieter: '-', louder: '+', layout: 'f', video: 'g',
  smooth: 'p', statusRow: 'h', detach: 'ctrl+d'
})
export const menuKeys = Object.freeze(['escape', 'f1', '?'])
export const fixedExitKeys = Object.freeze(['ctrl+d', 'meta+d'])
const reserved = new Set([...menuKeys, 'ctrl+c', 'ctrl+z'])
const fixedExit = new Set(fixedExitKeys)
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
  const isDetach = field === 'bindings.detach'
  if (name === 'shift+/' || name === 'shift+?' || reserved.has(name) || (!isDetach && fixedExit.has(name)))
    invalid(field, scope, 'Reserved key')
  if (name === '+' || name === 'shift+=') return '+'
  const parts = name.split('+')
  let key = parts.pop()
  if (key === 'enter') key = 'return'
  const modifiers = ['ctrl', 'alt', 'shift', 'meta']
  if (!/^(?:[a-z0-9.,/;='\[\]\\-]|space|return|backspace|tab|up|down|left|right|f[1-9]|f1[0-2])$/.test(key) ||
      new Set(parts).size !== parts.length || parts.some(mod => !modifiers.includes(mod))) invalid(field, scope)
  const binding = [...modifiers.filter(mod => parts.includes(mod)), key].join('+')
  if (reserved.has(binding) || (!isDetach && fixedExit.has(binding))) invalid(field, scope, 'Reserved key')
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

function inspectScope(files, scope, previous, profile) {
  const errors = []
  function decode(file, backup) {
    if (file.bytes === null) return null
    try {
      const values = validateSettings(decodePreferences(file.bytes, backup), profile, scope)
      resolveSettings({...previous, [scope]: values}, {}, profile)
      return values
    } catch (error) {
      errors.push({scope, field: error.field ?? (backup ? 'last-good' : 'file'), code: 'invalid'})
      return null
    }
  }
  const main = decode(files.main, false)
  const good = decode(files.good, true)
  if (files.main.bytes === null && good) errors.push({scope, field: 'file', code: 'missing'})
  if (!files.writable) errors.push({scope, field: 'file', code: 'read-only'})
  return {files, errors, main, good}
}

// On macOS /var itself is an alias. Resolve the existing parent even on
// first use, without creating folders or following a link at the root.
function settingsRoot(path) {
  const root = resolve(path)
  let parent = root
  while (!fs.lstatSync(parent, {throwIfNoEntry: false})) {
    if (dirname(parent) === parent) throw Error('No settings directory.')
    parent = dirname(parent)
  }
  if (!fs.lstatSync(parent).isDirectory() &&
      !(parent !== root && (parent === '/tmp' || parent === '/var'))) return root
  return join(fs.realpathSync(parent), relative(parent, root))
}

// Loading and config check are passive. Only explicit scoped edits take
// a settings lock. Game writes additionally need the live game owner.
export function openSettings({root, lock, game, flags = {}, capabilities = {}, profile = gba} = {}) {
  if (lock) {
    const owner = ownedGame(lock)
    if (game) checkGame(game, owner)
    game = owner
    const location = dirname(dirname(dirname(lock.dir)))
    if (root && fs.realpathSync(root) !== location) throw Error('Different settings root.')
    root = location
  }
  const parts = game && sessionParts(game)
  root = settingsRoot(root ?? home)
  const scopeFiles = scope => {
    if (scope === 'user') return preferenceFiles(root, 'config')
    if (scope === 'game' && game)
      return preferenceFiles(join(root, ...parts), 'settings')
    throw Error('Unknown or unavailable settings scope.')
  }
  const scopes = game ? ['user', 'game'] : ['user']
  let loaded, errors, layers, temporary, accepted
  function load() {
    loaded = {}
    errors = []
    layers = {}
    temporary = {}
    for (const scope of scopes) {
      const state = inspectScope(scopeFiles(scope), scope, layers, profile)
      loaded[scope] = state
      errors.push(...state.errors)
      layers[scope] = state.main ?? state.good ?? {}
    }
    accepted = errors.length === 0
    return describe()
  }
  function describe() {
    return {...resolveSettings({...layers, flags, temporary}, capabilities, profile),
      errors: structuredClone(errors), temporaryOnly: !!errors.length, needsChoice: !accepted,
      lastGood: scopes.filter(scope => loaded[scope].good !== null)}
  }
  function choose(choice) {
    if (!errors.length) throw Error('No settings recovery is pending.')
    if (choice === 'defaults') layers = {}
    else if (choice === 'last-good') {
      layers = {}
      for (const scope of scopes) layers[scope] = loaded[scope].main ?? loaded[scope].good ?? {}
    } else throw Error('Expected safe defaults or last-good settings.')
    accepted = true
    return describe()
  }
  function write(scope, overrides, reset) {
    if (scope === 'game') {
      if (!lock) throw Error('Game ownership required for settings.')
      initializeIndex(lock)
    }
    const owner = lockSettings(root)
    try {
      for (const key of scopes) {
        const current = scopeFiles(key)
        if (current.stamp !== loaded[key].files.stamp || (!reset && !current.writable))
          throw Object.assign(Error('Settings changed or became read-only.'), {code: 'ESTALE'})
      }
      const files = scopeFiles(scope)
      const backup = reset ? backupPreferences(files) : null
      owner.assertHeld()
      storePreferences(files, overrides)
      return backup
    } finally { owner.close() }
  }
  function edit(scope, field, value) {
    return change(scope, [[field, value]])
  }
  function bindingsFor(scope) {
    if (!scopes.includes(scope)) throw Error('Unknown settings scope.')
    const through = Object.fromEntries(scopes.slice(0, scopes.indexOf(scope) + 1)
      .map(name => [name, layers[name]]))
    return resolveSettings(errors.length ? {...layers, flags, temporary} : through,
      capabilities, profile).actual.bindings
  }
  function editBindings(scope, entries) {
    const edits = Object.entries(entries).map(([action, key]) => ['bindings.' + action, key])
    if (!edits.length) throw Error('Choose a binding to change.')
    return change(scope, edits)
  }
  function change(scope, edits) {
    if (!scopes.includes(scope)) throw Error('Unknown settings scope.')
    if (!accepted) throw Error('Choose fallback controls before editing.')
    const apply = base => edits.reduce((values, [field, value]) =>
      editOverride(values, field, value, profile), base)
    // A swap must validate and commit as a pair. Neither intermediate
    // duplicate can be allowed to reach the live settings or the backup.
    const changes = apply(layers[scope] ?? {})
    const next = {...layers, [scope]: changes}
    if (!errors.length) {
      resolveSettings({...next, flags, temporary}, capabilities, profile)
      try {
        write(scope, changes, false)
        loaded[scope] = inspectScope(scopeFiles(scope), scope, next, profile)
        layers = next
        return describe()
      } catch (error) {
        errors.push({scope, field: edits[0][0], code: error.code === 'ESTALE' ? 'changed' : 'write-failed'})
      }
    }
    // A failure in either scope makes even the other scope's hotkeys
    // session-only. Never write the fallback map into an override.
    const preview = apply(temporary)
    resolveSettings({...layers, flags, temporary: preview}, capabilities, profile)
    temporary = preview
    return describe()
  }
  function importLegacy(values) {
    if (!lock || initializeIndex(lock).migration?.phase !== 'staged')
      throw Error('No staged migration.')
    const state = loaded.game
    const defaults = validateSettings(values, profile, 'game')
    // An interrupted first write may have installed just the backup.
    // Complete that pair only when the backup matches this migration.
    const interrupted = state.files.main.bytes === null && isDeepStrictEqual(state.good, defaults)
    if (errors.some(e => !(interrupted && e.scope === 'game' && e.code === 'missing')))
      throw Error('Resolve settings recovery before migration.')
    const merged = {...defaults, ...state.main}
    resolveSettings({...layers, game: merged}, {}, profile)
    if (Object.keys(merged).length) write('game', merged, false)
    return load()
  }
  function reset(scope, {confirmed = false} = {}) {
    if (!scopes.includes(scope)) throw Error('Unknown settings scope.')
    if (!confirmed) return {status: 'cancelled'}
    const backup = write(scope, {}, true)
    return {status: 'reset', backup, settings: load()}
  }
  function review() {
    const report=describe()
    const choices={}
    for (const scope of scopes) {
      const selected=Object.fromEntries(scopes.slice(0,scopes.indexOf(scope)+1).map(key=>[key,layers[key]]))
      choices[scope]={stamp:loaded[scope].files.stamp,
        values:errors.length?report.requested:resolveSettings(selected,{},profile).requested,
        overrides:structuredClone(layers[scope] ?? {})}
    }
    return {...report,choices,defaults:resolveSettings({flags},{},profile).actual.bindings}
  }
  function command({op,scope,field,value,expected,entries,confirmed,stamp}) {
    switch (op) {
      case 'read': break
      case 'reload': load(); break
      case 'choose': choose(value); break
      case 'edit': edit(scope,field,value); break
      case 'bindings':
        if (!isDeepStrictEqual(bindingsFor(scope),expected)) throw Error('Bindings changed.')
        editBindings(scope,entries)
        break
      case 'reset':
        if (!errors.some(item=>item.scope===scope) || !scopes.includes(scope) ||
            stamp!==loaded[scope].files.stamp || confirmed!==true) throw Error('Review settings first.')
        reset(scope,{confirmed:true})
        break
      default: throw Error('Unknown settings command.')
    }
    return review()
  }
  load()
  return Object.freeze({describe, choose, edit, editBindings, bindingsFor, reset, importLegacy, reload: load,
    review,command})
}
