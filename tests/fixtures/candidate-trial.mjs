import {fork} from 'node:child_process'
import {join} from 'node:path'
import {receiveTrial} from '../../src/runtime/trial.mjs'

export function candidateTrial(request, signal) {
  signal?.throwIfAborted()
  const root = join(import.meta.dirname,'../..')
  const entry = 'tests/fixtures/compatibility-trial.mjs'
  const paths = [entry, 'src/runtime/trial.mjs', 'src/contracts/', 'src/systems/', '.native/']
  if (request.ticket.kind === 'reset') paths.push('src/runtime/frame.mjs')
  const child = fork(new URL('./compatibility-trial.mjs', import.meta.url), [], {
    env:{}, cwd:join(root, 'src/systems'), serialization:'advanced', stdio:['ignore','ignore','ignore','ipc'],
    execArgv:['--permission','--experimental-ffi','--allow-ffi',
      ...paths.map(path => '--allow-fs-read=' + join(root, path))]
  })
  return receiveTrial(child, request, signal)
}
