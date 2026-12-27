import {homedir} from 'node:os'
import {Worker} from 'node:worker_threads'

function scan(request,signal) {
  return new Promise((resolve,reject) => {
    const worker = new Worker(new URL('./list-worker.mjs',import.meta.url),{workerData:request,execArgv:[]})
    const cancel = () => { void worker.terminate() }
    signal.addEventListener('abort',cancel,{once:true})
    worker.once('message',resolve)
    worker.once('error',reject)
    worker.once('exit',() => {
      signal.removeEventListener('abort',cancel)
      reject(Error('Directory worker stopped.'))
    })
  })
}

function callerDirectory() {
  try { return process.cwd() } catch { return undefined }
}

// Only a successful navigation can replace the visible directory. An old
// worker may already have posted its reply when the player presses Esc.
export function directoryBrowser({cwd = callerDirectory(), home = homedir(), extensions, read = scan}) {
  let view, pending, closed = false
  function cancel() {
    pending?.abort()
    pending = undefined
  }
  async function request(kind,input) {
    if (closed) return
    cancel()
    const job = pending = new AbortController()
    const directory = view?.directory ?? cwd ?? home
    let result
    try {
      result = await read({kind,input,directory,home,extensions},job.signal)
    } catch {
      result = {kind:'error',message:'Could not read the folder. Try again.'}
    }
    if (job !== pending) return
    pending = undefined
    if (result.kind === 'listing') view = result
    return result
  }
  return {
    get current() { return view },
    start:() => request('start'),
    open:path => request('open',path),
    submit:input => request('submit',input),
    complete:input => request('complete',input),
    cancel,
    close() { closed = true; cancel() }
  }
}
