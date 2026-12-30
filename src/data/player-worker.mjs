import {realpathSync} from 'node:fs'
import {parentPort,workerData} from 'node:worker_threads'
import {v2Registry} from '../systems/registry.mjs'
import {runStorageWorkerV2} from './storage/worker.mjs'
import {slotServiceV2} from './storage/slot-service.mjs'
import {openCurrentWriter, verifyCurrentFormat} from './upgrade/replay.mjs'
import {writerLease} from './upgrade/lease.mjs'
import {preparedRoot} from './root.mjs'
import {openSettingsV2} from './settings-writer.mjs'
import {prepareLaunchV2,reconcileGame,switchPosition} from './launch.mjs'
import {readArchive} from './library/selection.mjs'

// Neither receipt inspection nor a switch may prepare a home or replay an import.
async function reopen(root,{registry}) {
  const dir = process.platform === 'win32' ? root : realpathSync(root)
  if (!preparedRoot(dir, verifyCurrentFormat)) throw Error('Expected prepared storage.')
  return Object.freeze({...await writerLease(root, {verify:verifyCurrentFormat}),registry})
}

if (!parentPort) throw Error('Private storage channel required.')
if (process.platform === 'win32') await import('../systems/windows.mjs')
await runStorageWorkerV2(parentPort,workerData,v2Registry,
  {openWriter:openCurrentWriter,reopen,switchPosition,openSettingsV2,prepareLaunchV2,reconcileGame,readArchive},undefined,slotServiceV2)
