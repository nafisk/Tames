// The installed runner and worker do not accept manual launch requests.
import {isMainThread, parentPort, workerData, Worker} from 'node:worker_threads'
import {createRegistry} from '../../src/systems/registry.mjs'
import {loadCandidateAdapter} from '../../src/systems/mgba/load.mjs'
import {candidateTrial} from './candidate-trial.mjs'

const systems = createRegistry([loadCandidateAdapter().descriptor])
if (isMainThread) {
  const {runChild} = await import('../../src/runtime/child.mjs')
  runChild(systems,loadCandidateAdapter,undefined,undefined,
    workerData => new Worker(new URL(import.meta.url),{workerData}),candidateTrial)
} else {
  const {runStorageWorkerV2} = await import('../../src/data/storage/worker.mjs')
  const {openWriter} = await import('../../src/data/upgrade/replay.mjs')
  const {prepareLaunchV2,reconcileGame} = await import('../../src/data/launch.mjs')
  const {readArchive} = await import('../../src/data/library/selection.mjs')
  await runStorageWorkerV2(parentPort,workerData,systems,{openWriter,prepareLaunchV2,reconcileGame,readArchive})
}
