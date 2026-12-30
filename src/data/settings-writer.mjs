import fs from 'node:fs'
import {join} from 'node:path'
import {v2Registry} from '../systems/registry.mjs'
import {lockGuard, ownedGame} from './lock.mjs'
import {sessionParts} from './session.mjs'
import {preferenceFiles, backupPreferences, storePreferencesV2} from './preferences.mjs'
import {decodeSettingsV2, editSettingsV2, inspectPreferences, resetUserSettingsV2,
  resolveSettingsV2, settingsRoot} from './settings.mjs'

// One queue per menu or session. A game edit also depends on the user map,
// so those writes share the queue and the same settings guard.
export function openSettingsV2({root, prepare, lease, lock, system, flags = {}, capabilities = {},
  registry = v2Registry}) {
  if (process.platform !== 'win32') root = settingsRoot(root)
  if (lock) {
    const game = ownedGame(lock)
    if (lease?.dir !== root || lock.dir !== join(root, ...sessionParts(game)) || system && system !== game.system)
      throw Error('Wrong settings owner.')
    system = game.system
  }
  system ??= 'gba'
  const scopes = lock ? ['user','game'] : ['user']
  const files = (scope,guard) => scope === 'user' ? preferenceFiles(root, 'config',guard) :
    preferenceFiles(lock.dir, 'settings',guard)
  const resolve = layers => resolveSettingsV2(layers, capabilities, system, registry)
  let loaded, layers, errors, choice, pending, conflict
  let tail = Promise.resolve(), closed = false, listener, timer
  const watchers = new Map()

  function refresh(guard) {
    const next = Object.fromEntries(scopes.map(scope => [scope, files(scope,guard)]))
    if (loaded && scopes.every(key => next[key].stamp === loaded[key].files.stamp &&
        next[key].writable === loaded[key].files.writable)) return false
    layers = {}
    errors = []
    loaded = {}
    choice = undefined
    for (const key of scopes) {
      const state = inspectPreferences(next[key], key, (bytes, backup) => {
        const values = decodeSettingsV2(bytes, key, backup)
        resolve({...layers, [key]:values})
        return values
      })
      loaded[key] = state
      layers[key] = state.main ?? state.good ?? {}
      errors.push(...state.errors)
    }
    return true
  }
  function through(scope) {
    return scope === 'user' ? {user:layers.user} : layers
  }
  function review() {
    const report = resolve({...layers, flags})
    const choices = {}
    for (const scope of scopes) {
      const {requested, source} = resolve(through(scope))
      choices[scope] = {
        stamp:loaded[scope].files.stamp, values:requested, bindingSource:source.bindings,
        overrides:structuredClone(layers[scope])
      }
    }
    return {...report, choices, system, defaults:resolve({flags}).actual.bindings,
      errors:structuredClone(errors), temporaryOnly:!!errors.length, needsChoice:!!errors.length && !choice,
      lastGood:scopes.filter(k => loaded[k].good !== null), pending:structuredClone(pending), conflict}
  }

  // Parent directory events survive an editor's atomic rename. Events from
  // our own pair compare equal to the stamp confirmed before queue release.
  function observe() {
    if (!listener) return
    for (const scope of scopes) {
      const dir = loaded[scope].files.dir
      if (watchers.has(dir) || !fs.lstatSync(dir, {throwIfNoEntry:false})?.isDirectory()) continue
      function notify(_, name) {
        if (name && !/^(?:config|settings)(?:\.last-good)?\.json$/.test(name)) return
        clearTimeout(timer)
        timer = setTimeout(() => {
          if (listener) enqueue(() => { if (refresh()) listener?.(review()) }).catch(unwatch)
        }, 35)
      }
      let watcher
      try { watcher = fs.watch(dir, {persistent:false}, notify) }
      catch { continue } // Still recheck on entry, on focus and under the guard.
      watcher.on('error', unwatch)
      watchers.set(dir, watcher)
    }
  }
  function unwatch() {
    listener = undefined
    clearTimeout(timer)
    for (const watcher of watchers.values()) watcher.close()
    watchers.clear()
  }
  function watch(onChange) {
    if (closed) throw Error('Closed settings.')
    unwatch()
    listener = onChange
    observe()
    return unwatch
  }

  function apply(request, changes, temporary) {
    const {scope, expected} = request
    if (request.op === 'bindings') {
      const keys = resolve(through(scope)).requested.bindings
      if (!changes.bindings || !Object.keys(changes.bindings).length) throw Error('Missing binding edit.')
      for (const name of Object.keys(changes.bindings)) {
        if (!expected || expected[name] !== keys[name]) {
          pending = request
          conflict = name
          return
        }
      }
    }
    const overrides = editSettingsV2(layers, {scope, changes, system, registry})
    const next = {...layers, [scope]:overrides}
    resolve({...next, flags})
    if (temporary) {
      layers = next
      pending = request
    }
    return overrides
  }

  function resetOverrides(scope) {
    // An earlier choice of temporary defaults must not replace a valid
    // last-good record or hide a conflict with the other file.
    const saved = key => loaded[key]?.main ?? loaded[key]?.good ?? {}
    const user = saved('user')
    const overrides = scope === 'user' ? resetUserSettingsV2(user, system) : {}
    resolve({user, game:saved('game'), [scope]:overrides, flags})
    return overrides
  }

  async function publish(request, changes) {
    const {scope, op, stamp} = request
    const writer = lease ?? await prepare(root)
    try {
      if (writer.dir !== root || writer.exclusive) throw Error('Different settings root.')
      if (lock) ownedGame(lock)
      const guard = lockGuard(writer, 'settings')
      try {
        for (let attempt = 0; ; attempt++) {
          refresh(guard)
          const state = loaded[scope]
          if (op === 'reset') {
            if (!state.errors.length || state.files.stamp !== stamp) throw Error('Review settings first.')
          } else if (errors.length) {
            pending = request
            return
          }
          const overrides = op === 'reset' ? resetOverrides(scope) : apply(request, changes, false)
          if (!overrides) return
          const check = ({rollback = false} = {}) => {
            guard.assertHeld()
            if (lock) ownedGame(lock)
            if (rollback) return
            for (const other of scopes) if (other !== scope && files(other,guard).stamp !== loaded[other].files.stamp)
              throw Object.assign(Error('Settings changed.'), {code:'ESTALE'})
          }
          try {
            check()
            if (op === 'reset') backupPreferences(state.files)
            storePreferencesV2(state.files, overrides, check, guard)
            loaded = undefined
            refresh(guard)
            pending = undefined
            return
          } catch (error) {
            if (op === 'reset' || error.code !== 'ESTALE' || attempt) throw error
          }
        }
      } finally { guard.close() }
    } finally { if (!lease) writer.close() }
  }

  async function run(request) {
    const {op, field, value, scope} = request
    // A failed write can leave the file stamp unchanged. Retry an explicit
    // edit from disk without carrying the previous temporary edits along.
    if (op === 'reload' || choice === 'temporary' && (op === 'edit' || op === 'bindings')) loaded = undefined
    refresh()
    if (['read','reload','focus'].includes(op)) return review()
    if (op === 'choose') {
      if (!scopes.some(key => loaded[key].errors.length) || !['last-good','defaults'].includes(value))
        throw Error('Review settings first.')
      for (const key of scopes) layers[key] = value === 'defaults' ? {} : loaded[key].main ?? loaded[key].good ?? {}
      choice = value
      return review()
    }
    if (!scopes.includes(scope)) throw Error('Unknown or unavailable settings scope.')
    registry.resolve(system)
    conflict = undefined
    let changes
    if (op === 'reset') {
      if (request.confirmed !== true || !loaded[scope].errors.length || request.stamp !== loaded[scope].files.stamp)
        throw Error('Review settings first.')
      resetOverrides(scope)
    } else {
      if (op === 'bindings') changes = {bindings:request.entries}
      else if (op === 'edit' && typeof field === 'string' && field !== 'bindings')
        changes = field.startsWith('bindings.') ? {bindings:{[field.slice(9)]:value}} : {[field]:value}
      else throw Error('Unknown settings command.')
      if (errors.length && !choice) {
        pending = request
        return review()
      }
      if (!apply(request, changes, !!errors.length) || errors.length) return review()
    }
    try {
      await publish(request, changes)
    } catch (error) {
      if (op === 'reset' || error.code === 'ESETTING') throw error
      refresh()
      pending = request
      if (!errors.length && apply(request, changes, true)) {
        errors.push({scope, field:field ?? 'bindings', code:error.code === 'ESTALE' ? 'changed' : 'write-failed'})
        choice = 'temporary'
      }
    }
    observe()
    return review()
  }
  function enqueue(operation) {
    if (closed) return Promise.reject(Error('Closed settings.'))
    const result = tail.then(operation)
    tail = result.then(() => {}, () => {})
    return result
  }
  function command(request) {
    const edit = structuredClone(request)
    return enqueue(() => run(edit))
  }
  function close() {
    closed = true
    unwatch()
    return tail
  }
  refresh()
  return Object.freeze({review, command, watch, close})
}
