import {acceptsScreen} from '../contracts/receipt.mjs'

// The renderer runs in a different process. An old receipt can never
// make a newly resized or replaced confirmation active.
const painters = new WeakMap()
let sequence = 0

export function paintScreen(view,focus,model,{keepFocus = false} = {}) {
  const epoch = focus.beginPaint(keepFocus)
  const {failed} = focus.status()
  const reply = Promise.withResolvers()
  const {paneRevision = 0} = view
  const paint = {action:'screen', epoch, paneRevision, sequence:++sequence}
  const job = {focus,paint,model:{...model,failed},reply}
  const active = painters.get(view)
  if (active) {
    active.pending?.reply.resolve({submitted:false,visible:false})
    active.pending = job
  } else {
    const queue = {}
    painters.set(view,queue)
    void submit(view,queue,job)
  }
  return reply.promise
}

async function submit(view,queue,job) {
  const {focus,paint,model,reply} = job
  try {
    const current = () => {
      const {paneRevision = 0} = view
      return paneRevision !== null && paneRevision === paint.paneRevision
    }
    if (!current()) return reply.resolve({submitted:false,visible:false})
    const result = await view.request('screen',{...paint,model})
    const visible = current() && acceptsScreen(paint,result,view.paneState) &&
      focus.presented(paint.epoch,result.accepts)
    reply.resolve({...result,visible})
  } catch (error) { reply.reject(error) }
  finally {
    const next = queue.pending
    if (next) {
      queue.pending = undefined
      void submit(view,queue,next)
    } else painters.delete(view)
  }
}
