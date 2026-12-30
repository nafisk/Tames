import fs from 'node:fs'
import {homedir} from 'node:os'
import {extname, isAbsolute, join, resolve} from 'node:path'
import {lockGuard} from '../lock.mjs'
import {profileForExtension, v2Registry} from '../../systems/registry.mjs'
import {home} from '../root.mjs'
import {additionTime, gameKey, libraryEntry, peekCatalog, peekCatalogV2, previewCatalogV2, updateCatalog} from './catalog.mjs'
import {libraryEntryV2, nextOrdinal} from './catalog-records.mjs'
import {copyManagedRom, displayNameForPath, isManagedCopy, managedRomPath, readManagedCopy, stageManagedImport} from './managed.mjs'
import {cancelSelection, confirmSelection, inspectSelection} from './selection.mjs'
import {probePath, sourceGuard} from './source.mjs'
import {importFileInfo} from './import-intent.mjs'
import {parseWindowsPath} from './paths.mjs'

// A dropped path is text. Only strip a matching outer quote pair or
// Finder's backslash escapes. Never evaluate variables or substitutions.
export function pastedPath(input, cwd, platform = process.platform) {
  if (platform === 'win32') {
    const parsed = parseWindowsPath(input)
    if (parsed.kind === 'error') throw Error(parsed.message)
    return parsed.path
  }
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
  return resolve(cwd === undefined ? process.cwd() : cwd, path)
}

function stage(path, expectedSystem) {
  try {
    const stat = fs.lstatSync(path, {bigint: true})
    if (stat.isSymbolicLink()) return {path, status: 'skipped', reason: 'Link'}
    if (!stat.isFile())
      return {path, status: 'skipped', reason: stat.isDirectory() ? 'Nested folder' : 'Not a regular file'}
    const profile = profileForExtension(extname(path))
    if (!profile) return {path, status: 'unsupported', reason: 'Unsupported file type'}
    if (expectedSystem && profile.id !== expectedSystem)
      return {path, status: 'unsupported', reason: 'Different console (' + profile.name + ')'}
    const {identity, rom} = profile.probe(probePath(path), {noFollow: true})
    const after = fs.lstatSync(path, {bigint: true})
    if (stat.dev !== after.dev || stat.ino !== after.ino || stat.ctimeNs !== after.ctimeNs)
      throw Error('File changed')
    const title = displayNameForPath(path) || identity.digest.slice(0, 8)
    return {path, game: identity, title, bytes: rom.length, consoleName: profile.name, rom}
  } catch {
    return {path, status: 'skipped', reason: 'Missing, unreadable or invalid game'}
  }
}

function archiveFile({path, game, name, bytes, consoleName, rom}) {
  const title = displayNameForPath(name) || game.digest.slice(0,8)
  return {path, game, title, bytes, consoleName, rom}
}

function stripRom(item) {
  if (!item || !Object.hasOwn(item, 'rom')) return item
  const {rom, ...rest} = item
  void rom
  return rest
}

