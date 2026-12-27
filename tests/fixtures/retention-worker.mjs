// Only this worker accepts the synthetic storage build for GBA.
import {parentPort, workerData} from 'node:worker_threads'
import {runStorageWorker} from '../../src/data/storage/worker.mjs'
import {createRegistry} from '../../src/systems/registry.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {build} from './records.mjs'

const systems = createRegistry([{profile:gba, factory:'fixture', bridge:null, builds:[build]}])
await runStorageWorker(parentPort,workerData,undefined,systems)
