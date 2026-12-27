import {checksum} from '../contracts/records.mjs'

const failure = () => Object.assign(Error('No complete first picture. Retry with --video blocks.'), {code: 'EPICTURE'})

// Run the watchdog in the controller, independent of both native child
// processes. A timed-out promise cannot release the runner on a late reply.
export async function presentFirst(runner, delivery, settings, {timeout = 4500} = {}) {
  let deadline
  const {session, branch} = runner.ready
  const slot = runner.ready.preparation?.slot
  if (slot) {
    const {observe} = settings
    settings = {...settings,observe(response) {
      if (!runner.ready.resumed || response.status.frameNumber !== slot.frameNumber ||
          checksum(response.result.pixels) !== slot.hash) throw failure()
      observe?.(response)
    }}
  }
  const geometry = settings.pane.epoch
  const token = delivery.bind({session, branch, geometry})
  let ack
  try {
    ack = await Promise.race([delivery.pull(runner, settings, 'first'),
      new Promise((_, reject) => { deadline = setTimeout(() => reject(failure()), timeout) })])
    if (!delivery.current(token) || ack.outcome === 'stale') return {presented: false, stale: true}
    if (ack.kind !== 'first' || !delivery.isCurrentPicture(ack))
      throw failure()
  } catch {
    if (!delivery.current(token)) return {presented: false, stale: true}
    delivery.invalidate()
    throw failure()
  } finally { clearTimeout(deadline) }
  const {action, kind, epoch, paneRevision, ticket, sequence, submitted, accepts, tiny, columns, rows} = ack
  const receipt = {session, branch, geometry, action, kind, epoch, paneRevision, ticket, sequence,
    submitted, accepts, tiny, columns, rows}
  const result = await runner.request('event', {type: 'presented', receipt})
  return {presented: true, picture: ack, status: result.status, audio: result.audio, activity: result.activity,
    recovery:result.saves?.recovery}
}
