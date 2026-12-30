import {readdir} from 'node:fs/promises'
import {homedir} from 'node:os'
import {extname,join} from 'node:path'
import {Worker} from 'node:worker_threads'
import {openWindowsFile} from '../../systems/identity.mjs'
import {encodePath, parseFilePath, parseWindowsPath} from './paths.mjs'

const windows = process.platform === 'win32'

// Keep the local NTFS parent chain pinned through enumeration. The general
// browser follows directory links, which Find games must never visit.
async function windowsGames(path,extensions,signal) {
  const folder = openWindowsFile(path,'sourceDirectory')
  try {
    const directory = folder.info.path
    const items = await readdir(directory,{withFileTypes:true})
    signal.throwIfAborted()
    folder.check()
    const accepted = extensions.map(ext => ext.toLowerCase())
    const entries = []
    for (const item of items) {
      const {name} = item
      if (item.isFile() && accepted.includes(extname(name).toLowerCase()) &&
          parseWindowsPath(directory+'\\'+name).kind === 'path')
        entries.push({name,directory:false})
    }
    const order = new Intl.Collator('en',{numeric:true,sensitivity:'base'})
    entries.sort((a,b) => order.compare(a.name,b.name))
    return {kind:'listing',directory,entries}
  } finally { folder.close() }
}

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
  const downloadsPath = () => windows ? home+'\\Downloads' : join(home,'Downloads')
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
      if (windows) {
        if (navigate || !input || (input !== downloadsPath() && input !== recent) || parseWindowsPath(input).path !== input)
          throw Error('Expected a local game folder.')
        reply = {result:await windowsGames(input,extensions,job.signal)}
      } else reply = await read({kind,input,directory,home,extensions},job.signal)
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
    canReviewFolder:!windows,
    get current() { return view },
    directory:cwd ?? home,
    filePath:input => parseFilePath(input,cwd ?? home,home),
    fileInput:(directory,name) => encodePath(join(directory,name)),
    get gameFolders() {
      const downloads = downloadsPath()
      const folders = [{name:'Downloads',path:downloads}]
      if (recent && (windows ? recent.toLowerCase() !== downloads.toLowerCase() : recent !== downloads))
        folders.unshift({name:'Last import',path:recent})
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
      const downloads = downloadsPath()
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
