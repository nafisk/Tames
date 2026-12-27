import {existsSync, lstatSync, readdirSync} from 'node:fs'
import {dirname, extname, join, resolve as absolute} from 'node:path'
import {home} from '../data/root.mjs'
import {gameKey, peekCatalog as peek} from '../data/library/catalog.mjs'
import {removeGame} from '../data/library/activity.mjs'
import {displayNameForPath} from '../data/library/managed.mjs'
import {browse, consoleQuery, locate as locateGame, rememberView, rememberConsoleView, saveConsoleView} from '../data/library/query.mjs'
import {pastedPath} from '../data/library/import.mjs'
import {loadPreview, previewSelection as preview, previewTag, previewServiceV2} from '../data/preview.mjs'
import {repairLibrary as repair} from '../data/launch.mjs'
import {resolveLaunch} from './launch.mjs'
import {inspectBuild} from './probe.mjs'
import {systems} from '../systems/registry.mjs'
import {reconcileLibrary} from './reconcile.mjs'
import {openVerified} from './controller.mjs'
import {homeMenu, homeShortcuts, repairMenu} from '../ui/screens/home.mjs'
import {menuShortcuts} from '../ui/menu.mjs'
import {candidatePauseMenu} from '../ui/screens/pause.mjs'
import {candidateSlotsMenu} from '../ui/screens/slots.mjs'
import {consoleMenu as consoles} from '../ui/screens/console.mjs'
import {library as showLibrary, libraryV2, differentGame} from '../ui/screens/library.mjs'
import {addGameScreen as add} from '../ui/screens/add.mjs'
import {reviewAdd} from '../ui/screens/import.mjs'
import {picker as pick} from '../ui/screens/picker.mjs'
import {checkSetup} from './preferences.mjs'
import {menuGuidance} from '../ui/screens/setup.mjs'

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
  reconcileHome = reconcileLibrary, setup = checkSetup, open = openVerified, guidance, decorateHome} = {}) {
  async function openMenu(request, options = {}) {
    const {root = home, inspect = inspectCore, reconcile = reconcileHome, runner, pane} = options
    let build
    const available = () => build ??= Promise.resolve().then(inspect).catch(() => ({status:'failed'}))
    const destination = await resolve(request, {...options, root, inspect:available})
    if (destination.screen === 'setup' && !destination.error)
      return setup({...options, root, liveBuild:destination.report})
    if (destination.screen === 'repair' && !guidance) return repairMenu()
    if (!['home', 'library'].includes(destination.screen) || destination.error) return destination
    const library = destination.screen === 'library'
    let catalog, warning
    try {
      // A live runner owns the only core. Missing builds and in-game menus
      // browse the last trusted catalog without starting a converter.
      if (!runner && exists(root) && (await available()).status === 'ready') {
        const results = await reconcile(root)
        if (results.some(row => row.status === 'recover' || row.status === 'invalid-pointer'))
          warning = guidance?.review ?? 'Some older saves need recovery. The originals are still available.'
      }
      catalog = peekCatalog(root)
    } catch {
      try {
        catalog = peekCatalog(root)
        warning = guidance?.older ?? 'Could not check older saves. Open Settings → Check setup.'
      } catch (error) {
        if (guidance && error?.code !== 'ECATALOG') {
          const warning = error?.code === 'EBUSY' ? guidance.repair(error.code)
            : 'Cannot open the library. Check folder permissions and try again.'
          return homeMenu({warning}, decorateHome)
        }
        warning = guidance?.catalog ?? 'Library unavailable. Repair the library or open a game by path.'
      }
    }
    if (library) {
      if (!catalog) return repairMenu('home', guidance?.catalog ?? 'Library unavailable. Check the saved copies.')
      return {screen:'library', catalog, warning}
    }
    return homeMenu({damaged:!catalog, warning, art:['kitty', 'sixel'].includes(pane?.protocol)}, decorateHome)
  }

  // Home and Recovery share this repair operation. Re-read the repaired
  // catalog and reconcile legacy registrations before offering another open.
  async function repairFromMenu({back = 'home', root = home, ...options} = {}) {
    try {
      await repairLibrary(root)
      return await openMenu({kind:back === 'library' ? 'library' : 'home'}, {root, ...options})
    } catch (error) {
      return repairMenu(back, guidance?.repair(error?.code) ??
        'No verified library copy could be installed. Your games are unchanged.')
    }
  }

  function consoleMenu({root = home, ...options} = {}) {
    let catalog
    try { catalog = peekCatalog(root) } catch { catalog = null }
    if (guidance) return consolePicker(catalog, options)
    const gbaCount = catalog ? rows(catalog, {system:'gba', includeStarters:true, root}).rows.length : 2
    return consoles({...options, gbaCount})
  }

  async function consolePicker(catalog, options) {
    const profiles = new Map()
    for (const {id} of systems) {
      let status
      try { status = options.runner ? 'ready' : (await inspectCore({system:id})).status }
      catch { status = 'failed' }
      const count = catalog?.entries.filter(row => !row.hidden && row.game.system === id).length ?? 0
      profiles.set(id,{count, repair:status === 'ready' ? undefined : guidance.emulator(status)})
    }
    return consoles({...options, profiles})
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
        if (result.status !== 'mismatch') return guidance
          ? {kind:'library', selected:gameKey(entry.game), warning:guidance.emulator('unsupported')}
          : {kind:'setup'}
        const {system} = entry.game
        return differentGame(() => reviewAdd(previewSelection(path, '"' + path + '"', root, {system, copy:true}), system))
      }
    })
  }

  async function library({root = home, inspect = inspectCore, read = readPreview, build,
    available, runner, catalog, ...options} = {}) {
    let status
    if (available == null && !runner) {
      try { status = (await inspect()).status }
      catch (error) {
        if (!guidance) throw error
        status = 'failed'
      }
    }
    available ??= !!runner || status === 'ready'
    return showLibrary({...options, catalog:catalog ?? peekCatalog(root),
      unavailable:guidance?.emulator(available ? 'unsupported' : status),
      rows:(data, view) => rows(data, {...view, includeStarters:true, root}),
      tagFor:row => tagFor(root, row, build),
      read:(row, tag, signal) => read({root, row, available, build, tag}, signal),
      rememberView:(view, key, top) => remember(root, view, key, top),
      locate:row => findGame(row, root), remove:game => remove(root, game)})
  }

  return {openMenu, repairFromMenu, consoleMenu, picker, addGameScreen, findGame, library}
}

export const libraryPages = libraryActions()

export function candidateLibrary({catalog, system, root = home, lease, build, available, ...options}) {
  return libraryV2({system, query:consoleQuery(catalog,system),
    rememberView:view => lease ? saveConsoleView(lease,system,view) : rememberConsoleView(root,system,view),
    ...previewServiceV2(root,{build,available}), ...options})
}

// Only the private composition supplies the candidate settings and save pages.
export function candidatePages({settingsMenu:openSettings, positions, ...services}) {
  if (typeof openSettings !== 'function') throw TypeError('Supply a settings page.')
  const pages = libraryActions({...services, guidance:menuGuidance, decorateHome:homeShortcuts,
    setup:({liveBuild = {}}) => menuGuidance.launch(liveBuild)})
  return {...pages, positions, guidance:menuGuidance, pauseMenu:candidatePauseMenu, shortcuts:menuShortcuts,
    async settingsMenu(options) {
      try { return await openSettings(options) }
      catch { return menuGuidance.settings(options.back) }
    },
    slotsMenu:candidateSlotsMenu, restartMenu:candidateSlotsMenu}
}
