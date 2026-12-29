import {Worker, parentPort, workerData} from 'node:worker_threads'
import {setTimeout as delay} from 'node:timers/promises'
import {statSync} from 'node:fs'
import {inspectIndexes, inspectIndexesV2, inspectPassiveIndexes, inspectOrphanV2} from './storage/index.mjs'
import {verifyGeneration, positionReader} from './storage/read.mjs'
import {sessionBusy} from './lock.mjs'
import {v2Registry} from '../systems/registry.mjs'
import {gameKey, previewCatalogV1} from './library/catalog.mjs'
import {libraryPreviewV2, previewTag as tag, readPreview as read} from './library/preview.mjs'
import {pastedPath, previewSelection as select} from './library/import.mjs'

const readers = Object.freeze({inspectIndexes, verifyGeneration})
export const previewTag = (root, row, build) => tag(readers, root, row, build)
export const readPreview = request => read(readers, request)

export function previewReaderV2(root,row,build = v2Registry.resolve(row.game.system).defaultBuild) {
  const inspect = (dir,game) => inspectPassiveIndexes(dir,game,() =>
    previewCatalogV1(root).entries.some(entry => !entry.hidden && entry.path === row.path &&
      gameKey(entry.game) === gameKey(game)))
  return libraryPreviewV2(inspect,positionReader(build),{inspectCartridge:inspectOrphanV2})
}

// Import still owns the game. Use the same full reads as the library,
// without starting a preview worker that would see our own session as busy.
export function verifiedProgress(root,row,build = v2Registry.resolve(row.game.system).defaultBuild) {
  const result = libraryPreviewV2(inspectIndexesV2,positionReader(build)).read({root,row})
  return (result.action === 'Resume' || result.action === 'Saves') && !!result.frame &&
    [...result.slots,result.undo,result.preReset].every(slot => !slot?.damaged && !slot?.incompatible)
}

export function previewServiceV2(root,{build,available = true,registry = v2Registry} = {}) {
  return {
    tagFor(row) {
      if (!available || !registry.has(row.game.system)) return 'unavailable'
      let file
      try { file = row.path && statSync(row.path,{bigint:true}) } catch {}
      let busy
      try { busy = sessionBusy(row.game,root) } catch { busy = 'unreadable' }
      return [previewReaderV2(root,row,build).tagFor(root,row),busy,file?.dev,file?.ino,file?.ctimeNs,file?.size].join(':')
    },
    read(row,tag,signal) {
      if (!available || !registry.has(row.game.system)) return {action:'Unavailable'}
      return loadPreview({root,row,build,available,version:2},signal)
    }
  }
}

export async function previewAdd(input, {root, cwd, system, copy = true} = {}) {
  return previewSelection(pastedPath(input, cwd), input, root, {system, copy})
}

export function previewSelection(path, input, root, options) {
  return select(readPreview, path, input, root, options)
}

// Delay full cartridge and checkpoint reads while arrows are moving.
// The page cancels the previous request when the selection changes.
export async function loadPreview(request,signal) {
  await delay(45,undefined,{signal})
  signal.throwIfAborted()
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

if (parentPort && workerData?.preview && import.meta.main) {
  const request = workerData.preview
  if (request.version === 2) {
    const {root,row,build} = request
    if (!v2Registry.has(row.game.system)) parentPort.postMessage({action:'Unavailable'})
    else {
      const busy = sessionBusy(row.game,root)
      parentPort.postMessage(previewReaderV2(root,row,build).read({...request,busy}))
    }
  } else parentPort.postMessage(readPreview(request))
}
