import {home} from '../src/data/session.mjs'
import {removeGame} from '../src/data/library/activity.mjs'
import {displayNameForPath} from '../src/data/library/managed.mjs'
import {peekCatalog} from '../src/data/library/catalog.mjs'
import {browse, locate, rememberView} from '../src/data/library/query.mjs'
import {loadPreview, previewTag} from '../src/data/library/preview.mjs'
import {inspectBuild} from '../src/app/probe.mjs'
import {textField} from './field.mjs'
import {menu} from './menu.mjs'
import {picker} from './picker.mjs'
import {reviewAdd} from './import.mjs'

const consoleTitles = {gba:'Game Boy Advance', gbc:'Game Boy Color', gb:'Game Boy'}
const paint = {kind:'paint'}

function formatPlayTime(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return [h, m, s].map(n => String(n).padStart(2, '0')).join(':')
}

export function findGame(row, root) {
  const name = row.label || row.title || (row.path ? displayNameForPath(row.path) : '') || row.id || 'this game'
  return picker('locate', {
    root,
    back: 'library',
    warning: 'Choose the original file for ' + name + '.',
    async onLocate(path) {
      const result = await locate(root, row.game, path)
      if (result.status === 'located') return {kind:'library', selected:row.key}
      if (result.status !== 'mismatch') return {kind:'setup'}
      return menu('mismatch', {
        mode: 'form',
        title: 'Different game',
        description: 'This file does not match. Keep the original save and add a separate game?',
        requireDescription: true,
        items: [{id:'library', label:'Cancel'}, {id:'add', label:'Review addition'}],
        footer: [{key:'Enter', label:'Choose'}, {key:'Esc', label:'Cancel'}]
      }, {
        back: 'library',
        select: item => item.id === 'add' ? reviewAdd(path, '"' + path + '"', root) : {kind:'library'}
      })
    }
  })
}

function confirmRemove(row, root, system, duplicateName) {
  const titleName = duplicateName ? row.label + ' (' + row.id + ')' : row.label
  const consequence = row.managed
    ? 'Only the Tames copy will be removed. Your original file and saved progress stay safe.'
    : 'Remove ' + titleName + ' from your library? Your original file and saved progress stay safe.'
  return Object.assign(menu('remove', {
    mode: 'form',
    title: 'Remove ' + titleName + '?',
    consequence,
    items: [
      {id:'cancel', label:'Cancel'},
      {id:'remove', label: row.managed ? 'Remove copy' : 'Remove from library'}
    ],
    footer: [{key:'Enter', label:'Choose'}, {key:'Esc', label:'Cancel'}],
    hint: 'Enter Choose    Esc Cancel'
  }, {
    back: 'library',
    async select(item) {
      if (item.id !== 'remove') return {kind:'library', system, selected:row.key}
      try {
        await removeGame(root, row.game)
        return {kind:'library', system, notice: row.managed ? 'Copy removed · Saves kept' : 'Removed · Saves kept'}
      } catch (error) {
        const warning = error.code === 'EBUSY'
          ? (error.lock === 'catalog'
              ? 'Library is busy in another terminal. Try again in a moment.'
              : 'This game is open in another terminal. Detach it first.')
          : 'Could not remove this game right now.'
        return {kind:'library', system, selected:row.key, warning}
      }
    }
  }), {owner:'confirm'})
}

