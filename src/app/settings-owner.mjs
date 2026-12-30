import {Worker} from 'node:worker_threads'
import {openSettingsV2} from '../data/settings-writer.mjs'
import {openCurrentWriter} from '../data/upgrade/replay.mjs'

// Only the Windows controller has a verified file service outside a game.
// Keep the writer's serial queue and the same latest-edit contract as the worker.
function controllerSettings(options, changed) {
  const owner = openSettingsV2({...options, prepare:openCurrentWriter})
  let latest = 0, completed = 0, closing = false
  owner.watch(report => {
    if (!closing && completed === latest) changed(report, {external:true})
  })
  async function command(request) {
    if (closing || !request?.op) throw Error('Unavailable settings command.')
    const editId = ++latest
    try {
      const report = await owner.command(request)
      const current = editId === latest
      if (!closing && current) changed(report)
      return {...report, editId, current}
    } finally { completed = editId }
  }
  function close() {
    closing = true
    return owner.close()
  }
  return {command, close}
}

// Hand acknowledgments back to their callers, but paint only the newest
// revision. On exit, the worker drains all earlier edits before it closes.
export function menuSettings({root, system, flags}, changed = () => {}) {
  if (process.platform === 'win32') return controllerSettings({root,system,flags},changed)
  const worker = new Worker(new URL('../data/settings-worker.mjs', import.meta.url),
    {workerData:{root, system, flags}})
  const pending = new Map()
  let latest = 0, closing = false, failed
  worker.on('message', ({id, revision, report, error}) => {
    if (!id) {
      if (!closing && revision === latest) changed(report, {external:true})
      return
    }
    const receipt = pending.get(id)
    if (!receipt) return
    pending.delete(id)
    if (error) receipt.reject(Object.assign(Error('Cannot apply settings.'), {code:error}))
    else {
      const current = id === latest
      receipt.resolve({...report, editId:id, current})
      if (!closing && current) changed(report)
    }
  })
  const done = new Promise(resolve => {
    worker.on('error', error => { failed = error })
    worker.once('exit', code => {
      if (code || !closing || pending.size) failed ??= Error('Settings worker stopped.')
      for (const receipt of pending.values()) receipt.reject(failed)
      pending.clear()
      resolve()
    })
  })
  async function command(request) {
    if (closing || failed || !request?.op) throw failed ?? Error('Unavailable settings command.')
    const receipt = Promise.withResolvers()
    const id = latest + 1
    worker.postMessage({id, request})
    latest = id
    pending.set(id, receipt)
    return receipt.promise
  }
  async function close() {
    if (!closing && !failed) worker.postMessage({})
    closing = true
    await done
    if (failed) throw failed
  }
  return {command, close}
}
