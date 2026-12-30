import {basename, extname, join} from 'node:path'
import {v2Registry} from '../systems/registry.mjs'
import {doctor} from './doctor.mjs'
import {peekCatalog, previewCatalogV2} from '../data/library/catalog.mjs'
import {browse} from '../data/library/query.mjs'
import {decodeSettingsV2, inspectPreferences, openSettings, resolveSettings, resolveSettingsV2,
  settingsRoot, validateSettings} from '../data/settings.mjs'
import {preferenceFiles} from '../data/preferences.mjs'
import {sessionParts} from '../data/session.mjs'
import {storageRoot, windowsRoot} from '../data/root.mjs'
import {verifyCurrentFormat} from '../data/upgrade/replay.mjs'

// Shell output may end up in a bug report. Never fall back to a filename,
// expose a full digest or interpolate a field from an invalid config file.
function gameSummary({title, path, id, activity}) {
  if (id.split(':')[1].length === 64) throw Error('No safe short ID')
  const name = title?.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, '').trim()
  const derived = path && basename(path, extname(path))
  const unsafe = !name || name === derived || /[\\/]|[0-9a-f]{32}|\.gb[ac]?$/i.test(name)
  return {id, title: unsafe ? (activity ? 'Saved game' : 'Game') : name, played: !!activity}
}

function setupText({builds, build, ...report}) {
  const lines = []
  for (const [system,info] of Object.entries(builds)) {
    const detail = describe(info)
    lines.push((system.toUpperCase() + ' build').padEnd(10) +
      (process.platform === 'win32' ? detail[0].toUpperCase() + detail.slice(1) : detail))
  }
  for (const [field,info] of Object.entries(report)) lines.push(field.padEnd(10) + describe(info))
  return lines.join('\n')
}

function describe(info) {
  let detail = info.status
  if (info.adapter) detail += ' · ' + info.adapter + ' ' + info.revision + ' · ABI ' + info.abi + ' · state ' + info.serialization
  if (info.location) detail += ' · ' + info.location
  if (info.width) detail += ' · ' + info.width + ' × ' + info.height
  return detail + (info.fix ? ' · ' + info.fix : '')
}

function configText({actual, requested, source, reasons}) {
  const lines = []
  for (const field of Object.keys(actual)) {
    if (field === 'bindings') continue
    const extra = reasons[field] ? ' · requested ' + requested[field] + ' · ' + reasons[field] : ''
    lines.push(field.padEnd(23) + actual[field] + ' (' + source[field] + ')' + extra)
  }
  for (const [action, key] of Object.entries(actual.bindings))
    lines.push(('bindings.' + action).padEnd(23) + key + ' (' + source.bindings[action] + ')')
  return lines.join('\n')
}

const configSystems = v2Registry.descriptors.map(entry => entry.system)

function configProblem({field, code, scope, system}) {
  const {bindings, ...defaults} = resolveSettings().actual
  const known = ['file', 'last-good', 'bindings', ...Object.keys(defaults),
    ...Object.keys(bindings).map(k => 'bindings.' + k)]
  if (system !== undefined) known.push('systems', 'menuAudio', 'menuMusic', 'reducedMotion', 'theme', 'menuSize')
  const label = known.includes(field) ? field : 'unknown setting'
  const profile = system === undefined ? '' :
    ' · ' + (configSystems.includes(system) ? system.toUpperCase() : 'unknown system')
  const [owner, file] = scope === 'game' ? ['Game', 'settings.json'] : ['User', 'config.json']
  return owner + ' configuration' + profile + ' · ' + label + ' · ' + code +
    '. Check ' + file + ' or reset in Settings.'
}

