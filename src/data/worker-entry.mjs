import {parentPort, workerData} from 'node:worker_threads'
import {runStorageWorker} from './storage/worker.mjs'

// Keep save-only sessions independent of launch, migration and the catalog.
// Resolve launch lazily, after the owner has activated its reservation.
async function prepare(lock, build, route) {
  const {prepareLaunch} = await import('./launch.mjs')
  return prepareLaunch(lock, build, route)
}

await runStorageWorker(parentPort, workerData, prepare)
