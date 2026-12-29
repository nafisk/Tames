import {menuAction} from '../controls/bindings.mjs'
import {menu} from '../menu.mjs'
import {homeArt} from '../home-art.mjs'

export function cartridgeArt(system) {
  const id = 'cart' + system.toUpperCase()
  if (Object.hasOwn(homeArt,id)) return id
  if (Object.hasOwn(homeArt,system)) return system
}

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
    footer: [menuAction('move','Review'), menuAction('select','Choose'), menuAction('back','Cancel')],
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
  const archive = choices.some(({index}) => Number.isInteger(index))
  const items = choices.map(({index, name, system, consoleName}) => {
    const label = consoleName ?? system
    return {
      id:'member', label:name, index, system,
      ...(label && {action:label, consoleName:label})
    }
  })
  if (skip) items.push({id:'skip', label:archive ? 'Skip this archive' : 'Skip this file'})
  const controller = new AbortController()
  const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  let busy = false
  const page = menu('import', {
    title:archive ? 'Choose a game' : 'Choose a console', subtitle:file, items,
    footer:[menuAction('move','Move'), menuAction('select','Select'), menuAction('back','Cancel')]
  }, {
    decorate(item) {
      if (busy) return {description:'Checking games…',footer:[menuAction('back','Cancel')]}
      if (item.id === 'member') {
        const parts = []
        if (Number.isInteger(item.index)) parts.push('File ' + (item.index + 1))
        if (item.consoleName) parts.push(item.consoleName)
        parts.push(Array.from(item.label).slice(-32).join(''))
        return {description:parts.join(' · ')}
      }
    },
    select(item) {
      busy = true
      const work = item.id === 'skip' ? skip(active) : choose(item.index, active, item.system)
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

const statusLabels = {new:'Ready', duplicate:'Duplicate', skipped:'Skipped', unsupported:'Unsupported'}

function shortMember(name) {
  const chars = Array.from(name)
  return chars.length > 48 ? '…' + chars.slice(-48).join('') : name
}

function itemReason(item) {
  const member = item.token?.archive && item.token.name ? shortMember(item.token.name) : undefined
  if (member && item.reason && !item.reason.includes(item.token.name)) return member + ' · ' + item.reason
  return item.reason ?? member
}

function importOutcome({count,selected,failures,restored},system,back) {
  const notice = count === 1 ? (restored ? 'Added · Save restored' : 'Game added') : count + ' games added'
  const leave = () => count ? {kind:'library',system,added:count,selected,notice} : back()
  if (!failures.length) return leave()
  if (failures.length === 1) {
    const [{label,reason}] = failures
    const detail = label + ' · ' + reason
    return count ? {...leave(),notice:notice + ' · ' + detail} : back(detail)
  }
  // Give every unsuccessful file a readable reason, even on narrow screens.
  const page = menu('import', {
    title:count + ' added · ' + failures.length + ' skipped',
    items:[{id:'done',label:count ? 'View library' : 'Back to files'},
      ...failures.map(({label,reason}) => ({id:'file',label,reason}))],
    footer:[menuAction('move','Review'),menuAction('select','Choose'),menuAction('back','Done')]
  }, {select:item => item.id === 'done' ? leave() : undefined,
    decorate:item => ({description:item.reason ?? failures[0].reason})})
  const handle = page.handle
  page.handle = command => command?.type === 'cancel' ? leave() : handle(command)
  return page
}

function confirmGame(item, directory, system) {
  const {token, reason} = item
  const chosen = token?.game?.system ?? system
  const consoleName = item.consoleName ?? token?.consoleName ?? chosen.toUpperCase()
  const folder = directory?.split('/').filter(Boolean).at(-1) ?? (directory ? '/' : undefined)
  const member = token?.archive ? token.name : undefined
  const detail = reason === member || reason === 'Copy into Tames.' || reason === 'Copy into Tames library'
    ? undefined : reason
  const label = 'Add game'
  return {
    mode:'confirm-game',
    subtitle:[consoleName, folder].filter(Boolean).join(' · '),
    title:item.label ?? token?.path?.split('/').at(-1) ?? token?.name ?? item.title,
    member,
    warning:detail ?? (item.restored ? 'Restore game and saved progress' : undefined),
    description:'Tames keeps a copy. Your original stays in place.',
    aside:{art:cartridgeArt(chosen)},
    items:[{id:'confirm', label}],
    footer:[menuAction('select',label), menuAction('back','Back')]
  }
}

export function reviewSelections({rows, preview, folder, directory, system = 'gba', back, changed, onAdded, direct = false}) {
  const count = (preview?.items ?? rows).length
  const scope = folder ? count + (count === 1 ? ' matching file' : ' matching files') + ' · This folder only' : undefined
  if (!preview) {
    const items = rows.map(row => ({id:'file', libraryTitle:true, label:row.label, action:row.token ? 'Ready' : 'Skipped',
      reason:row.reason ?? row.token?.name}))
    const warning = direct ? rows[0]?.reason : undefined
    const page = menu('import', {
      warning,
      title:folder ? 'Preview folder' : 'Preview game',
      subtitle:directory || scope, kickerRight:scope,
      items:[{id:'edit',label:direct ? 'Close' : 'Back to files'}, ...items],
      footer:[menuAction('move','Review'), menuAction('back',direct ? 'Close' : 'Back')]
    }, {select:item => item.id === 'edit' ? back() : undefined,
      decorate:item => ({description:item.reason ?? (rows.length ? items[0].reason : 'No matching files.')})})
    const handle = page.handle
    page.handle = command => command?.type === 'cancel' ? back() : handle(command)
    if (warning) page.error = true
    return page
  }

  const {counts} = preview
  const duplicate = !folder && preview.items.length === 1 && preview.items[0].status === 'duplicate' && preview.items[0].key
  if (duplicate) {
    const page = menu('import', {
      title:'Already in your library', subtitle:preview.items[0].label,
      items:[{id:'show',label:'Show game'}],
      footer:[menuAction('select','Show game'), menuAction('back','Back')]
    }, {select:() => ({kind:'library',system,selected:duplicate})})
    const handle = page.handle
    page.close = preview.cancel
    page.handle = command => command?.type === 'cancel' ? back() : handle(command)
    return page
  }
  const summary = counts.new + ' new · ' + counts.duplicate + ' duplicate · ' +
    counts.unsupported + ' unsupported · ' + counts.skipped + ' skipped'
  const fileItems = preview.items.map(item => ({
    id:'file', libraryTitle:true,
    label:item.label ?? item.title ?? '',
    action:statusLabels[item.status] ?? 'Skipped',
    reason:itemReason(item)
  }))
  const items = [{id:'edit', label:'Back to files'}, ...fileItems]
  if (counts.new) items.push({id:'confirm', label:counts.new === 1 ? 'Add 1 game' : 'Add ' + counts.new + ' games'})
  const single = !folder && counts.new === 1 && preview.items.length === 1 && preview.items[0].status === 'new'
  const controller = new AbortController()
  let work, closed = false
  function close() {
    if (closed) return
    closed = true
    controller.abort()
    if (!work) preview.cancel()
  }
  async function commit() {
    try {
      const result = await preview.confirm({signal:controller.signal})
      if (result.status === 'added' && result.count > 0) onAdded?.()
      return result.status === 'cancelled' ? back() : importOutcome(result,system,back)
    } catch {
      return back('Could not verify this import. Check the library before retrying.')
    }
  }

  const page = menu('import', single ? confirmGame(preview.items[0], directory, system) : {
    title:folder ? 'Preview folder' : 'Preview game',
    subtitle:directory || scope, kickerRight:scope, pathSubtitle:folder,
    items,
    requireDescription:true,
    footer:[
      menuAction('move','Review'),
      ...(folder && counts.new ? [menuAction('end','Go to Add')] : []),
      menuAction('select','Choose'),
      menuAction('back',counts.new ? 'Cancel' : 'Back')
    ]
  }, {
    decorate(item) {
      if (work) {
        return {
          description:controller.signal.aborted ? 'Cancelling…' : (counts.new === 1 ? 'Adding game…' : 'Adding games…'),
          footer:[menuAction('back','Cancel')]
        }
      }
      if (single) return
      if (item?.id === 'confirm') {
        const copyNote = counts.new === 1
          ? 'Copies this game into Tames. Your original stays where it is.'
          : 'Copies selected games into Tames. Your originals stay where they are.'
        return {description:summary + ' · ' + copyNote}
      }
      const detail = item?.reason ?? (fileItems.length ? fileItems[0].reason : 'No matching files.')
      return {description:detail ? summary + ' · ' + detail : summary}
    },
    select(item) {
      if (item.id === 'edit') { close(); return back() }
      if (item.id !== 'confirm') return
      work = commit()
      if (!changed) return work
      work.then(next => { if (!closed) changed(page, next) })
      return {kind:'paint'}
    }
  })

  const handle = page.handle
  page.close = close
  page.handle = command => {
    if (closed) return
    if (command?.type === 'cancel') {
      if (!work) { close(); return back() }
      controller.abort()
      return changed ? {kind:'paint'} : work
    }
    if (!work) return handle(command)
    if (!changed && command?.key?.name === 'return') return work
  }
  return Object.assign(page, {counts})
}
