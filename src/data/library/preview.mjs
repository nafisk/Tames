import fs from 'node:fs'
import {join} from 'node:path'
import {Worker, parentPort, workerData} from 'node:worker_threads'
import {setTimeout as delay} from 'node:timers/promises'
import {expectedBuild} from '../../systems/mgba/compat.mjs'
import {checkPrivateDirectory} from '../files.mjs'
import {inspectIndexes} from '../storage/index.mjs'
import {sessionParts} from '../session.mjs'
import {fingerprintId} from '../../contracts/records.mjs'
import {verifyGeneration} from '../storage/read.mjs'
import {rowAction} from './query.mjs'

const exists = path => fs.lstatSync(path,{throwIfNoEntry:false}) !== undefined

// This reader never initializes storage or takes the player's lock.
// A missing save for a known player is evidence of damage, not a new game.
function pointer(root,row,build) {
  const {game} = row
  const parts = sessionParts(game)
  if (!exists(root)) return {reason:'new'}
  root = fs.realpathSync(root)
  const unknown = {reason:'damaged-checkpoint'}
  const fresh = () => row.activity || row.legacy ||
    ['.json','.srm'].some(ext=>exists(join(root,game.digest+ext))) ? unknown : {reason:'new'}
  let dir = root
  for (const name of parts) {
    dir = join(dir,name)
    if (!exists(dir)) return fresh()
    checkPrivateDirectory(dir)
  }
  const state = inspectIndexes(dir,game)
  if (state.empty) return fresh()
  const index = state.current.index
  if (!state.paired || state.journal || index.migration?.phase === 'staged') return unknown
  if (index.revision === 0) {
    const folder = join(dir,'generations')
    if (exists(folder)) {
      checkPrivateDirectory(folder)
      if (fs.readdirSync(folder).length) return unknown
    }
    return fresh()
  }
  const ref = index.histories.find(entry=>entry.fingerprint===fingerprintId(build))?.current
  if (!ref) return unknown
  return {reason:'ready',dir,revision:index.revision,ref}
}

export function previewTag(root,row,build=expectedBuild) {
  try {
    const {reason,revision,ref} = pointer(root,row,build)
    return [row.key,reason,revision,ref?.id,ref?.hash].join(':')
  } catch { return row.key+':unreadable' }
}

export function readPreview({root,row,available,build=expectedBuild}) {
  let recovery,frame
  try {
    recovery = pointer(root,row,build)
    if (recovery.ref) {
      const {dir,ref} = recovery
      checkPrivateDirectory(join(dir,'generations'))
      const {manifest,payloads} = verifyGeneration(join(dir,'generations',ref.id),row.game,ref)
      if (fingerprintId(manifest.build)!==fingerprintId(build)) throw Error('Build mismatch')
      const {width,height,capturedAt,activeMs} = manifest
      frame = {width,height,capturedAt,activeMs,id:ref.hash,pixels:new Uint32Array(payloads.frame.buffer,
        payloads.frame.byteOffset,payloads.frame.length/4)}
    }
  } catch { recovery={reason:'damaged-checkpoint'} }
  return {action:rowAction(row,{available,recovery}),frame}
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
