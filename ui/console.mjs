import {home} from '../src/data/session.mjs'
import {peekCatalog} from '../src/data/library/catalog.mjs'
import {browse} from '../src/data/library/query.mjs'

const catalogConsoles = Object.freeze([
  {id:'gba', label:'Game Boy Advance', art:'gba', playable:true},
  {id:'gbc', label:'Game Boy Color', art:'gbc', playable:false},
  {id:'gb', label:'Game Boy', art:'gb', playable:false}
])

export function consoleMenu({root = home, selectedSystem = 'gba', back = 'home', pane} = {}) {
  let catalog
  try { catalog = peekCatalog(root) } catch { catalog = null }
  const gbaCount = catalog ? browse(catalog, {system:'gba', includeStarters:true, root}).rows.length : 2

  const items = catalogConsoles.map(sys => ({
    id: sys.id,
    label: sys.label,
    art: sys.art,
    disabled: !sys.playable,
    action: sys.playable ? (gbaCount + (gbaCount === 1 ? ' game' : ' games')) : 'Coming soon'
  }))

  let index = Math.max(0, items.findIndex(item => item.id === selectedSystem))
  let notice = ''
  // Let layout() decide graphical deck vs stacked fallback from live dimensions.
  const hasGraphics = ['kitty', 'sixel'].includes(pane?.protocol)

  function handle(command) {
    if (!command) return
    if (command.type === 'cancel') return {kind:back}
    if (command.type !== 'ui') return
    const {name, ctrl, meta} = command.key
    if (ctrl || meta) return
    if (['left', 'up'].includes(name)) {
      index = (index - 1 + items.length) % items.length
      notice = ''
      return {kind:'paint'}
    }
    if (['right', 'down'].includes(name)) {
      index = (index + 1) % items.length
      notice = ''
      return {kind:'paint'}
    }
    if (name === 'home') { index = 0; notice = ''; return {kind:'paint'} }
    if (name === 'end') { index = items.length - 1; notice = ''; return {kind:'paint'} }
    if (command.repeated) return
    if (name === 'return') {
      const current = items[index]
      if (current.disabled) {
        notice = current.label + ' is coming soon. Choose Game Boy Advance.'
        return {kind:'paint'}
      }
      return {kind:'library', system:current.id}
    }
  }

  return {
    screen: 'console',
    // Only expose playable console IDs so navigation never remembers an unplayable console.
    get selectedSystem() { return items[index].disabled ? 'gba' : items[index].id },
    handle,
    get model() {
      return {
        mode: 'deck',
        title: 'Select console',
        items,
        selected: index,
        notice: notice || undefined,
        aside: hasGraphics ? {art:'deck'} : undefined,
        footer: [
          {key:'↑ ↓', label:'Move'},
          {key:'Enter', label:'Choose'},
          {key:'Esc', label:'Back'}
        ],
        shortFooter: [{key:'Enter', label:'Choose'}, {key:'Esc', label:'Back'}],
        hint: '↑ ↓ Move    Enter Choose    Esc Back',
        shortHint: 'Enter Choose    Esc Back'
      }
    }
  }
}
