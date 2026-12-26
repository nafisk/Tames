// One worker holds the runner's game lock for the lifetime of the session.
// Compression, filesystem barriers, retries and retention share that owner.
import {parentPort as port, workerData} from 'node:worker_threads'
import {lstatSync} from 'node:fs'
import {join} from 'node:path'
import {home} from '../session.mjs'
import {lockGame} from './lock.mjs'
import {inspectRecovery, readRecoveryChoice} from './recovery.mjs'
import {saveWriter} from './writer.mjs'
import {generationSnapshot} from '../host/snapshot.mjs'

const {game, build, root = home, session, route} = workerData
let lock, writer, launch
async function open() {
  lock = lockGame(game, root)
  if (route) {
    const {prepareLaunch} = await import('./launch.mjs')
    launch = await prepareLaunch(lock, build, route)
  }
  const report = inspectRecovery(lock, build)
  if (!['new', 'ready'].includes(report.reason)) throw Object.assign(Error('Recovery required.'), {code: 'ERECOVERY'})
  if (report.reason === 'new' && ['.json', '.srm'].some(ext =>
    lstatSync(join(root, game.digest + ext), {throwIfNoEntry: false})))
    throw Object.assign(Error('Legacy progress needs migration.'), {code: 'ERECOVERY'})
  let resume
  if (report.reason === 'ready') {
    const current = readRecoveryChoice(lock, build, report, 'resume')
    const {frameNumber, activeMs} = current.manifest
    resume = {frameNumber, activeMs, snapshot: generationSnapshot(current, report.checkpoint.ref)}
  }
  writer = saveWriter(lock, {session, compress: true})
  port.postMessage({ready: true, status: writer.status(), resume, launch: launch?.details})
}

try {
  await open()
  port.on('message', async ({id, op, request}) => {
    try {
      let result
      if (op === 'release') {
        lock.close({abandon: request.abandon})
        port.close()
        return
      } else if (op === 'present' && launch) {
        result = await launch.publish(request)
        // Launch publication can create the first generation or advance
        // the activity revision. Seed the writer from the new authority.
        writer = saveWriter(lock, {session, compress:true})
      } else if (op === 'retry') result = await writer.retry()
      else if (op === 'resume') result = writer.resumeBranch(request)
      else if (op === 'submit') result = await writer.submit(request)
      else throw Error('Invalid storage operation.')
      port.postMessage({id, result, status: writer.status()})
    } catch (error) {
      port.postMessage({id, error: error.code ?? 'ESAVE', status: writer.status()})
    }
  })
} catch (error) {
  lock?.close({abandon:true})
  port.postMessage({error: error.code ?? 'ESTORAGE', owner:error.owner, report:error.report, settings:error.settings})
  port.close()
}
