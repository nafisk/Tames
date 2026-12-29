import {fixtureRunner,runTrial,trialService} from './legacy-runner.mjs'
import {testRegistry} from './console.mjs'
import {offlineChoice} from '../../src/app/reconcile.mjs'
import {storageRoot} from '../../src/data/root.mjs'
import {createRegistry} from '../../src/systems/registry.mjs'
import {loadCandidateAdapter} from '../../src/systems/mgba/load.mjs'
import {candidateTrial} from './candidate-trial.mjs'
import {expectedBuild} from '../../src/systems/mgba/compat.mjs'

export function offlineController(env,game,path,{candidate = false} = {}) {
  if (candidate) {
    const {descriptor} = loadCandidateAdapter(game.system)
    const verify = trialService(candidateTrial,undefined,undefined,createRegistry([descriptor]))
    return offlineChoice({root:storageRoot(env),game,path},verify,descriptor.defaultBuild)
  }
  return offlineChoice({root:storageRoot(env),game,path},trialService(runTrial),expectedBuild)
}

export const testRunner = fixtureRunner(testRegistry,new URL('./runner-entry.mjs',import.meta.url))
