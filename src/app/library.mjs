import {existsSync, lstatSync, readdirSync, realpathSync} from 'node:fs'
import {dirname, extname, join, resolve as absolute} from 'node:path'
import {resolveSettingsV2} from '../data/settings.mjs'
import {sessionParts} from '../data/session.mjs'
import {inspectIndexesV2} from '../data/storage/index.mjs'
import {directoryBrowser} from '../data/library/directory.mjs'
import {home} from '../data/root.mjs'
import {editCatalogV2, gameKey, peekCatalog as peek, previewCatalogV2, retiredContent} from '../data/library/catalog.mjs'
import {locateGameV2, removeGame, removeGameV2} from '../data/library/activity.mjs'
import {displayNameForPath} from '../data/library/managed.mjs'
import {browse, consoleQuery, locate as locateGame, rememberView, resolveLastPlayableSystem, saveConsoleView} from '../data/library/query.mjs'
import {pastedPath} from '../data/library/import.mjs'
import {loadPreview, previewSelection as preview, previewTag, previewServiceV2} from '../data/preview.mjs'
import {repairLibrary as repair} from '../data/launch.mjs'
import {resolveLaunch,resolveLaunchV2} from './launch.mjs'
import {inspectBuild,inspectCandidateBuild,menuBuildStatus,operationBuild,emulatorRepair} from './probe.mjs'
import {v2Registry} from '../systems/registry.mjs'
import {previewImports,reconcileLibrary,withCatalogWriter} from './reconcile.mjs'
import {openVerified} from './controller.mjs'
import {candidateRecovery} from './recovery.mjs'
import {homeMenu, homeShortcuts, repairMenu} from '../ui/screens/home.mjs'
import {menuShortcuts} from '../ui/menu.mjs'
import {candidatePauseMenu} from '../ui/screens/pause.mjs'
import {candidateSlotsMenu} from '../ui/screens/slots.mjs'
import {consoleMenu as consoles} from '../ui/screens/console.mjs'
import {library as showLibrary, libraryV2} from '../ui/screens/library.mjs'
import {addGameScreen as add} from '../ui/screens/add.mjs'
import {previewFiles} from './selection.mjs'
import {reviewAdd} from '../ui/screens/import.mjs'
import {picker as pick, directoryPicker, pathPicker} from '../ui/screens/picker.mjs'
import {checkSetup} from './preferences.mjs'
import {createMenuGuidance} from '../ui/screens/setup.mjs'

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

function locatePicker(entry,systems,changed,locate) {
  const {system} = entry.game
  const extensions = [...systems.profile(system).extensions,'.zip']
  const gameTitle = entry.label || entry.title || (entry.path && displayNameForPath(entry.path)) ||
    entry.id || entry.game.digest.slice(0,8)
  return pathPicker({browser:directoryBrowser({extensions}),extensions,system,gameTitle,changed,
    async review({path,signal}) {
      try {
        const result = await locate(path,signal)
        if (result.status === 'located')
          return {kind:'library',system,selected:gameKey(entry.game),notice:'Game located'}
        if (result.status !== 'mismatch') return result
        return {kind:'error',message:'Different game. Choose the matching file.'}
      } catch (error) {
        const message = error.code === 'EBUSY' ? 'Game or library busy. Try again.'
          : error.code === 'ESTALE' ? 'Selection changed. Choose the game again.'
          : 'Could not verify this file. Choose the original game.'
        return {kind:'error',message}
      }
    }})
}

