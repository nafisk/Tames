import {realpathSync} from 'node:fs'
import {basename, dirname, extname, join} from 'node:path'
import {readCartridge} from '../../systems/identity.mjs'
import {consoleSorts} from './catalog-records.mjs'
import {hasSystem, profileFor, v2Registry as defaultRegistry} from '../../systems/registry.mjs'
import {priorEntries, checkedPriorEntry, retiredTitle} from '../upgrade/starters.mjs'
import {checkGame} from '../../contracts/records.mjs'
import {editCatalogV2, gameKey, peekCatalog, updateCatalog, updateCatalogV2} from './catalog.mjs'
import {copyManagedRom, isManagedCopy} from './managed.mjs'
import {sourceGuard, withSource} from './source.mjs'
import {zipCandidates} from './zip-names.mjs'
import {fitsSize, readZipGame} from './zip-stream.mjs'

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
function visible(catalog, {root, registry = defaultRegistry} = {}) {
  const entries = priorEntries(root,catalog).filter(row => !row.hidden && registry.has(row.game.system))
  entries.sort((a, b) => {
    const x = gameKey(a.game), y = gameKey(b.game)
    return x < y ? -1 : x > y ? 1 : 0
  })
  return entries.map((row, i) => {
    const {game} = row
    const length = Math.max(8, 1 + shared(game, entries[i - 1]?.game),
      1 + shared(game, entries[i + 1]?.game))
    const id = game.system + ':' + game.digest.slice(0, length)
    const name = row.title ?? (row.path ? basename(row.path, extname(row.path)) : 'Saved game ' + id)
    const label = name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim() || id
    const managed = !!root && (catalog.version !== 1 || !retiredTitle(game)) && isManagedCopy(root, game, row.path, {registry})
    return {...row, key: gameKey(game), label, id, managed}
  })
}

export function resolveId(catalog, input, options) {
  const parts = typeof input === 'string' && /^([a-z][a-z0-9-]{0,31}):([0-9a-f]{8,64})$/.exec(input)
  if (!parts) throw Object.assign(Error('Use a system and at least eight digest digits.'), {code: 'EINVAL'})
  const matches = visible(catalog, options).filter(row =>
    row.game.system === parts[1] && row.game.digest.startsWith(parts[2]))
  if (!matches.length) throw Object.assign(Error('No visible game matches this ID.'), {code: 'ENOENT'})
  if (matches.length !== 1) throw Object.assign(Error('Ambiguous ID. Use more digits.'), {code: 'EAMBIGUOUS'})
  return matches[0]
}

export function browse(catalog, {view = 'library', search = '', system, previousIndex = 0, pageSize = 12,
    root, registry} = {}) {
  if (!views.includes(view) || !Number.isSafeInteger(pageSize) || pageSize < 1 ||
      !Number.isSafeInteger(previousIndex)) throw Error('Invalid library view.')
  const all = visible(catalog, {root, registry})
  const counts = new Map()
  for (const {game} of all) counts.set(game.system, (counts.get(game.system) ?? 0) + 1)
  const needle = fold(search.trim())
  const rows = all.filter(row => (!system || row.game.system === system) &&
    (view !== 'favorites' || row.favorite) && (view !== 'recent' || row.activity) &&
    (!needle || fold(row.label).includes(needle) || row.id.includes(needle)))
  rows.sort((a, b) => {
    const byOrder = (b.activity?.order ?? 0) - (a.activity?.order ?? 0)
    return (view !== 'alphabetical' && byOrder) || collate.compare(a.label, b.label) ||
      collate.compare(a.id, b.id)
  })
  const remembered = catalog.views[view]
  const known = rows.findIndex(row => row.key === remembered?.selected)
  const index = known >= 0 ? known : Math.min(Math.max(0, previousIndex), rows.length - 1)
  const scroll = Math.max(0, Math.min(Math.max(remembered?.scroll ?? 0, index - pageSize + 1),
    index, rows.length - pageSize))
  return {rows, index, selected: rows[index]?.key ?? null, scroll,
    systems: [...counts.keys()], counts: Object.fromEntries(counts), showConsolePicker: counts.size > 1}
}

