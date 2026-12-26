import {Worker, parentPort, workerData} from 'node:worker_threads'
import {setTimeout as delay} from 'node:timers/promises'
import {inspectIndexes} from './storage/index.mjs'
import {verifyGeneration} from './storage/read.mjs'
import {previewTag as tag, readPreview as read} from './library/preview.mjs'
import {pastedPath, previewSelection as select} from './library/import.mjs'

const readers = Object.freeze({inspectIndexes, verifyGeneration})
export const previewTag = (root, row, build) => tag(readers, root, row, build)
export const readPreview = request => read(readers, request)

export async function previewAdd(input, {root, cwd, system, copy = true} = {}) {
  return previewSelection(pastedPath(input, cwd), input, root, {system, copy})
}

export function previewSelection(path, input, root, options) {
  return select(readPreview, path, input, root, options)
}

// Delay full cartridge and checkpoint reads while arrows are moving.
// The page allows one request in flight and replaces queued selections.
export async function loadPreview(request,signal) {
  await delay(45,undefined,{signal})
  return new Promise((resolve,reject)=>{
    const worker = new Worker(new URL(import.meta.url),{workerData:{preview:request},execArgv:[]})
    const stop = () => { void worker.terminate() }
    signal.addEventListener('abort',stop,{once:true})
    worker.once('error',reject)
    worker.once('message',resolve)
    worker.once('exit',()=>{
      signal.removeEventListener('abort',stop)
      reject(Error('Preview stopped'))
    })
  })
}

if (parentPort && workerData?.preview && import.meta.main)
  parentPort.postMessage(readPreview(workerData.preview))
