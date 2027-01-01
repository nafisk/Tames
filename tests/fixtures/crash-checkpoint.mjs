// Only loaded by the crash test's isolated child. Observe the actual worker
// without adding fault injection or an environment switch to production.
import fs from 'node:fs'
import {basename, join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {syncBuiltinESMExports} from 'node:module'
import {deserialize} from 'node:v8'
import {Worker, workerData, isMainThread} from 'node:worker_threads'

if (!isMainThread) {
  const {occurrence,when}=workerData.stop
  delete workerData.stop
  let count=0,published=0
  for (const op of ['writeFileSync','fsyncSync','mkdtempSync','renameSync','unlinkSync']) {
    const call=fs[op]
    fs[op]=(...args)=>{
      if (op==='unlinkSync' && basename(args[0])!=='transition.json') return call(...args)
      const stop=()=>{
        fs.writeSync(1,JSON.stringify({op,occurrence,when,published})+'\n')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0)
        throw Error('Unexpected continuation after crash boundary.')
      }
      const hit=++count===occurrence
      if (hit && when==='before') stop()
      const result=call(...args)
      if (op==='renameSync' && basename(args[1])==='game.json') published++
      if (hit && when==='after') stop()
      return result
    }
  }
  syncBuiltinESMExports()
  await (await import('./legacy-runner.mjs')).startWorker()
}

export async function runWorker(root,stop) {
  const {checkpointService}=await import('../../src/runtime/checkpoints.mjs')
  const {trialOwner}=await import('../../src/runtime/trial.mjs')
  const {runTrial}=await import('./legacy-runner.mjs')
  const {rom,snapshot,timing}=deserialize(fs.readFileSync(join(process.cwd(),'position')))
  const player={describe:()=>({snapshots:true,build:snapshot.build}),capture:()=>snapshot}
  const service=await checkpointService(player,{game:snapshot.game,root,session:randomUUID(),trials:trialOwner(runTrial),
    launch:data=>new Worker(new URL(import.meta.url),{workerData:{...data,stop}})})
  try {
    if (stop.text==='undo') {
      // The main runner parks its core before handing a frozen slot to storage.
      service.releaseCore()
      const result=await service.slots({action:'undo',confirmed:'undo',rom,snapshot,timing,
        revision:service.status().revision})
      if (result.status!=='completed') throw Error('Undo did not finish')
    } else {
      const result=await service.save('autosave',timing)
      if (result.outcome!=='committed') throw Error('Missing save acknowledgment')
    }
  } finally { await service.close({abandon:true}) }
}
