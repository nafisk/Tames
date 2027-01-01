// Exercise the candidate worker against the separate slot launch fixture.
import {isMainThread, parentPort, workerData, Worker} from 'node:worker_threads'
import {createRegistry} from '../../src/systems/registry.mjs'
import {candidateTrial} from './candidate-trial.mjs'

const {loadCandidateAdapter} = await import('../../src/systems/mgba/load.mjs')
const systems = createRegistry([loadCandidateAdapter().descriptor])
if (isMainThread) {
  const {loadCandidateAudio} = await import('../../src/systems/audio.mjs')
  const {runChild} = await import('../../src/runtime/child.mjs')
  runChild(systems,loadCandidateAdapter,loadCandidateAudio,undefined,
    workerData => new Worker(new URL(import.meta.url),{workerData}),candidateTrial)
} else if (process.env.TAMES_TEST_THREE_SLOT === '1') {
  const {runStorageWorker} = await import('../../src/data/storage/worker.mjs')
  const {prepareLaunch} = await import('../../src/data/launch.mjs')
  await runStorageWorker(parentPort,workerData,prepareLaunch,systems)
} else {
  const {runStorageWorkerV2} = await import('../../src/data/storage/worker.mjs')
  const {openCurrentWriter:openWriter} = await import('../../src/data/upgrade/replay.mjs')
  const {prepareLaunchV2,reconcileGame} = await import('../../src/data/launch.mjs')
  const {readArchive} = await import('../../src/data/library/selection.mjs')
  const {slotServiceV2} = await import('../../src/data/storage/slot-service.mjs')
  await runStorageWorkerV2(parentPort,workerData,systems,
    {openWriter,prepareLaunchV2,reconcileGame,readArchive},undefined,slotServiceV2)
}
