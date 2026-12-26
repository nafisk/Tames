// A test-only preload for the isolated worker. Never modify application
// files. The marker lives in the owning test's private storage fixture.
import fs from 'node:fs'
import {join, basename, dirname} from 'node:path'
import {syncBuiltinESMExports} from 'node:module'
import {isMainThread, workerData} from 'node:worker_threads'

if (!isMainThread && workerData?.root && workerData.root === process.env.TAMES_HOME) {
  const marker = join(workerData.root, 'test-save-fault')
  const {fsyncSync, renameSync} = fs
  let publishing = false, gameDirectory
  fs.renameSync = (from, to) => {
    const result = renameSync(from, to)
    if (basename(to) === 'game.json') {
      publishing = true
      gameDirectory = fs.statSync(dirname(to)).ino
    }
    return result
  }
  fs.fsyncSync = fd => {
    const directory = fs.fstatSync(fd).isDirectory()
    const published = publishing && directory
    if (published) publishing = false
    if (fs.existsSync(marker)) {
      const mode = fs.readFileSync(marker, 'utf8')
      if (mode === 'hold' && !directory) {
        const wait = new Int32Array(new SharedArrayBuffer(4))
        const deadline = Date.now() + 8000
        while (fs.existsSync(marker)) {
          if (Date.now() >= deadline) throw Error('Test did not release the older autosave.')
          Atomics.wait(wait, 0, 0, 10)
        }
      }
      const reopening = directory && !published && fs.fstatSync(fd).ino === gameDirectory
      if ((mode === 'stage' && !directory) || (mode === 'sync' && published) ||
          (mode === 'reopen' && reopening)) {
        fs.unlinkSync(marker)
        throw Object.assign(Error('Simulated storage loss'), {code:'ENOSPC'})
      }
    }
    return fsyncSync(fd)
  }
  syncBuiltinESMExports()
}
