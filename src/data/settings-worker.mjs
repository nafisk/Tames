import {parentPort, workerData} from 'node:worker_threads'
import {openSettingsV2} from './settings-writer.mjs'
import {openCurrentWriter} from './upgrade/replay.mjs'

// Menu only. A running game already has a storage worker that owns its lock.
if (parentPort && import.meta.main) {
  const owner = openSettingsV2({...workerData, prepare:openCurrentWriter})
  let revision = 0
  owner.watch(report => parentPort.postMessage({revision, report}))
  parentPort.on('message', async ({id, request}) => {
    if (!request) {
      await owner.close()
      parentPort.close()
      return
    }
    try {
      const report = await owner.command(request)
      revision = id
      parentPort.postMessage({id, report})
    } catch (error) {
      revision = id
      parentPort.postMessage({id, error:error.code ?? 'ESETTINGS'})
    }
  })
}
