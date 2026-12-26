import {startRunner} from '../../src/runtime/child.mjs'
import {testRegistry, simulated, testConsole} from './console.mjs'

let consoleStats
startRunner(testRegistry, async system => {
  if (system === simulated.id) {
    const machine = testConsole()
    consoleStats = machine.stats
    return machine.adapter
  }
  const {loadAdapter} = await import('../../src/systems/mgba/load.mjs')
  return loadAdapter(system)
}, () => consoleStats)
