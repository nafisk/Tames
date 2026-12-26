import {existsSync} from 'node:fs'
import {home} from '../session.mjs'
import {peekCatalog} from '../library/catalog.mjs'
import {repairLibrary} from '../library/repair.mjs'
import {resolveLaunch} from '../host/launch.mjs'
import {inspectBuild} from '../host/probe.mjs'
import {reconcileLibrary} from '../host/reconcile.mjs'
import {menu} from './menu.mjs'
import {checkSetup} from './setup.mjs'

const hint = '↑ ↓ Move    Enter Choose    / Search    Q Quit'
const demo = {kind:'demo',demo:'stripe-v1',flags:{}}

function homeMenu({visible,damaged,warning,art}) {
  const items = [{id:'open',label:'Open game'}]
  if (visible) items.push({id:'library',label:'Library'})
  items.push({id:'demo',label:'Try demo'},{id:'settings',label:'Settings'},{id:'setup',label:'Check setup'})
  if (damaged) items.push({id:'repair',label:'Repair library'})
  return menu('home',{title:'Tames',subtitle:'Games for your Terminal',items,warning,
    aside:art && !warning ? {art:'home'} : undefined,hint,shortHint:'Enter Choose    Q Quit'},{
    back:'quit',select:item=>item.id==='demo'?demo:{kind:item.id},
    shortcut:key=>key.name==='q'?{kind:'quit'}:key.name==='/'?{kind:'search',view:'library'}:undefined
  })
}

function emptyLibrary(damaged) {
  return menu('library',{title:'Library',subtitle:'Your games stay on this Mac.',
    items:damaged ? [{id:'repair',label:'Repair library'},{id:'open',label:'Open game'}] :
      [{id:'add',label:'Add games'},{id:'demo',label:'Try demo'}],
    warning:damaged?'Library unavailable. Check the saved copies.':undefined,
    hint:'↑ ↓ Move    Enter Choose    Esc Back'},{
    select:item=>item.id==='demo'?demo:{kind:item.id}
  })
}

export function repairMenu(back='home',message) {
  return menu('repair',{title:'Repair library',warning:message,
    consequence:'Use the verified library copy. Keep damaged files and hidden games.',
    items:[{id:back,label:'Cancel'},{id:'repair-library',label:'Repair library'}],
    hint:'Enter Choose    Esc Cancel'},{back})
}

export async function openMenu(request,options={}) {
  const {root=home,inspect=inspectBuild,reconcile=reconcileLibrary,runner,pane} = options
  let build
  const available = () => build ??= Promise.resolve().then(inspect).catch(()=>({status:'failed'}))
  const destination = await resolveLaunch(request,{...options,root,inspect:available})
  if (destination.screen === 'setup' && !destination.error)
    return checkSetup({...options,root,liveBuild:destination.report})
  if (destination.screen === 'repair') return repairMenu()
  if (!['home','library'].includes(destination.screen) || destination.error) return destination
  const library = destination.screen === 'library'
  let catalog,warning
  try {
    // A live runner owns the only core. Missing builds and in-game menus
    // browse the last trusted catalog without starting a converter.
    if (!runner && existsSync(root) && (await available()).status === 'ready') {
      const results = await reconcile(root)
      if (results.some(row=>row.status==='recover'||row.status==='invalid-pointer'))
        warning = 'Some older saves need recovery. The originals are still available.'
    }
    catalog = peekCatalog(root)
  } catch {
    try {
      catalog = peekCatalog(root)
      warning = 'Could not check older saves. Try Check setup.'
    } catch { warning = 'Library unavailable. Open a game by path or repair the library.' }
  }
  const visible = catalog?.entries.some(row=>!row.hidden)
  if (library) return visible ? {screen:'library',catalog,warning} : emptyLibrary(!catalog)
  return homeMenu({visible,damaged:!catalog,warning,art:['kitty','sixel'].includes(pane?.protocol)})
}

// Home and Recovery share this repair operation. Re-read the repaired
// catalog and reconcile legacy registrations before offering another open.
export async function repairFromMenu({back='home',root=home,...options} = {}) {
  try {
    await repairLibrary(root)
    return await openMenu({kind:back==='library'?'library':'home'},{root,...options})
  } catch {
    return repairMenu(back,'No verified library copy could be installed. Your games are unchanged.')
  }
}
