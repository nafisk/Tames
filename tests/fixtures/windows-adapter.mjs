import {fork} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {fields,hash,number} from '../../src/contracts/records.mjs'
import {checkTrialRequest} from '../../src/runtime/trial.mjs'
import {registry} from '../../src/systems/registry.mjs'
import {windowsChild} from '../../src/systems/windows-role.mjs'

// Compose only in the disposable QA tree, before inventory and launcher pins.
// The test child still runs as the exact trial entry, with the same bindings,
// token restriction, read list and single IPC exchange as a real restore.
export function adapterTrialSource(source) {
  const main = 'if (import.meta.main) serveTrial(check)'
  if (source.split(main).length !== 2) throw Error('Unexpected trial entry.')
  return source.replace(main,() => 'if (import.meta.main) serveTrial('+exercise.toString()+')')
}

// Runs inside trial.mjs, using its imports and ticket checks.
async function exercise(request) {
  fields(request,['ticket','rom','input'])
  const {ticket,rom,input} = request
  checkTrialTicket(ticket)
  if (process.platform !== 'win32' || ticket.identity.system !== process.argv[2] ||
      !Buffer.isBuffer(rom) || rom.buffer instanceof SharedArrayBuffer) throw failure()
  const {descriptor} = registry.verifyBoundary(ticket.identity,{rom})
  if (ticket.kind === 'source') number(input,1,600)
  else if (ticket.kind === 'restore') checkTrialRequest(request,registry)
  else throw failure()
  const {openTrialAdapter} = descriptor.libretro
    ? await import('../systems/libretro.mjs') : await import('../systems/mgba/load.mjs')
  const player = openTrialAdapter(ticket.identity,rom)
  try {
    let frame
    if (ticket.kind === 'source') {
      for (let i=0; i<input; i++) frame = player.step([])
    } else frame = player.restore(input)
    const first = checksum(frame.pixels)
    const snapshot = player.capture()
    if (first !== snapshot.hashes.frame) throw failure()
    const next = checksum(player.step(['a']).pixels)
    return {ticket,snapshot,first,next}
  } finally { player.close() }
}

// Import this fixture from the private QA tree. Each call owns a fresh child.
// Source input is a bounded frame count, restore input is its returned snapshot.
export async function windowsAdapter(request) {
  fields(request,['system','rom','input'])
  const {system,rom,input} = request
  if (process.platform !== 'win32' || !Buffer.isBuffer(rom) ||
      rom.buffer instanceof SharedArrayBuffer) throw Error('Expected Windows QA bytes.')
  const {descriptor,identity} = registry.prepareBoundary({system,rom})
  const kind = typeof input === 'number' ? 'source' : 'restore'
  const ticket = {session:randomUUID(),operation:randomUUID(),branch:0,revision:0,identity,kind}
  if (kind === 'source') number(input,1,600)
  else checkTrialRequest({ticket,input},registry)
  const child = fork(new URL('../../src/runtime/trial.mjs',import.meta.url),[system],{
    ...windowsChild(descriptor,'trial'),serialization:'advanced',stdio:['ignore','ignore','ignore','ipc']
  })
  return new Promise((resolve,reject) => {
    let answer, failed = false
    const stop = () => {
      failed = true
      if (child.pid && child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    }
    const timer = setTimeout(stop,9000)
    const limit = setTimeout(() => reject(Error('Adapter exit unconfirmed.')),10000)
    child.on('error',stop)
    child.on('message',(reply,handle) => {
      try {
        if (failed || answer || handle || !isDeepStrictEqual(reply.ticket,ticket)) return stop()
        fields(reply,['ticket','snapshot','first','next'])
        hash(reply.next)
        checkTrialRequest({ticket,input:reply.snapshot},registry)
        if (reply.first !== reply.snapshot.hashes.frame ||
            (kind === 'restore' && reply.first !== input.hashes.frame)) return stop()
        answer = reply
      } catch { stop() }
    })
    child.once('close',(code,signal) => {
      clearTimeout(timer)
      clearTimeout(limit)
      if (failed || !answer || code !== 0 || signal) reject(Error('Adapter check failed.'))
      else resolve(answer)
    })
    try { child.send({ticket,rom,input},error => { if (error) stop() }) }
    catch { stop() }
  })
}
