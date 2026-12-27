import {fork} from 'node:child_process'
import {runnerFactory} from '../../src/app/controller.mjs'
import {testRegistry} from './console.mjs'
import {offlineChoice} from '../../src/app/reconcile.mjs'
import {trialService} from '../../src/data/storage/trial.mjs'
import {runTrial} from '../../src/runtime/trial.mjs'
import {storageRoot} from '../../src/data/root.mjs'

export function offlineController(env,game,path) {
  return offlineChoice({root:storageRoot(env),game,path},trialService(runTrial))
}

export const testRunner = runnerFactory(testRegistry, (args, options) =>
  fork(new URL('./runner-entry.mjs', import.meta.url), args, options))
