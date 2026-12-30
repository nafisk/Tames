import {Worker, parentPort, workerData} from 'node:worker_threads'
import {setTimeout as delay} from 'node:timers/promises'
import {statSync} from 'node:fs'
import {inspectIndexes, inspectIndexesV2, inspectPassiveIndexes, inspectOrphanV2} from './storage/index.mjs'
import {verifyGeneration, positionReader} from './storage/read.mjs'
import {verifyManagedOwnership} from './library/managed.mjs'
import {sessionBusy} from './lock.mjs'
import {fingerprintId} from '../contracts/records.mjs'
import {saveProfile} from '../systems/mgba/compat.mjs'
import {v2Registry} from '../systems/registry.mjs'
import {gameKey, previewCatalogV1} from './library/catalog.mjs'
import {libraryPreviewV2, previewTag as tag, readPreview as read} from './library/preview.mjs'
import {pastedPath, previewSelection as select} from './library/import.mjs'

const readers = Object.freeze({inspectIndexes, verifyGeneration})
export const previewTag = (root, row, build) => tag(readers, root, row, build)
export const readPreview = request => read(readers, request)

// As in the worker, only historical sources use the compatibility reader.
function previewPositions(registry, game, build) {
  const {system} = game
  const {defaultBuild, defaultBuildId} = registry.resolve(system)
  return positionReader(build ?? defaultBuild, undefined, (id, source) =>
    id === system && fingerprintId(source) === defaultBuildId
      ? registry.saveProfile(id, source) : saveProfile(id, source))
}

export function previewReaderV2(root,row,build,registry = v2Registry) {
  const inspect = (dir,game) => inspectPassiveIndexes(dir,game,() =>
    previewCatalogV1(root).entries.some(entry => !entry.hidden && entry.path === row.path &&
      gameKey(entry.game) === gameKey(game)))
  return libraryPreviewV2(inspect,previewPositions(registry,row.game,build),{registry,inspectCartridge:inspectOrphanV2})
}

// Import still owns the game. Use the same full reads as the library,
// without starting a preview worker that would see our own session as busy.
export function verifiedProgress(root,row,build,registry = v2Registry) {
  const result = libraryPreviewV2(inspectIndexesV2,previewPositions(registry,row.game,build),{registry}).read({root,row})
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
      return [previewReaderV2(root,row,build,registry).tagFor(root,row),busy,file?.dev,file?.ino,file?.ctimeNs,file?.size].join(':')
    },
    read(row,tag,signal) {
      if (!registry.has(row.game.system)) return {action:'Unavailable'}
      return loadPreview({root,row,build,available,version:2},signal,registry)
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
export async function loadPreview(request,signal,registry = v2Registry) {
  await delay(45,undefined,{signal})
  signal.throwIfAborted()
  // Windows passive reads use the controller's pinned file service.
  if (request.version === 2 && (process.platform === 'win32' || registry !== v2Registry))
    return readPassivePreview(request,registry)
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

function readPassivePreview(request,registry) {
  const {root,row,build} = request
  if (!registry.has(row.game.system)) return {action:'Unavailable'}
  const busy = sessionBusy(row.game,root)
  if (request.available === false) {
    if (busy) return {action:'Busy'}
    return {action:'Recover',removable:!!row.managedCopy && verifyManagedOwnership(root,row,{registry}).verified}
  }
  return previewReaderV2(root,row,build,registry).read({...request,busy})
}

if (parentPort && workerData?.preview && import.meta.main) {
  const request = workerData.preview
  parentPort.postMessage(request.version === 2 ? readPassivePreview(request,v2Registry) : readPreview(request))
}
