// Exercise earlier serialization and protocol behavior only in the regression suite.
import {fork} from 'node:child_process'
import {join} from 'node:path'
import {isMainThread, parentPort, workerData, Worker} from 'node:worker_threads'
import {runnerFactory} from '../../src/app/controller.mjs'
import {registry as player} from '../../src/systems/registry.mjs'
import {checkTrialRequest, receiveTrial} from '../../src/runtime/trial.mjs'
import {trialService as service} from '../../src/data/storage/trial.mjs'
import {registry, spawnWithBridge, loadAdapter, loadSound} from './mgba.mjs'

export const trialService = (run,session,branch,systems = registry) => service(run,session,branch,systems)

export function runTrial(request, signal, deadline) {
  signal?.throwIfAborted()
  const {descriptor} = registry.verifyBoundary(request.ticket.identity,{rom:request.rom})
  checkTrialRequest(request,registry)
  const root = join(import.meta.dirname,'../..')
  const entry = join(import.meta.dirname,'mgba.mjs')
  const child = spawnWithBridge(descriptor,({stamp,path}) => fork(entry,[stamp],{
    env:{},cwd:join(root,'src/systems'),serialization:'advanced',stdio:['ignore','ignore','ignore','ipc'],
    execArgv:['--permission','--experimental-ffi','--allow-ffi','--allow-fs-read='+path,'--allow-fs-read='+entry,
      ...['src/runtime/trial.mjs','src/contracts/','src/systems/'].map(file => '--allow-fs-read='+join(root,file))]
  }))
  return receiveTrial(child,request,signal,deadline,registry)
}

export const launchWorker = workerData => new Worker(new URL(import.meta.url),{workerData})
export async function startWorker() {
  const {runStorageWorker} = await import('../../src/data/storage/worker.mjs')
  const {prepareLaunch} = await import('../../src/data/launch.mjs')
  await runStorageWorker(parentPort,workerData,prepareLaunch,registry)
}

export function fixtureRunner(systems, entry) {
  const open = runnerFactory(systems,(args,options) => fork(entry,args,options),
    {stage:spawnWithBridge,trial:runTrial})
  return async options => {
    const {identity,rom,route,system = systems.ids[0]} = options
    // A historical route still has to match the selected bytes and current build.
    if (route && identity && player.has(system) && player.acceptsBuild(system,identity.buildId)) {
      player.verifyBoundary(identity,{rom})
      options = {...options,identity:systems.prepareBoundary({system,rom,digest:identity.digest}).identity}
    }
    return open({...options,system})
  }
}
export const openRunner = fixtureRunner(registry,new URL(import.meta.url))

if (import.meta.main) {
  if (!isMainThread) await startWorker()
  else {
    if (!process.send) throw Error('Private game channel required.')
    const {runChild} = await import('../../src/runtime/child.mjs')
    runChild(registry,loadAdapter,loadSound,undefined,launchWorker)
  }
}
