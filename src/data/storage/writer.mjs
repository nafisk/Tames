import {randomUUID} from 'node:crypto'
import {setImmediate as yieldTurn} from 'node:timers/promises'
import {join} from 'node:path'
import {prepareGeneration, readGeneration} from './generation.mjs'
import {ownedGame} from '../lock.mjs'
import {syncDirectory} from '../files.mjs'
import {checkpointIndex, classifyIndexes, initializeIndex, publishIndex, retryPublication} from './index.mjs'
import {fingerprintId, saveProfile} from '../../contracts/records.mjs'
import {pruneGenerations, retainGeneration} from './retention.mjs'

const kinds = ['autosave', 'manual', 'detach', 'switch', 'barrier']

// A barrier transfers the frozen position to Load, Undo or import. Only
// resumeBranch can reopen admission, after the owner has resolved the change.
export function saveWriter(lock, {schedule = yieldTurn, session = randomUUID(), compress = false} = {}) {
  const game = ownedGame(lock)
  saveProfile(game.system)
  let revision = initializeIndex(lock).revision
  let branch = 0, sequence = 0
  let active, queued, failed, paused, closed = false, cleanupDue = true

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
      let outcome, cleanup
      if (job.kind === 'barrier') {
        if (initializeIndex(lock).revision !== job.expected) throw Error('Save revision changed')
        paused = job.sequence
        outcome = 'drained'
      } else {
        let index
        if (job.publishing && classifyIndexes(lock).uncertain) {
          index = retryPublication(lock)
        } else {
          const base = initializeIndex(lock)
          if (base.revision !== job.expected) throw Error('Save revision changed')
          if (cleanupDue && !job.staged) {
            // Reclaim a prior abandoned stage before retrying a full disk.
            // Cleanup failure cannot cancel a save that can still succeed.
            try { pruneGenerations(lock) } catch {}
          }
          const current = base.histories.find(h => h.fingerprint === job.key)?.current
          if (job.staged) {
            // Repeat the failed durability barrier without needing a
            // second generation's worth of free disk space.
            syncDirectory(join(lock.dir, 'generations'))
            const {manifest} = readGeneration(lock, job.staged)
            if (manifest.parent !== (current?.id ?? null)) throw Error('Staged save parent changed.')
          } else job.stage(lock, current?.id, ref => {
            job.staged = ref
            job.release = retainGeneration(lock, ref)
          })
          confirm(job)
          job.publishing = true
          index = publishIndex(lock, base, checkpointIndex(base, job.build, job.staged))
        }
        confirm(job)
        job.release?.()
        revision = index.revision
        if (job.kind === 'detach' || job.kind === 'switch') closed = true
        outcome = 'committed'
        try { cleanup = pruneGenerations(lock).status }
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
      job.key = fingerprintId(job.build)
      job.stage = prepareGeneration(snapshot, compress, game)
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
    const next = initializeIndex(lock)
    if (next.revision < revision) throw Error('Branch revision went backwards')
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
    if (active || queued || paused || closed || !failed || !classifyIndexes(lock).writable ||
        initializeIndex(lock).revision !== revision) throw Error('Unconfirmed save.')
    failed.release?.()
    failed = undefined
  }
  return {status, submit, resumeBranch, retry, clearFailure}
}
