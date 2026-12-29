import {realpathSync} from 'node:fs'
import {basename, dirname, join} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import {previewImports} from './reconcile.mjs'
import {cancelSelection, chooseSelection, confirmSelection, inspectSelection, readArchive, takeArchive} from '../data/library/selection.mjs'
import {managedRomPath} from '../data/library/managed.mjs'
import {home} from '../data/root.mjs'
import {chooseMember, reviewSelections} from '../ui/screens/import.mjs'

function guidance(error) {
  if (['EAMBIGUOUS','EUNSUPPORTED','EZIP','ESTALE','EIDENTITY'].includes(error.code)) return error.message
  if (error.code === 'ENOENT') return 'Path not found.'
  if (error.code === 'ELOOP') return 'Choose the original file instead of a link.'
  return 'Choose a readable game with a valid header and size.'
}

function previewProblem(error) {
  if (error?.code === 'ECATALOG') return 'Cannot read the library. Repair the library before adding games.'
  if (error?.code === 'EBUSY') return 'The library is busy in another terminal. Try again in a moment.'
  return 'Could not prepare this import. Check your library folder and try again.'
}

function hasAmbiguousSystem(choices) {
  const seen = new Set()
  for (const {index} of choices) {
    if (seen.has(index)) return true
    seen.add(index)
  }
  return false
}

function pick(token, {accept, reject, back, skip, changed, signal}) {
  return chooseMember({
    file:basename(token.path), choices:token.choices, changed, signal,
    async choose(index, active, system) {
      let choice
      try { choice = await chooseSelection(token, index, {signal:active, system}) }
      catch (error) { return reject(guidance(error), active) }
      return accept(choice, active)
    },
    cancel() { cancelSelection(token); return back() },
    skip:skip && (active => { cancelSelection(token); return skip(active) })
  })
}

export async function previewFiles({root = home, path, directory, system, input, restore, entries, folder, signal, registry, changed, remember, display = path => path,
  preview:createPreview = previewImports}) {
  const rows = []
  const files = folder ? (entries ?? []).filter(item => !item.directory).map(item => join(path, item.name)) : [path]
  function release() {
    for (const row of rows) if (row.token) cancelSelection(row.token)
  }
  function back(warning) {
    release()
    return {kind:'edit', system, cwd:directory, value:input, ...(restore && {restore}), ...(warning && {warning})}
  }
  async function next(signal) {
    try {
      while (rows.length < files.length) {
        signal?.throwIfAborted()
        const file = files[rows.length]
        const label = basename(file)
        let token
        try { token = await inspectSelection(file, {system, registry, interactive:true, signal}) }
        catch (error) {
          signal?.throwIfAborted()
          rows.push({label,
            ...(error?.code && {code:error.code}), reason:guidance(error)})
        }
        if (token?.kind === 'choose') {
          return pick(token, {back, changed,
            accept(selected, active) { rows.push({label, token:selected}); return next(active) },
            reject(reason, active) { rows.push({label, reason}); return next(active) },
            skip:folder && (active => { rows.push({label, reason:'Skipped by choice.'}); return next(active) })
          })
        }
        if (token) rows.push({label, token})
        if (folder) await setImmediate()
      }
      signal?.throwIfAborted()
    } catch (error) {
      release()
      throw error
    }
    let preview
    try { preview = createPreview(root, rows, {registry}) }
    catch (error) { return back(previewProblem(error)) }
    const source = folder ? path : dirname(path)
    return reviewSelections({preview,folder,directory:display(source),system,back,changed,
      onAdded:() => remember?.(source)})
  }
  return next(signal)
}

export async function directSelection(path, {root, registry, interactive, signal, changed, archive}) {
  const back = () => ({kind:'quit'})
  const review = row => reviewSelections({rows:[row], directory:basename(path), direct:true, back() {
    if (row.token) cancelSelection(row.token)
    return back()
  }})
  async function openArchive(source) {
    const {game,rom} = await readArchive(source,{registry,signal})
    return {identity:game,rom,archive:source,location:managedRomPath(root,game,{registry})}
  }
  try {
    if (archive) {
      if (archive.path !== path) throw Error('Changed archive.')
      return await openArchive(archive)
    }
    // Resolve the parent through directory links before a worker normalizes
    // the stored path. Leave the final component for the no-follow open.
    if (path.split('/').includes('..')) path = join(realpathSync.native(dirname(path)), basename(path))
    const token = await inspectSelection(path, {registry, interactive, signal})
    if (token.kind === 'choose') {
      // Ambiguous direct launches require T214's system-carrying launch record.
      if (!token.archive || hasAmbiguousSystem(token.choices)) {
        cancelSelection(token)
        return {screen:'open', error:true,
          message:'Multiple consoles match this game. Add it from a console library instead.'}
      }
      return pick(token, {back, signal, changed,
        accept:selected => ({kind:'archive',archive:takeArchive(selected)}),
        reject:reason => review({label:basename(path), reason})})
    }
    if (token.archive) return await openArchive(takeArchive(token))
    const {game, rom} = await confirmSelection(token, {signal})
    return {identity:game, rom, location:token.path}
  } catch (error) {
    return {screen:'open', error:true, message:guidance(error)}
  }
}
