import {fork} from 'node:child_process'
import {runnerFactory} from '../../src/app/controller.mjs'
import {candidateBuild} from '../../src/systems/mgba/compat.mjs'
import {createRegistry, registry} from '../../src/systems/registry.mjs'

// Staged PTYs and device checks use the same child and verified build.
export const systems = createRegistry([{profile:registry.profile('gba'),factory:'mgba-gba-candidate',
  bridge:'bridge.dylib',builds:[candidateBuild]}])
export const openRunner = runnerFactory(systems, (args,options) =>
  fork(new URL('./slot-launch.mjs',import.meta.url),args,options), {allowSlot:true})

// The original recovery menu reads three-slot indexes with the installed
// serializer. Write and reopen those indexes with the same verified core.
export const openRecoveryRunner = runnerFactory(systems, (args,options) =>
  fork(new URL('./slot-launch.mjs',import.meta.url),args,
    {...options,env:{...options.env,TAMES_TEST_THREE_SLOT:'1'}}))
