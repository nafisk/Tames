import {fork} from 'node:child_process'
import {runnerFactory} from '../../src/app/controller.mjs'
import {testRegistry} from './console.mjs'
import {offlineChoice} from '../../src/app/reconcile.mjs'
import {trialService} from '../../src/data/storage/trial.mjs'
import {runTrial} from '../../src/runtime/trial.mjs'
import {storageRoot} from '../../src/data/root.mjs'
import {createRegistry} from '../../src/systems/registry.mjs'
import {loadCandidateAdapter} from '../../src/systems/mgba/load.mjs'
import {candidateTrial} from './candidate-trial.mjs'

export function offlineController(env,game,path,{candidate = false} = {}) {
  if (candidate) {
    const {descriptor} = loadCandidateAdapter(game.system)
    const verify = trialService(candidateTrial,undefined,undefined,createRegistry([descriptor]))
    return offlineChoice({root:storageRoot(env),game,path},verify,descriptor.defaultBuild)
  }
  return offlineChoice({root:storageRoot(env),game,path},trialService(runTrial))
}

export const testRunner = runnerFactory(testRegistry, (args, options) =>
  fork(new URL('./runner-entry.mjs', import.meta.url), args, options))
