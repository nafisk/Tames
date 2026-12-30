import {checksum} from '../contracts/records.mjs'
import {firstPresentation, acceptsPresentation} from '../contracts/receipt.mjs'

const failure = () => Object.assign(Error('No complete first picture. Retry with --video blocks.'), {code: 'EPICTURE'})
const now = () => Number(process.hrtime.bigint()) / 1e6
export const pictureDeadline = (timeout = 4500) => now() + timeout

function watch(deadline, cancel) {
  const remaining = deadline - now()
  const expired = Object.assign(failure(), {expired:true})
  if (!(remaining > 0)) throw expired
  let timer
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(expired)
      cancel?.()
    }, Math.ceil(remaining))
  })
  return {limit, timer, expired}
}

// The callback can also be waiting on a runner command. Stop waiting
// here even if the callback cannot respond to cancellation immediately.
export async function acquirePane({deadline}, read) {
  const controller = new AbortController()
  const {limit, timer, expired} = watch(deadline, () => controller.abort())
  try {
    const pane = await Promise.race([read(controller.signal), limit])
    if (now() >= deadline) throw expired
    return pane
  } finally { clearTimeout(timer) }
}

// Keep the original deadline through a pane change and the runner's reply.
// The view and the runner share one reservation, even on a same-size redraw.
export async function presentFirst(runner, delivery, settings, {timeout, deadline = pictureDeadline(timeout)} = {}) {
  const {session, branch, preparation} = runner.ready
  const {pane, observe} = settings
  const geometry = pane.epoch
  deadline = Math.min(deadline,(runner.deadline ?? Infinity)-2000)
  const token = delivery.bind({session, branch, geometry})
  const {limit, timer, expired} = watch(deadline)
  let pending, presenting = false
  const current = () => presenting && delivery.current(token) && now() < deadline
  const source = {ready:runner.ready, async request(action, data) {
    const state = pane.state && {columns:pane.state.columns, rows:pane.state.rows}
    const request = {...data, state, deadline, current}
    const response = await runner.request(action, request)
    pending = firstPresentation(response, request)
    return response
  }}
  const slot = preparation?.slot
  if (slot) {
    settings = {...settings,observe(response) {
      if (!runner.ready.resumed || response.status.frameNumber !== slot.frameNumber ||
          checksum(response.result.pixels) !== slot.hash) throw failure()
      observe?.(response)
    }}
  }
  try {
    const ack = await Promise.race([delivery.pull(source, settings, 'first'), limit])
    if (now() >= deadline) throw expired
    if (!delivery.current(token) || ack.outcome === 'stale') return {presented:false, stale:true}
    if (!acceptsPresentation(pending, ack) || !delivery.isCurrentPicture(ack)) throw failure()
    const {action, kind, epoch, paneRevision, ticket, sequence, submitted, accepts, tiny, columns, rows} = ack
    const receipt = {session, branch, geometry, action, kind, epoch, paneRevision, ticket, sequence,
      submitted, accepts, tiny, columns, rows}
    presenting = true
    const result = await Promise.race([runner.request('event', {type:'presented', receipt}), limit])
    if (now() >= deadline) throw expired
    return {presented:true, picture:ack, status:result.status, audio:result.audio, activity:result.activity,
      recovery:result.saves?.recovery}
  } catch (error) {
    const live = delivery.current(token)
    if (live) delivery.invalidate()
    if (error === expired || now() >= deadline) throw expired
    if (presenting) throw error
    if (!live) return {presented:false, stale:true}
    throw failure()
  } finally {
    presenting = false
    clearTimeout(timer)
  }
}
