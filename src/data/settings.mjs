import {gba} from '../systems/profile.mjs'
import {gb, gbc} from '../systems/gb-profile.mjs'
import {v2Registry} from '../systems/registry.mjs'
import {defaultMenuSize, defaultTheme, menuSizes, themes} from '../contracts/themes.mjs'
export {defaultMenuSize, menuSizes}
import {bindingKey, invalidSetting as invalid} from '../contracts/bindings.mjs'
export {bindingKey, menuKeys, fixedExitKeys} from '../contracts/bindings.mjs'
import fs from 'node:fs'
import {isDeepStrictEqual} from 'node:util'
import {dirname, join, relative, resolve} from 'node:path'
import {home} from './root.mjs'
import {sessionParts} from './session.mjs'
import {initializeIndex, initializeIndexV2} from './storage/index.mjs'
import {lockSettings, ownedGame} from './lock.mjs'
import {checkGame} from '../contracts/records.mjs'
import {backupPreferences, decodePreferenceRecord, decodePreferences, preferenceFiles,
  storePreferences, storePreferencesV2} from './preferences.mjs'

const hostKeys = Object.freeze({
  fastForward: 'space', mute: 'm', quieter: '-', louder: '+', layout: 'f', video: 'g',
  smooth: 'p', statusRow: 'h', detach: 'ctrl+d'
})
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

// Keep the released layouts readable even on hosts that never registered
// those cores. Only the local registry can grant access to a writer.
function controlLayouts(registry) {
  const layouts = new Map([[gb.id, gb], [gbc.id, gbc], [gba.id, gba]])
  for (const {system, profile, status} of registry.descriptors) {
    if (profile && status !== 'planned') layouts.set(system, profile)
  }
  return layouts
}

const globalDefaults = Object.freeze({
  menuAudio: true, menuMusic: true, reducedMotion: false, theme: defaultTheme, menuSize: defaultMenuSize
})

function userParts(user) {
  if (!plain(user)) invalid('settings', 'user')
  const {systems = {}, ...values} = user
  if (!plain(systems)) invalid('systems', 'user')
  const globals = {...globalDefaults}
  for (const field of Object.keys(globals)) {
    if (!Object.hasOwn(values, field)) continue
    const value = values[field]
    const ok = field === 'theme' ? typeof value === 'string' && Object.hasOwn(themes, value)
      : field === 'menuSize' ? typeof value === 'string' && menuSizes.includes(value)
      : flag(value)
    if (!ok) invalid(field, 'user')
    globals[field] = value
    delete values[field]
  }
  const shared = validateSettings(values, {buttons: []}, 'user')
  if (shared.bindings) checkBindings(shared.bindings, shared.bindings, 'user')
  return {shared, systems, globals}
}

// In config the top level is shared. A console may replace a host key and
// a button together, so check collisions only after merging that user map.
// Only the selected system receives the game, flags and temporary layers.
export function resolveSettingsV2(layers = {}, capabilities = {}, system = 'gba', registry = v2Registry) {
  const layouts = controlLayouts(registry)
  if (!layouts.has(system)) invalid('systems.' + system, 'user')
  const user = Object.hasOwn(layers, 'user') ? layers.user : {}
  const {shared, systems, globals} = userParts(user)
  const inactiveErrors = []
  let report
  for (const id of new Set([...layouts.keys(), ...Object.keys(systems)])) {
    try {
      const profile = layouts.get(id)
      if (!profile) invalid('systems.' + id, 'user')
      const block = Object.hasOwn(systems, id) ? validateSettings(systems[id], profile, 'user') : {}
      const merged = {...shared, ...block, bindings: {...shared.bindings, ...block.bindings}}
      // Attribute a collision with a shared shortcut to the console override.
      if (shared.bindings && block.bindings) checkBindings(merged.bindings, block.bindings, 'user')
      if (id !== system) {
        resolveSettings({user: merged}, {}, profile)
        continue
      }
      report = resolveSettings({...layers, user: merged}, capabilities, profile)
      const source = 'user.systems.' + id
      for (const field of Object.keys(block)) {
        if (report.source[field] === 'user') report.source[field] = source
      }
      for (const action of Object.keys(block.bindings ?? {})) {
        if (report.source.bindings[action] === 'user') report.source.bindings[action] = source
      }
    } catch (error) {
      if (id === system || error.code !== 'ESETTING') throw error
      inactiveErrors.push({scope: 'user', system: id, field: error.field, code: 'invalid'})
    }
  }
  for (const [key, value] of Object.entries(globals)) {
    report.requested[key] = report.actual[key] = value
    report.source[key] = Object.hasOwn(user, key) ? 'user' : 'built-in'
  }
  // Only an explicit All games setting limits playback. Keep the original
  // requests intact so lifting a limit restores the player's preferences.
  const audioLimits = {volume:shared.volume ?? 100, muted:shared.muted ?? false}
  if (report.actual.volume > audioLimits.volume) {
    report.actual.volume = audioLimits.volume
    report.reasons.volume = 'Limited by All games.'
  }
  if (audioLimits.muted && !report.actual.muted) {
    report.actual.muted = true
    report.reasons.muted = 'Muted in All games.'
  }
  return {...report, audioLimits, inactiveErrors}
}

