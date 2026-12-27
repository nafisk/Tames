import {registry} from '../systems/registry.mjs'

if (import.meta.main) throw Error('Private game channel required.')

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