// Bind each page to the controller's root and console. A page receives
// operations for this selection, never the store or a player factory.
export function libraryActions({resolve = resolveLaunch, exists = existsSync, peekCatalog = peek,
  repairLibrary = repair, list = choices, inspect = inspectPath, previewSelection = preview,
  locate = locateGame, rows = browse, remove = removeGame, remember = rememberView,
  tagFor = previewTag, readPreview = loadPreview, inspectCore = inspectBuild,
  reconcileHome = reconcileLibrary, systems = v2Registry, setup = checkSetup, open = openVerified, guidance, decorateHome} = {}) {
  async function openMenu(request, options = {}) {
    const {root = home, inspect = inspectCore, reconcile = reconcileHome, runner, pane} = options
    let build
    const available = () => build ??= Promise.resolve().then(inspect).catch(() => ({status:'failed'}))
    const destination = options.initial ?? await resolve(request, {...options, root, inspect:available})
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
    return homeMenu({damaged:!catalog, warning, art:!!decorateHome || ['kitty', 'sixel'].includes(pane?.protocol)}, decorateHome)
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
    const gbaCount = catalog ? rows(catalog, {system:'gba', root}).rows.length : 0
    return consoles({...options, gbaCount})
  }

  async function consolePicker(catalog, options) {
    const available = new Map()
    for (const {system, label, status:registration} of systems.lineup()) {
      if (registration === 'planned') {
        available.set(system,{label,status:registration})
        continue
      }
      const {status} = await operationBuild(systems,system,'play',inspectCore)
      const count = catalog?.entries.filter(row => !row.hidden && row.game.system === system).length ?? 0
      available.set(system,{label,status,count,repair:status === 'ready' ? undefined : guidance.emulator(status,system)})
    }
    return consoles({...options, profiles:available})
  }

  function picker(mode, options = {}) {
    const {root = home, cwd = process.cwd(), launch = open, system} = options
    return pick(mode, {cwd:absolute(cwd), value:options.value, flags:options.flags, back:options.back,
      warning:options.warning, list, parent:dirname, parse:pastedPath,
      launch:request => launch(request, options),
      review:async (path, input) => reviewAdd(await previewSelection(path, input, root, {system, copy:true}), system)})
  }

  function addGameScreen({root = home, cwd = process.cwd(), system = 'gba', ...options} = {}) {
    const {profile,label} = systems.resolve(system)
    const extensions = [...profile.extensions,'.zip']
    const browser = directoryBrowser({cwd:absolute(cwd),extensions})
    if (options.restore && browser.canReviewFolder) return picker('add',{...options,root,cwd,system})
    return add({...options,system,extensions,consoleName:label,inspect,browser,
      previewAt:(path,input,signal) => previewSelection(path,input,root,{system,copy:true,single:true,signal})})
  }

  function findGame(entry,root = home,changed) {
    if (!systems.has(entry.game.system)) return {kind:'setup'}
    return locatePicker(entry,systems,changed,async (path,signal) => {
      let result
      try { result = await locate(root,entry.game,path,entry,{signal}) }
      catch (error) {
        if (error.code === 'EAMBIGUOUS') return {kind:'error',message:'Choose a ZIP with one matching game.'}
        throw error
      }
      if (result.status !== 'unsupported') return result
      return guidance
        ? {kind:'library',selected:gameKey(entry.game),warning:guidance.emulator('unsupported')}
        : {kind:'setup'}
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
      rows:(data, view) => rows(data, {...view, root}),
      tagFor:row => tagFor(root, row, build),
      read:(row, tag, signal) => read({root, row, available, build, tag}, signal),
      rememberView:(view, key, top) => remember(root, view, key, top),
      locate:row => findGame(row, root), remove:row => remove(root, row.game, row)})
  }

  return {openMenu, repairFromMenu, consoleMenu, picker, addGameScreen, findGame, library}
}

export const libraryPages = libraryActions()

function mappingWarning(systems, system, flags = {}) {
  const profile = systems.profile(system)
  let missing
  try {
    const {actual} = resolveSettingsV2({flags}, {}, system, systems)
    missing = profile.buttons.find(button => !Object.hasOwn(actual.bindings,button))
  } catch (error) {
    if (!error.field?.startsWith('bindings.')) throw error
    missing = error.field.slice(9)
  }
  if (missing) return 'No usable key for ' + missing + '. Check Settings → Controls before playing.'
}

