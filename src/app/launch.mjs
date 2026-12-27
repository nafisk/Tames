import {existsSync} from 'node:fs'
import {extname, join} from 'node:path'
import {home} from '../data/root.mjs'
import {descriptorForExtension, resolveSystem} from '../systems/registry.mjs'
import {testRom} from '../diagnostics/test-rom.mjs'
import {gameKey, peekCatalog, peekCatalogV2, readCatalog} from '../data/library/catalog.mjs'
import {ensureStarterRom} from '../data/library/managed.mjs'
import {resolveId} from '../data/library/query.mjs'
import {starterForGame} from '../../starters/registry.mjs'
import {privateDirectory} from '../data/lock.mjs'
import {boundaryIdentity, checkGame, checksum} from '../contracts/records.mjs'
import {openFailure, recoveryFailure} from '../data/storage/recovery.mjs'
import {reconcileLibrary} from './reconcile.mjs'
import {inspectBuild} from './probe.mjs'
import {frameDelivery} from '../runtime/frames.mjs'
import {presentFirst} from './startup.mjs'

function unavailable(request, report) {
  return {screen: 'setup', error: request.kind !== 'auto', report,
    message:'Emulator unavailable. Run npm run core from the Tames checkout.'}
}
function recovery(error, entry, request = {kind:'play'}) {
  if (['EINCOMPATIBLE','EUNSUPPORTED'].includes(error.code))
    return unavailable(request,{status:'incompatible'})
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
  let entry, file, build, descriptor
  try {
    if (!direct && !demo) {
      const old = existsSync(join(root, 'last.json')) ||
        (existsSync(join(root, 'rollback', 'original.pid')) && existsSync(join(root, 'rollback', 'last.json')))
      // No writes (including catalog recovery) before the installation
      // check. A new Home is usable even without an emulator installed.
      if (kind === 'auto' && !old && !existsSync(join(root, 'catalog.pending.json')) &&
          !peekCatalog(root).target) return {screen:'home'}
      build = await inspect()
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
        try { entry = resolveId(catalog, request.id, {includeStarters: kind === 'play'}) }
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
      if (!entry || kind !== 'play' && !entry.activity) {
        if (kind === 'auto') return {screen:'home'}
        const report = recoveryFailure('no-history', {operation:'resume', durability:'none'})
        return {screen:'home', error:true, report, message:report.explanation}
      }
      descriptor = resolveSystem(entry.game.system)
      const starter = starterForGame(entry.game)
      if (starter && (!entry.path || !existsSync(entry.path))) {
        const managedPath = ensureStarterRom(root, starter)
        entry = {...entry, path: managedPath, title: entry.title ?? starter.title}
      }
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
    build ??= await inspect({system:descriptor.system})
    if (build.status !== 'ready') return unavailable(request, build)
    const starterLaunch = !!entry && !!starterForGame(entry.game) && !entry.activity && !entry.visibility
    const rom = demo ? testRom() : file.rom
    const identity = boundaryIdentity(demo ? descriptor.profile.identify(rom) : file.identity, descriptor.defaultBuildId)
    return {screen:'ready', entry, system:descriptor.system, identity, root:demo ? privateDirectory(root, 'demos', 'stripe-v1') : root,
      rom, resumePaused: !!request.paused,
      route: {direct: direct || starterLaunch, demo, resume:!!entry?.activity, path:file?.location, choice, flags}}
  } catch (error) { return recovery(error, entry, request) }
}

const capital = value => value[0].toUpperCase() + value.slice(1)
export function videoOptions(settings, pane) {
  const {video, layout, smooth, statusRow} = settings.requested
  return {video:capital(video), layout:capital(layout), smooth, hideHud:!statusRow, pane}
}

// The library supplies an identity and revision, never a generation path.
// Confirm before probing the file or claiming a session.
export function launchSlot(key, slot, expectedRevision, {confirmed,root = home,systems,flags} = {}) {
  if (confirmed !== 'load') return {screen:'library'}
  let entry
  try {
    entry = peekCatalogV2(root).entries.find(item => !item.hidden && gameKey(item.game) === key)
    if (!entry) return {screen:'library'}
    const {system} = entry.game
    const {profile,defaultBuildId} = systems.resolve(system)
    const file = profile.probe(entry.path)
    checkGame(file.identity,entry.game)
    return {screen:'ready',entry,root,system,identity:boundaryIdentity(entry.game,defaultBuildId),
      rom:file.rom,route:{path:file.location,flags,direct:false,launchSlot:{key,slot,expectedRevision,confirmed}}}
  } catch (error) { return recovery(error,entry) }
}

export async function launchSession(openRunner, request, options) {
  const destination = await resolveLaunch(request, options)
  return launchResolved(openRunner, destination, options)
}

export async function launchResolved(openRunner, destination, options) {
  if (destination.screen !== 'ready') return destination
  const {root, rom, resumePaused, route, entry, system} = destination
  let runner, delivery
  try {
    runner = await openRunner({root, rom, resumePaused, route, system, identity:destination.identity, scripted:options.scripted,
      measure:options.measure, audioSink:options.audioSink, onSaveFailure:options.onSaveFailure})
    const {preparation, game} = runner.ready
    delivery = frameDelivery(options.view)
    const settings = preparation?.settings ?? destination.settings
    let first
    for (;;) {
      const current = options.beforePresent ? await options.beforePresent(runner) : options.pane
      if (!current) throw Object.assign(Error('Terminal closed.'), {code:'EPICTURE'})
      first = await presentFirst(runner, delivery, videoOptions(settings, current))
      if (first.presented) break
      // Only a superseded pane can retry. A broken receipt for the live
      // pane must fail without publishing the pending launch.
      const revision = options.view.paneRevision
      if (!options.beforePresent || revision === undefined || revision === current.epoch)
        throw Object.assign(Error('Pane changed.'), {code:'EPICTURE'})
    }
    return {screen:first.recovery ? 'recovery' : 'game', runner, delivery, first, settings, game, entry,
      report:first.recovery, path:route?.path, demo:route?.demo,
      warning: first.activity?.explanation ?? preparation?.warning}
  } catch (error) {
    delivery?.close()
    await runner?.disconnect()
    if (error.code === 'EPICTURE') return {screen:'setup', error:true, message:error.message}
    // Only a catalog row is a valid target for Locate. A failed direct
    // launch still needs its identity to inspect or copy surviving files.
    const failure=recovery(error,entry)
    if (!entry && route?.path && failure.screen==='recovery') {
      failure.entry={game:{system:system ?? 'gba',digest:checksum(rom)},path:route.path}
      if (failure.report.reason==='missing-game') {
        failure.report=recoveryFailure('conflict')
        failure.message=failure.report.explanation
      }
    }
    return failure
  }
}
