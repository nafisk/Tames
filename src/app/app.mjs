import {resolve} from 'node:path'
import {parseCommand} from './cli.mjs'
import {v2Registry as systems, windowsAudio, windowsView} from '../systems/registry.mjs'

export async function recover({path,destination}, {registry = systems, root, inspect} = {}) {
  if (process.platform === 'win32') {
    await windowsController()
    const {copyWindowsSave} = await import('./recovery.mjs')
    const copy = await copyWindowsSave({path,destination,root,systems:registry})
    console.log(copy.explanation)
    return
  }
  const descriptor = registry.resolve('gba')
  const {operationBuild} = await import('./probe.mjs')
  const source = resolve(path)
  const {identity:game} = descriptor.profile.probe(source,{noFollow:true})
  const evidence = await operationBuild(registry,descriptor.system,'recover',inspect)
  if (evidence.status !== 'ready') throw Error('Recovery unavailable.')
  const {home} = await import('../data/root.mjs')
  const {trialService} = await import('../data/storage/trial.mjs')
  const {runPlayerTrial} = await import('./controller.mjs')
  const {offlineChoice} = await import('./reconcile.mjs')
  const verify = trialService(runPlayerTrial,undefined,undefined,registry)
  const menu = offlineChoice({root:root ?? home,game,path:source,registry,inspect},verify,descriptor.defaultBuild)
  if (!menu) throw Error('No stale session.')
  console.log(menu.message)
  const copy = await menu.choose('copy',resolve(destination))
  if (copy.status !== 'copied') throw Error('Copy incomplete.')
  console.log('Recovery copy verified.')
}

export function windowsController() {
  return process.platform === 'win32' && import('../systems/windows.mjs')
}

async function main([launcher,...args]) {
  const request=parseCommand(args,launcher)
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('Start Tames in an interactive terminal.')
  if (request.kind === 'recover') {
    try { return await recover(request) }
    catch {
      throw Object.assign(Error(),{publicMessage:process.platform === 'win32'
        ? 'Copy unconfirmed. Keep all files, check the game path and choose a new private folder outside the save folder.'
        : 'Could not verify an older save. Close older players, check the game and use a separate save folder.'})
    }
  }
  await windowsController()
  if (request.kind==='demo' && request.demo==='preview') {
    const {attachPreview}=await import('../diagnostics/player.mjs')
    const {launchPreview}=await import('../diagnostics/preview.mjs')
    return launchPreview(attachPreview())
  }
  const {runApplicationV2}=await import('./application.mjs')
  const services=await playerServices()
  const result=await runApplicationV2(request,services)
  if (result.warning) console.error(result.warning)
  if (!result.clean || result.failed) process.exitCode=1
}

export async function playerServices() {
  const {launchPagesV2}=await import('./library.mjs')
  const {candidateSettings}=await import('./graphics-settings.mjs')
  const {openCandidateTerminal}=await import('../terminal/session.mjs')
  const {openPlayerRunner,runPlayerTrial}=await import('./controller.mjs')
  const {menuFeedback}=await import('./menu-audio.mjs')
  const pages=launchPagesV2({systems,settingsMenu:candidateSettings,positions:{systems,run:runPlayerTrial}})
  const services = {pages,openSession:openCandidateTerminal,openRunner:openPlayerRunner}
  if (process.platform === 'win32') {
    services.pad = windowsView?.gamepad
      ? {platform:'win32',verifiedGamepad:(await windowsController()).verifiedGamepad} : false
  }
  if (process.platform !== 'win32' || windowsAudio) services.openFeedback = menuFeedback
  return services
}

export function runController(argv) {
  return main(argv).catch(error=>{
    console.error('tames: '+(error.publicMessage ?? 'Could not start Tames. Run tames doctor for setup checks.')
      .replace(/[\p{Cc}\p{Bidi_Control}]/gu,' '))
    process.exitCode=1
  })
}

if (import.meta.main) {
  const [role,...args]=process.argv.slice(2)
  if (role==='controller' && process.platform!=='win32' && !process.send) await runController(args)
  else if (process.send && !args.length && role==='recovery') {
    const {startRecovery}=await import('./recovery.mjs')
    startRecovery()
  } else if (process.send && !args.length && role==='reconcile') {
    const {startReconciliation}=await import('./reconcile.mjs')
    const {runPlayerTrial}=await import('./controller.mjs')
    startReconciliation(runPlayerTrial)
  } else throw Error('Private player channel required.')
}