export function candidateLibrary({catalog, system, root = home, lease, build, available = true, systems = v2Registry, ...options}) {
  const config = {registry:systems}
  const {profile,label,defaultBuild} = systems.resolve(system)
  return libraryV2({system, consoleName:label, extensions:profile.extensions, available,
    blocked:available && mappingWarning(systems,system,options.flags),
    query:consoleQuery(catalog,system,config),
    remove:row => withCatalogWriter(root,owner => removeGameV2(owner,row,{...config,confirmed:true}),config),
    rememberView:view => lease ? saveConsoleView(lease,system,view,config) :
      withCatalogWriter(root,writer => saveConsoleView(writer,system,view,config),config),
    ...previewServiceV2(root,{...config,build:build ?? defaultBuild,available}), ...options})
}

// Only the private composition supplies the candidate settings and save pages.
export function candidatePages({settingsMenu:openSettings, positions, systems = v2Registry,
  previewAdd = previewFiles, ...services}) {
  if (typeof openSettings !== 'function') throw TypeError('Supply a settings page.')
  const recent = new Map()
  const menuGuidance = createMenuGuidance(system => emulatorRepair(systems,system))
  const pages = libraryActions({...services, systems, guidance:menuGuidance, decorateHome:homeShortcuts,
    setup:({liveBuild = {}}) => menuGuidance.launch(liveBuild)})
  return {...pages, systems, positions,
    addGameScreen({root = home, cwd, system = systems.ids[0], ...options} = {}) {
      if (!systems.has(system)) return menuGuidance.launch({status:'unsupported'})
      const {profile,label} = systems.resolve(system)
      const extensions = [...profile.extensions,'.zip']
      const last = recent.get(system)
      const browser = directoryBrowser({cwd,extensions,recent:last?.root === root ? last.directory : undefined})
      // Only the separate folder action and its review restore a browser.
      const picker = options.restore && browser.canReviewFolder ? directoryPicker : pathPicker
      return picker({...options,system,extensions,resolve:absolute,browser,display:browser.display,
        consoleName:label, preferred:!cwd,
        review:selection => previewAdd({...selection,root,changed:options.changed,registry:systems,display:browser.display,
          preview:(root,rows,config) => previewImports(root,rows.map(row => ({...row,consoleName:label})),config),
          remember:directory => recent.set(system,{root,directory})})})
    },
    guidance:menuGuidance, shortcuts:menuShortcuts,
    pauseMenu:options => candidatePauseMenu({...options,
      consoleName:systems.lineup().find(entry => entry.system === options.system)?.label}),
    async settingsMenu(options) {
      try { return await openSettings(options) }
      catch { return menuGuidance.settings(options.back) }
    },
    slotsMenu:candidateSlotsMenu, restartMenu:candidateSlotsMenu}
}

