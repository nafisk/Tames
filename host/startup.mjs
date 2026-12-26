import {setImmediate as yieldTurn} from 'node:timers/promises'

const failure = () => Object.assign(Error('No complete first picture. Retry with --video blocks.'), {code: 'EPICTURE'})

// Called at most once per cold core while its scheduler is paused. Discard
// all boot samples. They predate the first picture the user can control.
export async function coldPicture(player, {now = () => performance.now(), timeout = 2000,
  yieldStep = yieldTurn} = {}) {
  const end = now() + timeout
  const limit = Math.floor(2 * player.describe().fps)
  try {
    for (let steps = 1; steps <= limit && now() < end; ++steps) {
      const frame = player.step([])
      if (now() >= end) break
      if (frame?.pixels && !frame.duplicate) {
        if (!(frame.pixels instanceof Uint32Array) || !frame.pixels.length ||
            frame.pixels.length !== frame.width * frame.height) throw failure()
        return {steps, frame: {...frame, samples: new Int16Array()}}
      }
      if (steps < limit) await yieldStep()
    }
    throw failure()
  } finally { player.resetAudio() }
}

export function acceptsPresentation(pending, receipt, session, branch) {
  return !!pending && receipt?.submitted === true && receipt.session === session && receipt.branch === branch &&
    receipt.geometry === pending.geometry && receipt.ticket === pending.ticket &&
    Number.isSafeInteger(receipt.sequence) && receipt.sequence > 0
}

// Run the watchdog in the controller, independent of both native child
// processes. A timed-out promise cannot release the runner on a late reply.
export async function presentFirst(runner, delivery, settings, {timeout = 4500} = {}) {
  let deadline
  const {session, branch} = runner.ready
  const geometry = settings.pane.epoch
  const token = delivery.bind({session, branch, geometry})
  let ack
  try {
    ack = await Promise.race([delivery.pull(runner, settings, 'first'),
      new Promise((_, reject) => { deadline = setTimeout(() => reject(failure()), timeout) })])
    if (!delivery.current(token) || ack.outcome === 'stale') return {presented: false, stale: true}
    if (!ack.submitted || ack.geometry !== geometry || ack.session !== session || ack.branch !== branch)
      throw failure()
  } catch {
    if (!delivery.current(token)) return {presented: false, stale: true}
    delivery.invalidate()
    throw failure()
  } finally { clearTimeout(deadline) }
  const {ticket, sequence, submitted} = ack
  const receipt = {session, branch, geometry, ticket, sequence, submitted}
  const result = await runner.request('event', {type: 'presented', receipt})
  return {presented: true, picture: ack, status: result.status, audio: result.audio, activity: result.activity,
    recovery:result.saves?.recovery}
}
