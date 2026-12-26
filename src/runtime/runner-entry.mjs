import {registry} from '../systems/registry.mjs'

if (import.meta.main) throw Error('Private game channel required.')

export async function startRunner(systems = registry, select, stats) {
  const {runChild} = await import('./child.mjs')
  const {loadAdapter, loadSound} = await import('../systems/mgba/load.mjs')
  runChild(systems, system => select?.(system) ?? loadAdapter(system), loadSound, stats)
}

// Developer measurements use the legacy frame and PCM counters. Merely
// importing the tools or measuring terminal output requires no native core.
export async function openDiagnosticGame(rom) {
  const {openGame} = await import('../systems/mgba/load.mjs')
  return openGame(rom)
}