// Old config had a single flat GBA map. Split it only after checking the
// whole original. Keep host swaps intact, including a shoulder/host pair
// whose letter would otherwise be available on an eight-button pad.
export function convertUserSettingsV1(values) {
  const {bindings = {}, ...user} = validateSettings(values, gba, 'user')
  resolveSettings({user: values})
  for (const field of Object.keys(user)) if (user[field] === defaults[field]) delete user[field]
  const local = {}, shared = {}
  for (const [action, key] of Object.entries(bindings)) {
    if (key === (hostKeys[action] ?? gba.bindings[action])) continue
    if (Object.hasOwn(hostKeys, action)) shared[action] = key
    else local[action] = key
  }
  // Moving one host back to GBA restores its default elsewhere. Follow
  // that dependency too, without stranding unrelated shortcuts on GBA.
  const occupied = new Set(Object.values(gb.bindings))
  // An eight-button map has no shoulders. Preserve an entire swap cycle
  // through one of them, but let an independent host assignment travel.
  const moves = new Map(Object.entries(bindings).map(([action, key]) =>
    [hostKeys[action] ?? gba.bindings[action], key]))
  for (const shoulder of ['l', 'r']) {
    const origin = gba.bindings[shoulder]
    const seen = new Set()
    for (let key = origin; moves.has(key) && !seen.has(key); key = moves.get(key)) {
      seen.add(key)
      if (moves.get(key) === origin) occupied.add(origin)
    }
  }
  for (const key of occupied) {
    const action = Object.keys(shared).find(name => shared[name] === key)
    if (action) {
      local[action] = key
      delete shared[action]
      occupied.add(hostKeys[action])
    }
  }
  if (Object.keys(shared).length) user.bindings = shared
  if (Object.keys(local).length) user.systems = {gba: {bindings: local}}
  const {inactiveErrors} = resolveSettingsV2({user})
  if (inactiveErrors.length) invalid(inactiveErrors[0].field, 'user')
  return user
}

// Game bindings were already flat. Leave them in that game and validate
// against the selected user's controls when resolving the layers.
// Map a valid retired Amber preference to the built-in default after
// record and checksum checks, without rewriting the file on startup.
export function decodeSettingsV2(bytes, scope, backup = false) {
  if (scope !== 'user' && scope !== 'game') invalid('settings', scope)
  const {version, overrides} = decodePreferenceRecord(bytes, backup)
  if (version === 1 && scope === 'user') return convertUserSettingsV1(overrides)
  if (version === 2 && scope === 'user' && plain(overrides) &&
      Object.hasOwn(overrides, 'theme') && overrides.theme === 'amber') {
    const {theme, ...rest} = overrides
    return rest
  }
  return overrides
}

