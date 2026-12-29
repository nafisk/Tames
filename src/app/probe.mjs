import {spawn} from 'node:child_process'
import {lstatSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {expectedAudioBuild} from '../systems/audio-compat.mjs'
import {spawnWithBridge} from '../systems/adapter.mjs'
import {v2Registry} from '../systems/registry.mjs'

const local = path => fileURLToPath(new URL(path, import.meta.url))

// Never inherit a terminal or forward child diagnostics. Even a successful
// probe is untrusted until the caller validates the entire response.
export function capture(command, args, timeout = 2000, descriptor) {
  return new Promise(resolve => {
    const launch = stage => spawn(command, args, {stdio: ['ignore', 'pipe', 'ignore'],
      ...(stage && {argv0:'tames-core-probe',env:{...process.env,TAMES_CORE_STAMP:stage.stamp}})})
    const child = descriptor ? spawnWithBridge(descriptor,launch) : launch()
    let output = '', ended = false
    function finish(status) {
      if (ended) return
      ended = true
      clearTimeout(timer)
      child.stdout.destroy()
      if (status !== 'ok') child.kill('SIGKILL')
      resolve(status === 'ok' ? {status, output} : {status})
    }
    const timer = setTimeout(() => finish('timeout'), timeout)
    child.once('error', err => finish(err.code === 'ENOENT' ? 'missing' : 'failed'))
    child.stdout.on('error', () => finish('failed'))
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (output.length + chunk.length > 2048) return finish('failed')
      output += chunk
    })
    child.once('close', code => finish(code === 0 ? 'ok' : code === 2 ? 'missing' :
      descriptor && code === 3 ? 'incompatible' : 'failed'))
  })
}

// Invoked by build-core.sh before promotion. Normal preflight has no
// staging argument and never accepts a file path from its caller.
export async function inspectLegacyStage(name) {
  const {probeStagedBuild} = await import('../systems/mgba/load.mjs')
  return probeStagedBuild(name)
}

export async function inspectStage(name) {
  const {probeStagedCandidateBuild} = await import('../systems/mgba/load.mjs')
  return probeStagedCandidateBuild(name)
}

export const inspectCandidateStage = inspectStage

export async function inspectGbStage(name) {
  const {probeStagedGbBuild} = await import('../systems/mgba/load.mjs')
  return probeStagedGbBuild(name)
}

export async function inspectBuild({run = capture, ...request} = {}) {
  try {
    const descriptor = v2Registry.verifyProbeRequest(Object.keys(request).length ? request : 'gba')
    const {system} = descriptor
    const result = await run(process.execPath, ['--experimental-ffi', local('./probe.mjs'), system],2000,descriptor)
    if (result.status !== 'ok') return {status:['missing','timeout','incompatible'].includes(result.status)
      ? result.status : 'failed'}
    const build = JSON.parse(result.output)
    if (JSON.stringify(build) !== result.output) return {status:'incompatible'}
    const {adapter, revision, abi, serialization} = v2Registry.verifyBuild(system,build).build
    return {status: 'ready', adapter, revision: revision.slice(0, 12), abi, serialization}
  } catch (error) { return {status:error.code === 'ENOENT' ? 'missing' : 'incompatible'} }
}

export const inspectCandidateBuild = inspectBuild

function menuRevision(system) {
  const {bridge} = v2Registry.verifyProbeRequest(system)
  const dir = lstatSync(local('../../.native'), {bigint:true})
  const file = lstatSync(local('../../.native/' + bridge), {bigint:true})
  if (!dir.isDirectory() || !file.isFile()) return
  return [dir.dev,dir.ino,dir.ctimeNs,file.dev,file.ino,file.ctimeNs].join('/')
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

export async function inspectAudio({audio = local('../../.native/audio-probe'), run = capture} = {}) {
  const library = await run(process.execPath, ['--experimental-ffi', local('../systems/audio.mjs')])
  if (library.status !== 'ok') return {status: library.status}
  if (library.output !== JSON.stringify(expectedAudioBuild)) return {status:'incompatible'}
  const result = await run(audio, [])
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
    const {system} = v2Registry.verifyProbeRequest(process.argv[2])
    const {probeCandidateBuild} = await import('../systems/mgba/load.mjs')
    process.stdout.write(JSON.stringify(probeCandidateBuild(system).build))
  } catch (error) {
    process.exitCode = process.argv0 === 'tames-core-probe' ? 3 : error.code === 'ENOENT' ? 2 : 1
  }
}
