import {fork} from 'node:child_process'
import {v2Registry} from '../systems/registry.mjs'
import {operationBuild} from './probe.mjs'
import {trialService} from '../data/storage/trial.mjs'
import {trialOwner} from '../runtime/trial.mjs'
import {openCurrentWriter} from '../data/upgrade/replay.mjs'
import {repairGuardedCatalogV2} from '../data/library/catalog.mjs'
import {previewImports as inspectImports} from '../data/library/import.mjs'
import {verifiedProgress} from '../data/preview.mjs'
import {staleSession} from '../data/storage/offline.mjs'

// Only confirmed repair and deliberate menu edits enter the writer path.
export async function withCatalogWriter(root, edit = repairGuardedCatalogV2, {registry} = {}) {
  const lease = await openCurrentWriter(root,{registry})
  try { return await edit(lease,{registry}) }
  finally { lease.close() }
}

export function previewImports(root, rows, {registry = v2Registry, inspect} = {}) {
  async function write(root, edit, {system}) {
    const evidence = await operationBuild(registry,system,'import',inspect)
    if (evidence.status !== 'ready') throw Error('Import unavailable.')
    return withCatalogWriter(root,edit,{registry})
  }
  return inspectImports(root,rows,write,verifiedProgress,{registry})
}

// The candidate controller offers a copy only after a positive stale-PID
// check. The action rechecks the source and never removes a session marker.
export function offlineChoice({game, root, path, registry = v2Registry, inspect}, verify, build) {
  if (!registry.authorize(game.system,'probe').allowed || !staleSession(root,game)) return null
  return {
    screen:'offline',
    message:'Close older players first. Choose Quit at Home, Ctrl+D in Tames or D in TermGBA. ' +
      'Copy this game to a separate folder. The original stays in place.',
    actions:['cancel','copy'],
    async choose(action, destination) {
      if (action === 'cancel') return {status:'cancelled'}
      if (action !== 'copy' || typeof destination !== 'string' || !destination.trim())
        throw Error('Choose a separate destination.')
      const evidence = await operationBuild(registry,game.system,'recover',inspect)
      if (!registry.authorize(game.system,'migrate',evidence).allowed) throw Error('Recovery unavailable.')
      const {migrateOffline} = await import('../data/upgrade/migrate.mjs')
      const result = await migrateOffline(game,root,destination,path,verify,build)
      return {status:'copied',...result}
    }
  }
}

// Migration verification may temporarily open a core. Do it in a short-lived
// process before the game runner starts, never in the keyboard controller.
export async function reconcileLibrary(root, paths = []) {
  const child = fork(new URL('./app.mjs', import.meta.url), ['reconcile'], {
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

export function startReconciliation(runPlayerTrial) {
  const trials = trialOwner(runPlayerTrial)
  process.once('disconnect',trials.close)
  process.once('message', async ({root, paths}) => {
    try {
      const evidence = await operationBuild(v2Registry,'gba','migrate')
      if (evidence.status !== 'ready') throw Error('Migration unavailable.')
      const {migrateLibrary} = await import('../data/upgrade/migrate.mjs')
      const results = await migrateLibrary(root, paths, trialService(trials.run))
      if (process.connected) process.send(results)
    } catch { process.exitCode = 1 }
    finally { if (process.connected) process.disconnect() }
  })
}
