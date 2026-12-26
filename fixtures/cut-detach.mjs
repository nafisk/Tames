// Test preload for one private runner. Cut power inside a checkpoint fsync.
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {isMainThread, workerData} from 'node:worker_threads'
import {join} from 'node:path'
if (!isMainThread && workerData?.root && process.env.TAMES_HOME === workerData.root) {
  const marker = join(workerData.root, 'interrupt-final-checkpoint')
  const sync = fs.fsyncSync
  fs.fsyncSync = fd => {
    if (fs.existsSync(marker)) {
      fs.unlinkSync(marker)
      process.kill(process.pid, 'SIGKILL')
    }
    return sync(fd)
  }
  syncBuiltinESMExports()
}
