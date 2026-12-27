import {Worker} from 'node:worker_threads'
import {registry,v2Registry} from '../systems/registry.mjs'
import {runPlayerTrial} from './trial.mjs'

if (import.meta.main) {
  if (!process.send) throw Error('Private game channel required.')
  const {runChild}=await import('./child.mjs')
  const {loadCandidateAdapter}=await import('../systems/mgba/load.mjs')
  const {loadCandidateAudio}=await import('../systems/audio.mjs')
  runChild(v2Registry,loadCandidateAdapter,loadCandidateAudio,undefined,
    workerData => new Worker(new URL('../data/player-worker.mjs',import.meta.url),{workerData}),runPlayerTrial)
}

export async function startRunner(systems = registry, select, stats) {
  const {runChild} = await import('./child.mjs')
  const {loadAdapter, loadSound} = await import('../systems/mgba/load.mjs')
  runChild(systems, system => select?.(system) ?? loadAdapter(system), loadSound, stats)
}

// The preparation benchmark only needs the emulator. Audio checks use
// the full runner and its independent output stream.
export async function openDiagnosticGame(rom) {
  const {loadCandidateAdapter} = await import('../systems/mgba/load.mjs')
  const {boundaryIdentity} = await import('../contracts/records.mjs')
  const adapter = loadCandidateAdapter()
  const boundary = boundaryIdentity(adapter.profile.identify(rom), adapter.probeBuild().build)
  return adapter.open(rom, {boundary})
}
