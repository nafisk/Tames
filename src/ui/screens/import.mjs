import {menu} from '../menu.mjs'

export function reviewAdd(preview, system = 'gba', changed = false) {
  const {counts} = preview
  const summary = counts.new + ' new · ' + counts.duplicate + ' duplicate · ' +
    counts.unsupported + ' unsupported · ' + counts.skipped + ' skipped'
  const items = [{id:'edit', label:'Edit path'}]
  if (counts.new) items.push({id:'confirm', label:counts.new === 1 ? 'Add 1 game' : 'Add ' + counts.new + ' games'})
  for (const item of preview.items) items.push({id:'file', label:item.path.split('/').at(-1),
    action:item.status, reason:item.reason})
  let outcome
  async function edit() {
    await preview.cancel()
    return {kind:'edit', system, value:preview.input}
  }
  async function commit() {
    try {
      const result = await preview.confirm()
      if (result.status === 'changed') return reviewAdd(result.preview, system, true)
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

export function chooseMember({file, choices, choose, skip, cancel, changed, signal}) {
  const items = choices.map(({index, name}) => ({id:'member', label:name, index}))
  if (skip) items.push({id:'skip', label:'Skip this archive'})
  const controller = new AbortController()
  const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  let busy = false
  const page = menu('import', {
    title:'Choose a game', subtitle:file, items,
    footer:[{key:'↑ ↓',label:'Move'}, {key:'Enter',label:'Select'}, {key:'Esc',label:'Cancel'}]
  }, {
    decorate(item) {
      if (busy) return {description:'Checking games…'}
      if (item.id === 'member') return {description:'File ' + (item.index + 1) + ' · ' +
        Array.from(item.label).slice(-32).join('')}
    },
    select(item) {
      busy = true
      const work = item.id === 'skip' ? skip(active) : choose(item.index, active)
      if (!changed) return work
      // Leave the input queue available for Esc during the remaining scan.
      Promise.resolve(work).then(next => {
        if (!active.aborted) changed(page,next)
      }, () => {
        if (!active.aborted) changed(page,cancel())
      })
      return {kind:'paint'}
    }
  })
  const handle = page.handle
  page.close = () => controller.abort()
  page.handle = command => {
    if (command?.type === 'cancel') { page.close(); return cancel() }
    if (!busy && !active.aborted) return handle(command)
  }
  return page
}

export function reviewSelections({rows, folder, directory, back, direct = false}) {
  const items = rows.map(row => ({id:'file', label:row.label, action:row.token ? 'Ready' : 'Skipped',
    reason:row.reason ?? row.token?.name}))
  const warning = direct ? rows[0]?.reason : undefined
  const page = menu('import', {
    warning,
    title:folder ? 'Preview folder' : 'Preview game',
    subtitle:folder ? rows.length + ' matching files · This folder only' : directory,
    items:[{id:'edit',label:direct ? 'Close' : 'Back to files'}, ...items],
    footer:[{key:'↑ ↓',label:'Review'}, {key:'Esc',label:direct ? 'Close' : 'Back'}]
  }, {select:item => item.id === 'edit' ? back() : undefined,
    decorate:item => ({description:item.reason ?? (rows.length ? items[0].reason : 'No matching files.')})})
  const handle = page.handle
  page.handle = command => command?.type === 'cancel' ? back() : handle(command)
  if (warning) page.error = true
  return page
}