// Build the search index from a single catalog snapshot. No paths are probed.
export function consoleQuery(catalog, system, {registry = defaultRegistry} = {}) {
  if (catalog.version !== 2) throw Error('Expected a v2 library.')
  if (!registry.has(system))
    throw Object.assign(Error('Console unavailable.'), {code: 'EUNSUPPORTED', system})
  const saved = catalog.views[system]
  const games = visible(catalog, {registry}).filter(row => row.game.system === system)
  const counts = new Map()
  for (const row of games) {
    row.normalized = fold(row.label)
    counts.set(row.normalized, (counts.get(row.normalized) ?? 0) + 1)
  }
  for (const row of games) row.duplicate = counts.get(row.normalized) > 1

  let ordered, order
  return function query({sort = saved?.sort ?? consoleSorts[0], search = '', selectedKey = saved?.selectedKey,
      scroll = saved?.scroll ?? 0, previousIndex = scroll, pageSize} = {}) {
    if (!consoleSorts.includes(sort) || (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < 1)) ||
        !Number.isSafeInteger(previousIndex) || !Number.isSafeInteger(scroll) || scroll < 0)
      throw Error('Invalid library view.')
    if (order !== sort) {
      ordered = games.toSorted((a, b) => {
        let first = 0
        if (sort === 'last-played') first = (b.activity?.order ?? 0) - (a.activity?.order ?? 0)
        if (sort === 'recently-added') first = a.addedAt === null && b.addedAt === null
          ? b.ordinal - a.ordinal : (b.addedAt ?? -1) - (a.addedAt ?? -1)
        return first || collate.compare(a.normalized, b.normalized) ||
          (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
      })
      order = sort
    }
    const needle = fold(search.trim())
    const rows = needle ? ordered.filter(row => row.normalized.includes(needle) || row.id.includes(needle)) : ordered
    const found = rows.findIndex(row => row.key === selectedKey)
    const index = found >= 0 ? found : Math.min(Math.max(0, previousIndex), rows.length - 1)
    // Preserve the saved top until layout measures this pane.
    scroll = Math.max(0, Math.min(index, scroll))
    if (pageSize) scroll = Math.max(0, Math.min(rows.length - pageSize, Math.max(scroll, index - pageSize + 1)))
    return {rows, sort, index, selectedKey:rows[index]?.key ?? null, scroll}
  }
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

// Menu highlight only. Resume must use the original catalog.target.
export function resolveLastPlayableSystem(catalog, {registry = defaultRegistry} = {}) {
  const remembered = catalog?.lastPlayableSystem
  if (remembered && registry.has(remembered)) return remembered
  return registry.ids[0]
}

function consoleViewEdit(system, {sort, selectedKey, scroll} = {}, registry) {
  if (!registry.has(system))
    throw Object.assign(Error('Console unavailable.'), {code: 'EUNSUPPORTED', system})
  if (!consoleSorts.includes(sort) || (selectedKey !== null && typeof selectedKey !== 'string') ||
      !Number.isSafeInteger(scroll) || scroll < 0 || scroll > 50000)
    throw Error('Invalid view position.')
  return data => {
    if (selectedKey !== null) {
      const row = visibleEntry(data, selectedKey)
      if (row.game.system !== system)
        throw Object.assign(Error('This game belongs to another console.'), {code: 'ESTALE'})
    }
    const existing = data.views[system]
    if (existing && existing.sort === sort && existing.selectedKey === selectedKey &&
        existing.scroll === scroll) return false
    data.views[system] = {sort, selectedKey, scroll}
  }
}

export async function rememberConsoleView(root, system, view, {registry = defaultRegistry} = {}) {
  return updateCatalogV2(root, consoleViewEdit(system, view, registry), {registry})
}

export async function saveConsoleView(lease, system, view, {registry = defaultRegistry} = {}) {
  return editCatalogV2(lease, consoleViewEdit(system, view, registry), {registry})
}

export async function rememberLastPlayableSystem(root, system, {registry = defaultRegistry} = {}) {
  if (!registry.has(system))
    throw Object.assign(Error('Console unavailable.'), {code: 'EUNSUPPORTED', system})
  return updateCatalogV2(root, data => {
    if (data.lastPlayableSystem === system) return false
    data.lastPlayableSystem = system
  }, {registry})
}

// Resolve the saved system first. A shared suffix never changes the selected board.
export function readLinkedGame(path, system, registry) {
  const profile = registry.profile(system)
  const extension = extname(path).toLowerCase()
  if (!registry.candidates(extension).includes(profile) || path.split('/').includes('..')) return null
  return readCartridge(path,{...profile,extension},'the registered size range',{noFollow:true})
}

// Used on deliberate selection, never from the browse loop.
export function rowAction(row, {available = true, recovery} = {}) {
  if (!hasSystem(row.game.system)) return 'Check setup'
  const system = profileFor(row.game.system)
  if (!row.path) return 'Locate'
  try { checkGame(system.probe(row.path).identity, row.game) }
  catch { return 'Locate' }
  if (!available) return 'Check setup'
  if (recovery?.reason === 'ready') return 'Resume'
  if (recovery?.reason === 'new') return 'Play'
  return 'Recover'
}

// Check every eligible member on the same descriptor. A second match
// invalidates the selection before any managed copy can be published.
export function readLocatedArchive(path, game, {registry = defaultRegistry, signal} = {}) {
  const {system} = game
  const profile = registry.profile(system)
  return withSource(path, async source => {
    let match
    for (const {entry,index} of zipCandidates(source,{registry,system})) {
      if (!fitsSize(entry,profile)) continue
      const file = await readZipGame(source,index,{registry,system,signal})
      if (file.game.system !== system || file.game.digest !== game.digest) continue
      if (match) throw Object.assign(Error('Multiple matching games in ZIP.'),{code:'EAMBIGUOUS'})
      match = file
    }
    return match
  },undefined,{signal})
}

export async function locate(root, game, path, selected, {signal} = {}) {
  checkGame(game)
  signal?.throwIfAborted()
  const key = gameKey(game)
  const find = data => data.entries.find(entry => gameKey(entry.game) === key)
  const before = checkedPriorEntry(root,game,find(peekCatalog(root)),selected)
  if (!before || before.hidden) throw Object.assign(Error('Choose the game again.'),{code:'ESTALE'})
  if (!hasSystem(game.system)) return {status: 'unsupported', actions: ['cancel']}
  const checkSource = sourceGuard(path)
  const mismatch = {status:'mismatch',actions:['add','cancel']}
  let location, checkCopy
  if (extname(path).toLowerCase() === '.zip') {
    const file = await readLocatedArchive(path,game,{signal})
    signal?.throwIfAborted()
    if (!file) return mismatch
    checkedPriorEntry(root,game,find(peekCatalog(root)),before)
    checkSource()
    location = copyManagedRom(root,game,file.rom)
    checkCopy = sourceGuard(location)
  } else {
    // Resolve the parent through directory links before the probe normalizes
    // "..". The final component still goes through the no-follow open.
    if (path.split('/').includes('..')) path = join(realpathSync.native(dirname(path)),basename(path))
    const file = readLinkedGame(path,game.system,defaultRegistry)
    if (!file || gameKey(file.identity) !== key) return mismatch
    location = file.location
  }
  await updateCatalog(root, data => {
    const stored = find(data)
    const row = checkedPriorEntry(root,game,stored,before)
    signal?.throwIfAborted()
    checkSource()
    checkCopy?.()
    if (stored?.path === location) return false
    if (stored) stored.path = location
    else data.entries.push({...row,path:location,visibility:data.revision+1})
  })
  return {status: 'located', key}
}
