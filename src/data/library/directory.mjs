import {homedir} from 'node:os'
import {join} from 'node:path'
import {Worker} from 'node:worker_threads'
import {encodePath, parseFilePath} from './paths.mjs'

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
export function directoryBrowser({cwd = callerDirectory(), home = homedir(), recent, extensions, read = scan}) {
  let view, pending, closed = false
  function cancel() {
    pending?.abort()
    pending = undefined
  }
  async function request(kind,input,navigate = true) {
    if (closed) return
    cancel()
    const job = pending = new AbortController()
    const directory = view?.directory ?? cwd ?? home
    let reply
    try {
      reply = await read({kind,input,directory,home,extensions},job.signal)
    } catch {
      reply = {result:{kind:'error',message:'Could not read the folder. Try again.'}}
    }
    if (job !== pending) return
    pending = undefined
    if (reply.home) home = reply.home
    const result = reply.result
    if (navigate && result.kind === 'listing') view = result
    return result
  }
  return {
    get current() { return view },
    directory:cwd ?? home,
    filePath:input => parseFilePath(input,cwd ?? home,home),
    fileInput:(directory,name) => encodePath(join(directory,name)),
    get gameFolders() {
      const downloads = join(home,'Downloads')
      const folders = [{name:'Downloads',path:downloads}]
      if (recent && recent !== downloads) folders.unshift({name:'Last import',path:recent})
      return folders
    },
    // These are destinations, not a scan of the user's home folders.
    get places() {
      const places = ['Downloads','Desktop','Documents'].map(name => ({name,path:join(home,name)}))
      places.push({name:'Home',path:home})
      if (cwd && !places.some(place => place.path === cwd)) places.push({name:'Launch folder',path:cwd})
      if (recent) places.unshift({name:'Last import',path:recent})
      return places
    },
    display(path) {
      if (path === home) return '~'
      return path.startsWith(home + '/') ? '~' + path.slice(home.length) : path
    },
    async start(browse = false) {
      if (!browse) return request('start')
      const downloads = join(home,'Downloads')
      const result = await request('open',recent ?? downloads)
      if (result?.kind === 'error' && recent && recent !== downloads) return request('open',downloads)
      return result
    },
    open:path => request('open',path),
    inspect:path => request('open',path,false),
    submit:input => request('submit',input),
    complete:input => request('complete',input),
    cancel,
    close() { closed = true; cancel() }
  }
}
