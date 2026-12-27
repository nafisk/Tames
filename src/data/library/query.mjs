import {basename, extname} from 'node:path'
import {consoleSorts} from './catalog-records.mjs'
import {hasSystem, profileFor, registry as defaultRegistry} from '../../systems/registry.mjs'
import {starterForGame, starters} from '../../../starters/registry.mjs'
import {checkGame} from '../../contracts/records.mjs'
import {gameKey, peekCatalog, updateCatalog, updateCatalogV2} from './catalog.mjs'
import {isManagedCopy} from './managed.mjs'

const collate = new Intl.Collator('en', {numeric: true, sensitivity: 'base'})
const fold = text => text.normalize('NFKC').toLowerCase()
export const views = Object.freeze(['library', 'favorites', 'recent', 'alphabetical'])

function shared(a, b) {
  if (!b || a.system !== b.system) return 0
  let length = 0
  while (length < a.digest.length && a.digest[length] === b.digest[length]) length++
  return length
}

// Only adjacent keys in digest order can demand the longest prefix.
// Compute once across the entire visible library, before filtering a view.
function visible(catalog, {includeStarters = false, root} = {}) {
  const entries = catalog.entries.filter(row => !row.hidden)
  if (includeStarters) {
    const present = new Set(entries.map(row => gameKey(row.game)))
    for (const starter of starters) {
      if (!present.has(starter.key)) {
        entries.push({game: starter.game, path: null, title: starter.title, favorite: false,
          hidden: false, visibility: 0, activity: null, builtin: true, coverArt: starter.coverArt,
          subtitle: starter.subtitle})
      }
    }
  }
  entries.sort((a, b) => {
    const x = gameKey(a.game), y = gameKey(b.game)
    return x < y ? -1 : x > y ? 1 : 0
  })
  return entries.map((row, i) => {
    const {game} = row
    const starter = starterForGame(game)
    const length = Math.max(8, 1 + shared(game, entries[i - 1]?.game),
      1 + shared(game, entries[i + 1]?.game))
    const id = game.system + ':' + game.digest.slice(0, length)
    const name = row.title ?? starter?.title ?? (row.path ? basename(row.path, extname(row.path)) : 'Saved game ' + id)
    const label = name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim() || id
    const managed = !starter && !!root && isManagedCopy(root, game, row.path)
    return {...row, key: gameKey(game), label, id, builtin: !!starter, managed,
      coverArt: starter?.coverArt, subtitle: starter?.subtitle}
  })
}

export function resolveId(catalog, input, {includeStarters = false} = {}) {
  const parts = typeof input === 'string' && /^([a-z][a-z0-9-]{0,31}):([0-9a-f]{8,64})$/.exec(input)
  if (!parts) throw Object.assign(Error('Use a system and at least eight digest digits.'), {code: 'EINVAL'})
  const matches = visible(catalog, {includeStarters}).filter(row =>
    row.game.system === parts[1] && row.game.digest.startsWith(parts[2]))
  if (!matches.length) throw Object.assign(Error('No visible game matches this ID.'), {code: 'ENOENT'})
  if (matches.length !== 1) throw Object.assign(Error('Ambiguous ID. Use more digits.'), {code: 'EAMBIGUOUS'})
  return matches[0]
}

export function browse(catalog, {view = 'library', search = '', system, previousIndex = 0, pageSize = 12,
    includeStarters = false, root} = {}) {
  if (!views.includes(view) || !Number.isSafeInteger(pageSize) || pageSize < 1 ||
      !Number.isSafeInteger(previousIndex)) throw Error('Invalid library view.')
  const all = visible(catalog, {includeStarters, root})
  const consoles = [...new Set(all.map(row => row.game.system))]
  const needle = fold(search.trim())
  const rows = all.filter(row => (!system || row.game.system === system) &&
    (view !== 'favorites' || row.favorite) && (view !== 'recent' || row.activity) &&
    (!needle || fold(row.label).includes(needle) || row.id.includes(needle)))
  rows.sort((a, b) => {
    const byOrder = (b.activity?.order ?? 0) - (a.activity?.order ?? 0)
    const byPersonal = Number(!!a.builtin) - Number(!!b.builtin)
    return (view !== 'alphabetical' && (byOrder || byPersonal)) || collate.compare(a.label, b.label) ||
      collate.compare(a.id, b.id)
  })
  const remembered = catalog.views[view]
  const known = rows.findIndex(row => row.key === remembered?.selected)
  const index = known >= 0 ? known : Math.min(Math.max(0, previousIndex), rows.length - 1)
  const scroll = Math.max(0, Math.min(Math.max(remembered?.scroll ?? 0, index - pageSize + 1),
    index, rows.length - pageSize))
  return {rows, index, selected: rows[index]?.key ?? null, scroll,
    systems: consoles, showConsolePicker: consoles.length > 1}
}

