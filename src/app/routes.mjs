import {basename, extname} from 'node:path'
import {capability} from '../systems/adapter.mjs'
import {openFailure, recoveryFailure} from '../data/storage/recovery.mjs'
import {candidatePosition, recoveryOwner} from './recovery.mjs'
import {videoOptions} from './launch.mjs'
import {checkSetup, settingsMenu} from './preferences.mjs'
import {playScreen} from '../ui/screens/play.mjs'
import {systems} from '../systems/registry.mjs'
import {home} from '../data/root.mjs'
import {copyOlderGames} from '../data/upgrade/copy-home.mjs'
import {olderGamesBackup} from '../ui/screens/portable.mjs'
import {pastedPath} from '../data/library/import.mjs'
import {libraryPages} from './library.mjs'
import {selectionMemory} from '../ui/navigation.mjs'
import {pathField} from '../ui/decision.mjs'
import {repairMenu} from '../ui/screens/home.mjs'
import {settingsChoice} from '../ui/screens/settings.mjs'
import {slotsMenu as slots} from '../ui/screens/slots.mjs'
import {recoveryMenu as recoveryPage} from '../ui/screens/recovery.mjs'

const choosePath = options => pathField({...options, parse:pastedPath})

export function slotsMenu(play, options, page = slots) {
  const support = capability(play.info, 'slots')
  return page({title:play.title, support, slots:command => play.slots(command)},
    {...options, pathField:choosePath})
}

export function playSession(game, {pane, focus, now = () => performance.now(), videoFor = videoOptions, pauseMenu} = {}) {
  const {runner, delivery, settings, first, warning} = game
  const {info, resumed, session, branch} = runner.ready
  const title = game.entry?.title || (game.demo ? 'Tames demo' :
    game.path ? basename(game.path, extname(game.path)) : 'Game')
  return playScreen({title, info, session, snapshots:capability(info, 'detach').enabled,
    resumed, first, warning, settings, pane, focus, now, videoFor, pauseMenu,
    changed(next) { game.settings = next },
    controls:{
      now:() => runner.now(),
      preferences:command => runner.request('settings', command),
      slots:command => runner.request('slots', command),
      picture:geometry => runner.request('picture', {geometry}),
      input:(type, data, at) => runner.request(type, data, at)
    },
    frames:{
      id:sequence => session + '-' + sequence,
      bind:geometry => delivery.bind({session, branch, geometry}),
      pull:options => delivery.pull(runner, options),
      isCurrentPicture:receipt => delivery.isCurrentPicture(receipt),
      invalidate:() => delivery.invalidate()
    }
  })
}

// Only a live save failure may send a recover command to the player.
// Offline recovery holds its own lock until the page leaves the stack.
export async function recoveryMenu({root=home,entry,report,runner,back='library',inspectOnly=false,
  open=recoveryOwner,advice,recoverHistory,present}={}) {
  let owner,info
  const offline = ['missing-game','setup'].includes(report?.reason)
  if (!runner && entry?.game && !['busy','no-history'].includes(report?.reason) && (!offline || recoverHistory)) {
    try {
      if (recoverHistory) return await recoverHistory({root,entry,back,inspectOnly,present})
      owner=open(root,entry,{inspectOnly})
      info=await owner.ready
      if (info.report.reason==='new') report??=recoveryFailure(entry.legacy?'conflict':'missing-checkpoint')
      else if (info.report.reason==='lost-indexes' ||
          !['wrong-game','memory-mismatch','conflict','unverified-cartridge'].includes(report?.reason)) report=info.report
    } catch(error) {
      await owner?.close()
      owner=undefined
      info=undefined
      report=error.code==='EBUSY'?openFailure(error):recoveryFailure('uncertain')
    }
  }
  report??=recoveryFailure('missing-checkpoint')
  const close=async()=>{ await owner?.close(); owner=undefined }
  const actions = owner && {
    copy:destination => owner.request('copy',{destination}),
    trial:destination => owner.request('trial',{destination}),
    cancel:() => owner.request('cancel'),
    adopt:() => owner.request('adopt',{confirmed:'adopt'}),
    restore:destination => owner.request('restore',{destination,confirmed:'restore-earlier'})
  }
  const live = runner && {
    recover:(action,destination) => runner.request('recover',{action,destination,confirmed:action==='confirm-exit'}),
    status:() => runner.request('status')
  }
  return recoveryPage({entry, report, info, back, inspectOnly, close, live,
    actions, advice, pathField:choosePath})
}

