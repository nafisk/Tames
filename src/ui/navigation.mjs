import {systems} from '../systems/profile.mjs'
import {home} from '../data/session.mjs'
import {gameKey} from '../data/library/catalog.mjs'
import {displayNameForPath} from '../data/library/managed.mjs'
import {openMenu, repairMenu, repairFromMenu} from './screens/home.mjs'
import {consoleMenu} from './screens/console.mjs'
import {checkSetup} from './screens/setup.mjs'
import {library, findGame} from './screens/library.mjs'
import {addGameScreen} from './screens/add.mjs'
import {picker} from './screens/picker.mjs'
import {settingsMenu, settingsChoice} from './screens/settings.mjs'
import {slotsMenu} from './screens/slots.mjs'
import {recoveryMenu} from './screens/recovery.mjs'

// Pages produce actions. This router keeps the return destination,
// last selected console/game, and pending launch across decisions.
export function navigation({root = home, flags, context, open, changed, refresh}) {
  let pending, choice, settings, repairBack, setupBack, owner
  let selectedSystem = 'gba'
  const consoleSelection = {}
  const parent = () => context().play ? 'pause' : 'home'
  const options = () => ({...context(), root, flags})

  async function dispose() {
    await owner?.close()
    owner = undefined
  }
  const validSystem = id => systems.some(s => s.id === id) ? id : 'gba'
  async function browse(result = {}, args = {}) {
    if (result.handle) return result
    const system = validSystem(args.system ?? selectedSystem)
    selectedSystem = system
    const selected = args.selected ?? consoleSelection[system]
    const back = context().play ? 'pause' : 'console'
    let page
    page = await library({
      ...options(),
      system,
      selected,
      search: args.search,
      notice: args.notice,
      back,
      catalog: result.catalog,
      warning: args.warning ?? result.warning,
      changed() { changed(page) }
    })
    return page
  }
  async function launch(request, selection) {
    pending = request
    const result = await open(request, selection)
    if (result.screen === 'open') return result
    return destination(result)
  }
  async function recovery(entry, report, live = false) {
    await dispose()
    const {runner} = context()
    owner = await recoveryMenu({
      root, entry, report, runner: live ? runner : undefined,
      inspectOnly: !!runner && !live, back: entry ? 'library' : parent()
    })
    return owner
  }
  async function destination(result) {
    if (result.handle || result.runner) return result
    switch (result.screen) {
      case 'library': return browse(result)
      case 'settings-choice':
        choice = settingsChoice(result.settings, {back: context().play ? 'library' : 'home'})
        return choice
      case 'repair': return repairMenu(repairBack = parent())
      case 'setup': return checkSetup({...options(), back: setupBack = context().play ? 'pause' : 'home'})
      case 'locate': {
        const row = result.entry
        const label = row.label || row.title || (row.path ? displayNameForPath(row.path) : '') || row.game.digest.slice(0, 8)
        return findGame({...row, label, key: gameKey(row.game), id: row.game.system + ':' + row.game.digest.slice(0, 8)}, root)
      }
      case 'home': return openMenu({kind:'home'}, options())
      case 'recovery': return recovery(result.entry, result.report)
      default: throw Error('Unknown launch destination.')
    }
  }
  async function route(action, from) {
    const {play} = context()
    if (from?.screen === 'console' && from.selectedSystem) selectedSystem = validSystem(from.selectedSystem)
    if (from?.screen === 'library') {
      const sys = validSystem(from.system ?? selectedSystem)
      if (from.selected) consoleSelection[sys] = from.selected
    }
    if (action.handle) {
      if (action.screen === 'settings') settings = action
      if (action.screen === 'settings-choice') choice = action
      return action
    }
    if (action.screen) return destination(action)
    switch (action.kind) {
      case 'pause': return play.pause()
      case 'console':
        if (action.system) selectedSystem = validSystem(action.system)
        return consoleMenu({...options(), selectedSystem, back: parent()})
      case 'slots': return slotsMenu(play)
      case 'settings': {
        const frame = play && (await play.pause()).model.aside?.frame
        settings = await settingsMenu({...options(), frame, scope: play ? settings?.scope : 'user', back: parent()})
        if (settings.screen === 'settings-choice') choice = settings
        return settings
      }
      case 'controls': return settings.controls(action.selected)
      case 'settings-choice': return choice
      case 'retry-settings': return launch(pending, action.choice)
      case 'retry-setup': await refresh(); return checkSetup({...options(), back: setupBack})
      case 'setup':
        setupBack = from?.screen === 'settings' ? 'settings' : from?.screen === 'library' ? 'library' : parent()
        return checkSetup({...options(), back: setupBack})
      case 'home': return play ? play.pause() : openMenu({kind:'home'}, options())
      case 'repair': return repairMenu(repairBack = from?.screen === 'library' ? 'library' : parent())
      case 'repair-library': return destination(await repairFromMenu({...options(), back: repairBack}))
      case 'library':
      case 'search': {
        if (action.system) selectedSystem = validSystem(action.system)
        const result = await openMenu({kind:'library'}, options())
        if (action.selected) consoleSelection[selectedSystem] = action.selected
        return browse(result, {
          system: selectedSystem,
          selected: action.selected,
          search: action.kind === 'search',
          warning: action.warning,
          notice: action.notice
        })
      }
      case 'edit':
      case 'add':
        return addGameScreen({
          root,
          system: validSystem(action.system ?? selectedSystem),
          value: action.value ?? '',
          warning: action.warning,
          back: 'library'
        })
      case 'open': return picker('open', {...options(), back: from?.screen === 'library' ? 'library' : parent(), launch: request => launch(request)})
      case 'play':
      case 'demo': return launch({...action, flags})
      case 'recovery':
        if (action.entry) pending = {kind:'play', id: action.entry.game.system + ':' + action.entry.game.digest, flags}
        return recovery(action.entry, action.report, !!play && !action.entry)
      case 'retry': return launch(pending ?? {kind:'auto', flags})
      default: throw Error('Unknown menu command.')
    }
  }
  return {
    route,
    recovery,
    dispose,
    async initial(request, result) {
      pending = request
      return destination(result)
    }
  }
}
