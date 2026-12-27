import {realpathSync} from 'node:fs'
import {basename, dirname, join} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import {cancelSelection, chooseSelection, confirmSelection, inspectSelection} from '../data/library/selection.mjs'
import {chooseMember, reviewSelections} from '../ui/screens/import.mjs'

function guidance(error) {
  if (['EAMBIGUOUS','EUNSUPPORTED','EZIP','ESTALE'].includes(error.code)) return error.message
  if (error.code === 'ENOENT') return 'Path not found.'
  if (error.code === 'ELOOP') return 'Choose the original file instead of a link.'
  return 'Choose a readable game with a valid header and size.'
}

function pick(token, {accept, reject, back, skip, changed, signal}) {
  return chooseMember({
    file:basename(token.path), choices:token.choices, changed, signal,
    async choose(index, active) {
      let choice
      try { choice = await chooseSelection(token, index, {signal:active}) }
      catch (error) { return reject(guidance(error), active) }
      return accept(choice, active)
    },
    cancel() { cancelSelection(token); return back() },
    skip:skip && (active => { cancelSelection(token); return skip(active) })
  })
}

export async function previewFiles({path, directory, system, input, entries, folder, signal, registry, changed}) {
  const rows = []
  const files = folder ? entries.filter(item => !item.directory).map(item => join(path, item.name)) : [path]
  function back() {
    for (const row of rows) if (row.token) cancelSelection(row.token)
    return {kind:'edit', system, cwd:directory, value:input}
  }
  async function next(signal) {
    while (rows.length < files.length) {
      signal?.throwIfAborted()
      const file = files[rows.length]
      const label = basename(file)
      let token
      try { token = await inspectSelection(file, {system, registry, interactive:true, signal}) }
      catch (error) {
        signal?.throwIfAborted()
        rows.push({label, reason:guidance(error)})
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
    return reviewSelections({rows, folder, directory, back})
  }
  return next(signal)
}

// Keep a selected ZIP out of the runner until its managed copy has a
// publication owner. A plain game can be opened in place.
export async function directSelection(path, {registry, interactive, signal, changed}) {
  const back = () => ({kind:'quit'})
  const review = row => reviewSelections({rows:[row], directory:basename(path), direct:true, back() {
    if (row.token) cancelSelection(row.token)
    return back()
  }})
  const accept = token => review({label:token.name, token})
  try {
    // Resolve the parent through directory links before a worker normalizes
    // the stored path. Leave the final component for the no-follow open.
    if (path.split('/').includes('..')) path = join(realpathSync.native(dirname(path)), basename(path))
    const token = await inspectSelection(path, {registry, interactive, signal})
    if (token.kind === 'choose') return pick(token, {accept, back, signal, changed,
      reject:reason => review({label:basename(path), reason})})
    if (token.archive) return accept(token)
    const {game, rom} = await confirmSelection(token, {signal})
    return {identity:game, rom, location:token.path}
  } catch (error) {
    return {screen:'open', error:true, message:guidance(error)}
  }
}
