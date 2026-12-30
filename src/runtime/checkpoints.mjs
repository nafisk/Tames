import {randomBytes} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {isPackedPicture} from '../contracts/receipt.mjs'
import {Worker, isMarkedAsUntransferable} from 'node:worker_threads'
import {generationSnapshot, sealSnapshot, verifySnapshot} from '../contracts/snapshot.mjs'
import {saveProfile} from '../systems/mgba/compat.mjs'
import {boundaryIdentity, checkBoundary, checkRef, checksum, limits} from '../contracts/records.mjs'
import {captureMoment} from './snapshot.mjs'
import {recoveryFailure} from '../data/storage/recovery.mjs'
import {checkTransitionPicture, transitionOperations} from '../data/storage/transition.mjs'

function storageError(code) {
  return Object.assign(Error('Checkpoint could not be confirmed.'), {code})
}

// Private paused-runner composition. The host closes the parked core and
// opens a restored one without stepping. Only this owner supplies ROM,
// captures and presentation callbacks, never a menu request.
export function slotCommandsV2(saves, {rom, paused, park, reopen, present, lookup}) {
  if (!saves.transition || ![paused, park, reopen, present].every(fn => typeof fn === 'function'))
    throw Error('Missing slot owner.')
  const uncertain = {status:'uncertain'}, unavailable = {status:'unavailable'}
  let pending, busy = false

  async function change(action, stamp, timing) {
    let frozen, parked, barrier, started, decision
    async function finish() {
      if (!frozen) {
        // A failed source save kept the core attached. Finish that save
        // only, then require a fresh confirmation before another load.
        if (saves.status().failed) await saves.recover('retry', timing)
        pending = undefined
        return unavailable
      }
      if (!parked) {
        await park()
        parked = true
      }
      barrier ??= saves.status().failed ? await saves.retry() : await saves.save('barrier')
      if (!decision) {
        const {frameNumber, activeMs, snapshot} = frozen
        const result = started ? saves.retryTransition() : saves.transition(barrier, action,
          {stamp, frameNumber, activeMs, hashes:snapshot.hashes}, present)
        started = true
        const reply = await result
        if (reply.outcome === 'uncertain') return uncertain
        decision = reply
      }
      // A local open can fail after a durable decision. Never repeat the
      // trial or reuse buffers from a failed native restore on retry.
      const position = structuredClone(decision.position)
      for (const [part, bytes] of Object.entries(position.snapshot.payloads))
        position.snapshot.payloads[part] = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      saves.attach(await reopen(position))
      pending = undefined
      return decision.outcome === 'completed' ? {status:'completed'} : unavailable
    }
    pending = finish
    frozen = await saves.park(timing)
    return finish()
  }

  return async request => {
    if (busy) return uncertain
    busy = true
    try {
      const {action, stamp, revision, number, confirmed, name} = request
      if (action === 'exit') {
        const state = saves.status()
        if (confirmed !== 'exit' || !(pending || state.failed || state.uncertain)) return unavailable
        await saves.close({abandon:true})
        pending = undefined
        return {status:'discarded'}
      }
      if (pending) return action === 'retry' ? await pending() : uncertain
      const {player, timing:{paused:stopped, frameNumber, activeMs}} = paused()
      if (stopped !== true || !player.describe().snapshots) return unavailable
      const timing = {paused:true, frameNumber, activeMs}
      if (action === 'retry' && saves.status().failed) {
        await saves.recover('retry',timing)
        return unavailable
      }
      await saves.drain()
      const command = {action, stamp, revision, number, confirmed, name}
      if (action === 'keep' || action === 'reset') command.copyTo = request.copyTo
      if (action === 'reset') command.replaceBackup = request.replaceBackup
      if (['load','undo','reset','restore'].includes(action)) {
        const result = await saves.slots({...command, rom})
        if (result.status !== 'prepared') return result
        return await change(action, stamp, timing)
      }
      if (action === 'save' || action === 'replace')
        command.snapshot = captureMoment(player, {...timing, capturedAt:Date.now()}, lookup)
      return await saves.slots(command)
    } catch {
      return pending || saves.status().failed ? uncertain : unavailable
    } finally { busy = false }
  }
}

