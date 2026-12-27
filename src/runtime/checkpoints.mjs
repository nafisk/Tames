import {Worker, isMarkedAsUntransferable} from 'node:worker_threads'
import {sealSnapshot} from '../contracts/snapshot.mjs'
import {boundaryIdentity, checkBoundary} from '../contracts/records.mjs'
import {captureMoment} from './snapshot.mjs'
import {recoveryFailure} from '../data/storage/recovery.mjs'
import {trialOwner} from './trial.mjs'

function storageError(code) {
  return Object.assign(Error('Checkpoint could not be confirmed.'), {code})
}

// Coalesce on the producing side. A worker blocked in fsync cannot drain
// messages, so posting every snapshot there would create an unbounded queue.
export async function checkpointService(player, {root, game, session, onFailure, metrics, route, build, standby = false,
  trials = trialOwner(),
  launch = workerData => new Worker(new URL('../data/worker-entry.mjs', import.meta.url), {workerData})}) {
  if (!route && !player.describe().snapshots) return null
  const native = route ? build : player.describe().build
  const identity = boundaryIdentity(game,native)
  const worker = launch({root, game, identity, session, build:native, route, standby})
  let preparation, presented = !route, failedMoment, reserved = false
  const claim = standby && Promise.withResolvers()
  const ready = Promise.withResolvers(), joined = Promise.withResolvers()
  let state, active, queued, failed, closing = false, exited = false
  let nextSave, sequence = 0, serial = 0

  function status() {
    return {...state, sequence, active: active?.kind ?? null, pending: queued?.kind ?? null,
      failed: !!failed, nextSave, recovery: failed && state ? recoveryFailure(
        state.uncertain || exited ? 'uncertain' : 'save-failed', {operation:'save',
          durability:state.revision || state.launchCommitted ? 'verified' : 'none'}) : undefined}
  }
  function fail(error) {
    if (active) metrics?.save(0, 'failed')
    const first = !failed
    if (active?.op === 'submit') failedMoment = active.moment
    failed = error
    active?.reply.reject(error)
    queued?.reply.reject(error)
    active = queued = undefined
    if (!state && standby && !reserved) claim.reject(error)
    else if (!state) ready.reject(error)
    else if (first && !closing) onFailure?.(error)
  }
  worker.on('error', () => fail(storageError('EWORKER')))
  worker.once('exit', async code => {
    exited = true
    await trials.close()
    if (!closing || active) fail(storageError('EWORKER'))
    joined.resolve(code)
  })

  function send(job) {
    active = job
    const request = job.op === 'submit' ?
      {session, branch: state.branch, revision: state.revision, kind: job.kind,
        sequence: job.sequence, snapshot: job.snapshot, destination:job.destination} : job.receipt
    const transfer = new Set()
    for (const bytes of Object.values(job.keep ? {} : (job.snapshot?.payloads ?? {}))) {
      const buffer = bytes.buffer
      if (buffer instanceof ArrayBuffer && buffer.byteLength === bytes.byteLength &&
          !isMarkedAsUntransferable(buffer)) transfer.add(buffer)
    }
    try { worker.postMessage({op: job.op, id: job.id, request}, [...transfer]) }
    catch { fail(storageError('EWORKER')) }
  }

  let trial
  async function verify({request,reply}) {
    try {
      const {ticket} = request
      checkBoundary(ticket.identity,identity)
      if (trial || player || closing || standby || reserved || ticket.session !== session ||
          ticket.branch !== (state?.branch ?? 0) ||
          (state ? active?.op !== 'slots' || !['load','source','undo','adopt'].includes(ticket.kind)
                 : ticket.kind !== 'migrate'))
        throw storageError('ESTALE')
      trial = request
      const result = await trials.run(request)
      if (!closing) reply.postMessage(result)
    } catch {
      // Closing the reply port rejects this operation at the owner.
    } finally {
      if (trial === request) trial = undefined
      reply?.close()
    }
  }

  // Validate both halves before a queued operation inherits the writer's state.
  function confirms(job, {status:next, result, error}) {
    if (!Number.isSafeInteger(next.branch) || next.branch < state.branch ||
        !Number.isSafeInteger(next.revision) || next.revision < state.revision) return false
    if (job.op === 'slots') return true // Slot edits have their own branch barrier.
    const resume = job.op === 'resume' && !error
    if (next.branch !== state.branch + (resume ? 1 : 0)) return false
    if (error || !['submit','retry','resume'].includes(job.op)) return true
    const order = job.op === 'submit' ? job.sequence : state.sequence
    if (result?.session !== session || result.branch !== next.branch ||
        result.sequence !== order || next.sequence !== order || result.revision !== next.revision)
      return false
    if (resume) return !next.paused
    const barrier = job.op === 'retry' ? next.paused : job.kind === 'barrier'
    return next.revision === state.revision + (barrier ? 0 : 1) &&
      result.outcome === (barrier ? 'drained' : 'committed')
  }

  worker.on('message', message => {
    if (message.op === 'trial') return void verify(message)
    if (!state) {
      if (message.ready || message.reserved) {
        try { checkBoundary(message.identity,identity) }
        catch (error) { return fail(error) }
      }
      if (standby && message.reserved && message.session === session && !reserved) {
        reserved = true
        claim.resolve()
        return
      }
      if (!message.ready || message.status?.session !== session)
        return fail(Object.assign(storageError(message.error ?? 'EWORKER'),
          {owner:message.owner, report:message.report, settings:message.settings}))
      preparation = message.launch
      state = message.status
      nextSave = (message.resume?.activeMs ?? 0) + 5000
      ready.resolve(message.resume)
      return
    }
    if (!active || message.id !== active.id || message.status?.session !== session) return
    const job = active
    if (!confirms(job, message)) {
      state = {...state, uncertain:true}
      return fail(storageError('ESTALE'))
    }
    state = message.status
    if (message.error) return fail(storageError(message.error))
    if (job.op==='slots') {
      sequence = Math.max(sequence,state.sequence)
      if (message.result?.position) nextSave=message.result.position.activeMs+5000
    }
    if (job.op === 'resume') nextSave = job.activeMs + 5000
    if (metrics && job.started !== undefined)
      metrics.save(performance.now() - job.started, message.result?.outcome)
    active = undefined
    job.reply.resolve(message.result)
    if (queued && !failed) {
      const next = queued
      queued = undefined
      send(next)
    }
  })

  let resume
  async function initialize() {
    resume = await ready.promise
    // The structured clone format transmits Buffer instances as Uint8Arrays.
    if (resume) for (const [name, view] of Object.entries(resume.snapshot.payloads))
      resume.snapshot.payloads[name] = Buffer.from(view.buffer, view.byteOffset, view.byteLength)
  }
  async function activate() {
    if (!reserved || closing || exited) throw storageError('EORDER')
    reserved = false
    standby = false
    worker.postMessage({op:'activate', session})
    await initialize()
  }
  try {
    if (standby) {
      ready.promise.catch(() => {})
      await claim.promise
    } else await initialize()
  } catch (error) {
    closing = true
    await trials.close()
    await worker.terminate()
    throw error
  }

  async function publish(timing) {
    if (!preparation || presented || active || failed || closing || !player)
      throw storageError('EORDER')
    let snapshot
    try {
      if (preparation.initial) snapshot = captureMoment(player, {
        frameNumber:timing.frameNumber, activeMs:timing.activeMs, capturedAt:Date.now()})
    } catch (error) { fail(error); throw error }
    const job = {op:'present', kind:'present', id:++serial, receipt:snapshot, reply:Promise.withResolvers()}
    send(job)
    const result = await job.reply.promise
    presented = true
    return result
  }

  function save(kind, timing, keep = false, destination) {
    if (!['autosave', 'manual', 'barrier', 'switch', 'detach'].includes(kind) ||
        !presented || closing || failed || state.closed || state.paused ||
        (active && active.kind !== 'autosave') || (queued && queued.kind !== 'autosave'))
      return Promise.reject(storageError('EORDER'))
    const started = metrics && performance.now()
    let snapshot
    try {
      if (kind !== 'barrier') snapshot = captureMoment(player, {frameNumber: timing.frameNumber,
        activeMs: timing.activeMs, capturedAt: Date.now()})
    } catch (error) {
      // Do not invalidate a publication that is already in flight.
      failed = error
      queued?.reply.reject(error)
      queued = undefined
      onFailure?.(error)
      return Promise.reject(error)
    }
    const job = {op: 'submit', id: ++serial, sequence: ++sequence, kind, snapshot, started, keep, destination,
      moment: snapshot && {frameNumber:timing.frameNumber, activeMs:timing.activeMs},
      reply: Promise.withResolvers()}
    if (active) {
      metrics?.saveBacklog(1)
      if (queued) metrics?.save(0, 'superseded')
      queued?.reply.resolve({outcome: 'superseded', sequence: queued.sequence, branch: state.branch, session})
      queued = job
    } else send(job)
    return keep ? job.reply.promise.then(receipt => {
      if (receipt.outcome !== 'committed') throw storageError('EORDER')
      player = undefined
      return {snapshot:sealSnapshot(snapshot), frameNumber:timing.frameNumber, activeMs:timing.activeMs}
    }) : job.reply.promise
  }

  function automatic(timing, blur = false) {
    if (!presented || failed || closing || state.paused || state.closed || (active && active.kind !== 'autosave') ||
        (queued && queued.kind !== 'autosave') ||
        (!blur && timing.activeMs < nextSave)) return
    if (timing.activeMs >= nextSave) nextSave += 5000
    // The first failure is reported through onFailure, never retried by the timer.
    const result = save('autosave', timing)
    result.catch(() => {})
    return result
  }

  // Commands from the runner are ordered. Let publications already in
  // flight finish before the owner touches a preference file.
  async function preference(receipt) {
    while (active) await active.reply.promise
    if (!presented || !preparation || closing || exited || failed || state.closed || state.paused)
      throw storageError('EORDER')
    const job = {op:'preference',id:++serial,kind:'preference',receipt,
      reply:Promise.withResolvers()}
    send(job)
    const result = await job.reply.promise
    if (result.rejected) throw storageError('ESETTING')
    preparation.settings = result
    return result
  }

  // Claim the worker in the same turn as the final idle check. Awaiting
  // drain() first lets two waiters overwrite each other's active command.
  async function whenIdle(start) {
    while (active) await active.reply.promise
    if (!presented || closing || exited || failed || state.closed) throw storageError('EORDER')
    return start?.()
  }
  function slots(receipt) {
    return whenIdle(() => {
      const job={op:'slots',id:++serial,kind:'slots',receipt,reply:Promise.withResolvers()}
      send(job)
      return job.reply.promise
    })
  }

  function operation(op, receipt, activeMs) {
    if (active || closing || exited || (op === 'retry' ? !state.failed : !state.paused))
      throw storageError('EORDER')
    if (op === 'resume' && (!Number.isSafeInteger(activeMs) || activeMs < 0 ||
        !Number.isSafeInteger(activeMs + 5000) || receipt?.session !== session ||
        receipt.branch !== state.branch || receipt.revision !== state.revision ||
        receipt.sequence !== state.sequence)) throw storageError('EORDER')
    const job = {op, id: ++serial, kind: op, receipt, activeMs, started: metrics && performance.now(),
      reply: Promise.withResolvers()}
    if (op === 'retry') failed = undefined
    send(job)
    return job.reply.promise
  }

  async function recover(action, timing, destination) {
    if (!failed || active || closing || exited || !timing.paused ||
        !status().recovery.actions.includes(action)) throw storageError('EORDER')
    if (action === 'copy' || action === 'resume-1x') {
      const copy = action === 'copy'
      const snapshot = copy ? captureMoment(player, {frameNumber:timing.frameNumber,
        activeMs:timing.activeMs, capturedAt:Date.now()}) : undefined
      const job = {op:copy ? 'copy' : 'return', id:++serial, kind:action, receipt:{snapshot, destination},
        reply:Promise.withResolvers()}
      send(job)
      const result = await job.reply.promise
      if (copy) return result
      failed = failedMoment = undefined
      presented = true
      nextSave = timing.activeMs + 5000
      return result
    }
    if (action !== 'retry') throw storageError('EORDER')
    failed = undefined
    if (!presented) return publish(timing)
    // A delayed failure can belong to an older autosave. Finish any
    // outstanding durability barriers, then commit the actual frozen frame.
    let result
    if (state.failed) result = await operation('retry')
    if (!result || failedMoment?.frameNumber !== timing.frameNumber || failedMoment?.activeMs !== timing.activeMs)
      result = await save('manual', timing)
    failedMoment = undefined
    nextSave = timing.activeMs + 5000
    return result
  }

  async function close({abandon = false} = {}) {
    if (closing || exited) return joined.promise
    if (!abandon && (active || failed)) throw storageError('EORDER')
    closing = true
    await trials.close()
    if (reserved) {
      worker.postMessage({op:'cancel'})
    } else if (abandon && (!state || active)) {
      fail(storageError('ECLOSED'))
      await worker.terminate()
    } else worker.postMessage({op: 'release', request: {abandon}})
    return joined.promise
  }

  function takeResume() {
    const initial = resume
    resume = undefined
    return initial
  }
  function attach(core) {
    if (player || !state || !core.describe().snapshots) throw storageError('EORDER')
    player = core
  }
  return Object.freeze({status, takeResume, save:(kind,timing) => save(kind,timing), automatic, close,
    get preparation() { return preparation },
    attach, activate, publish, preference, drain:() => whenIdle(), slots, recover, park: timing => save('manual',timing,true),
    detach:(timing,destination) => save('detach', timing, false, destination),
    releaseCore() { player=undefined },
    retry: () => operation('retry'),
    resumeBranch: (receipt, timing) => operation('resume', receipt, timing?.activeMs)})
}