// Return just the changed file's sparse overrides. User controls target
// the selected console. A shared change must work on every layout.
// An undefined value resets one field. Validate a swap only as a unit.
export function editSettingsV2(layers, {system = 'gba', scope, changes, registry = v2Registry}) {
  if (!['user', 'game', 'shared'].includes(scope) || !plain(changes)) invalid('settings', scope)
  // An invalid active file belongs in recovery, even if the edit would
  // happen to hide the damage. Inactive diagnostics do not block local edits.
  resolveSettingsV2(layers, {}, system, registry)
  const layouts = controlLayouts(registry)
  const profile = layouts.get(system)
  const file = scope === 'game' ? 'game' : 'user'
  const {user = {}} = layers
  const {shared} = userParts(user)
  const next = structuredClone(layers[file] ?? {})
  const inherited = scope === 'game' ? resolveSettingsV2({user}, {}, system, registry).requested :
    {...defaults, ...globalDefaults, bindings: {...hostKeys, ...profile.bindings,
      ...(scope === 'user' ? shared.bindings : {})}}
  function put(target, field, value, base) {
    if (value === undefined || value === base) delete target[field]
    else target[field] = value
  }
  for (const [field, value] of Object.entries(changes)) {
    if (field === 'bindings') {
      if (!plain(value)) invalid(field, scope)
      let target = next
      if (scope === 'user') {
        next.systems ??= {}
        target = next.systems[system] ??= {}
      }
      const keys = target.bindings ??= {}
      for (const [action, key] of Object.entries(value)) {
        if (!Object.hasOwn(hostKeys, action) && (scope === 'shared' || !profile.buttons.includes(action)))
          invalid('bindings.' + action, scope)
        const normalized = key === undefined ? key : bindingKey(key, 'bindings.' + action, scope)
        put(keys, action, normalized, inherited.bindings[action])
      }
      if (!Object.keys(keys).length) delete target.bindings
      if (scope === 'user' && !Object.keys(target).length) {
        delete next.systems[system]
        if (!Object.keys(next.systems).length) delete next.systems
      }
    } else {
      if (scope === 'shared' || !(Object.hasOwn(checks, field) || (scope === 'user' && Object.hasOwn(globalDefaults, field))))
        invalid(field, scope)
      // Setting 60% explicitly sets a ceiling. Reset removes it.
      put(next, field, value, scope === 'user' && field === 'volume' ? undefined : inherited[field])
    }
  }
  const {inactiveErrors} = resolveSettingsV2({...layers, [file]: next}, {}, system, registry)
  if (scope === 'shared' && inactiveErrors.length) {
    const {system: id, field} = inactiveErrors[0]
    const path = 'systems.' + id
    const block = next.systems?.[id]
    if (!layouts.has(id) || (block !== undefined && !plain(block))) invalid(path, 'user')
    invalid(path + '.' + field, 'user')
  }
  return next
}

// Recovery clears the selected controls and ordinary user preferences.
// Keep other maps with their inherited shortcuts and the global menu choices.
export function resetUserSettingsV2(user, system) {
  const next = {}
  for (const field of Object.keys(globalDefaults)) {
    if (Object.hasOwn(user, field)) next[field] = user[field]
  }
  const systems = {...user.systems}
  delete systems[system]
  if (Object.keys(systems).length) {
    next.systems = systems
    if (user.bindings) next.bindings = user.bindings
  }
  return next
}

function inspectScope(files, scope, previous, profile) {
  return inspectPreferences(files, scope, (bytes, backup) => {
    const values = validateSettings(decodePreferences(bytes, backup), profile, scope)
    resolveSettings({...previous, [scope]: values}, {}, profile)
    return values
  })
}

export function inspectPreferences(files, scope, read) {
  const errors = []
  function decode(file, backup) {
    if (file.bytes === null) return null
    try {
      return read(file.bytes, backup)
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
export function settingsRoot(path) {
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

// Flat progress can follow an earlier menu edit. Read both settings
// versions here, and publish only a game pair under the existing guard.
export function importFlatSettings(lock, guard, values) {
  guard.assertHeld()
  const game = ownedGame(lock)
  if (game.system !== 'gba' || lock.dir !== join(guard.dir,...sessionParts(game)) ||
      initializeIndexV2(lock).revision) throw Error('Expected a first GBA import.')
  const defaults = validateSettings(values,gba,'game')
  const user = preferenceFiles(guard.dir,'config')
  const files = preferenceFiles(lock.dir,'settings')
  const layers = {}
  for (const [scope,pair] of [['user',user],['game',files]]) {
    const state = inspectPreferences(pair,scope,(bytes,backup) => {
      const settings = decodeSettingsV2(bytes,scope,backup)
      resolveSettingsV2({...layers,[scope]:settings})
      return settings
    })
    const interrupted = scope === 'game' && !state.main && isDeepStrictEqual(state.good,defaults)
    if (state.errors.some(e => !interrupted || e.code !== 'missing'))
      throw Error('Resolve settings recovery before migration.')
    layers[scope] = state.main ?? {}
  }
  const merged = {...defaults,...layers.game}
  resolveSettingsV2({...layers,game:merged})
  if (Object.keys(merged).length) storePreferencesV2(files,merged,({rollback = false} = {}) => {
    lock.assertHeld()
    guard.assertHeld()
    if (!rollback && preferenceFiles(guard.dir,'config').stamp !== user.stamp)
      throw Object.assign(Error('Settings changed.'),{code:'ESTALE'})
  })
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
