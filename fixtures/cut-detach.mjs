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
      const scenario = fs.readFileSync(marker, 'utf8')
      fs.unlinkSync(marker)
      if (scenario === 'double-term') {
        process.kill(process.pid, 'SIGTERM')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120)
      } else process.kill(process.pid, 'SIGKILL')
    }
    return sync(fd)
  }
  syncBuiltinESMExports()
}