// The candidate supplies enabled profiles and, only in a selected session,
// a game identity. A plain config command never consults the resume target.
export function inspectCandidateConfig(request, {root, registry = v2Registry, systems = registry.ids, game}) {
  if (request.kind !== 'config' || !['show', 'check'].includes(request.operation))
    return {error: 'Use config show or config check.'}
  if (!Array.isArray(systems) || !systems.length || systems.some(id => !registry.authorize(id,'inspect').allowed) ||
      (game && !systems.includes(game.system))) return {error: 'Invalid console selection.'}
  try {
    if (process.platform !== 'win32') root = settingsRoot(root)
    const layers = {}, problems = new Set()
    function read(scope, files, system) {
      const {main, errors} = inspectPreferences(files, scope, (bytes, backup) => {
        const values = decodeSettingsV2(bytes, scope, backup)
        const report = resolveSettingsV2({...layers, [scope]: values}, {}, system, registry)
        for (const issue of report.inactiveErrors) problems.add(configProblem(issue))
        return values
      })
      for (const issue of errors) problems.add(configProblem({...issue, system}))
      layers[scope] = main ?? {}
    }
    read('user', preferenceFiles(root, 'config'), systems[0])
    if (game && !problems.size)
      read('game', preferenceFiles(join(root, ...sessionParts(game)), 'settings'), game.system)
    if (problems.size) return {error: [...problems].join('\n')}
    if (request.operation === 'check') return {out: 'Configuration OK.'}

    // Show shared shortcuts separately. Only a merged console map can
    // tell whether a shared key collides with a button or another shortcut.
    const {systems: overrides, bindings = {}, ...values} = layers.user
    const shared = resolveSettingsV2({user: values}, {}, systems[0], registry)
    shared.actual.bindings = validateSettings({bindings}, {buttons: []}).bindings ?? {}
    for (const action of Object.keys(shared.actual.bindings)) shared.source.bindings[action] = 'user'
    const groups = ['[Shared]\n' + configText(shared)]
    for (const system of systems) {
      const selected = game?.system === system ? layers : {user: layers.user}
      groups.push('[' + system.toUpperCase() + ']\n' + configText(resolveSettingsV2(selected, {}, system, registry)))
    }
    return {out: groups.join('\n\n')}
  } catch {
    return {error: 'Cannot read settings. Check the selected configuration and folder permissions.'}
  }
}

export async function inspectCommand(request, {env = process.env, root = storageRoot(env), probes, terminal,
  candidate = false, registry = v2Registry} = {}) {
  const {kind, json} = request
  try {
    const windows = process.platform === 'win32' && candidate
    if (windows && (kind === 'list' || kind === 'config')) {
      const {windowsController} = await import('./app.mjs')
      await windowsController()
      if (windowsRoot(root)?.names.size) verifyCurrentFormat(root)
    }
    if (kind === 'list') {
      const catalog = candidate ? previewCatalogV2(root,{registry}) : peekCatalog(root)
      // Listing needs neither a playable descriptor nor a managed game file.
      const options = windows ? {registry:{has:id => registry.authorize(id,'inspect').allowed}} : {root,registry}
      const games = browse(catalog,options).rows.map(gameSummary)
      const text = games.map(row => row.id + '  ' + row.title).join('\n') || 'No visible games. Run tames library.'
      return {out: json ? JSON.stringify({version: 1, games}) : text}
    }
    if (kind === 'doctor') {
      if (!json && terminal === undefined && process.platform === 'win32') {
        const {probeForeground} = await import('../terminal/inspection.mjs')
        terminal = await probeForeground()
      }
      const report = await doctor({root, env, probes, registry, terminal: json ? {} : terminal})
      return {out: json ? JSON.stringify({version: 1, ...report}) : setupText(report)}
    }
    if (kind === 'config') {
      if (candidate) {
        const systems = windows ? registry.descriptors.filter(d =>
          d.profile && registry.authorize(d.system,'inspect').allowed).map(d => d.system) : registry.ids
        return inspectCandidateConfig(request,{root,registry,systems})
      }
      const settings = openSettings({root}).describe()
      if (settings.errors.length) return {error: settings.errors.map(configProblem).join('\n')}
      return {out: request.operation === 'show' ? configText(settings) : 'Configuration OK.'}
    }
  } catch {
    const error = kind === 'list' ? 'Cannot read the library safely. Retry or open Library to check storage.'
      : kind === 'config' ? 'Cannot read user settings. Check config.json and folder permissions.'
      : 'Setup check failed. Check the installation and retry.'
    return {out: json ? JSON.stringify({version: 1, ok: false}) : undefined, error}
  }
}
