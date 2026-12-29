import {parentPort,workerData} from 'node:worker_threads'
import {v2Registry} from '../systems/registry.mjs'
import {runStorageWorkerV2} from './storage/worker.mjs'
import {slotServiceV2} from './storage/slot-service.mjs'
import {openWriter, verifyFormat} from './upgrade/replay.mjs'
import {writerLease} from './upgrade/lease.mjs'
import {preparedRoot} from './root.mjs'
import {openSettingsV2} from './settings-writer.mjs'
import {prepareLaunchV2,reconcileGame} from './launch.mjs'
import {readArchive} from './library/selection.mjs'

// Receipt inspection must never prepare a home or reconcile an import.
function reopen(root) {
  if (!preparedRoot(root, verifyFormat)) throw Error('Expected prepared storage.')
  return writerLease(root, {verify:verifyFormat})
}

if (!parentPort) throw Error('Private storage channel required.')
await runStorageWorkerV2(parentPort,workerData,v2Registry,
  {openWriter,reopen,openSettingsV2,prepareLaunchV2,reconcileGame,readArchive},undefined,slotServiceV2)
