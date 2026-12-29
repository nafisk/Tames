import {fork} from 'node:child_process'
import {join} from 'node:path'
import {spawnWithBridge} from '../../src/systems/adapter.mjs'
import {v2Registry} from '../../src/systems/registry.mjs'
import {receiveTrial} from '../../src/runtime/trial.mjs'

export function candidateTrial(request, signal) {
  signal?.throwIfAborted()
  const root = join(import.meta.dirname,'../..')
  const entry = 'tests/fixtures/compatibility-trial.mjs'
  const paths = [entry, 'src/runtime/trial.mjs', 'src/contracts/', 'src/systems/']
  if (request.ticket.kind === 'reset') paths.push('src/runtime/frame.mjs')
  const {descriptor} = v2Registry.verifyBoundary(request.ticket.identity,{rom:request.rom})
  const child = spawnWithBridge(descriptor,({stamp,path}) => {
    return fork(new URL('./compatibility-trial.mjs', import.meta.url), [stamp], {
      env:{}, cwd:join(root, 'src/systems'), serialization:'advanced', stdio:['ignore','ignore','ignore','ipc'],
      execArgv:['--permission','--experimental-ffi','--allow-ffi','--allow-fs-read='+path,
        ...paths.map(file => '--allow-fs-read=' + join(root, file))]
    })
  })
  return receiveTrial(child, request, signal)
}
