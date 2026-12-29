import {Worker} from 'node:worker_threads'
import {registry,v2Registry} from '../systems/registry.mjs'
import {runPlayerTrial} from './trial.mjs'

if (import.meta.main) {
  if (!process.send || !process.env.TAMES_CORE_STAMP) throw Error('Private game channel required.')
  await startRunner(v2Registry)
}

export async function startRunner(systems = registry, select, stats) {
  const {runChild} = await import('./child.mjs')
  const {loadAdapter, loadSound, loadCandidateAdapter} = await import('../systems/mgba/load.mjs')
  if (systems === v2Registry) {
    const {loadCandidateAudio} = await import('../systems/audio.mjs')
    return runChild(systems, loadCandidateAdapter, loadCandidateAudio, stats,
      workerData => new Worker(new URL('../data/player-worker.mjs',import.meta.url),{workerData}),runPlayerTrial)
  }
  runChild(systems, system => select?.(system) ?? loadAdapter(system), loadSound, stats)
}

// The preparation benchmark only needs the emulator. Audio checks use
// the full runner and its independent output stream.
export async function openDiagnosticGame(rom) {
  const {loadCandidateAdapter} = await import('../systems/mgba/load.mjs')
  const {boundaryIdentity} = await import('../contracts/records.mjs')
  const adapter = loadCandidateAdapter('gba')
  const boundary = boundaryIdentity(adapter.profile.identify(rom), adapter.descriptor.defaultBuild)
  return adapter.open(rom, {boundary})
}