// Coalesce on the producing side. A worker blocked in fsync cannot drain
// messages, so posting every snapshot there would create an unbounded queue.
export async function checkpointService(player, {root, game, session, onFailure, metrics, route, build, standby = false,
  trials, lookup = saveProfile,
  launch = workerData => new Worker(new URL('../data/worker-entry.mjs', import.meta.url), {workerData})}) {
  if (!route && !player.describe().snapshots) return null
  const native = route ? build : player.describe().build
  const identity = boundaryIdentity(game,native)
  let worker = launch({root, game, identity, session, build:native, route, standby})
  let preparation, switchTag, presented = !route, failedMoment, reserved = false
  const claim = standby && Promise.withResolvers()
  const ready = Promise.withResolvers()
  let joined = Promise.withResolvers(), proof, failedKind, replacement
  let state, active, queued, failed, closing = false, exited = false
  let transitions, change, original
  let nextSave, rolling, sequence = 0, serial = 0

  // After an off-cycle exit or load, bring a crash checkpoint forward
  // if necessary to capture the next ten-second boundary exactly once.
  function schedule(activeMs) {
    nextSave = activeMs + (rolling ? Math.min(5000, 10000 - activeMs % 10000) : 5000)
  }

  function status() {
    let recovery = failed && state ? recoveryFailure(
      state.uncertain || exited ? 'uncertain' : 'save-failed', {operation:'save',
        durability:state.revision || state.launchCommitted ? 'verified' : 'none'}) : undefined
    // A changed file or rejected import consumes the launch ticket. Never retry it.
    if (switchTag && !presented && ['EIDENTITY','EIMPORT'].includes(failed?.code))
      recovery = {...recovery,actions:['confirm-exit'],explanation:'Could not verify the game file. Exit and reopen it.'}
    return {...state, sequence, active: active?.kind ?? null, pending: queued?.kind ?? null,
      failed: !!failed, nextSave, recovery}
  }
  function fail(error) {
    if (active) metrics?.save(0, 'failed')
    const first = !failed
    if (active?.op === 'submit') {
      failedMoment = active.moment
      failedKind = active.kind
    }
    failed = error
    active?.reply.reject(error)
    queued?.reply.reject(error)
    active = queued = undefined
    if (!state && standby && !reserved) claim.reject(error)
    else if (!state) ready.reject(error)
    else if (first && !closing) onFailure?.(error)
  }
  function watch() {
    worker.on('message', receive)
    worker.on('error', () => {
      if (state) state = {...state, uncertain:true}
      fail(storageError('EWORKER'))
    })
    worker.once('exit', async code => {
      exited = true
      if (closing || !proof) await trials?.close()
      if (!closing || active) fail(storageError('EWORKER'))
      joined.resolve(code)
    })
  }
  watch()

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
    if (job.op === 'submit') proof = failedKind = undefined
    const observe = rolling && (job.op === 'submit' || job.op === 'retry')
    try { worker.postMessage({op: job.op, id: job.id, request, ...(observe && {observe})}, [...transfer]) }
    catch {
      // A synchronous clone failure never sent the ticket. Keep the barrier usable.
      if (job.op === 'transition') {
        active = change = undefined
        job.reply.reject(storageError('EWORKER'))
      } else fail(storageError('EWORKER'))
    }
  }

  let trial
  async function verify({request,reply}) {
    try {
      const {ticket} = request
      checkBoundary(ticket.identity,identity)
      const upgrade = active?.op === 'transition' && ['load','undo','restore'].includes(change?.ticket.operation) &&
        ticket.kind === 'upgrade'
      const restore = active?.op === 'transition' && change?.ticket.operation === 'restore' &&
        ticket.kind === 'restore'
      const reset = active?.op === 'transition' && change?.ticket.operation === 'reset' &&
        ticket.kind === 'reset' && !change.booted
      if (trial || player || closing || standby || reserved || ticket.session !== session ||
          ticket.branch !== (state?.branch ?? 0) ||
          (state ? !['slots','transition'].includes(active?.op) ||
            !upgrade && !reset && !restore && !['load','source','undo','adopt'].includes(ticket.kind) ||
            active.op === 'transition' && (!active.present || ticket.revision !== state.revision)
                 : ticket.kind !== 'migrate'))
        throw storageError('ESTALE')
      if (reset) {
        if (!change.seed.state || ['state','frame','battery','clock'].some(part =>
            change.seed[part] !== request.input?.hashes?.[part])) throw storageError('ESTALE')
        change.booted = true
      }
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

  async function transitionPicture({request, reply}) {
    const job = active
    if (job?.op !== 'transition' || closing || trial || !state.paused || !job.present ||
        request?.session !== session || request.branch !== change.ticket.id ||
        request.revision !== change.ticket.revision + 1) return reply?.close()
    const present = job.present
    job.present = undefined
    job.painting = true
    try {
      if (!isPackedPicture(request.frame)) throw storageError('ESTALE')
      checkRef(request.ref)
      const {width, height, aspect, pixels} = request.frame
      const shown = {session, branch:request.branch, ref:{...request.ref}, frameNumber:request.frameNumber,
        width, height, aspect, hash:checksum(pixels)}
      const proof = await present(request)
      if (closing || active !== job) return
      checkTransitionPicture(shown, proof)
      reply.postMessage(proof)
      change.shown = shown
    } catch {
      // A closed reply port cancels the candidate, including a failed paint.
    } finally {
      job.painting = false
      reply?.close()
    }
  }

  function confirmsTransition(next, result) {
    const {ticket, shown} = change
    if (result?.id !== ticket.id || result.operation !== ticket.operation ||
        result.session !== session || result.sequence !== ticket.sequence || next.sequence !== ticket.sequence ||
        result.branch !== next.branch || result.revision !== next.revision) return false
    if (result.outcome === 'uncertain')
      return next.paused && next.uncertain && next.branch === ticket.branch && next.revision === ticket.revision
    const committed = result.outcome === 'completed'
    if ((!committed && result.outcome !== 'rolled-back') || next.paused || next.uncertain ||
        next.branch !== ticket.branch + 1 || next.revision !== ticket.revision + Number(committed)) return false
    try {
      const {frameNumber, activeMs, snapshot} = result.position
      checkRef(result.ref)
      const {manifest} = result
      const expected = committed ? shown?.ref : original
      if (expected?.id !== result.ref.id || expected.hash !== result.ref.hash ||
          manifest.frameNumber !== frameNumber || manifest.activeMs !== activeMs ||
          !Number.isSafeInteger(activeMs + 5000)) return false
      const verified = generationSnapshot({manifest, payloads:snapshot.payloads},result.ref,lookup)
      verifySnapshot(verified, game, {build:committed ? native : manifest.build, width:manifest.width,
        height:manifest.height, clock:manifest.clock !== 'none', maxStateBytes:limits.state}, lookup)
      result.position.snapshot = verified
      return !committed || shown.frameNumber === frameNumber && shown.hash === verified.hashes.frame &&
        shown.width === verified.width && shown.height === verified.height &&
        (manifest.version !== 2 || shown.aspect === verified.aspect)
    } catch { return false }
  }

  // Validate both halves before a queued operation inherits the writer's state.
  function confirms(job, {status:next, result, error}) {
    if (!Number.isSafeInteger(next.branch) || next.branch < state.branch ||
        !Number.isSafeInteger(next.revision) || next.revision < state.revision) return false
    if (job.op === 'transition' || job.op === 'retryTransition')
      return !error && confirmsTransition(next, result)
    if (job.op === 'slots') return true // Slot edits have their own branch barrier.
    const resume = job.op === 'resume' && !error
    if (next.branch !== state.branch + (resume ? 1 : 0)) return false
    if (job.op === 'return' && next.paused && !error) return false
    if (error && ['submit','retry'].includes(job.op))
      return next.revision === state.revision && (!next.failed ||
        next.sequence === (job.op === 'submit' ? job.sequence : state.sequence))
    if (error || !['submit','retry','resume'].includes(job.op)) return true
    const order = job.op === 'submit' ? job.sequence : state.sequence
    if (result?.session !== session || result.branch !== next.branch ||
        result.sequence !== order || next.sequence !== order || result.revision !== next.revision)
      return false
    if (resume) return !next.paused
    const kind = job.op === 'retry' ? failedKind : job.kind
    const barrier = kind === 'barrier'
    if (rolling && (next.failed || next.uncertain || next.paused !== barrier ||
        next.closed !== (kind === 'detach' || kind === 'switch'))) return false
    if (transitions && barrier) {
      if (!next.paused) return false
      try { checkRef(result.original) } catch { return false }
    }
    return next.revision === state.revision + (barrier ? 0 : 1) &&
      result.outcome === (barrier ? 'drained' : 'committed')
  }

  function receive(message) {
    if (message.op === 'publishing') {
      const notice = message.proof
      if (rolling && active && message.id === active.id && ['submit','retry'].includes(active.op) &&
          notice?.session === session && notice.branch === state.branch && notice.revision === state.revision + 1 &&
          notice.kind === (active.op === 'submit' ? active.kind : failedKind) &&
          notice.sequence === (active.op === 'submit' ? active.sequence : state.sequence))
        proof = notice
      return
    }
    if (message.op === 'trial') return void verify(message)
    if (transitions && message.op === 'transitionPicture') return void transitionPicture(message)
    if (!state) {
      if (message.ready || message.reserved) {
        try { checkBoundary(message.identity,identity) }
        catch (error) { return fail(error) }
      }
      if (standby && message.reserved && message.session === session && !reserved) {
        reserved = true
        switchTag = message.switchTag
        claim.resolve()
        return
      }
      if (!message.ready || message.status?.session !== session)
        return fail(Object.assign(storageError(message.error ?? 'EWORKER'),
          {owner:message.owner, report:message.report, settings:message.settings}))
      transitions = message.transitions === true
      preparation = message.launch
      state = message.status
      rolling = message.v2 === true
      schedule(message.resume?.activeMs ?? 0)
      ready.resolve(message.resume)
      return
    }
    if (!active || message.id !== active.id) return
    if (message.status?.session !== session) {
      if (active.op !== 'transition' && active.op !== 'retryTransition') return
      state = {...state, uncertain:true}
      return fail(storageError('ESTALE'))
    }
    const job = active
    if (!confirms(job, message)) {
      state = {...state, uncertain:true}
      return fail(storageError('ESTALE'))
    }
    state = message.status
    if (message.error) return fail(storageError(message.error))
    // A missing shortcut reply cannot undo a verified save or silently
    // promise automatic launch. Keep the committed ticket for recovery.
    if (rolling && route && !route.demo && (job.kind === 'detach' || job.op === 'retry' && failedKind === 'detach') &&
        !['kept','restored','cleared','stale','library-failed','unconfirmed'].includes(message.result.shortcut?.status))
      message.result.shortcut = {status:'unconfirmed'}
    if (job.op === 'submit' || job.op === 'retry' || job.op === 'return') proof = failedKind = undefined
    if (transitions && message.result?.outcome === 'drained') original = {...message.result.original}
    if (job.op === 'transition' || job.op === 'retryTransition') {
      if (message.result.outcome !== 'uncertain') {
        schedule(message.result.position.activeMs)
        change.done = true
      }
    }
    if (job.op==='slots') {
      sequence = Math.max(sequence,state.sequence)
      if (message.result?.position) schedule(message.result.position.activeMs)
    }
    if (job.op === 'resume') {
      original = undefined
      schedule(job.activeMs)
    }
    if (metrics && job.started !== undefined)
      metrics.save(performance.now() - job.started, message.result?.outcome)
    active = undefined
    job.reply.resolve(message.result)
    if (queued && !failed) {
      const next = queued
      queued = undefined
      send(next)
    }
  }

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
    await trials?.close()
    await worker.terminate()
    throw error
  }

  async function publish(timing) {
    if (!preparation || presented || active || failed || closing || !player)
      throw storageError('EORDER')
    let snapshot
    try {
      if (preparation.initial) snapshot = captureMoment(player, {
        frameNumber:timing.frameNumber, activeMs:timing.activeMs, capturedAt:Date.now()}, lookup)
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
        change || (transitions && !player && kind !== 'barrier') ||
        (transitions && kind === 'barrier' && !state.revision && !active) ||
        (active && active.kind !== 'autosave') || (queued && queued.kind !== 'autosave'))
      return Promise.reject(storageError('EORDER'))
    const started = metrics && performance.now()
    let snapshot
    try {
      if (kind !== 'barrier') snapshot = captureMoment(player, {frameNumber: timing.frameNumber,
        activeMs: timing.activeMs, capturedAt: Date.now()}, lookup)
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
      return {snapshot:sealSnapshot(snapshot, lookup), frameNumber:timing.frameNumber, activeMs:timing.activeMs}
    }) : job.reply.promise
  }

  function automatic(timing, blur = false) {
    if (!presented || failed || closing || state.paused || state.closed || (transitions && !player) ||
        (active && active.kind !== 'autosave') || (queued && queued.kind !== 'autosave') ||
        (!blur && (timing.paused || timing.activeMs < nextSave))) return
    if (timing.activeMs >= nextSave)
      nextSave = (rolling ? timing.activeMs - timing.activeMs % 5000 : nextSave) + 5000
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
    if (!presented || closing || exited || failed || state.closed || change) throw storageError('EORDER')
    return start?.()
  }
  function slots(receipt) {
    return whenIdle(() => {
      const job={op:'slots',id:++serial,kind:'slots',receipt,reply:Promise.withResolvers()}
      send(job)
      return job.reply.promise
    })
  }

  // The caller parks the exact live moment first. A barrier supersedes
  // any queued autosave. A retry carries no input, trial or paint callback.
  function transition(barrier, operation, input, present) {
    if (active || player || closing || exited || failed || !state.paused || change || !original ||
        !transitionOperations.includes(operation) ||
        typeof present !== 'function' || barrier?.outcome !== 'drained' || barrier.session !== session ||
        barrier.branch !== state.branch || barrier.sequence !== state.sequence || barrier.revision !== state.revision)
      throw storageError('EORDER')
    const ticket = {session, branch:state.branch, sequence:state.sequence, revision:state.revision,
      operation, id:randomBytes(16).toString('hex')}
    change = {ticket}
    if (operation === 'reset') change.seed = {...input?.hashes}
    return sendTransition('transition', {...ticket, input}, present)
  }

  function retryTransition() {
    if (closing || exited || !change || state.sequence !== change.ticket.sequence) throw storageError('EORDER')
    if (active) {
      // Preparation can roll back without a picture. The worker orders this
      // query after the original operation. Neither trial nor paint may restart.
      if (trial || active.painting || !['transition','retryTransition'].includes(active.op))
        throw storageError('EORDER')
      const job = {op:'retryTransition', kind:'retryTransition', id:++serial,
        receipt:change.ticket, reply:active.reply}
      send(job)
      return job.reply.promise
    }
    change.done = false
    failed = undefined
    return sendTransition('retryTransition', change.ticket)
  }

  function sendTransition(op, receipt, present) {
    const job = {op, id:++serial, kind:op, receipt, present, reply:Promise.withResolvers()}
    send(job)
    return job.reply.promise
  }

  function operation(op, receipt, activeMs) {
    if (change || active || closing || exited || (op === 'retry' ? !state.failed : !state.paused))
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

  // A worker can die between publishing the index and sending its receipt.
  // Reclaim the existing game only on Retry. Neither launch nor the save
  // is submitted again. The replacement stays attached to the paused game.
  async function confirmLost() {
    const next = replacement = launch({root, game, identity, session, build:native, standby:true})
    const reply = Promise.withResolvers()
    const reject = () => reply.reject(storageError('EWORKER'))
    const timer = setTimeout(reject, 10000)
    next.once('error', reject)
    next.once('exit', reject)
    try {
      next.once('message', message => {
        try {
          checkBoundary(message.identity, identity)
          if (!message.reserved || message.session !== session || closing) return reject()
          next.once('message', reply.resolve)
          next.postMessage({op:'confirm', session, proof, flags:route?.flags})
        } catch { reject() }
      })
      const result = await reply.promise
      checkBoundary(result.identity, identity)
      const {branch, sequence:order, revision, kind, shortcut} = proof
      const closed = kind === 'detach' || kind === 'switch'
      const status = result.status
      if (closing || !isDeepStrictEqual(result.confirmed, proof) || status?.session !== session ||
          status.branch !== branch || status.sequence !== order || status.revision !== revision ||
          status.failed || status.paused || status.uncertain || status.closed !== closed)
        throw storageError('ESTALE')
      next.off('error', reject)
      next.off('exit', reject)
      worker = next
      joined = Promise.withResolvers()
      exited = false
      watch()
      state = status
      proof = undefined
      return {outcome:'committed', session, branch, sequence:order, revision,
        ...(closed && shortcut && {shortcut:{status:'unconfirmed'}})}
    } catch (error) {
      await next.terminate()
      throw error
    } finally {
      clearTimeout(timer)
      replacement = undefined
    }
  }

  async function recover(action, timing, destination) {
    if (change || !failed || active || closing || replacement || !timing.paused ||
        (exited && (action !== 'retry' || !proof)) ||
        (action === 'resume-1x' && state.paused) || !status().recovery.actions.includes(action))
      throw storageError('EORDER')
    if (action === 'copy' || action === 'resume-1x') {
      const copy = action === 'copy'
      const snapshot = copy ? captureMoment(player, {frameNumber:timing.frameNumber,
        activeMs:timing.activeMs, capturedAt:Date.now()}, lookup) : undefined
      const job = {op:copy ? 'copy' : 'return', id:++serial, kind:action, receipt:{snapshot, destination},
        reply:Promise.withResolvers()}
      send(job)
      const result = await job.reply.promise
      if (copy) return result
      failed = failedMoment = undefined
      presented = true
      schedule(timing.activeMs)
      return result
    }
    if (action !== 'retry') throw storageError('EORDER')
    const sameFrame = failedMoment?.frameNumber === timing.frameNumber && failedMoment?.activeMs === timing.activeMs
    if (presented && ((!exited && state.uncertain && !state.failed) ||
        (!sameFrame && ['detach','switch'].includes(failedKind)))) throw storageError('ESTALE')
    let result = exited && await confirmLost()
    failed = undefined
    if (!presented) return publish(timing)
    // A delayed failure can belong to an older autosave. Finish any
    // outstanding durability barriers, then commit the actual frozen frame.
    if (state.failed) result = await operation('retry')
    if (!result || !sameFrame) result = await save('manual', timing)
    failedMoment = undefined
    schedule(timing.activeMs)
    return result
  }

  async function close({abandon = false} = {}) {
    if (exited && !closing) {
      if (!abandon && failed) throw storageError('EORDER')
      closing = true
      await replacement?.terminate()
      await trials?.close()
    }
    if (closing || exited) return joined.promise
    if (!abandon && (active || failed || change && !change.done)) throw storageError('EORDER')
    closing = true
    await trials?.close()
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
    if (change && !change.done || player || !state || !core.describe().snapshots) throw storageError('EORDER')
    change = original = undefined
    player = core
  }
  return Object.freeze({status, takeResume, switchTag, save:(kind,timing) => save(kind,timing), automatic, close,
    // A reserved game learns its worker's capabilities only on activation.
    get transition() { return transitions ? transition : undefined },
    get retryTransition() { return transitions ? retryTransition : undefined },
    get preparation() { return preparation },
    attach, activate, publish, preference, drain:() => whenIdle(), slots, recover, park: timing => save('manual',timing,true),
    detach:(timing,destination) => save('detach', timing, false, destination),
    releaseCore() { player=undefined },
    retry: () => operation('retry'),
    resumeBranch: (receipt, timing) => operation('resume', receipt, timing?.activeMs)})
}