function visibleEntry(data, key) {
  const row = data.entries.find(entry => !entry.hidden && gameKey(entry.game) === key)
  if (!row) throw Object.assign(Error('The selected game is no longer visible.'), {code: 'ESTALE'})
  return row
}

export function favorite(root, game, value) {
  checkGame(game)
  if (typeof value !== 'boolean') throw TypeError('Expected a favorite setting.')
  return updateCatalog(root, data => {
    const row = visibleEntry(data, gameKey(game))
    if (row.favorite === value) return false
    row.favorite = value
  })
}

export function rememberView(root, view, selected, scroll) {
  if (!views.includes(view) || !Number.isSafeInteger(scroll) || scroll < 0) throw Error('Invalid view position.')
  return updateCatalog(root, data => {
    if (selected !== null) {
      const row = visibleEntry(data, selected)
      if ((view === 'favorites' && !row.favorite) || (view === 'recent' && !row.activity))
        throw Object.assign(Error('This game left the view.'), {code: 'ESTALE'})
    }
    if (data.views[view]?.selected === selected && data.views[view].scroll === scroll) return false
    data.views[view] = {selected, scroll}
  })
}

export function resolveLastPlayableSystem(catalog, {registry = defaultRegistry} = {}) {
  const remembered = catalog?.lastPlayableSystem
  if (remembered && registry.has(remembered)) return remembered
  return registry.has('gba') ? 'gba' : registry.ids[0]
}

export async function rememberConsoleView(root, system, {sort, selectedKey, scroll} = {},
    {registry = defaultRegistry} = {}) {
  if (!registry.has(system))
    throw Object.assign(Error('Console unavailable.'), {code: 'EUNSUPPORTED', system})
  if (!consoleSorts.includes(sort) || (selectedKey !== null && typeof selectedKey !== 'string') ||
      !Number.isSafeInteger(scroll) || scroll < 0 || scroll > 50000)
    throw Error('Invalid view position.')
  return updateCatalogV2(root, data => {
    if (selectedKey !== null) {
      const row = visibleEntry(data, selectedKey)
      if (row.game.system !== system)
        throw Object.assign(Error('This game belongs to another console.'), {code: 'ESTALE'})
    }
    const existing = data.views[system]
    if (existing && existing.sort === sort && existing.selectedKey === selectedKey &&
        existing.scroll === scroll) return false
    data.views[system] = {sort, selectedKey, scroll}
  }, {registry})
}

export async function rememberLastPlayableSystem(root, system, {registry = defaultRegistry} = {}) {
  if (!registry.has(system))
    throw Object.assign(Error('Console unavailable.'), {code: 'EUNSUPPORTED', system})
  return updateCatalogV2(root, data => {
    if (data.lastPlayableSystem === system) return false
    data.lastPlayableSystem = system
  }, {registry})
}

// Used on deliberate selection, never from the browse loop.
export function rowAction(row, {available = true, recovery} = {}) {
  if (!hasSystem(row.game.system)) return 'Check setup'
  const system = profileFor(row.game.system)
  const starter = starterForGame(row.game)
  if (!starter) {
    if (!row.path) return 'Locate'
    try { checkGame(system.probe(row.path).identity, row.game) }
    catch { return 'Locate' }
  }
  if (!available) return 'Check setup'
  if (recovery?.reason === 'ready') return 'Resume'
  if (recovery?.reason === 'new') return 'Play'
  return 'Recover'
}

export async function locate(root, game, path) {
  checkGame(game)
  const key = gameKey(game)
  const before = visibleEntry(peekCatalog(root), key)
  if (!hasSystem(game.system)) return {status: 'unsupported', actions: ['cancel']}
  const system = profileFor(game.system)
  const file = system.probe(path)
  if (gameKey(file.identity) !== key) return {status: 'mismatch', actions: ['add', 'cancel']}
  await updateCatalog(root, data => {
    const row = visibleEntry(data, key)
    if (row.visibility !== before.visibility || row.path !== before.path)
      throw Object.assign(Error('Library location changed. Choose the game again.'), {code: 'ESTALE'})
    if (row.path === file.location) return false
    row.path = file.location
  })
  return {status: 'located', key}
}
