import {Worker, isMarkedAsUntransferable} from 'node:worker_threads'
import {captureMoment} from './snapshot.mjs'

function storageError(code) {
  return Object.assign(Error('Checkpoint could not be confirmed.'), {code})
}

// Coalesce on the producing side. A worker blocked in fsync cannot drain
// messages, so posting every snapshot there would create an unbounded queue.
export async function checkpointService(player, {root, game, session, onFailure, metrics, route, build,
  launch = workerData => new Worker(new URL('../storage/worker.mjs', import.meta.url), {workerData})}) {
  if (!route && !player.describe().snapshots) return null
  const worker = launch({root, game, session, build: route ? build : player.describe().build, route})
  let preparation, presented = !route
  const ready = Promise.withResolvers(), joined = Promise.withResolvers()
  let state, active, queued, failed, closing = false, exited = false
  let nextSave, sequence = 0, serial = 0

  function status() {
    return {...state, sequence, active: active?.kind ?? null, pending: queued?.kind ?? null,
      failed: !!failed, nextSave}
  }
  function fail(error) {
    if (active) metrics?.save(0, 'failed')
    const first = !failed
    failed = error
    active?.reply.reject(error)
    queued?.reply.reject(error)
    active = queued = undefined
    if (!state) ready.reject(error)
    else if (first && !closing) onFailure?.(error)
  }
  worker.on('error', () => fail(storageError('EWORKER')))
  worker.once('exit', code => {
    exited = true
    if (!closing || active) fail(storageError('EWORKER'))
    joined.resolve(code)
  })

  function send(job) {
    active = job
    const request = job.op === 'submit' ?
      {session, branch: state.branch, revision: state.revision, kind: job.kind,
        sequence: job.sequence, snapshot: job.snapshot} : job.receipt
    const transfer = new Set()
    for (const bytes of Object.values(job.snapshot?.payloads ?? {})) {
      const buffer = bytes.buffer
      if (buffer instanceof ArrayBuffer && buffer.byteLength === bytes.byteLength &&
          !isMarkedAsUntransferable(buffer)) transfer.add(buffer)
    }
    try { worker.postMessage({op: job.op, id: job.id, request}, [...transfer]) }
    catch { fail(storageError('EWORKER')) }
  }

  worker.on('message', message => {
    if (!state) {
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
    if (message.error) {
      state = message.status
      return fail(storageError(message.error))
    }
    const job = active
    if (job.op === 'submit' && (message.result?.branch !== state.branch ||
        message.result?.sequence !== job.sequence || message.result?.session !== session))
      return fail(storageError('ESTALE'))
    state = message.status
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
  try {
    resume = await ready.promise
    // The structured clone format transmits Buffer instances as Uint8Arrays.
    if (resume) for (const [name, view] of Object.entries(resume.snapshot.payloads))
      resume.snapshot.payloads[name] = Buffer.from(view.buffer, view.byteOffset, view.byteLength)
  } catch (error) {
    closing = true
    await worker.terminate()
    throw error
  }

  async function publish(timing) {
    if (!preparation || presented || active || failed || closing || !player)
      throw storageError('EORDER')
    const snapshot = preparation.initial ? captureMoment(player, {
      frameNumber:timing.frameNumber, activeMs:timing.activeMs, capturedAt:Date.now()}) : undefined
    const job = {op:'present', kind:'present', id:++serial, receipt:snapshot, reply:Promise.withResolvers()}
    send(job)
    const result = await job.reply.promise
    presented = true
    return result
  }

  function save(kind, timing) {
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
    const job = {op: 'submit', id: ++serial, sequence: ++sequence, kind, snapshot, started,
      reply: Promise.withResolvers()}
    if (active) {
      metrics?.saveBacklog(1)
      if (queued) metrics?.save(0, 'superseded')
      queued?.reply.resolve({outcome: 'superseded', sequence: queued.sequence, branch: state.branch, session})
      queued = job
    } else send(job)
    return job.reply.promise
  }

  function automatic(timing, blur = false) {
    if (failed || closing || state.paused || state.closed || (active && active.kind !== 'autosave') ||
        (queued && queued.kind !== 'autosave') ||
        (!blur && timing.activeMs < nextSave)) return
    if (timing.activeMs >= nextSave) nextSave += 5000
    // The first failure is reported through onFailure, never retried by the timer.
    const result = save('autosave', timing)
    result.catch(() => {})
    return result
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

  async function close({abandon = false} = {}) {
    if (closing || exited) return joined.promise
    if (!abandon && (active || failed)) throw storageError('EORDER')
    closing = true
    if (abandon && active) {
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
    if (player || !preparation || !core.describe().snapshots) throw storageError('EORDER')
    player = core
  }
  return Object.freeze({status, takeResume, save, automatic, close, preparation, attach, publish,
    retry: () => operation('retry'),
    resumeBranch: (receipt, timing) => operation('resume', receipt, timing?.activeMs)})
}
