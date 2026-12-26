import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {verifyBuildFor, verifyProbeRequest} from '../systems/registry.mjs'

const local = path => fileURLToPath(new URL(path, import.meta.url))

// Never inherit a terminal or forward child diagnostics. Even a successful
// probe is untrusted until the caller validates the entire response.
export function capture(command, args, timeout = 2000) {
  return new Promise(resolve => {
    const child = spawn(command, args, {stdio: ['ignore', 'pipe', 'ignore']})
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
    child.once('close', code => finish(code === 0 ? 'ok' : code === 2 ? 'missing' : 'failed'))
  })
}

// Invoked by build-core.sh before promotion. Normal preflight has no
// staging argument and never accepts a file path from its caller.
export async function inspectStage(name) {
  const {probeStagedBuild} = await import('../systems/mgba/load.mjs')
  return probeStagedBuild(name)
}

export async function inspectBuild({system = 'gba', run = capture, ...extra} = {}) {
  try { verifyProbeRequest({system,...extra}) }
  catch { return {status:'incompatible'} }
  const result = await run(process.execPath, ['--experimental-ffi', local('./probe.mjs'), system])
  if (result.status !== 'ok') return {status: result.status}
  try {
    const {adapter, revision, abi, serialization} = verifyBuildFor(system,JSON.parse(result.output)).build
    return {status: 'ready', adapter, revision: revision.slice(0, 12), abi, serialization}
  } catch { return {status: 'incompatible'} }
}

export async function inspectAudio({audio = local('../../.native/audio-probe'), run = capture} = {}) {
  const result = await run(audio, [])
  if (result.status !== 'ok') return {status: result.status}
  const word = result.output.trim()
  return {status: ['available', 'no-output'].includes(word) ? word : 'failed'}
}

if (import.meta.main) {
  const {existsSync} = await import('node:fs')
  try {
    if (process.argv.length !== 3) throw Error('Expected one system ID.')
    const {system} = verifyProbeRequest(process.argv[2])
    const {bridgePathFor, probeBuild} = await import('../systems/mgba/load.mjs')
    if (!existsSync(bridgePathFor(system))) process.exitCode = 2
    else process.stdout.write(JSON.stringify(probeBuild(system).build))
  } catch { process.exitCode = 1 }
}
