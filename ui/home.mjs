import {existsSync} from 'node:fs'
import {home} from '../src/data/session.mjs'
import {peekCatalog} from '../src/data/library/catalog.mjs'
import {repairLibrary} from '../src/data/library/repair.mjs'
import {resolveLaunch} from '../src/app/launch.mjs'
import {inspectBuild} from '../src/app/probe.mjs'
import {reconcileLibrary} from '../src/app/reconcile.mjs'
import {menu} from './menu.mjs'
import {checkSetup} from './setup.mjs'

const footer = [
  {key:'↑ ↓', label:'Move'},
  {key:'Enter', label:'Choose'},
  {key:'Q', label:'Quit'}
]
const shortFooter = [
  {key:'Enter', label:'Choose'},
  {key:'Q', label:'Quit'}
]

function homeMenu({damaged, warning, art}) {
  const items = [
    {id:'console', label:'Select console'},
    {id:'settings', label:'Settings'},
    {id:'quit', label:'Quit'}
  ]
  if (damaged) items.splice(1, 0, {id:'repair', label:'Repair library'})
  return menu('home', {
    mode: 'home',
    title: 'Tames',
    subtitle: 'Games for your Terminal',
    items,
    warning,
    aside: art && !warning ? {art:'home'} : undefined,
    footer,
    shortFooter,
    hint: '↑ ↓ Move    Enter Choose    Q Quit',
    shortHint: 'Enter Choose    Q Quit'
  }, {
    back: 'quit',
    select: item => ({kind:item.id}),
    shortcut: key => key.name === 'q' ? {kind:'quit'} :
      key.name === '/' ? {kind:'search', view:'library'} : undefined
  })
}

export function repairMenu(back = 'home', message) {
  return menu('repair', {
    mode: 'form',
    title: 'Repair library',
    warning: message,
    consequence: 'Use the verified library copy. Keep damaged files and hidden games.',
    items: [{id:back, label:'Cancel'}, {id:'repair-library', label:'Repair library'}],
    footer: [{key:'Enter', label:'Choose'}, {key:'Esc', label:'Cancel'}],
    hint: 'Enter Choose    Esc Cancel'
  }, {back})
}

export async function openMenu(request, options = {}) {
  const {root = home, inspect = inspectBuild, reconcile = reconcileLibrary, runner, pane} = options
  let build
  const available = () => build ??= Promise.resolve().then(inspect).catch(() => ({status:'failed'}))
  const destination = await resolveLaunch(request, {...options, root, inspect:available})
  if (destination.screen === 'setup' && !destination.error)
    return checkSetup({...options, root, liveBuild:destination.report})
  if (destination.screen === 'repair') return repairMenu()
  if (!['home', 'library'].includes(destination.screen) || destination.error) return destination
  const library = destination.screen === 'library'
  let catalog, warning
  try {
    // A live runner owns the only core. Missing builds and in-game menus
    // browse the last trusted catalog without starting a converter.
    if (!runner && existsSync(root) && (await available()).status === 'ready') {
      const results = await reconcile(root)
      if (results.some(row => row.status === 'recover' || row.status === 'invalid-pointer'))
        warning = 'Some older saves need recovery. The originals are still available.'
    }
    catalog = peekCatalog(root)
  } catch {
    try {
      catalog = peekCatalog(root)
      warning = 'Could not check older saves. Open Settings → Check setup.'
    } catch { warning = 'Library unavailable. Repair the library or open a game by path.' }
  }
  if (library) {
    if (!catalog) return repairMenu('home', 'Library unavailable. Check the saved copies.')
    return {screen:'library', catalog, warning}
  }
  return homeMenu({damaged:!catalog, warning, art:['kitty', 'sixel'].includes(pane?.protocol)})
}

// Home and Recovery share this repair operation. Re-read the repaired
// catalog and reconcile legacy registrations before offering another open.
export async function repairFromMenu({back = 'home', root = home, ...options} = {}) {
  try {
    await repairLibrary(root)
    return await openMenu({kind:back === 'library' ? 'library' : 'home'}, {root, ...options})
  } catch {
    return repairMenu(back, 'No verified library copy could be installed. Your games are unchanged.')
  }
}
