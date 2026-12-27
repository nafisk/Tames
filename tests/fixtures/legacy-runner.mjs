// Exercise earlier serialization and protocol behavior only in the regression suite.
import {fork} from 'node:child_process'
import {registry} from '../../src/systems/registry.mjs'
import {runnerFactory} from '../../src/app/controller.mjs'

export const openRunner = runnerFactory(registry,(args,options)=>fork(new URL(import.meta.url),args,options))

if (import.meta.main) {
  if (!process.send) throw Error('Private game channel required.')
  const {startRunner}=await import('../../src/runtime/runner-entry.mjs')
  await startRunner()
}
