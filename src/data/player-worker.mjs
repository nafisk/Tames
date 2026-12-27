import {parentPort,workerData} from 'node:worker_threads'
import {v2Registry} from '../systems/registry.mjs'
import {runStorageWorkerV2} from './storage/worker.mjs'
import {slotServiceV2} from './storage/slot-service.mjs'
import {openWriter} from './upgrade/replay.mjs'
import {prepareLaunchV2,reconcileGame} from './launch.mjs'
import {readArchive} from './library/selection.mjs'

if (!parentPort) throw Error('Private storage channel required.')
await runStorageWorkerV2(parentPort,workerData,v2Registry,
  {openWriter,prepareLaunchV2,reconcileGame,readArchive},undefined,slotServiceV2)
