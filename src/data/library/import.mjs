import fs from 'node:fs'
import {homedir} from 'node:os'
import {extname, isAbsolute, join, resolve} from 'node:path'
import {systems} from '../../systems/profile.mjs'
import {home} from '../session.mjs'
import {starterForGame} from '../../../starters/registry.mjs'
import {gameKey, libraryEntry, peekCatalog, updateCatalog} from './catalog.mjs'
import {copyManagedRom, displayNameForPath, isManagedCopy, managedRomPath} from './managed.mjs'
import {readPreview} from './preview.mjs'

// A dropped path is text. Only strip a matching outer quote pair or
// Finder's backslash escapes. Never evaluate variables or substitutions.
export function pastedPath(input, cwd = process.cwd()) {
  if (typeof input !== 'string' || input.includes('\0') || !input.isWellFormed())
    throw TypeError('Enter a file or folder path.')
  let path = input.trim()
  if (path.startsWith('"') || path.startsWith("'")) {
    if (path.length < 2 || path.at(-1) !== path[0]) throw Error('Finish quoting the path.')
    path = path.slice(1, -1)
  } else {
    path = path.replace(/\\([\\ "'()&$;#])/g, '$1')
  }
  if (path.startsWith('~/')) path = join(homedir(), path.slice(2))
  if (!path) throw Error('Enter a file or folder path.')
  return resolve(cwd, path)
}

function stage(path, expectedSystem) {
  try {
    const stat = fs.lstatSync(path, {bigint: true})
    if (stat.isSymbolicLink()) return {path, status: 'skipped', reason: 'Link'}
    if (!stat.isFile())
      return {path, status: 'skipped', reason: stat.isDirectory() ? 'Nested folder' : 'Not a regular file'}
    const profile = systems.find(system => system.extension === extname(path).toLowerCase())
    if (!profile) return {path, status: 'unsupported', reason: 'Unsupported file type'}
    if (expectedSystem && profile.id !== expectedSystem)
      return {path, status: 'unsupported', reason: 'Different console (' + profile.name + ')'}
    const {identity, rom} = profile.probe(path, {noFollow: true})
    const after = fs.lstatSync(path, {bigint: true})
    if (stat.dev !== after.dev || stat.ino !== after.ino || stat.ctimeNs !== after.ctimeNs)
      throw Error('File changed')
    const title = displayNameForPath(path) || identity.digest.slice(0, 8)
    return {path, game: identity, title, bytes: rom.length, consoleName: profile.name, rom}
  } catch {
    return {path, status: 'skipped', reason: 'Missing, unreadable or invalid game'}
  }
}

function stripRom(item) {
  if (!item || !Object.hasOwn(item, 'rom')) return item
  const {rom, ...rest} = item
  void rom
  return rest
}

function classify(files, catalog, root, copy = true) {
  const known = new Map(catalog.entries.map(row => [gameKey(row.game), row]))
  const seen = new Set()
  return files.map(file => {
    if (!file.game) return file
    const key = gameKey(file.game)
    const starter = starterForGame(file.game)
    const row = known.get(key)
    const repeated = seen.has(key)
    seen.add(key)
    // An older external linked entry can be upgraded into a managed Tames copy.
    const upgradeLinked = Boolean(copy && !repeated && !starter && row && !row.hidden && !isManagedCopy(root, file.game, row.path))
    const duplicate = repeated || !!starter || (row && !row.hidden && !upgradeLinked)
    // Verify actual checkpoint payload files on disk before promising save restoration.
    const verifiedCheckpoint = Boolean(row && row.hidden &&
      readPreview({root, row: {...row, key, path: file.path}, available: true}).action === 'Resume')
    const reason = repeated ? 'Same contents in this selection'
      : duplicate ? 'Already in your library'
      : upgradeLinked ? 'Copy linked game into Tames library'
      : row ? (verifiedCheckpoint ? 'Restore game and saved progress' : 'Re-add removed game')
      : 'Copy into Tames library'
    const destination = managedRomPath(root, file.game)
    return {...file, status: duplicate ? 'duplicate' : 'new', reason, destination,
      existingKey: duplicate ? key : undefined, upgradeLinked,
      restored: Boolean(row && row.hidden && verifiedCheckpoint), visibility: row?.visibility ?? 0}
  })
}

function checkFolder(folder) {
  if (!folder) return
  const stat = fs.lstatSync(folder.path, {bigint: true})
  if (!stat.isDirectory() || stat.dev !== folder.dev || stat.ino !== folder.ino)
    throw Error('The folder changed. Choose it again.')
}

function preview(root, input, folder, rows, {system, copy = true} = {}) {
  const items = Object.freeze(rows.map(row => {
    const clean = stripRom(row)
    if (clean.game) Object.freeze(clean.game)
    return Object.freeze(clean)
  }))
  const counts = {new: 0, duplicate: 0, unsupported: 0, skipped: 0}
  for (const item of items) counts[item.status]++
  const firstDuplicate = items.find(item => item.status === 'duplicate' && item.existingKey)?.existingKey ?? null
  let decision
  function cancel() {
    decision ??= Promise.resolve({status: 'cancelled'})
    return decision
  }
  async function merge() {
    checkFolder(folder)
    // Re-probe only the original paths, even when a folder contains new
    // arrivals. Hashing and ROM copy I/O stay outside catalog.lock.
    const files = items.map(item => stage(item.path, system))
    checkFolder(folder)
    const catalogBefore = peekCatalog(root)
    const precheck = classify(files, catalogBefore, root, copy)
    if (JSON.stringify(precheck.map(stripRom)) !== JSON.stringify(items)) {
      return {status: 'changed', preview: preview(root, input, folder, precheck, {system, copy})}
    }
    const stagedCopies = new Map()
    if (copy) {
      for (const file of precheck) {
        if (file.status !== 'new') continue
        const dest = copyManagedRom(root, file.game, file.rom)
        stagedCopies.set(gameKey(file.game), dest)
      }
    }
    let result
    await updateCatalog(root, catalog => {
      const latest = classify(files, catalog, root, copy)
      if (JSON.stringify(latest.map(stripRom)) !== JSON.stringify(items)) {
        result = {status: 'changed', preview: preview(root, input, folder, latest, {system, copy})}
        return false
      }
      const additions = latest.filter(item => item.status === 'new')
      const selected = additions.length ? gameKey(additions[0].game) : null
      const restored = additions.some(item => item.restored)
      const upgraded = additions.some(item => item.upgradeLinked)
      result = {status: 'added', count: additions.length, selected, restored, upgraded, duplicate: firstDuplicate}
      if (!selected) return false
      const known = new Map(catalog.entries.map(row => [gameKey(row.game), row]))
      for (const {game, path, title} of additions) {
        const key = gameKey(game)
        const targetPath = copy ? stagedCopies.get(key) : path
        const row = known.get(key)
        if (row) {
          Object.assign(row, {hidden: false, path: targetPath, visibility: catalog.revision + 1})
          if (!row.title && title) row.title = title
        } else {
          const entry = libraryEntry(game, targetPath, catalog.revision + 1)
          if (title) entry.title = title
          catalog.entries.push(entry)
        }
      }
      catalog.views.library = {selected, scroll: 0}
    })
    return result
  }
  return Object.freeze({input, items, counts: Object.freeze(counts), duplicate: firstDuplicate, cancel,
    confirm() { return decision ??= merge() }})
}

export async function previewAdd(input, {root = home, cwd, system, copy = true} = {}) {
  return previewSelection(pastedPath(input, cwd), input, root, {system, copy})
}

// A directory entry is already an exact path. Never reinterpret its
// quotes, spaces or backslashes as a second paste.
export function previewSelection(path, input = path, root = home, {system, copy = true} = {}) {
  if (!isAbsolute(path)) throw Error('Choose a file or folder.')
  const stat = fs.lstatSync(path, {bigint: true, throwIfNoEntry: false})
  if (!stat) throw Object.assign(Error('File or folder not found. Edit the path and retry.'), {input})
  const folder = stat.isDirectory() ? {path, dev: stat.dev, ino: stat.ino} : null
  const paths = folder ? fs.readdirSync(path).sort().map(name => join(path, name)) : [path]
  checkFolder(folder)
  const files = paths.map(item => stage(item, system))
  const catalog = peekCatalog(root)
  return preview(root, input, folder, classify(files, catalog, root, copy), {system, copy})
}
