import fs from 'node:fs'
import {homedir} from 'node:os'
import {extname, isAbsolute, join, resolve} from 'node:path'
import {systems} from '../host/profile.mjs'
import {home} from '../session.mjs'
import {gameKey, libraryEntry, peekCatalog, updateCatalog} from './catalog.mjs'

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
    if (path.startsWith('~/')) path = join(homedir(), path.slice(2))
  }
  if (!path) throw Error('Enter a file or folder path.')
  return resolve(cwd, path)
}

function stage(path) {
  try {
    const stat = fs.lstatSync(path, {bigint: true})
    if (stat.isSymbolicLink()) return {path, status: 'skipped', reason: 'Link'}
    if (!stat.isFile())
      return {path, status: 'skipped', reason: stat.isDirectory() ? 'Nested folder' : 'Not a regular file'}
    const profile = systems.find(system => system.extension === extname(path).toLowerCase())
    if (!profile) return {path, status: 'unsupported', reason: 'Unsupported file type'}
    const {identity} = profile.probe(path, {noFollow: true})
    const after = fs.lstatSync(path, {bigint: true})
    if (stat.dev !== after.dev || stat.ino !== after.ino || stat.ctimeNs !== after.ctimeNs)
      throw Error('File changed')
    return {path, game: identity}
  } catch {
    return {path, status: 'skipped', reason: 'Missing, unreadable or invalid game'}
  }
}

function classify(files, catalog) {
  const known = new Map(catalog.entries.map(row => [gameKey(row.game), row]))
  const seen = new Set()
  return files.map(file => {
    if (!file.game) return file
    const key = gameKey(file.game)
    const row = known.get(key)
    const repeated = seen.has(key)
    seen.add(key)
    const duplicate = repeated || (row && !row.hidden)
    const reason = repeated ? 'Same contents in this selection' : duplicate ? 'Already in Library' :
      row ? 'Restore hidden game' : 'Add to Library'
    return {...file, status: duplicate ? 'duplicate' : 'new', reason, visibility: row?.visibility ?? 0}
  })
}

function checkFolder(folder) {
  if (!folder) return
  const stat = fs.lstatSync(folder.path, {bigint: true})
  if (!stat.isDirectory() || stat.dev !== folder.dev || stat.ino !== folder.ino)
    throw Error('The folder changed. Choose it again.')
}

function preview(root, input, folder, rows) {
  const items = Object.freeze(rows.map(row => {
    if (row.game) Object.freeze(row.game)
    return Object.freeze(row)
  }))
  const counts = {new: 0, duplicate: 0, unsupported: 0, skipped: 0}
  for (const item of items) counts[item.status]++
  let decision
  function cancel() {
    decision ??= Promise.resolve({status: 'cancelled'})
    return decision
  }
  async function merge() {
    checkFolder(folder)
    // Re-probe only the original paths, even when a folder contains new
    // arrivals. Hashing and all other game I/O stay outside catalog.lock.
    const files = items.map(item => stage(item.path))
    checkFolder(folder)
    let result
    await updateCatalog(root, catalog => {
      const latest = classify(files, catalog)
      if (JSON.stringify(latest) !== JSON.stringify(items)) {
        result = {status: 'changed', preview: preview(root, input, folder, latest)}
        return false
      }
      const additions = latest.filter(item => item.status === 'new')
      const selected = additions.length ? gameKey(additions[0].game) : null
      result = {status: 'added', count: additions.length, selected}
      if (!selected) return false
      const known = new Map(catalog.entries.map(row => [gameKey(row.game), row]))
      for (const {game, path} of additions) {
        const row = known.get(gameKey(game))
        if (row) Object.assign(row, {hidden: false, path, visibility: catalog.revision + 1})
        else catalog.entries.push(libraryEntry(game, path, catalog.revision + 1))
      }
      catalog.views.library = {selected, scroll: 0}
    })
    return result
  }
  return Object.freeze({input, items, counts: Object.freeze(counts), cancel,
    confirm() { return decision ??= merge() }})
}

export async function previewAdd(input, {root = home, cwd} = {}) {
  return previewSelection(pastedPath(input,cwd),input,root)
}

// A directory entry is already an exact path. Never reinterpret its
// quotes, spaces or backslashes as a second paste.
export function previewSelection(path,input=path,root=home) {
  if (!isAbsolute(path)) throw Error('Choose a file or folder.')
  const stat = fs.lstatSync(path, {bigint: true, throwIfNoEntry: false})
  if (!stat) throw Object.assign(Error('File or folder not found. Edit the path and retry.'), {input})
  const folder = stat.isDirectory() ? {path, dev: stat.dev, ino: stat.ino} : null
  const paths = folder ? fs.readdirSync(path).sort().map(name => join(path, name)) : [path]
  checkFolder(folder)
  const files = paths.map(stage)
  const catalog = peekCatalog(root)
  return preview(root, input, folder, classify(files, catalog))
}
