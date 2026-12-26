// The small constant-size stress cartridge exists only in this worker.
import {parentPort, workerData} from 'node:worker_threads'
import {runStorageWorker} from '../../src/data/storage/worker.mjs'
import {createRegistry} from '../../src/systems/registry.mjs'
import {systemProfile} from '../../src/systems/profile.mjs'
import {build} from './records.mjs'

const profile = systemProfile({
  id:'fixture', name:'Stress test', extension:'.fixture', firmware:'none',
  probe() { throw Error('Storage only.') },
  bindings:{a:'z'}, width:8, height:8, aspect:1, fps:60, channels:2,
  sampleRate:30000, clock:'none', memory:['none']
})
const systems = createRegistry([{profile, factory:'fixture', bridge:null, builds:[build]}])
await runStorageWorker(parentPort,workerData,undefined,systems)
