import {lstatSync,readdirSync,realpathSync,statSync} from 'node:fs'
import {extname,isAbsolute,join,sep} from 'node:path'
import {parentPort,workerData} from 'node:worker_threads'
import {completePathPrompt,parsePathPrompt} from './paths.mjs'

const order = new Intl.Collator('en',{numeric:true,sensitivity:'base'})
const safeName = name => name.isWellFormed() && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(name)
const error = message => ({kind:'error',message})

function listing(path,extensions,from) {
  if (!isAbsolute(path)) throw Error('Expected an absolute directory.')
  // Resolve through the filesystem before collapsing '..' or following a link.
  const directory = realpathSync.native(path)
  if (from && (directory === from || from.startsWith(directory === sep ? sep : directory + sep)) &&
      lstatSync(path.replace(/\/+$/,'') || sep).isSymbolicLink())
    throw Object.assign(Error('Directory loop.'),{code:'ELOOP'})
  const entries = []
  for (const item of readdirSync(directory,{withFileTypes:true,encoding:'buffer'})) {
    const name = item.name.toString()
    if (!safeName(name) || (name.includes('\uFFFD') && !item.name.equals(Buffer.from(name)))) continue
    let folder = item.isDirectory()
    if (item.isSymbolicLink()) {
      // File links are never candidates. An inaccessible link need not
      // prevent the rest of this folder from being listed.
      try { folder = statSync(join(directory,name)).isDirectory() } catch { continue }
    }
    if (folder || (item.isFile() && extensions.includes(extname(name).toLowerCase())))
      entries.push({name,directory:folder})
  }
  entries.sort((a,b) => Number(b.directory)-Number(a.directory) || order.compare(a.name,b.name))
  return {kind:'listing',directory,entries}
}

export async function browseDirectory({kind,input,directory,home,extensions}) {
  const accepted = extensions.map(ext => ext.toLowerCase())
  const list = path => listing(path,accepted,kind === 'start' ? undefined : directory)
  try {
    if (kind === 'start') {
      try { return list(directory) }
      catch (cause) { if (directory === home) throw cause }
      return list(home)
    }
    if (kind === 'open') return list(input)
    if (kind === 'complete') return {kind:'completion',text:await completePathPrompt(input,
      {directory,home,list:path => list(path).entries})}
    const intent = await parsePathPrompt(input,{directory,home,extensions,stat:statSync})
    if (intent.kind === 'error') return intent
    if (intent.kind === 'cd' || intent.kind === 'ls') return list(intent.path)
    if (!lstatSync(intent.path).isFile() || !accepted.includes(extname(intent.path).toLowerCase()))
      return error('Choose a regular file ending in '+extensions.join(' or ')+'.')
    return intent
  } catch (cause) {
    if (cause.code === 'EACCES' || cause.code === 'EPERM') return error('Permission denied.')
    if (cause.code === 'ELOOP') return error('Folder link loops back.')
    if (cause.code === 'ENOENT' || cause.code === 'ENOTDIR') return error('Path not found.')
    return error('Could not read the folder. Try again.')
  }
}

if (parentPort && import.meta.main) {
  // Resolve HOME once off the input thread. A home link is a destination
  // for bare cd, even when its target is a parent of the caller's folder.
  if (workerData.kind === 'start') {
    try { workerData.home = realpathSync.native(workerData.home) }
    catch { /* An unavailable home must not prevent browsing from cwd. */ }
  }
  parentPort.postMessage({home:workerData.home,result:await browseDirectory(workerData)})
}