export async function library(options = {}) {
  const {root = home, back = 'console', system = 'gba', inspect = inspectBuild, read = loadPreview,
    build, changed = () => {}, flags = {}} = options
  let available = options.available
  if (available === undefined) available = !!options.runner || (await inspect()).status === 'ready'
  let catalog = options.catalog ?? peekCatalog(root)
  const view = 'library'
  let field = options.search ? textField('', 256) : undefined
  let list, index, top, count = 12, warning = options.warning, notice = options.notice
  let preview, token = 0, closed = false, loading
  const current = () => list.rows[index]
  const isAddRow = () => !field && index === list.rows.length
  const totalRows = () => list.rows.length + (field ? 0 : 1)
  const controller = new AbortController()
  let ready

  function request() {
    const row = current(), mine = ++token
    preview = undefined
    ready = (async () => {
      if (!row) return
      if (loading) await loading
      if (closed || mine !== token) return
      const tag = previewTag(root, row, build)
      let result
      try {
        loading = Promise.resolve(read({root, row, available, build, tag}, controller.signal)).catch(() => null)
        result = await loading
      } finally { loading = undefined }
      if (closed || mine !== token) return
      if (tag !== previewTag(root, row, build)) return request()
      preview = result ?? {action:'Recover'}
      changed()
    })()
    return ready
  }

  function reset(key, previous = 0) {
    list = browse(catalog, {view, system, search:field?.value, pageSize:count, previousIndex:previous,
      includeStarters:true, root})
    const match = key ? list.rows.findIndex(row => row.key === key) : -1
    const maxIdx = Math.max(0, totalRows() - 1)
    index = match >= 0 ? match : Math.min(maxIdx, Math.max(0, list.index))
    top = catalog.views[view]?.selected === current()?.key ? catalog.views[view]?.scroll ?? 0 : list.scroll
    request()
  }
  reset(options.selected)

  async function remember() {
    const row = current()
    if (!row || !catalog.entries.some(e => !e.hidden && e.game.system === row.game.system && e.game.digest === row.game.digest)) return
    try { catalog = await rememberView(root, view, row.key, top) }
    catch { warning = 'Selection could not be saved.' }
  }

  async function select() {
    if (isAddRow()) {
      await remember()
      return {kind:'add', system}
    }
    const row = current(), mine = token
    if (!row) return
    await ready
    if (mine !== token || closed || !preview) return
    const {action} = preview
    await remember()
    if (mine !== token || closed) return
    if (action === 'Locate') return findGame(row, root)
    if (action === 'Check setup') return {kind:'setup'}
    if (action === 'Recover') return {kind:'recovery', entry:row}
    return {kind:'play', id:row.game.system + ':' + row.game.digest, flags}
  }

  async function handle(command) {
    if (!command || closed) return
    const row = current()
    if (command.type === 'cancel') {
      if (field) { field = undefined; reset(row?.key); return paint }
      await remember()
      return {kind:back}
    }
    const key = command.key ?? {}
    const name = key.name
    if (field && !['return', 'up', 'down', 'pageup', 'pagedown'].includes(name) && field.handle(command) !== undefined) {
      notice = undefined
      reset(row?.key)
      return paint
    }
    if (command.type !== 'ui' || key.ctrl || key.meta) return
    const last = totalRows() - 1
    const move = {up:index - 1, down:index + 1, pageup:index - count, pagedown:index + count, home:0, end:last}
    if (last >= 0 && Object.hasOwn(move, name)) {
      const next = Math.min(last, Math.max(0, move[name]))
      if (index !== next) {
        index = next
        notice = undefined
        warning = undefined
        request()
      }
      return paint
    }
    if (command.repeated) return
    if (name === 'return') return select()
    if (field) return
    if (name === '/') {
      field = textField('', 256)
      notice = undefined
      reset(row?.key) // Clamp index cleanly when entering search from "+ Add game"
      return paint
    }
    if (name === 'a') { await remember(); return {kind:'add', system} }
    if (!row) return
    if ((name === 'delete' || name === 'r') && !row.builtin) {
      await remember()
      const sameName = list.rows.filter(r => r.label.toLowerCase() === row.label.toLowerCase()).length > 1
      return confirmRemove(row, root, system, sameName)
    }
  }

  function model() {
    const row = current(), frame = preview?.frame
    const addFocused = isAddRow()
    const total = totalRows()
    const radius = Math.max(64, options.pane?.state?.rows ?? options.pane?.rows ?? 0, count)
    const start = Math.max(0, index - radius)
    const sliceEnd = Math.min(list.rows.length, index + radius + 1)
    const items = list.rows.slice(start, sliceEnd).map((entry, i) => {
      const idx = i + start
      const badge = idx === index ? (preview?.action ?? (entry.activity ? 'Resume' : 'Play'))
        : (entry.activity ? 'Resume' : 'Play')
      return {label:entry.label, action:badge}
    })
    if (!field && sliceEnd === list.rows.length) {
      items.push({label:'+ Add game', accent:true})
    }

    let aside
    if (addFocused) {
      aside = {art:'cartGBA', label:'Copy a local .gba file'}
    } else if (row) {
      const origin = row.builtin ? 'Included' : 'Imported'
      const caption = frame
        ? 'Played ' + formatPlayTime(frame.activeMs) + ' · ' + origin
        : preview?.action === 'Recover' ? 'Needs recovery · ' + origin
        : preview?.action === 'Locate' ? 'File missing · ' + origin
        : (row.subtitle ? row.subtitle + ' · ' + origin : 'Ready to play · ' + origin)
      if (frame) aside = {art:'frame', frame, label:caption}
      else if (row.coverArt) aside = {art:row.coverArt, label:caption}
      else aside = {art:'cartGBA', label:caption}
    }

    const n = list.rows.length
    const enterAction = addFocused ? 'Add' : (preview?.action ?? (row?.activity ? 'Resume' : 'Play'))
    const footer = field
      ? (n > 0
          ? [{key:'↑ ↓', label:'Move'}, {key:'Enter', label:enterAction}, {key:'Esc', label:'Clear'}]
          : [{key:'Esc', label:'Clear search'}])
      : [
          {key:'↑ ↓', label:'Move'},
          {key:'Enter', label:enterAction},
          {key:'A', label:'Add'},
          ...(row && !row.builtin ? [{key:'R', label:'Remove'}] : []),
          ...(n > 2 ? [{key:'/', label:'Search'}] : []),
          {key:'Esc', label:'Back'}
        ]
    const shortFooter = field
      ? (n > 0 ? [{key:'Enter', label:enterAction}, {key:'Esc', label:'Clear'}] : [{key:'Esc', label:'Clear'}])
      : [{key:'Enter', label:enterAction}, {key:'A', label:'Add'}, {key:'Esc', label:'Back'}]

    return {
      title: consoleTitles[system] ?? system.toUpperCase(),
      kickerRight: field ? (n + ' match' + (n === 1 ? '' : 'es')) : (n + ' game' + (n === 1 ? '' : 's')),
      leftWidth: 42,
      centerLeft: !field && n <= 6,
      warning,
      notice,
      subtitle: field && !n ? 'No matching games' : undefined,
      field: field?.cursor,
      placeholder: field ? 'Filter games…' : undefined,
      items,
      itemOffset: start,
      total,
      selected: index,
      top,
      footer,
      shortFooter,
      hint: footer.map(f => f.key + ' ' + f.label).join('   '),
      shortHint: shortFooter.map(f => f.key + ' ' + f.label).join('   '),
      aside
    }
  }

  return {
    screen: 'library',
    system,
    handle,
    remember,
    get model() { return model() },
    get ready() { return ready },
    get owner() { return field ? 'field' : 'menu' },
    get view() { return view },
    get selected() { return current()?.key },
    painted(result) {
      if (result.visible && result.accepts) { top = result.top; count = Math.max(1, result.count) }
    },
    close() { closed = true; controller.abort() }
  }
}
