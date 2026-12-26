import {fork} from 'node:child_process'
import {trialService} from '../data/storage/trial.mjs'
import {trialOwner} from '../runtime/trial.mjs'

// Migration verification may temporarily open a core. Do it in a short-lived
// process before the game runner starts, never in the keyboard controller.
export async function reconcileLibrary(root, paths = []) {
  const child = fork(new URL('./v1-entry.mjs', import.meta.url), ['reconcile'], {
    execArgv:['--experimental-ffi'], stdio:['ignore','ignore','ignore','ipc'], serialization:'advanced'
  })
  return new Promise((resolve, reject) => {
    let results
    child.once('message', value => { results = value })
    child.once('error', reject)
    child.once('exit', code => {
      if (code === 0 && Array.isArray(results)) resolve(results)
      else reject(Object.assign(Error('Check library migration.'), {code:'ERECOVERY'}))
    })
    child.send({root, paths}, error => { if (error) child.kill() })
  })
}

export function startReconciliation() {
  const trials = trialOwner()
  process.once('disconnect',trials.close)
  process.once('message', async ({root, paths}) => {
    try {
      const {migrateLibrary} = await import('../data/upgrade/migrate.mjs')
      const results = await migrateLibrary(root, paths, trialService(trials.run))
      if (process.connected) process.send(results)
    } catch { process.exitCode = 1 }
    finally { if (process.connected) process.disconnect() }
  })
}
