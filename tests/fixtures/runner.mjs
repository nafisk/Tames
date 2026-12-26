import {fork} from 'node:child_process'
import {runnerFactory} from '../../src/app/controller.mjs'
import {testRegistry} from './console.mjs'

export const testRunner = runnerFactory(testRegistry, (args, options) =>
  fork(new URL('./runner-entry.mjs', import.meta.url), args, options))
