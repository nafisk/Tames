import {existsSync, realpathSync} from 'node:fs'
import {extname, join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {previewReaderV2} from '../data/preview.mjs'
import {freshRoot, home} from '../data/root.mjs'
import {switchPosition} from '../data/launch.mjs'
import {openCurrentWriter} from '../data/upgrade/replay.mjs'
import {descriptorForExtension, resolveSystem, v2Registry, windowsAudio} from '../systems/registry.mjs'
import {testRom} from '../diagnostics/test-rom.mjs'
import {gameKey, peekCatalog, peekCatalogV2, previewCatalogV2, readCatalog, retiredContent} from '../data/library/catalog.mjs'
import {resolveId, resolveLastPlayableSystem} from '../data/library/query.mjs'
import {priorEntry} from '../data/upgrade/starters.mjs'
import {privateDirectory} from '../data/lock.mjs'
import {boundaryIdentity, checkGame, checksum} from '../contracts/records.mjs'
import {openFailure, recoveryFailure} from '../data/storage/recovery.mjs'
import {reconcileLibrary} from './reconcile.mjs'
import {inspectBuild, inspectCandidateBuild, operationBuild, emulatorRepair} from './probe.mjs'
import {frameDelivery} from '../runtime/frames.mjs'
import {acquirePane, pictureDeadline, presentFirst} from './startup.mjs'
import {directSelection} from './selection.mjs'

function unavailable(request, report, systems = v2Registry) {
  return {screen: 'setup', error: request.kind !== 'auto', report,
    message:'Emulator unavailable. ' + emulatorRepair(systems,report.system)}
}
function recovery(error, entry, request = {kind:'play'}, systems = v2Registry) {
  if (error.code === 'EHOME')
    return {screen:'pause',message:'Save and return Home, then open this game again to check its saves.'}
  if (['EINCOMPATIBLE','EUNSUPPORTED'].includes(error.code))
    return unavailable(request,{status:'incompatible',system:entry?.game.system ?? error.system},systems)
  if (error.code === 'ESETTINGS') return {screen:'settings-choice', settings:error.settings, entry}
  if (error.code === 'ECATALOG') return {screen:'repair', error:true}
  const report = error.report ?? (error.code === 'EMEMORY' ? recoveryFailure('memory-mismatch')
    : error.code === 'EMISSINGCHECKPOINT' ? recoveryFailure('missing-checkpoint')
    : error.code === 'EIDENTITY' || error.code === 'ENOENT' || error.code === 'EBUSY'
      ? openFailure(error) : recoveryFailure('uncertain'))
  return {screen:entry && ['missing-game','wrong-game'].includes(report.reason) ? 'locate' : 'recovery',
    report, entry, error:true, message:report.explanation}
}

export async function resolveLaunch(request, {root = home, inspect = inspectBuild, choice, switching = false} = {}) {
  const {kind, flags = {}} = request
  if (kind === 'home' || kind === 'library') return {screen:kind}
  if (kind === 'demo' && request.demo === 'preview') return {screen:'preview'}
  const direct = kind === 'open', demo = kind === 'demo'
  if (!direct && !demo && kind !== 'auto' && kind !== 'resume' && kind !== 'play')
    throw Error('Not a launch command.')
  if (demo && request.demo !== 'stripe-v1') throw Error('Unknown demo.')
  let entry, file, build, descriptor, launchDeadline
  try {
    if (!direct && !demo) {
      const old = existsSync(join(root, 'last.json')) ||
        (existsSync(join(root, 'rollback', 'original.pid')) && existsSync(join(root, 'rollback', 'last.json')))
      // No writes (including catalog recovery) before the installation
      // check. A new Home is usable even without an emulator installed.
      if (kind === 'auto' && !old && !existsSync(join(root, 'catalog.pending.json')) &&
          !peekCatalog(root).target) return {screen:'home'}
      launchDeadline = pictureDeadline(10000)
      build = await inspect(undefined,undefined,launchDeadline)
      if (build.status !== 'ready') return unavailable(request, build)
      let catalog = await readCatalog(root)
      // Reconciliation can briefly open a migration core. It must not
      // run while the current game is frozen for a destination preflight.
      if (!switching && old && !catalog.legacyPointer && !catalog.target) {
        const results = await reconcileLibrary(root)
        catalog = await readCatalog(root)
        if (!catalog.target && !catalog.legacyPointer && !request.id) {
          const original = results.find(row => row.last)
          if (original?.status === 'locate')
            return recovery({code:'ENOENT'}, catalog.entries.find(row => gameKey(row.game) === gameKey(original.game)))
          if (original?.status === 'recover' || results.some(row => row.status === 'invalid-pointer'))
            return recovery({code:original?.code ?? 'ERECOVERY'})
        }
      }
      if (request.id) {
        try { entry = resolveId(catalog, request.id, {root}) }
        catch { return {screen:'library', error:true, message:'Use one visible ID from tames list.'} }
      } else {
        entry = catalog.entries.find(row => !row.hidden && gameKey(row.game) === catalog.target?.key)
        // Explicit `tames --resume` falls back to the most recently played game
        // even after Save & return home cleared the automatic launch shortcut.
        if (!entry && kind === 'resume') {
          const played = catalog.entries.filter(row => !row.hidden && row.activity)
            .sort((a, b) => (b.activity?.order ?? 0) - (a.activity?.order ?? 0))
          entry = played[0]
        }
      }
      if (entry && !request.id) entry = priorEntry(root,entry.game,entry)
      if (!entry || kind !== 'play' && !entry.activity) {
        if (kind === 'auto') return {screen:'home'}
        const report = recoveryFailure('no-history', {operation:'resume', durability:'none'})
        return {screen:'home', error:true, report, message:report.explanation}
      }
      descriptor = resolveSystem(entry.game.system)
      if (!entry.path) return recovery({code:'ENOENT'}, entry)
    }
    if (!demo) {
      try {
        if (direct) descriptor = descriptorForExtension(extname(request.path))
        if (!descriptor) throw Error('Unsupported game.')
        file = descriptor.profile.probe(direct ? request.path : entry.path)
      } catch (error) {
        if (entry) return recovery({code:error.code === 'ENOENT' ? 'ENOENT' : 'EIDENTITY'}, entry)
        return {screen:'open', error:true, message:'Choose a readable, uncompressed .gba game up to 32 MiB.'}
      }
      if (entry) checkGame(file.identity, entry.game)
    } else descriptor = resolveSystem('gba')
    launchDeadline ??= pictureDeadline(10000)
    build ??= await inspect({system:descriptor.system},undefined,launchDeadline)
    if (build.status !== 'ready') return unavailable(request, build)
    const rom = demo ? testRom() : file.rom
    const identity = boundaryIdentity(demo ? descriptor.profile.identify(rom) : file.identity, descriptor.defaultBuildId)
    return {screen:'ready', launchDeadline, entry, system:descriptor.system, identity, root:demo ? privateDirectory(root, 'demos', 'stripe-v1') : root,
      rom, resumePaused: !!request.paused,
      route: {direct: direct || entry?.visibility === 0, demo, resume:!!entry?.activity, path:file?.location, choice, flags}}
  } catch (error) { return recovery(error, entry, request) }
}

// Resolve a single target. The worker owns reservations and the final
// checkpoint verification under the game lock.
export async function resolveLaunchV2(request, {
  root = home, systems = v2Registry, inspect = inspectCandidateBuild, choice, discovery = true, switching = false,
  interactive = !!(process.stdin.isTTY && process.stdout.isTTY), signal, changed:notify
} = {}) {
  const {kind, flags = {}} = request
  let launchDeadline
  async function preflight(system, operation, additional) {
    launchDeadline = pictureDeadline(10000)
    const report = await operationBuild(systems,system,operation,inspect,launchDeadline)
    if (report.status !== 'ready') return unavailable(request,report,systems)
    if (additional && !systems.authorize(system,additional,report).allowed)
      return unavailable(request,{status:'unavailable',system},systems)
  }
  function checkSwitch(target) {
    target.launchDeadline = launchDeadline
    if (!switching) return target
    const {system,digest} = target.identity
    const tag = switchPosition(target.root,{system,digest},systems,target.route)
    return tag ? {...target,switchTag:tag} : recovery({code:'EHOME'})
  }
  if (kind === 'slot') {
    const target = launchSlot(request.key,request.slot,request.expectedRevision,
      {root,systems,confirmed:request.confirmed,flags,choice})
    if (target.screen !== 'ready') return target
    return await preflight(target.system,'load') ?? checkSwitch(target)
  }
  const direct = kind === 'open', demo = kind === 'demo'
  if (demo && request.demo === 'preview') return {screen:'preview', flags}
  if (demo && request.demo !== 'stripe-v1') throw Error('Unknown demo.')
  if (!['home','library','search','auto','resume','play','open','demo'].includes(kind))
    throw Error('Not a launch command.')

  const peek = () => previewCatalogV2(root, {registry:systems})
  const changed = () => ({screen:'library', error:true, message:'Selection changed. Choose the game again.'})
  let catalog, entry, file, descriptor, flat
  try {
    if (!direct && !demo) {
      catalog = peek()
      const retained = retiredContent(catalog,{root,registry:systems})
      const notice = {screen:'home',catalog,retirement:true}
      const resume = kind === 'auto' || kind === 'resume'
      if (resume && !request.id && retained.target) return notice
      if (discovery && retained.systems.length && (kind === 'home' || kind === 'auto')) return notice
      if ((kind === 'resume' || kind === 'play') && request.id) {
        const id = /^([^:]+):[a-f0-9]{8,64}$/.exec(request.id)
        if (id && systems.authorize(id[1],'resume').reason === 'retired') return notice
        if (id) systems.resolve(id[1])
      }
      // An offline copy keeps rollback/last.json as evidence. An interruption
      // before registration must never turn that evidence into a launch.
      if (!catalog.target && !catalog.legacyPointer && !catalog.entries.length &&
          (kind === 'auto' || (kind === 'resume' && !request.id)) && existsSync(join(root,'last.json'))) {
        const {oldPointer} = await import('../data/upgrade/migrate.mjs')
        flat = oldPointer(realpathSync(root), {rollback:false})?.target
      }
      if (kind === 'home' || (kind === 'auto' && !catalog.target && !flat)) return {screen:'home', catalog}
      if (kind === 'library' || kind === 'search') {
        const system = request.system ?? resolveLastPlayableSystem(catalog, {registry:systems})
        if (!systems.has(system)) return {screen:'console', system, error:true,
          message:'This console is coming soon. Choose another console.'}
        return {screen:'library', catalog, system, search:kind === 'search' || request.search === true}
      }
      if (kind === 'play' || (kind === 'resume' && request.id !== undefined)) {
        try { entry = resolveId(catalog, request.id, {registry:systems}) }
        catch (error) {
          return {screen:'library', error:true, message:error.code === 'EAMBIGUOUS'
            ? 'Ambiguous ID. Use more digits from tames list.' : 'Use one visible ID from tames list.'}
        }
      } else if (flat) {
        entry = flat
      } else if (catalog.target) {
        entry = catalog.entries.find(row => !row.hidden && gameKey(row.game) === catalog.target.key)
        if (!entry) return changed()
      } else {
        for (const row of catalog.entries)
          if (!row.hidden && row.activity?.order > (entry?.activity?.order ?? 0)) entry = row
        // A verified offline copy has no activity until it is first played.
        // Only an explicit resume can select that single registered game.
        const [only] = catalog.entries
        if (!entry && kind === 'resume' && catalog.entries.length === 1 &&
            !only.hidden && only.legacy?.status === 'registered') entry = only
        if (!entry) return noHistory()
      }
      if (retained.systems.includes(entry.game.system)) return notice
      descriptor = systems.resolve(entry.game.system)
      if (!entry.path) return recovery({code:'ENOENT'}, entry, request)
    } else if (direct) {
      file = await directSelection(request.path, {root,registry:systems,interactive,signal,changed:notify,
        archive:request.archive,selection:request.selection,system:request.system,expectedGame:request.expectedGame})
      if (file.screen) return file
      descriptor = systems.resolve(file.identity.system)
    } else {
      if (request.system !== undefined && request.system !== 'gba') throw Object.assign(Error(),{code:'EUNSUPPORTED'})
      descriptor = systems.resolve('gba')
    }

    if (entry) {
      try {
        file = descriptor.profile.probe(entry.path, {noFollow:true})
        checkGame(file.identity, entry.game)
      } catch (error) {
        return recovery({code:error.code === 'ENOENT' ? 'ENOENT' : 'EIDENTITY'}, entry, request)
      }
    }
    const {system} = descriptor
    if (system === 'gba' && !demo && existsSync(join(root,file.identity.digest+'.json.pid'))) {
      const {staleSession} = await import('../data/storage/offline.mjs')
      if (staleSession(root,file.identity)) return recovery({report:recoveryFailure('old-session')})
    }
    const resume = kind === 'resume' || kind === 'auto' || (kind === 'play' && !!request.ref)
    const blocked = await preflight(system,demo ? 'test-rom' : resume ? 'resume' : 'play',
      demo ? 'demo' : file.archive ? 'import' : undefined)
    if (blocked) return blocked

    if (direct) {
      // S7 permits an unlisted open with a damaged catalog, never a hidden game.
      try {
        const key = gameKey(file.identity)
        const rows = peek().entries
        if (!rows.length && existsSync(join(root,'rollback','original.pid')))
          return recovery({report:recoveryFailure('unfinished-copy')})
        if (rows.some(row => row.hidden && gameKey(row.game) === key))
          return {screen:'open', error:true, message:'Add this game again before opening it.'}
      } catch (error) { if (file.archive || error.code !== 'ECATALOG') throw error }
    }
    if (catalog && peek().revision !== catalog.revision) return changed()
    const build = descriptor.defaultBuild
    const rom = demo ? testRom() : file.rom
    const {identity} = systems.prepareBoundary({system,rom,digest:file?.identity.digest,build})
    // Protect a new parent before the nested demo store makes it nonempty.
    if (demo && switching && !existsSync(join(root,'demos','stripe-v2'))) return recovery({code:'EHOME'})
    if (demo && !switching && freshRoot(root)) (await openCurrentWriter(root,{registry:systems})).close()
    const target = checkSwitch({screen:'ready', entry, system, identity, rom, resumePaused:!!request.paused,
      root:demo ? privateDirectory(root, 'demos', 'stripe-v2') : root,
      route:{direct:direct || !!flat, demo, resume,
        ...(file?.archive && {archive:file.archive}),
        ...(kind === 'play' && request.ref && {expectedPosition:{revision:request.revision,ref:request.ref}}),
        path:file?.location, choice, flags}})
    if (target.screen !== 'ready') return target
    if (kind === 'play' || (kind === 'resume' && !flat && !entry.activity)) {
      const reader = previewReaderV2(root,entry,build,systems)
      const current = reader.read({root, row:entry})
      if (kind === 'resume') {
        if (current.action === 'Play') return noHistory()
        if (current.action !== 'Resume') return recovery({report:recoveryFailure('damaged-checkpoint')}, entry)
      } else if (request.ref === undefined && request.revision === undefined) {
        if (current.action !== 'Play') return changed()
      } else if (current.action !== 'Resume' || current.revision !== request.revision ||
          !isDeepStrictEqual(current.ref, request.ref)) return changed()
    }
    return target
  } catch (error) {
    if (kind === 'home' && error.code === 'ECATALOG') return {screen:'home', damaged:true}
    return recovery(error, entry, request, systems)
  }
}

function noHistory() {
  const report = recoveryFailure('no-history', {operation:'resume', durability:'none'})
  return {screen:'home', error:true, report, message:report.explanation}
}

const capital = value => value[0].toUpperCase() + value.slice(1)
export function videoOptions(settings, pane) {
  const {video, layout, smooth, statusRow} = settings.requested
  return {video:capital(video), layout:capital(layout), smooth, hideHud:!statusRow, pane}
}

// The library supplies an identity and revision, never a generation path.
// Confirm before probing the file or claiming a session.
export function launchSlot(key, slot, expectedRevision, {confirmed,root = home,systems = v2Registry,flags,choice} = {}) {
  if (confirmed !== 'load') return {screen:'library'}
  let entry
  try {
    const catalog = peekCatalogV2(root,{registry:systems})
    if (retiredContent(catalog,{root,registry:systems}).systems.some(id => key.startsWith(id+'/')))
      return {screen:'home',catalog,retirement:true}
    entry = catalog.entries.find(item => !item.hidden && gameKey(item.game) === key)
    if (!entry) return {screen:'library'}
    const {system} = entry.game
    const {profile,defaultBuildId} = systems.resolve(system)
    const file = profile.probe(entry.path,{noFollow:true})
    checkGame(file.identity,entry.game)
    const identity = boundaryIdentity(entry.game,defaultBuildId)
    return {screen:'ready',entry,root,system,identity,
      rom:file.rom,route:{path:file.location,flags,choice,direct:false,launchSlot:{key,slot,expectedRevision,confirmed}}}
  } catch (error) { return recovery(error,entry,undefined,systems) }
}

export async function launchSession(openRunner, request, options) {
  const destination = await (options.resolve ?? resolveLaunch)(request, options)
  return launchResolved(openRunner, destination, options)
}

export async function launchResolved(openRunner, destination, options) {
  if (destination.screen !== 'ready') return destination
  const {root, rom, resumePaused, route, entry, system} = destination
  let runner, delivery
  try {
    const deadline = Math.min(destination.launchDeadline ?? Infinity,pictureDeadline(10000))
    runner = await openRunner({launchDeadline:deadline, root, rom, resumePaused, route, system, identity:destination.identity, scripted:options.scripted,
      measure:options.measure, audioSink:options.audioSink, onSaveFailure:options.onSaveFailure})
    const {preparation, game} = runner.ready
    delivery = frameDelivery(options.view)
    const settings = preparation?.settings ?? destination.settings
    const limit = {deadline:Math.min(deadline-2000, pictureDeadline())}
    let first, frozen
    function observe({status,result}) {
      const hash = checksum(result.pixels)
      frozen ??= {hash, frameNumber:status.frameNumber}
      if (frozen.frameNumber !== status.frameNumber || frozen.hash !== hash)
        throw Error('First picture changed during resize.')
    }
    for (;;) {
      const current = options.beforePresent
        ? await acquirePane(limit, signal => options.beforePresent(runner, signal)) : options.pane
      if (!current) throw Object.assign(Error('Terminal closed.'), {code:'EPICTURE'})
      first = await presentFirst(runner, delivery, {...videoOptions(settings, current),observe}, limit)
      if (first.presented) break
      // Only a superseded pane can retry. A broken receipt for the live
      // pane must fail without publishing the pending launch.
      const revision = options.view.paneRevision
      if (!options.beforePresent || revision === undefined || revision === current.epoch)
        throw Object.assign(Error('Pane changed.'), {code:'EPICTURE'})
    }
    let warning = first.activity?.explanation ?? preparation?.warning
    if (process.platform === 'win32' && !windowsAudio)
      warning = [warning,'Audio unavailable · Playing silently'].filter(Boolean).join(' · ')
    return {screen:first.recovery ? 'recovery' : 'game', runner, delivery, first, settings, game, entry,
      report:first.recovery, path:route?.path, demo:route?.demo, warning}
  } catch (error) {
    delivery?.close()
    await runner?.disconnect()
    if (error.code === 'EPICTURE') return {screen:'setup', error:true, message:error.message}
    // Only a catalog row is a valid target for Locate. A failed direct
    // launch still needs its identity to inspect or copy surviving files.
    const failure=recovery(error,entry)
    if (!entry && system && route?.path && failure.screen==='recovery') {
      failure.entry={game:{system,digest:checksum(rom)},path:route.archive?.path ?? route.path}
      if (failure.report.reason==='missing-game') {
        failure.report=recoveryFailure('conflict')
        failure.message=failure.report.explanation
      }
    }
    return failure
  }
}
