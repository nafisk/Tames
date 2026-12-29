import {runChild} from '../../src/runtime/child.mjs'
import {loadAdapter, loadSound} from './mgba.mjs'
import {launchWorker} from './legacy-runner.mjs'
import {testRegistry, simulated, testConsole} from './console.mjs'

let consoleStats
runChild(testRegistry, system => {
  if (system === simulated.id) {
    const machine = testConsole()
    consoleStats = machine.stats
    return machine.adapter
  }
  return loadAdapter(system)
}, loadSound, () => consoleStats, launchWorker)
