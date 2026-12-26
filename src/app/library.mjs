import {existsSync, lstatSync, readdirSync} from 'node:fs'
import {dirname, extname, join, resolve as absolute} from 'node:path'
import {home} from '../data/root.mjs'
import {gameKey, peekCatalog as peek} from '../data/library/catalog.mjs'
import {removeGame} from '../data/library/activity.mjs'
import {displayNameForPath} from '../data/library/managed.mjs'
import {browse, locate as locateGame, rememberView} from '../data/library/query.mjs'
import {pastedPath} from '../data/library/import.mjs'
import {loadPreview, previewSelection as preview, previewTag} from '../data/preview.mjs'
import {repairLibrary as repair} from '../data/launch.mjs'
import {resolveLaunch} from './launch.mjs'
import {inspectBuild} from './probe.mjs'
import {reconcileLibrary} from './reconcile.mjs'
import {openVerified} from './controller.mjs'
import {homeMenu, repairMenu} from '../ui/screens/home.mjs'
import {consoleMenu as consoles} from '../ui/screens/console.mjs'
import {library as showLibrary, differentGame} from '../ui/screens/library.mjs'
import {addGameScreen as add} from '../ui/screens/add.mjs'
import {reviewAdd} from '../ui/screens/import.mjs'
import {picker as pick} from '../ui/screens/picker.mjs'
import {checkSetup} from '../ui/screens/setup.mjs'

function choices(directory,adding) {
  const items = []
  if (adding) items.push({id:'choose',label:'Add this folder',path:directory,action:'Preview'})
  if (directory!==dirname(directory)) items.push({id:'folder',label:'..',path:dirname(directory)})
  const files = readdirSync(directory,{withFileTypes:true})
    .filter(file=>!file.name.startsWith('.') && (file.isDirectory() ||
      file.isFile() && extname(file.name).toLowerCase()==='.gba'))
    .sort((a,b)=>Number(b.isDirectory())-Number(a.isDirectory()) || a.name.localeCompare(b.name))
  for (const file of files) items.push({id:file.isDirectory()?'folder':'choose',
    label:file.name+(file.isDirectory()?'/':''),path:join(directory,file.name)})
  return items
}

function inspectPath(path) {
  const stat = lstatSync(path, {throwIfNoEntry:false})
  if (stat) return stat.isDirectory() ? 'folder' : 'file'
}

// Bind each page to the controller's root and console. A page receives
// operations for this selection, never the store or a player factory.
export function libraryActions({resolve = resolveLaunch, exists = existsSync, peekCatalog = peek,
  repairLibrary = repair, list = choices, inspect = inspectPath, previewSelection = preview,
  locate = locateGame, rows = browse, remove = removeGame, remember = rememberView,
  tagFor = previewTag, readPreview = loadPreview, inspectCore = inspectBuild,
  reconcileHome = reconcileLibrary, setup = checkSetup, open = openVerified} = {}) {
  async function openMenu(request, options = {}) {
    const {root = home, inspect = inspectCore, reconcile = reconcileHome, runner, pane} = options
    let build
    const available = () => build ??= Promise.resolve().then(inspect).catch(() => ({status:'failed'}))
    const destination = await resolve(request, {...options, root, inspect:available})
    if (destination.screen === 'setup' && !destination.error)
      return setup({...options, root, liveBuild:destination.report})
    if (destination.screen === 'repair') return repairMenu()
    if (!['home', 'library'].includes(destination.screen) || destination.error) return destination
    const library = destination.screen === 'library'
    let catalog, warning
    try {
      // A live runner owns the only core. Missing builds and in-game menus
      // browse the last trusted catalog without starting a converter.
      if (!runner && exists(root) && (await available()).status === 'ready') {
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
  async function repairFromMenu({back = 'home', root = home, ...options} = {}) {
    try {
      await repairLibrary(root)
      return await openMenu({kind:back === 'library' ? 'library' : 'home'}, {root, ...options})
    } catch {
      return repairMenu(back, 'No verified library copy could be installed. Your games are unchanged.')
    }
  }

  function consoleMenu({root = home, ...options} = {}) {
    let catalog
    try { catalog = peekCatalog(root) } catch { catalog = null }
    const gbaCount = catalog ? rows(catalog, {system:'gba', includeStarters:true, root}).rows.length : 2
    return consoles({...options, gbaCount})
  }

  function picker(mode, options = {}) {
    const {root = home, cwd = process.cwd(), launch = open, system} = options
    return pick(mode, {cwd:absolute(cwd), value:options.value, flags:options.flags, back:options.back,
      warning:options.warning, onLocate:options.onLocate, list, parent:dirname, parse:pastedPath,
      launch:request => launch(request, options),
      review:(path, input) => reviewAdd(previewSelection(path, input, root, {system, copy:true}), system)})
  }

  function addGameScreen({root = home, cwd = process.cwd(), system = 'gba', ...options} = {}) {
    const directory = absolute(cwd)
    return add({system, ...options, inspect, parse:input => pastedPath(input, directory),
      previewAt:(path, input) => previewSelection(path, input, root, {system, copy:true})})
  }

  function findGame(entry, root) {
    const name = entry.label || entry.title || (entry.path ? displayNameForPath(entry.path) : '') ||
      entry.id || entry.game.digest.slice(0, 8)
    return picker('locate', {
      root,
      back: 'library',
      warning: 'Choose the original file for ' + name + '.',
      async onLocate(path) {
        const result = await locate(root, entry.game, path)
        if (result.status === 'located') return {kind:'library', selected:gameKey(entry.game)}
        if (result.status !== 'mismatch') return {kind:'setup'}
        const {system} = entry.game
        return differentGame(() => reviewAdd(previewSelection(path, '"' + path + '"', root, {system, copy:true}), system))
      }
    })
  }

  async function library({root = home, inspect = inspectCore, read = readPreview, build,
    available, runner, catalog, ...options} = {}) {
    available ??= !!runner || (await inspect()).status === 'ready'
    return showLibrary({...options, catalog:catalog ?? peekCatalog(root),
      rows:(data, view) => rows(data, {...view, includeStarters:true, root}),
      tagFor:row => tagFor(root, row, build),
      read:(row, tag, signal) => read({root, row, available, build, tag}, signal),
      rememberView:(view, key, top) => remember(root, view, key, top),
      locate:row => findGame(row, root), remove:game => remove(root, game)})
  }

  return {openMenu, repairFromMenu, consoleMenu, picker, addGameScreen, findGame, library}
}

export const libraryPages = libraryActions()
