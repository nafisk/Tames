import {Worker} from 'node:worker_threads'
import {registry} from '../systems/registry.mjs'

if (import.meta.main) {
  if (!process.send || !process.connected || !process.channel || !process.env.TAMES_CORE_STAMP)
    throw Error('Private game channel required.')
  const {runChild} = await import('./child.mjs')
  const {loadCandidateAudio} = await import('../systems/audio.mjs')
  runChild(registry, async system => {
    const {loadCandidateAdapter} = registry.resolve(system).libretro
      ? await import('../systems/libretro.mjs') : await import('../systems/mgba/load.mjs')
    return checkedAdapter(registry,system,loadCandidateAdapter)
  }, loadCandidateAudio, undefined,
    workerData => new Worker(new URL('../data/player-worker.mjs',import.meta.url),{workerData}))
}

function checkedAdapter(systems, system, load) {
  const descriptor = systems.resolve(system)
  if (!systems.authorize(system,'probe').allowed) throw Error('Probe unavailable.')
  const adapter = load(system)
  const probe = adapter.probeBuild()
  const {build} = probe
  const evidence = {status:'ready',...systems.verifyBuild(system,build)}
  return {...adapter,probeBuild:() => probe,open(rom, options) {
    systems.verifyBoundary(options.boundary,{rom,build})
    if (options.boundary.system !== descriptor.system || !systems.authorize(system,'play',evidence).allowed)
      throw Error('Play unavailable.')
    return adapter.open(rom,options)
  }}
}

// The preparation benchmark only needs the emulator. Audio checks use
// the full runner and its independent output stream.
export async function openDiagnosticGame(rom, systems = registry) {
  const {identity:boundary} = systems.prepareBoundary({system:'gba',rom})
  const {loadCandidateAdapter} = await import('../systems/mgba/load.mjs')
  const adapter = checkedAdapter(systems,boundary.system,loadCandidateAdapter)
  if (!systems.authorize(boundary.system,'test-rom',{status:'ready',...boundary}).allowed)
    throw Error('Diagnostic unavailable.')
  return adapter.open(rom,{boundary})
}
