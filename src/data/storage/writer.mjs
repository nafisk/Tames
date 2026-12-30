import {randomUUID} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {setImmediate as yieldTurn} from 'node:timers/promises'
import {join} from 'node:path'
import {prepareGeneration, prepareGenerationV2, readGeneration} from './generation.mjs'
import {ownedGame} from '../lock.mjs'
import {syncDirectory} from '../files.mjs'
import {checkSaveOwner, checkpointIndex, classifyIndexes, classifyIndexesV2, initializeIndex, initializeIndexV2,
  publishIndex, publishIndexV2, retryPublication} from './index.mjs'
import {fingerprintId} from '../../contracts/records.mjs'
import {saveProfile} from '../../systems/mgba/compat.mjs'
import {pruneGenerations, pruneGenerationsV2, retainGeneration} from './retention.mjs'

const kinds = ['autosave', 'manual', 'detach', 'switch', 'barrier']

// A barrier transfers the frozen position to Load, Undo or import. Only
// resumeBranch can reopen admission, after the owner has resolved the change.
export function saveWriter(lock, options = {}) {
  return queueWriter(lock, options)
}

export function saveWriterV2(lock, options) {
  if (!options?.positions?.destination) throw Error('Missing save destination.')
  return queueWriter(lock, options, options.positions)
}

function queueWriter(lock, {schedule = yieldTurn, session = randomUUID(), compress = false, confirmed}, positions) {
  const game = ownedGame(lock)
  const lookup = positions?.saveProfile ?? saveProfile
  lookup(game.system,positions?.build)
  const classify = positions ? classifyIndexesV2 : classifyIndexes
  const initialize = positions ? initializeIndexV2 : initializeIndex
  const prepare = positions ? prepareGenerationV2 : prepareGeneration
  const publish = positions ? publishIndexV2 : publishIndex
  const prune = positions ? pruneGenerationsV2 : pruneGenerations
  function validate(index) {
    if (!positions || !index.revision) return 0
    const current = positions.read(lock.dir, index)
    if (!current) throw Error('Select an existing position before saving.')
    return current.manifest.activeMs
  }
  // A recovered receipt already verified and synced this exact pair.
  // Opening a replacement must never bootstrap a missing index.
  let head = confirmed?.index ?? initialize(lock)
  validate(head)
  let revision = head.revision
  let branch = confirmed?.branch ?? 0, sequence = confirmed?.sequence ?? 0
  let active, queued, failed, paused, closed = confirmed?.closed ?? false, cleanupDue = true

  function status() {
    return {session, branch, revision, sequence, active: active?.kind ?? null,
      pending: queued?.kind ?? null, failed: !!failed, paused: !!paused, closed}
  }

  function confirm(job) {
    if (active !== job || closed || job.session !== session || job.branch !== branch ||
        job.expected !== revision) throw Error('Stale save completion')
  }

  async function run(job) {
    active = job
    try {
      await schedule(job.sequence)
      confirm(job)
      checkSaveOwner(lock)
      let outcome, cleanup
      if (job.kind === 'barrier') {
        const base = initialize(lock)
        if (base.revision !== job.expected || (positions && !isDeepStrictEqual(base, head)))
          throw Error('Save revision changed')
        paused = job.sequence
        outcome = 'drained'
      } else {
        let index
        if (job.candidate && classify(lock).uncertain) {
          index = retryPublication(lock, job.candidate)
        } else {
          const base = initialize(lock, job.staged)
          if (base.revision !== job.expected || (positions && !isDeepStrictEqual(base, head)))
            throw Error('Save revision changed')
          const previousMs = validate(base)
          if (cleanupDue && !job.staged) {
            // Reclaim a prior abandoned stage before retrying a full disk.
            // Cleanup failure cannot cancel a save that can still succeed.
            try { prune(lock, lookup) } catch {}
          }
          const current = positions ? base.automatic.ref : base.histories.find(h => h.fingerprint === job.key)?.current
          if (job.staged) {
            // Repeat the failed durability barrier without needing a
            // second generation's worth of free disk space.
            if (process.platform !== 'win32') syncDirectory(join(lock.dir, 'generations'))
            const {manifest} = readGeneration(lock, job.staged, lookup)
            if (manifest.parent !== (current?.id ?? null)) throw Error('Staged save parent changed.')
          } else job.stage(lock, current?.id, ref => {
            job.staged = ref
            job.release = retainGeneration(lock, ref)
          })
          confirm(job)
          const timing = positions && job.kind !== 'manual' && {previousMs, activeMs:job.activeMs}
          const next = checkpointIndex(base, job.build, job.staged, timing)
          validate(next)
          job.candidate = next
          index = publish(lock, base, next, lookup)
        }
        confirm(job)
        if (index.revision !== job.expected + 1) throw Error('Stale save revision')
        job.release?.()
        head = index
        revision = index.revision
        if (job.kind === 'detach' || job.kind === 'switch') closed = true
        outcome = 'committed'
        try { cleanup = prune(lock, lookup).status }
        catch { cleanup = 'paused' }
        cleanupDue = cleanup !== 'complete'
      }
      job.reply.resolve({outcome, session, branch, sequence: job.sequence, revision, cleanup})
    } catch (error) {
      cleanupDue = true
      failed = job
      job.reply.reject(error)
      queued?.reply.reject(Error('Earlier save failed. Retry that save first.'))
      queued = undefined
    } finally {
      active = undefined
      if (queued) {
        const next = queued
        queued = undefined
        run(next)
      }
    }
  }

  function submit(request) {
    const {kind, sequence: order, snapshot} = request
    if (closed || failed || paused) throw Error('Writer is closed or paused')
    if (!kinds.includes(kind) || request.session !== session || request.branch !== branch ||
        request.revision !== revision || !Number.isSafeInteger(order) || order <= sequence)
      throw Error('Invalid or stale save request')
    // The runner freezes on explicit commands. An already accepted explicit
    // operation cannot be replaced or overtaken by another request.
    if ((active && active.kind !== 'autosave') || (queued && queued.kind !== 'autosave'))
      throw Error('An explicit save operation is pending')
    const job = {session, branch, kind, sequence: order, expected: revision + (active ? 1 : 0),
      reply: Promise.withResolvers()}
    if (kind !== 'barrier') {
      job.build = {...snapshot.build}
      job.activeMs = snapshot.activeMs
      job.key = fingerprintId(job.build)
      job.stage = prepare(snapshot, compress, game, positions)
    }
    sequence = order
    if (!active) run(job)
    else {
      queued?.reply.resolve({outcome: 'superseded', session, branch, sequence: queued.sequence})
      queued = job
    }
    return job.reply.promise
  }

  function resumeBranch(receipt) {
    if (!paused || receipt?.session !== session || receipt.branch !== branch ||
        receipt.sequence !== paused || receipt.revision !== revision) throw Error('Stale branch barrier')
    const next = initialize(lock)
    validate(next)
    if (next.revision < revision) throw Error('Branch revision went backwards')
    head = next
    revision = next.revision
    branch++
    paused = undefined
    return status()
  }

  function retry() {
    if (!failed) throw Error('No failed save')
    const job = failed
    failed = undefined
    job.reply = Promise.withResolvers()
    run(job)
    return job.reply.promise
  }

  function clearFailure() {
    if (active || queued || paused || closed || !failed || !classify(lock).writable) throw Error('Unconfirmed save.')
    const current = initialize(lock)
    validate(current)
    if (current.revision !== revision) throw Error('Unconfirmed save.')
    failed.release?.()
    failed = undefined
  }
  return {status, submit, resumeBranch, retry, clearFailure}
}
