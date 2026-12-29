// Inject stalls in the real worker only. The parent's event loop stays free.
import fs from 'node:fs'
import zlib from 'node:zlib'
import {syncBuiltinESMExports} from 'node:module'
import {workerData} from 'node:worker_threads'

const gate = new Int32Array(workerData.gate)
const {fail} = workerData
delete workerData.gate
delete workerData.fail
const compress = zlib.deflateRawSync, sync = fs.fsyncSync
function wait(stage) {
  Atomics.store(gate, 0, stage)
  Atomics.notify(gate, 0)
  while (Atomics.load(gate, 1) < stage) {
    const prior = Atomics.load(gate, 1)
    if (prior < stage && Atomics.wait(gate, 1, prior, 10000) === 'timed-out') throw Error('Missing release')
  }
}

let writing = false
zlib.deflateRawSync = (...args) => {
  if (!writing) {
    writing = true
    wait(1)
  }
  return compress(...args)
}
fs.fsyncSync = fd => {
  if (writing && Atomics.load(gate, 0) === 1) {
    wait(2)
    if (fail) throw Object.assign(Error('Disk full'), {code: 'ENOSPC'})
  }
  return sync(fd)
}
syncBuiltinESMExports()
await (await import('./legacy-runner.mjs')).startWorker()
