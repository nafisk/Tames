import {spawn} from 'node:child_process'
import {lstatSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {expectedAudioBuild} from '../systems/audio-compat.mjs'
import {bridgeEnvironment, checkedProbe, spawnWithBridge, windowsProbe} from '../systems/adapter.mjs'
import {v2Registry} from '../systems/registry.mjs'

const now = () => Number(process.hrtime.bigint()) / 1e6
const local = path => fileURLToPath(new URL(path, import.meta.url))

// Never inherit a terminal or forward child diagnostics. Even a successful
// probe is untrusted until the caller validates the entire response.
export function capture(command, args, timeout = 10000, descriptor, parent = Infinity) {
  const audioChild = process.platform === 'win32' && command === process.execPath &&
    args[2] === local('../systems/audio.mjs') && args[3] === 'endpoint'
  const deadline = Math.min(parent,now()+Math.min(timeout,10000))
  const reserve = Math.min(1000,timeout/10)
  const cutoff = deadline-2*reserve
  if (!(now() < cutoff)) return Promise.resolve({status:'timeout'})
  return new Promise(resolve => {
    const stdio = ['ignore','pipe','ignore']
    const launch = stage => spawn(command, args, {stdio,
      ...(audioChild && {env:{},cwd:local('../../'),windowsHide:true}),
      ...(stage && {argv0:'tames-core-probe',...bridgeEnvironment(stage)})})
    let child
    if (descriptor && process.platform === 'win32') {
      const {args,options} = windowsProbe(descriptor)
      child = spawn(process.execPath,args,{...options,stdio})
    } else child = descriptor ? spawnWithBridge(descriptor,launch) : launch()
    let output = Buffer.alloc(0), failure
    function stop(status) {
      if (failure) return
      failure = status
      if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM')
    }
    // A shorter caller limit includes the same shutdown stages.
    const cancel = setTimeout(() => stop('timeout'), Math.ceil(cutoff-now()))
    const force = setTimeout(() => {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    },Math.ceil(deadline-reserve-now()))
    const limit = setTimeout(() => resolve({status:'failed',unconfirmed:true}),Math.ceil(deadline-now()))
    child.on('error', err => stop(err.code === 'ENOENT' ? 'missing' : 'failed'))
    child.stdout.on('error', () => stop('failed'))
    child.stdout.on('data', chunk => {
      if (failure) return
      if (output.length + chunk.length > 2048) return stop('failed')
      output = Buffer.concat([output,chunk])
    })
    child.once('close', (code,signal) => {
      clearTimeout(cancel)
      clearTimeout(force)
      clearTimeout(limit)
      const status = failure ?? (now() >= cutoff ? 'timeout' : signal ? 'failed' : code === 0 ? 'ok' : code === 2 ? 'missing' :
        (descriptor || audioChild) && code === 3 ? 'incompatible' : 'failed')
      resolve(status === 'ok' ? {status, output:output.toString('utf8')} : {status})
    })
  })
}

// Invoked by build-core.sh before promotion. Normal preflight has no
// staging argument and never accepts a file path from its caller.
export async function inspectStage(name) {
  const {probeStagedCandidateBuild} = await import('../systems/mgba/load.mjs')
  return probeStagedCandidateBuild(name)
}

export const inspectCandidateStage = inspectStage

export async function inspectBuild({run = capture, ...request} = {}, registry = v2Registry, deadline = now()+10000) {
  try {
    const descriptor = v2Registry.verifyProbeRequest(Object.keys(request).length ? request : 'gba')
    const {system} = descriptor
    if (!registry.authorize(system,'probe').allowed) return {status:'unavailable'}
    if (registry.resolve(system).defaultBuildId !== descriptor.defaultBuildId) return {status:'incompatible'}
    const result = await run(process.execPath, ['--experimental-ffi', local('./probe.mjs'), system],10000,descriptor,deadline)
    if (result.status !== 'ok') return {status:['missing','timeout','incompatible'].includes(result.status)
      ? result.status : 'failed'}
    const {build} = checkedProbe(system,result.output)
    if (now() >= deadline-2000) return {status:'timeout'}
    const {adapter, revision, abi, serialization} = build
    return {status:'ready', adapter, revision:revision.slice(0,12), abi, serialization}
  } catch (error) { return {status:error.code === 'ENOENT' ? 'missing' : 'incompatible'} }
}

export const inspectCandidateBuild = inspectBuild

// The checkout build cannot replace a separately supplied, pinned core.
export function emulatorRepair(registry, system) {
  if (system === undefined && registry.ids.length === 1) system = registry.ids[0]
  const descriptor = registry.has(system) ? registry.resolve(system) : undefined
  return process.platform !== 'win32' && descriptor?.bridge && !descriptor.libretro
    ? 'Run npm run core from the Tames checkout, then try again.'
    : 'Restore this Tames build with its original emulator and retry.'
}

// A menu hint cannot authorize an operation. Ask the local inspector for
// the selected system again and reject evidence from any other build.
export async function operationBuild(registry, system, operation, inspect = inspectBuild, deadline = now()+10000) {
  if (!registry.authorize(system,'probe').allowed) return {status:'unavailable',system}
  try {
    const report = await inspect({system},registry,deadline)
    if (report.status !== 'ready') return {...report,system}
    const {defaultBuildId} = registry.resolve(system)
    // The local inspector verifies the selected build before returning its public summary.
    const evidence = {system,buildId:defaultBuildId,...report}
    if (registry.authorize(system,operation,evidence).allowed) return evidence
    return {status:'incompatible',system}
  } catch { return {status:'failed',system} }
}

function menuRevision(system) {
  const {bridge,libretro} = v2Registry.verifyProbeRequest(system)
  const folder = process.platform === 'win32' ? '../../images' : '../../.native'
  const dir = lstatSync(local(folder), {bigint:true})
  if (!dir.isDirectory()) return
  const stamp = [dir.dev,dir.ino,dir.ctimeNs]
  for (const name of libretro ? [bridge,libretro.core] : [bridge]) {
    const file = lstatSync(local(folder+'/' + name), {bigint:true})
    if (!file.isFile()) return
    stamp.push(file.dev,file.ino,file.ctimeNs)
  }
  return stamp.join('/')
}

// One controller's display hints only. Launch and doctor always probe independently.
export function menuBuildStatus(inspect = inspectBuild, revision = menuRevision) {
  const hints = new Map()
  return async ({system}) => {
    let stamp
    try { stamp = revision(system) } catch { /* The isolated probe diagnoses missing files. */ }
    const last = hints.get(system)
    if (stamp && last?.stamp === stamp) return last.pending
    const pending = Promise.resolve().then(() => inspect({system})).catch(() => ({status:'failed'}))
    const entry = {stamp,pending}
    hints.set(system, entry)
    const result = await pending
    if (result?.status !== 'ready' && hints.get(system) === entry) hints.delete(system)
    return result
  }
}

export async function inspectAudio({audio, run = capture} = {}) {
  const deadline = now()+10000
  if (process.platform === 'win32') {
    const {windowsAudio} = await import('../systems/registry.mjs')
    if (!windowsAudio || audio !== undefined) return {status:'missing'}
    const result = await run(process.execPath, ['--experimental-ffi','--no-global-search-paths',
      local('../systems/audio.mjs'),'endpoint'],10000,undefined,deadline)
    if (result.status !== 'ok') return {status:result.status}
    for (const [endpoint,status] of [[1,'available'],[0,'no-output'],[-1,'failed']])
      if (result.output === JSON.stringify({...expectedAudioBuild,endpoint})) return {status}
    return {status:'incompatible'}
  }
  if (audio === undefined) audio = local('../../.native/audio-probe')
  if (audio !== local('../../.native/audio-probe')) return {status:'missing'}
  const library = await run(process.execPath, ['--experimental-ffi', local('../systems/audio.mjs')],10000,undefined,deadline)
  if (library.status !== 'ok') return {status: library.status}
  if (library.output !== JSON.stringify(expectedAudioBuild)) return {status:'incompatible'}
  if (now() >= deadline-2000) return {status:'timeout'}
  const result = await run(audio, [],10000,undefined,deadline)
  if (result.status !== 'ok') return {status: result.status}
  const word = result.output.trim()
  return {status: ['available', 'no-output'].includes(word) ? word : 'failed'}
}

export const inspectCandidateAudio = inspectAudio

export async function inspectAudioStage(name) {
  const {probeStagedAudio} = await import('../systems/audio.mjs')
  return probeStagedAudio(name)
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw Error('Expected one system ID.')
    const {system,libretro} = v2Registry.verifyProbeRequest(process.argv[2])
    if (!v2Registry.authorize(system,'probe').allowed) throw Error('Probe unavailable.')
    const {probeCandidateBuild} = libretro ? await import('../systems/libretro.mjs') : await import('../systems/mgba/load.mjs')
    process.stdout.write(JSON.stringify(probeCandidateBuild(system).build))
  } catch (error) {
    process.exitCode = process.argv0 === 'tames-core-probe' ? 3 : error.code === 'ENOENT' ? 2 : 1
  }
}