// Private player composition. Never run the installed catalog reconciler
// while deciding what to show in a v2 menu.
export function launchPagesV2({systems = v2Registry, inspectCore = inspectCandidateBuild, ...services}) {
  let notified
  async function resolve(request,options) {
    const result = await resolveLaunchV2(request,{systems,inspect:inspectCore,
      discovery:notified !== (options?.root ?? home),...options})
    if (result.screen !== 'ready') return result
    const message = mappingWarning(systems,result.system,request.flags)
    return message ? {screen:'setup',error:true,message,report:{status:'controls',message}} : result
  }
  const inspectMenu = menuBuildStatus(request => inspectCore(request,systems))
  const pages = candidatePages({...services,systems,resolve,inspectCore:inspectMenu,
    positions:services.positions && {...services.positions,systems,inspect:inspectCore},
    peekCatalog:root => previewCatalogV2(root,{registry:systems})})
  const {guidance:menuGuidance} = pages
  async function openMenu(request,{root = home,rememberConsole = true,initial} = {}) {
    const result = initial ?? await resolve(request,{root})
    if (result.screen === 'home') {
      // Start the slow child probe alongside first paint, before the selection key.
      if (result.retirement) notified = root
      else for (const {system,status} of systems.lineup()) if (status === 'enabled') void inspectMenu({system})
      const page = homeMenu({damaged:result.damaged,retirement:result.retirement,
        warning:result.damaged ? pages.guidance.catalog : undefined,
        art:true},homeShortcuts)
      if (result.catalog) page.selectedSystem = resolveLastPlayableSystem(result.catalog,{registry:systems})
      return page
    }
    if (result.screen === 'setup') return pages.guidance.launch(result.report)
    if (result.screen !== 'library' || result.error) return result
    const {system,catalog} = result
    if (rememberConsole && request.kind === 'library' && request.system && catalog.lastPlayableSystem !== system &&
        (await operationBuild(systems,system,'play',inspectMenu)).status === 'ready') {
      try {
        result.catalog = await withCatalogWriter(root,lease => editCatalogV2(lease,data => {
          if (data.lastPlayableSystem === system) return false
          data.lastPlayableSystem = system
        },{registry:systems}),{registry:systems})
      } catch { result.notice = 'Could not remember this console.' }
    }
    return result
  }
  return {...pages,resolve,openMenu,
    async addGameScreen(options = {}) {
      const system = options.system ?? systems.ids[0]
      const report = await operationBuild(systems,system,'import',inspectMenu)
      if (report.status !== 'ready') return menuGuidance.launch(report,'library')
      return pages.addGameScreen(options)
    },
    settingsMenu(options) {
      const {root = home} = options
      let olderGames = false
      try {
        const catalog = previewCatalogV2(root,{registry:systems})
        olderGames = retiredContent(catalog,{root,registry:systems}).systems.length > 0
      } catch { /* Keep Settings accessible while the library needs repair. */ }
      return pages.settingsMenu({...options,olderGames})
    },
    recoverHistory:options => candidateRecovery({systems,inspect:inspectCore,...options,...pages.positions}),
    recoveredPlay(root,{entry,ref},paused) {
      const {game} = entry
      // The owner has released its lock. Pin the returned reference so launch
      // checks it again against the current revision under the runner's lock.
      try {
        const dir = process.platform === 'win32' ? root : realpathSync(root)
        const {current} = inspectIndexesV2(join(dir,...sessionParts(game)),game)
        if (ref && current.automatic.ref?.id === ref.id && current.automatic.ref.hash === ref.hash)
          return {kind:'play',id:game.system+':'+game.digest,revision:current.revision,ref,paused}
      } catch {}
      return {kind:'library',system:game.system,selected:gameKey(game),notice:'Review the current saves before playing.'}
    },
    findGame(entry,root = home,changed) {
      const {system} = entry.game
      if (!systems.has(system)) return menuGuidance.launch({status:'unsupported'})
      return locatePicker(entry,systems,changed,async (path,signal) => {
        const {status} = await operationBuild(systems,system,'repair',inspectCore)
        if (status !== 'ready') return {kind:'error',message:menuGuidance.emulator(status,system)}
        return withCatalogWriter(root,lease => {
          signal.throwIfAborted()
          return locateGameV2(lease,entry,path,{registry:systems,signal})
        },{registry:systems})
      })
    },
    async library(options) {
      const {system} = options
      if (!systems.has(system)) return pages.consoleMenu(options)
      const {status} = await operationBuild(systems,system,'play',inspectMenu)
      return candidateLibrary({...options,systems,available:status === 'ready',
        unavailable:menuGuidance.emulator(status,system)})
    },
    async repairFromMenu({root = home,back = 'home',...options}) {
      try {
        await withCatalogWriter(root,undefined,{registry:systems})
        return openMenu({kind:back === 'library' ? 'library' : 'home'},{root,...options})
      } catch (error) { return repairMenu(back,pages.guidance.repair(error.code)) }
    }}
}
