// The renderer runs in a different process. An old receipt can never
// make a newly resized or replaced confirmation active.
const painters = new WeakMap()

export function paintScreen(view,focus,model) {
  const epoch = focus.beginPaint()
  const {failed} = focus.status()
  const reply = Promise.withResolvers()
  const job = {focus,epoch,model:{...model,failed},reply}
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
  const {focus,epoch,model,reply} = job
  try {
    const result = await view.request('screen',{epoch,model})
    const visible = result.submitted === true && result.epoch === epoch && !result.tiny &&
      focus.presented(epoch,result.accepts === true)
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
