import {Worker} from 'node:worker_threads'
import {registry,v2Registry} from '../systems/registry.mjs'

if (import.meta.main) {
  if (!process.send || !process.env.TAMES_CORE_STAMP) throw Error('Private game channel required.')
  await startRunner(v2Registry)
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

export async function startRunner(systems = registry, select, stats) {
  const {runChild} = await import('./child.mjs')
  const {loadAdapter, loadSound, loadCandidateAdapter} = await import('../systems/mgba/load.mjs')
  if (systems === v2Registry) {
    const {loadCandidateAudio} = await import('../systems/audio.mjs')
    return runChild(systems, system => checkedAdapter(systems,system,loadCandidateAdapter), loadCandidateAudio, stats,
      workerData => new Worker(new URL('../data/player-worker.mjs',import.meta.url),{workerData}))
  }
  runChild(systems, system => select?.(system) ?? loadAdapter(system), loadSound, stats)
}

// The preparation benchmark only needs the emulator. Audio checks use
// the full runner and its independent output stream.
export async function openDiagnosticGame(rom, systems = v2Registry) {
  const {identity:boundary} = systems.prepareBoundary({system:'gba',rom})
  const {loadCandidateAdapter} = await import('../systems/mgba/load.mjs')
  const adapter = checkedAdapter(systems,boundary.system,loadCandidateAdapter)
  if (!systems.authorize(boundary.system,'test-rom',{status:'ready',...boundary}).allowed)
    throw Error('Diagnostic unavailable.')
  return adapter.open(rom,{boundary})
}