// Pages produce actions. This router keeps the return destination,
// last selected console/game, and pending launch across decisions.
export function navigation({root = home, flags, context, open, changed, refresh, pages = libraryPages}) {
  const {openMenu, repairFromMenu, consoleMenu, picker, addGameScreen, findGame, library, guidance} = pages
  let pending, choice, settings, repairBack, setupBack, owner
  const selection = selectionMemory(pages.systems?.ids ?? systems.map(row => row.id))
  const parent = () => context().play ? 'pause' : 'home'
  const options = () => ({...context(), root, flags})

  async function dispose() {
    await settings?.close?.()
    settings = undefined
    await owner?.close()
    owner = undefined
  }
  async function browse(result = {}, args = {}) {
    if (result.handle) return result
    if (result.system) selection.choose(result.system)
    const system = selection.system
    const selected = args.selected ?? selection.selected
    const back = context().play ? 'pause' : 'console'
    let page
    page = await library({
      ...options(),
      system,
      selected,
      search: args.search ?? result.search,
      notice: args.notice ?? result.notice ?? (pages.resolve ? args.warning : undefined),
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
    if (request.selection) {
      // The picker token was consumed. A settings retry must read the same game again.
      const {game} = request.selection
      pending = {kind:'open',path:request.path,flags,system:game.system,expectedGame:game}
    }
    if (result.screen === 'open' && (request.archive || request.selection || request.expectedGame)) return route({kind:'library', notice:result.message})
    if (result.screen === 'open') return result
    return destination(result)
  }
  async function recovery(entry, report, live = false) {
    await dispose()
    const {runner,presentPosition} = context()
    owner = await recoveryMenu({
      root, entry, report, advice:guidance?.recovery, runner: live ? runner : undefined,
      recoverHistory:pages.recoverHistory, present:presentPosition,
      inspectOnly: (!!runner && !live) || (entry?.game && pages.systems?.has(entry.game.system) === false),
      back: entry ? 'library' : parent()
    })
    return owner
  }
  async function openConsole() {
    let page
    page = await consoleMenu({
      ...options(),
      selectedSystem: selection.system,
      back: parent(),
      changed: changed && (() => changed(page))
    })
    return page
  }
  async function destination(result) {
    if (result.handle || result.runner) return result
    switch (result.screen) {
      case 'pause': return context().play.pause(result.message)
      case 'console': return openConsole()
      case 'library':
        if (guidance && result.error) return route({kind:'library', warning:guidance.missing})
        return browse(result)
      case 'settings-choice':
        choice = settingsChoice(result.settings, {back: context().play ? 'library' : 'home',
          speeds:pages.systems?.profile?.(result.settings.system ?? selection.system)?.speeds})
        return choice
      case 'repair': return repairMenu(repairBack = parent(), guidance?.catalog)
      case 'setup':
        if (guidance) return guidance.launch(result.report, pending?.kind === 'play' ? 'library' : parent())
        return checkSetup({...options(), back: setupBack = parent()})
      case 'locate': return findGame(result.entry, root, changed)
      case 'home': return openMenu({kind:'home'}, {...options(),initial:result.error ? undefined : result})
      case 'recovery': return recovery(result.entry, result.report)
      default: throw Error('Unknown launch destination.')
    }
  }
  async function route(action, from) {
    const {play} = context()
    selection.leave(from)
    if (settings?.close && !action.handle && !['controls','settings-choice'].includes(action.kind))
      await settings.close()
    if (action.handle) {
      if (action.screen === 'settings') settings = action
      if (action.screen === 'settings-choice') choice = action
      return action
    }
    if (action.screen) return destination(action)
    if (guidance && ['setup','retry-setup'].includes(action.kind))
      return guidance.launch({}, from?.screen === 'library' ? 'library' : parent())
    switch (action.kind) {
      case 'pause': return play.pause()
      case 'restart':
        if (pages.restart) return pages.restart(options())
        if (pages.restartMenu)
          return slotsMenu(play, {restart:true, recover:pages.recoverSlot}, pages.restartMenu)
        return play.pause('Restart unavailable. Your game is still paused.')
      case 'console':
        if (action.system) selection.choose(action.system)
        return openConsole()
      case 'slots': return slotsMenu(play, {recover:pages.recoverSlot}, pages.slotsMenu)
      case 'settings': {
        const frame = play && (await play.pause()).model.aside?.frame
        const openSettings = pages.settingsMenu ?? settingsMenu
        settings = await openSettings({...options(), frame, scope: play ? settings?.scope : 'user',
          system:play?.info?.system ?? selection.system, registry:pages.systems,
          redraw:changed, back: parent()})
        if (settings.screen === 'settings-choice') choice = settings
        return settings
      }
      case 'older-games':
        return olderGamesBackup({playing:!!play,pathField:choosePath,
          copy:destination => copyOlderGames(root,destination)})
      case 'controls': return settings.controls(action.selected)
      case 'settings-choice': return choice
      case 'retry-settings': return launch(pending, action.choice)
      case 'retry-setup': await refresh(); return checkSetup({...options(), back: setupBack})
      case 'setup':
        setupBack = from?.screen === 'settings' ? 'settings' : from?.screen === 'library' ? 'library' : parent()
        return checkSetup({...options(), back: setupBack})
      case 'home': return play ? play.pause() : openMenu({kind:'home'}, options())
      case 'repair': return repairMenu(repairBack = from?.screen === 'library' ? 'library' : parent(), guidance?.catalog)
      case 'repair-library': return destination(await repairFromMenu({...options(), back: repairBack}))
      case 'library':
      case 'search': {
        if (owner?.close) await dispose()
        if (action.system) selection.choose(action.system)
        const request = action.kind === 'library' && !action.system && from && from.screen !== 'home'
          ? {...action, system: selection.system} : action
        // Back from the file picker is not a new console choice. A cancelled
        // import must not initialize an empty home or change a library.
        const result = await openMenu(pages.resolve ? request : {kind:'library'},
          {...options(),rememberConsole:from?.screen !== 'add'})
        if (pages.resolve && result.screen !== 'library') return destination(result)
        if (result.system) selection.choose(result.system)
        selection.remember(action.selected)
        return browse(result, {
          selected: action.selected,
          search: action.kind === 'search',
          warning: action.warning,
          notice: action.notice
        })
      }
      case 'edit':
      case 'add':
        if (pages.systems && !pages.systems.has(action.system ?? selection.system)) return openConsole()
        if (action.system) selection.choose(action.system)
        return addGameScreen({
          root, changed, cwd:action.cwd, restore:action.restore,
          system: selection.system,
          value: action.value ?? '',
          warning: action.warning,
          back: 'library'
        })
      case 'open': return picker('open', {...options(), back: from?.screen === 'library' ? 'library' : parent(), launch: request => launch(request)})
      case 'locate': return findGame(action.entry,root,changed)
      case 'position': {
        if (play || !pages.positions) return route({kind:'library', notice:'Return home before changing positions.'})
        await dispose()
        try {
          const result = await candidatePosition(action,{root,flags,present:context().presentPosition,...pages.positions})
          if (result.handle) return owner = result
          return route(result)
        } catch {
          return route({kind:'library',system:action.entry.game.system,selected:action.entry.key,notice:'Could not verify the position. Check the saves again.'})
        }
      }
      case 'selected-file':
        return launch({kind:'open',path:action.selection.path,selection:action.selection,flags})
      case 'archive':
        return launch({kind:'open',path:action.archive.path,archive:action.archive,flags})
      case 'slot':
      case 'play':
      case 'demo': return launch({...action, flags})
      case 'recovery':
        if (action.entry) pending = {kind:'play', id: action.entry.game.system + ':' + action.entry.game.digest, flags}
        return recovery(action.entry, action.report, !!play && !action.entry)
      case 'retry':
        if (action.recovered && pages.recoveredPlay && pending?.kind !== 'open')
          return route(pages.recoveredPlay(root,action,pending?.paused))
        return launch(pending ?? {kind:'auto', flags})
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
