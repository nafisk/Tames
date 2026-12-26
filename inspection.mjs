import {basename, extname} from 'node:path'
import {doctor} from './doctor.mjs'
import {peekCatalog} from './src/data/library/catalog.mjs'
import {browse} from './src/data/library/query.mjs'
import {openSettings, resolveSettings} from './src/data/settings.mjs'
import {storageRoot} from './src/data/session.mjs'

// Shell output may end up in a bug report. Never fall back to a filename,
// expose a full digest or interpolate a field from an invalid config file.
function gameSummary({title, path, id, activity}) {
  if (id.split(':')[1].length === 64) throw Error('No safe short ID')
  const name = title?.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, '').trim()
  const derived = path && basename(path, extname(path))
  const unsafe = !name || name === derived || /[\\/]|[0-9a-f]{32}|\.gba$/i.test(name)
  return {id, title: unsafe ? (activity ? 'Saved game' : 'Game') : name, played: !!activity}
}

function setupText(report) {
  const lines = []
  for (const [field, info] of Object.entries(report)) {
    let detail = info.status
    if (info.adapter) detail += ' · mGBA ' + info.revision + ' · ABI ' + info.abi + ' · state ' + info.serialization
    if (info.location) detail += ' · ' + info.location
    if (info.width) detail += ' · ' + info.width + ' × ' + info.height
    lines.push(field.padEnd(10) + detail + (info.fix ? ' · ' + info.fix : ''))
  }
  return lines.join('\n')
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

function configProblem({field, code}) {
  const {bindings, ...defaults} = resolveSettings().actual
  const known = ['file', 'last-good', 'bindings', ...Object.keys(defaults),
    ...Object.keys(bindings).map(k => 'bindings.' + k)]
  const label = known.includes(field) ? field : 'unknown setting'
  return 'User configuration · ' + label + ' · ' + code + '. Check config.json or reset in Settings.'
}

export async function inspectCommand(request, {env = process.env, root = storageRoot(env), probes, terminal} = {}) {
  const {kind, json} = request
  try {
    if (kind === 'list') {
      const games = browse(peekCatalog(root)).rows.map(gameSummary)
      const text = games.map(row => row.id + '  ' + row.title).join('\n') || 'No visible games. Run tames library.'
      return {out: json ? JSON.stringify({version: 1, games}) : text}
    }
    if (kind === 'doctor') {
      const report = await doctor({root, env, probes, terminal: json ? {} : terminal})
      return {out: json ? JSON.stringify({version: 1, ...report}) : setupText(report)}
    }
    if (kind === 'config') {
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
