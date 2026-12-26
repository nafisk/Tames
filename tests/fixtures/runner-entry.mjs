import {startRunner} from '../../src/runtime/runner-entry.mjs'
import {testRegistry, simulated, testConsole} from './console.mjs'

let consoleStats
await startRunner(testRegistry, system => {
  if (system === simulated.id) {
    const machine = testConsole()
    consoleStats = machine.stats
    return machine.adapter
  }
}, () => consoleStats)