function classify(files, catalog, root, {copy, readPreview}) {
  const known = new Map(catalog.entries.map(row => [gameKey(row.game), row]))
  const seen = new Set()
  return files.map(file => {
    if (!file.game) return file
    const key = gameKey(file.game)
    const row = known.get(key)
    const repeated = seen.has(key)
    seen.add(key)
    // An older external linked entry can be upgraded into a managed Tames copy.
    const upgradeLinked = Boolean(copy && !repeated && row && !row.hidden && !isManagedCopy(root, file.game, row.path))
    const duplicate = repeated || (row && !row.hidden && !upgradeLinked)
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

function preview(root, input, folder, rows, options) {
  const {system, copy} = options
  const items = Object.freeze(rows.map(row => {
    const clean = stripRom(row)
    if (clean.game) Object.freeze(clean.game)
    return Object.freeze(clean)
  }))
  const counts = {new: 0, duplicate: 0, unsupported: 0, skipped: 0}
  for (const item of items) counts[item.status]++
  const checkSource = !folder && items[0]?.game ? sourceGuard(items[0].path) : undefined
  const firstDuplicate = items.find(item => item.status === 'duplicate' && item.existingKey)?.existingKey ?? null
  let decision
  function cancel() {
    if (!decision && options.archive) cancelSelection(options.archive)
    decision ??= Promise.resolve({status: 'cancelled'})
    return decision
  }
  function changed(latest) {
    // An archive token is consumed by confirmation. Require a fresh check.
    if (options.archive) throw Object.assign(Error('Selection changed.'),{code:'ESTALE'})
    return {status: 'changed', preview: preview(root, input, folder, latest, options)}
  }
  async function merge() {
    checkFolder(folder)
    // Re-probe only the original paths, even when a folder contains new
    // arrivals. Hashing and ROM copy I/O stay outside catalog.lock.
    const files = options.archive
      ? [archiveFile(await confirmSelection(options.archive))]
      : items.map(item => stage(item.path, system))
    checkFolder(folder)
    const catalogBefore = peekCatalog(root)
    const precheck = classify(files, catalogBefore, root, options)
    if (JSON.stringify(precheck.map(stripRom)) !== JSON.stringify(items)) {
      return changed(precheck)
    }
    checkSource?.()
    const stagedCopies = new Map()
    let checkCopy
    if (copy) {
      for (const file of precheck) {
        if (file.status !== 'new') continue
        const dest = copyManagedRom(root, file.game, file.rom)
        stagedCopies.set(gameKey(file.game), dest)
        if (!folder) checkCopy = sourceGuard(dest)
      }
    }
    let result
    await updateCatalog(root, catalog => {
      const latest = classify(files, catalog, root, options)
      if (JSON.stringify(latest.map(stripRom)) !== JSON.stringify(items)) {
        result = changed(latest)
        return false
      }
      checkSource?.()
      checkCopy?.()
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

// A directory entry is already an exact path. Never reinterpret its
// quotes, spaces or backslashes as a second paste.
export async function previewSelection(readPreview, path, input = path, root = home,
  {system, copy = true, single = false, signal} = {}) {
  const options = {system, copy, readPreview}
  if (!isAbsolute(path)) throw Error('Choose a file or folder.')
  const stat = fs.lstatSync(path, {bigint: true, throwIfNoEntry: false})
  if (!stat) throw Object.assign(Error('File or folder not found. Edit the path and retry.'), {input})
  const folder = stat.isDirectory() ? {path, dev: stat.dev, ino: stat.ino} : null
  if (single && folder) throw Error('Choose a single game file.')
  let files
  if (copy && stat.isFile() && extname(path).toLowerCase() === '.zip') {
    options.archive = await inspectSelection(path,{system,signal})
    signal?.throwIfAborted()
    files = [archiveFile(options.archive)]
  } else {
    const paths = folder ? fs.readdirSync(path).sort().map(name => join(path, name)) : [path]
    checkFolder(folder)
    files = paths.map(item => stage(item, system))
  }
  const catalog = peekCatalog(root)
  return preview(root, input, folder, classify(files, catalog, root, options), options)
}

const copyExists = path => process.platform === 'win32' ? !!importFileInfo(path) : fs.existsSync(path)

function describeImport(root, row, known, seen, registry) {
  const {token} = row
  if (!token) return {...row, status:row.code === 'EUNSUPPORTED' ? 'unsupported' : 'skipped'}
  const {system} = token.game
  if (!registry.candidates(extname(token.name)).some(profile => profile.id === system))
    return {...row,status:'unsupported',reason:'This console or file type is unavailable.'}
  const key = gameKey(token.game)
  const prior = known.get(key)
  const title = displayNameForPath(token.name) || token.game.digest.slice(0, 8)
  const repeated = seen.has(key)
  seen.add(key)
  const duplicate = repeated || (prior && !prior.hidden &&
    prior.path === managedRomPath(root,token.game,{registry}) && copyExists(prior.path))
  const reason = repeated ? 'Same game in this selection.'
    : duplicate ? 'Already in your library.'
    : prior?.hidden ? 'Re-add removed game.'
    : prior ? 'Copy linked game into Tames.'
    : token.archive ? token.name : 'Copy into Tames.'
  return {...row,key,title,reason,status:duplicate ? 'duplicate' : 'new',repeated}
}

// Only the first committed addition changes the selection. Keep the original
// play order, target and date when upgrading a live link to a private copy.
export function addImportedGame(catalog, fields, title, select, now = Date.now()) {
  const {game, path} = fields
  const key = gameKey(game)
  let entry = catalog.entries.find(row => gameKey(row.game) === key)
  const addedAt = additionTime(entry,now)
  if (!entry) {
    entry = libraryEntryV2(game,path,catalog.revision + 1,{ordinal:nextOrdinal(catalog)})
    catalog.entries.push(entry)
  }
  if (entry.hidden) entry.visibility = catalog.revision + 1
  Object.assign(entry, fields, {hidden:false, addedAt, title:entry.title ?? title})
  if (select) {
    const sort = catalog.views[game.system]?.sort ?? 'last-played'
    catalog.views[game.system] = {sort, selectedKey:key, scroll:0}
  }
  return entry
}

function importProblem(code) {
  if (code === 'EBUSY') return 'Game or library busy. Try again.'
  if (code === 'ESTALE' || code === 'ENOENT') return 'Selection changed. Choose it again.'
  if (code === 'ECATALOG' || code === 'ERECOVERY') return 'Check library recovery before retrying.'
  return 'Could not verify the copy. Check the files before retrying.'
}

// A duplicate never claims the game or retires a surviving intent.
function duplicateImport(lease,file,item,checkSource) {
  const {dir,registry} = lease
  const path = managedRomPath(dir,file.game,{registry})
  if (item.status !== 'duplicate' && !copyExists(path)) return false
  const guard = lockGuard(lease,'catalog',true)
  try {
    const row = peekCatalogV2(dir,{registry}).entries.find(row => gameKey(row.game) === item.key)
    if (row && !row.hidden && row.path === path) {
      if (!readManagedCopy(dir,row,registry).equals(file.rom))
        throw Object.assign(Error('Game changed.'),{code:'EIDENTITY'})
      guard.assertHeld()
      checkSource()
      return true
    }
    if (item.status === 'duplicate') throw Object.assign(Error('Selection changed.'),{code:'ESTALE'})
    return false
  } finally { guard.close() }
}

// Keep descriptions only. The app supplies the writer after confirmation.
export function previewImports(root, rows, withWriter, verifiedProgress, {registry = v2Registry} = {}) {
  const known = new Map(previewCatalogV2(root,{registry}).entries.map(row => [gameKey(row.game),row]))
  const seen = new Set()
  const counts = {new:0,duplicate:0,unsupported:0,skipped:0}
  const items = rows.map(row => {
    const item = describeImport(root,row,known,seen,registry)
    counts[item.status]++
    if (item.token && (item.repeated || item.status === 'unsupported')) cancelSelection(item.token)
    return Object.freeze(item)
  })
  const controller = new AbortController()
  let decision
  async function commit(signal) {
    let selected = null, count = 0, restored = false, duplicate = false
    const failures = []
    for (const item of items) {
      if (!item.key || item.repeated) continue
      const {token, key, title, label} = item
      if (signal.aborted) {
        cancelSelection(token)
        if (count) failures.push({label,reason:'Cancelled.'})
        continue
      }
      try {
        // Reject a stale raw file or ZIP member before even preparing a new home.
        const checkSource = sourceGuard(token.path)
        const file = await confirmSelection(token,{signal})
        const added = await withWriter(root, async lease => {
          signal.throwIfAborted()
          checkSource()
          if (duplicateImport(lease,file,item,checkSource)) return false
          const lock = lease.claim({games:[token.game]}).sessions.get(key)
          const current = peekCatalogV2(lease.dir,{registry})
          const entry = current.entries.find(row => gameKey(row.game) === key)
          const prior = known.get(key)
          if (entry?.visibility !== prior?.visibility || entry?.path !== prior?.path ||
              entry?.importId !== prior?.importId || entry?.hidden !== prior?.hidden)
            throw Object.assign(Error('Selection changed.'),{code:'ESTALE'})
          const staged = stageManagedImport(lease,lock,file,{expectedRevision:current.revision,signal,checkSource})
          const committed = staged.publish((catalog, fields) => {
            addImportedGame(catalog,fields,title,!selected)
          })
          if (prior?.hidden && !selected && verifiedProgress) {
            const row = committed.entries.find(entry => gameKey(entry.game) === key)
            // Verification cannot turn an already committed addition into a failure.
            try { restored = verifiedProgress(lease.dir,row,undefined,registry) }
            catch { restored = false }
          }
          return true
        },{registry,system:token.game.system})
        if (!added) { duplicate = true; continue }
        selected ??= key
        count++
      } catch (error) {
        cancelSelection(token)
        if (!signal.aborted || count) failures.push({label,reason:importProblem(error.code)})
      }
    }
    const status = count ? 'added' : failures.length ? 'failed'
      : !signal.aborted && duplicate ? 'duplicate' : 'cancelled'
    return {status,count,selected,failures,...(count === 1 && restored && {restored:true})}
  }
  function confirm({signal} = {}) {
    const active = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    return decision ??= commit(active)
  }
  return Object.freeze({items:Object.freeze(items),counts:Object.freeze(counts),confirm,
    cancel() { controller.abort(); return confirm() }})
}
