import {basename} from 'node:path'
import {previewSelection} from '../../data/library/import.mjs'
import {menu} from '../menu.mjs'

export function reviewAdd(path, input, root, {system} = {}) {
  return review(previewSelection(path, input, root, {system, copy:true}), false, system)
}

function review(preview, changed = false, system = 'gba') {
  const {counts} = preview
  const summary = counts.new + ' new · ' + counts.duplicate + ' duplicate · ' +
    counts.unsupported + ' unsupported · ' + counts.skipped + ' skipped'
  const items = [{id:'edit', label:'Edit path'}]
  if (counts.new) items.push({id:'confirm', label:counts.new === 1 ? 'Add 1 game' : 'Add ' + counts.new + ' games'})
  for (const item of preview.items) items.push({id:'file', label:basename(item.path),
    action:item.status, reason:item.reason})
  let outcome
  async function edit() {
    await preview.cancel()
    return {kind:'edit', system, value:preview.input}
  }
  async function commit() {
    try {
      const result = await preview.confirm()
      if (result.status === 'changed') return review(result.preview, true, system)
      if (result.status === 'added') return {
        kind:'library',
        system,
        added:result.count,
        selected:result.selected ?? result.duplicate,
        notice: result.count ? (result.restored ? 'Added · Save restored' : 'Game added')
          : result.duplicate ? 'Already in your library' : undefined
      }
      return edit()
    } catch {
      return {kind:'edit', system, value:preview.input, warning:'Could not copy these games. Check the path and permissions.'}
    }
  }
  const page = menu('import', {
    title: 'Add games',
    items,
    requireDescription: true,
    warning: changed ? 'The selection changed. Review the new list before adding.' : undefined,
    footer: [{key:'↑ ↓', label:'Review'}, {key:'Enter', label:'Choose'}, {key:'Esc', label:'Cancel'}],
    hint: '↑ ↓ Review    Enter Choose    Esc Cancel'
  }, {
    decorate: item => ({
      description: item.reason ? summary + ' · ' + item.reason : summary,
      subtitle: 'Tames copies selected games. Your originals stay where they are.'
    }),
    select: item => {
      if (item.id === 'file') return
      return outcome ??= item.id === 'confirm' ? commit() : edit()
    }
  })
  const handle = page.handle
  page.handle = command => command?.type === 'cancel' ? outcome ??= edit() : handle(command)
  return Object.assign(page, {counts, changed})
}
